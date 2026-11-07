import { randomUUID } from "node:crypto";
import type { Conversation, ConversationIntentProposal } from "@agentmesh/core";
import type { createConversationApi } from "./api.js";
import { commitConversationIntent } from "./intent-routing.js";

export interface ConversationIntentClassifierLike {
  classify(value: Conversation, messageId: string, text: string, participantIds?: string[], signal?: AbortSignal): Promise<ConversationIntentProposal>;
}
/** A separate global slot. A slow classification never holds the work dispatch loop or API transaction. */
export class ConversationIntentDispatch {
  private running?: { workspaceId: string; conversationId: string; controller: AbortController; promise: Promise<void> };
  private offset = 0;
  private unresolved = false;
  constructor(private readonly api: ReturnType<typeof createConversationApi>, private readonly classifier: ConversationIntentClassifierLike, private readonly now = Date.now) {}
  async tick(values: Conversation[]): Promise<void> {
    if (this.running) {
      const value = values.find(value => value.id === this.running!.conversationId && value.workspaceId === this.running!.workspaceId);
      if (!value || value.state !== "active" || value.pendingControl || value.transport?.queue.frozen) this.running.controller.abort();
      return;
    }
    if (!values.length || this.unresolved) return;
    const offset = this.offset++ % values.length;
    for (const value of [...values.slice(offset), ...values.slice(0, offset)]) {
      if (value.state !== "active" || value.pendingControl || value.transport?.queue.frozen) continue;
      const head = value.transport?.messages.find(message => !message.senderParticipantId && message.intentStatus && ["pending", "classifying", "needs_user_choice", "failed"].includes(message.intentStatus) && message.status !== "cancelled");
      if (!head || head.intentStatus !== "pending") continue;
      if (head.createdAt && this.now() - Date.parse(head.createdAt) > 20_000) {
        await this.fail(value.workspaceId, value.id, head.id, null, "INTENT_CLASSIFIER_QUEUE_TIMEOUT");
        continue;
      }
      const claimId = randomUUID(), controller = new AbortController(), startedAt = new Date(this.now()).toISOString();
      const snapshot = await this.api.update(value.workspaceId, value.id, current => {
        const message = current.transport!.messages.find(message => message.id === head.id)!;
        if (message.intentStatus !== "pending" || current.transport!.queue.frozen || current.pendingControl || current.state !== "active") return null;
        message.intentStatus = "classifying"; message.intentClaim = { id: claimId, revision: current.revision, startedAt };
        (message.classificationAttempts ??= []).push({ id: claimId, state: "running", code: null, startedAt, endedAt: null });
        return structuredClone(current);
      }, "intent.started", { messageId: head.id, claimId });
      if (!snapshot) continue;
      const promise = Promise.resolve().then(() => this.classifier.classify(snapshot, head.id, head.text, head.addressedParticipantIds, controller.signal))
        .then(proposal => this.api.update(value.workspaceId, value.id, current => {
          const message = current.transport!.messages.find(message => message.id === head.id);
          if (!message || message.intentClaim?.id !== claimId || message.intentStatus !== "classifying") return;
          const attempt = message.classificationAttempts!.find(attempt => attempt.id === claimId)!;
          if (current.state === "deleted" || current.pendingControl?.kind === "delete" || message.status === "cancelled") { attempt.state = "failed"; attempt.code = "INTENT_CLASSIFIER_CANCELLED"; }
          else { commitConversationIntent(current, { ...proposal, messageId: head.id, request: head.text }); attempt.state = "succeeded"; }
          attempt.endedAt = new Date(this.now()).toISOString(); delete message.intentClaim;
        }, "intent.committed", { messageId: head.id, claimId }))
        .catch(async error => {
          const code = error instanceof Error && /^INTENT_[A-Z_]+$/.test(error.message) ? error.message : "INTENT_CLASSIFIER_FAILED";
          if (code === "INTENT_CLASSIFIER_EXECUTION_UNKNOWN") this.unresolved = true;
          await this.fail(value.workspaceId, value.id, head.id, claimId, code);
        }).catch(() => { this.unresolved = true; }).finally(() => { this.running = undefined; });
      this.running = { workspaceId: value.workspaceId, conversationId: value.id, controller, promise };
      return;
    }
  }
  private async fail(workspaceId: string, conversationId: string, messageId: string, claimId: string | null, code: string): Promise<void> {
    await this.api.update(workspaceId, conversationId, value => {
      const message = value.transport!.messages.find(message => message.id === messageId);
      if (!message || claimId && message.intentClaim?.id !== claimId) return;
      let attempt = message.classificationAttempts?.find(attempt => attempt.id === claimId);
      if (!attempt) { attempt = { id: randomUUID(), state: "running", code: null, startedAt: new Date(this.now()).toISOString(), endedAt: null }; (message.classificationAttempts ??= []).push(attempt); }
      attempt.state = code === "INTENT_CLASSIFIER_EXECUTION_UNKNOWN" ? "unknown" : "failed"; attempt.code = code; attempt.endedAt = new Date(this.now()).toISOString();
      delete message.intentClaim;
      if (message.status !== "cancelled") { message.status = "failed"; message.intentStatus = "failed"; }
      if (attempt.state === "unknown") { value.transport!.queue.frozen = true; value.transport!.queue.reason = "user"; }
    }, "intent.failed", { messageId, code });
  }
  activeCount() { return Number(!!this.running) + Number(this.unresolved); }
  async idle() { await this.running?.promise; }
  async stop() { this.running?.controller.abort(); await this.idle(); if (this.unresolved) throw new Error("WAITING_RECONCILE"); }
}
