import { randomUUID } from "node:crypto";
import os from "node:os";
import type { Conversation, ConversationIntentProposal } from "@agentmesh/core";
import type { createConversationApi } from "./api.js";
import { commitConversationIntent } from "./intent-routing.js";
import { invocationProcessGroupGone } from "../invocations/process.js";
import { queueRecipients } from "./member-queue.js";
import { canDispatchMessage } from "./dispatch-grants.js";
import { settleConversationControl } from "./lifecycle.js";

export interface ConversationIntentClassifierLike {
  classify(value: Conversation, messageId: string, text: string, participantIds?: string[], signal?: AbortSignal): Promise<ConversationIntentProposal>;
}
function pendingHead(value: Conversation) {
  if (value.pendingControl) return undefined;
  const blocked = new Set<string>();
  for (const message of value.transport?.messages ?? []) {
    if (message.senderParticipantId || message.status === "cancelled" || !canDispatchMessage(value, message)
      || !["pending", "classifying", "needs_user_choice"].includes(message.intentStatus ?? "")) continue;
    const recipients = queueRecipients(value, message);
    if (message.intentStatus === "pending" && !recipients.some(id => blocked.has(id))) return message;
    for (const id of recipients) blocked.add(id);
  }
  return undefined;
}
/** A separate global slot. A slow classification never holds the work dispatch loop or API transaction. */
export class ConversationIntentDispatch {
  private running?: { workspaceId: string; conversationId: string; messageId: string; claimId: string; controller: AbortController; promise: Promise<void> };
  private offset = 0;
  private unresolved = false;
  private unrecordedFailure = false;
  // Only eligible heads wait for the shared slot. User choice, pauses and restarts do not consume this deadline.
  private readonly waiting = new Map<string, { messageId: string; text: string; attempts: number; since: number }>();
  constructor(private readonly api: ReturnType<typeof createConversationApi>, private readonly classifier: ConversationIntentClassifierLike, private readonly now = Date.now, private readonly groupGone = invocationProcessGroupGone) {}
  async tick(values: Conversation[]): Promise<void> {
    let reconciled = false;
    for (const value of values) for (const message of value.transport?.messages ?? []) for (const attempt of message.classificationAttempts ?? []) {
      if (attempt.state !== "unknown" || attempt.processGroup?.host !== os.hostname() || !this.groupGone(attempt.processGroup.pid)) continue;
      await this.api.update(value.workspaceId, value.id, current => {
        const actual = current.transport?.messages.find(item => item.id === message.id)?.classificationAttempts?.find(item => item.id === attempt.id);
        if (actual?.state !== "unknown" || actual.processGroup?.pid !== attempt.processGroup!.pid || actual.processGroup?.host !== os.hostname()) return;
        actual.state = "failed"; actual.code = "INTENT_CLASSIFIER_STOP_CONFIRMED"; actual.endedAt = new Date(this.now()).toISOString();
        // Releasing the slot never resumes this conversation or retries its original message.
      }, "intent.stop_confirmed", { messageId: message.id, attemptId: attempt.id, processGroup: attempt.processGroup, previousCode: attempt.code });
      reconciled = true;
    }
    if (reconciled) values = await this.api.snapshot();
    this.unresolved = this.unrecordedFailure || values.some(value => value.transport?.messages.some(message => message.classificationAttempts?.some(attempt => attempt.state === "unknown")));
    if (this.unresolved) { this.waiting.clear(); this.running?.controller.abort(); return; }
    const eligible = new Set<string>();
    for (const value of values) {
      const head = pendingHead(value), key = JSON.stringify([value.workspaceId, value.id]);
      if (!head) continue;
      eligible.add(key);
      const previous = this.waiting.get(key), attempts = head.classificationAttempts?.length ?? 0;
      if (!previous || previous.messageId !== head.id || previous.text !== head.text || previous.attempts !== attempts)
        this.waiting.set(key, { messageId: head.id, text: head.text, attempts, since: this.now() });
      else if (this.running && this.now() - previous.since > 20_000) {
        await this.fail(value.workspaceId, value.id, head.id, null, "INTENT_CLASSIFIER_QUEUE_TIMEOUT", head.text);
        this.waiting.delete(key); eligible.delete(key);
      }
    }
    for (const key of this.waiting.keys()) if (!eligible.has(key)) this.waiting.delete(key);
    if (this.running) {
      const value = values.find(value => value.id === this.running!.conversationId && value.workspaceId === this.running!.workspaceId);
      const message = value?.transport?.messages.find(message => message.id === this.running!.messageId);
      if (!value || !message || !canDispatchMessage(value, message) || message.intentClaim?.id !== this.running.claimId || message.status === "cancelled") this.running.controller.abort();
      return;
    }
    if (!values.length || this.unresolved) return;
    const offset = this.offset++ % values.length;
    for (const value of [...values.slice(offset), ...values.slice(0, offset)]) {
      const key = JSON.stringify([value.workspaceId, value.id]), head = pendingHead(value);
      if (!head || !eligible.has(key)) continue;
      const claimId = randomUUID(), controller = new AbortController(), startedAt = new Date(this.now()).toISOString();
      const snapshot = await this.api.update(value.workspaceId, value.id, current => {
        const message = current.transport!.messages.find(message => message.id === head.id)!;
        if (pendingHead(current)?.id !== head.id || message.text !== head.text) return null;
        delete message.intentFailureCode;
        message.intentStatus = "classifying"; message.intentClaim = { id: claimId, revision: current.revision, startedAt };
        (message.classificationAttempts ??= []).push({ id: claimId, state: "running", code: null, startedAt, endedAt: null });
        return structuredClone(current);
      }, "intent.started", { messageId: head.id, claimId });
      if (!snapshot) continue;
      this.waiting.delete(key);
      let outcomeKind = controller.signal.aborted ? "intent.paused" : "intent.committed";
      const promise = Promise.resolve().then(() => this.classifier.classify(snapshot, head.id, head.text, head.addressedParticipantIds, controller.signal))
        .then(proposal => this.api.update(value.workspaceId, value.id, current => {
          const message = current.transport!.messages.find(message => message.id === head.id);
          if (!message) return;
          const attempt = message.classificationAttempts!.find(attempt => attempt.id === claimId)!;
          if (message.intentClaim?.id !== claimId || message.intentStatus !== "classifying") {
            attempt.state = "failed"; attempt.code = "INTENT_CLASSIFIER_SUPERSEDED"; attempt.endedAt = new Date(this.now()).toISOString(); const settled = settleConversationControl(current); return settled && current.state === "deleted";
          }
          if (controller.signal.aborted || current.pendingControl?.kind === "pause") {
            const paused = current.pendingControl?.kind === "pause"; outcomeKind = "intent.paused";
            attempt.state = "failed"; attempt.code = paused ? "INTENT_CLASSIFIER_PAUSED" : "INTENT_CLASSIFIER_INTERRUPTED"; delete message.intentClaim;
            if (message.status !== "cancelled" && current.pendingControl?.kind !== "delete") {
              message.status = "queued"; message.intentStatus = "pending"; delete message.intentFailureCode;
            }
          } else if (current.state === "deleted" || current.pendingControl?.kind === "delete" || message.status === "cancelled") { attempt.state = "failed"; attempt.code = "INTENT_CLASSIFIER_CANCELLED"; delete message.intentClaim; }
          else { outcomeKind = "intent.committed"; attempt.state = "succeeded"; commitConversationIntent(current, { ...proposal, messageId: head.id, request: head.text }); delete message.intentClaim; }
          attempt.endedAt = new Date(this.now()).toISOString();
          const settled = settleConversationControl(current);
          return settled && current.state === "deleted";
        }, () => outcomeKind, { messageId: head.id, claimId }).then(deleted => deleted ? this.api.purgeConversation(value.workspaceId, value.id) : undefined))
        .catch(async error => {
          const code = error instanceof Error && (/^INTENT_[A-Z_]+$/.test(error.message) || ["PRIMARY_CHANGE_BUSY", "PRIMARY_REVISION_CONFLICT"].includes(error.message)) ? error.message : "INTENT_CLASSIFIER_FAILED";
          if (code === "INTENT_CLASSIFIER_EXECUTION_UNKNOWN") this.unresolved = true;
          const group = error instanceof Error && "processGroup" in error ? (error as { processGroup?: { pid?: unknown; host?: unknown } }).processGroup : undefined;
          const processGroup = group && Number.isSafeInteger(group.pid) && (group.pid as number) > 0 && typeof group.host === "string" && group.host.length <= 255 ? { pid: group.pid as number, host: group.host } : undefined;
          await this.fail(value.workspaceId, value.id, head.id, claimId, code, undefined, processGroup);
        }).catch(() => { this.unresolved = true; this.unrecordedFailure = true; }).finally(() => { this.running = undefined; });
      this.running = { workspaceId: value.workspaceId, conversationId: value.id, messageId: head.id, claimId, controller, promise };
      return;
    }
  }
  private async fail(workspaceId: string, conversationId: string, messageId: string, claimId: string | null, code: string, expectedText?: string, processGroup?: { pid: number; host: string }): Promise<void> {
    const deleted = await this.api.update(workspaceId, conversationId, value => {
      const message = value.transport!.messages.find(message => message.id === messageId);
      if (!message) return;
      const ownsClaim = claimId ? message.intentClaim?.id === claimId : pendingHead(value)?.id === messageId && message.text === expectedText;
      if (!claimId && !ownsClaim) return;
      if (!claimId) { message.status = "failed"; message.intentStatus = "failed"; message.intentFailureCode = code; return; }
      let attempt = message.classificationAttempts?.find(attempt => attempt.id === claimId);
      if (!attempt) { attempt = { id: randomUUID(), state: "running", code: null, startedAt: new Date(this.now()).toISOString(), endedAt: null }; (message.classificationAttempts ??= []).push(attempt); }
      attempt.state = code === "INTENT_CLASSIFIER_EXECUTION_UNKNOWN" ? "unknown" : "failed"; attempt.code = code; attempt.endedAt = new Date(this.now()).toISOString();
      if (attempt.state === "unknown" && processGroup) attempt.processGroup = processGroup;
      if (ownsClaim) {
        delete message.intentClaim;
        if (value.pendingControl?.kind === "pause") {
          attempt.code = "INTENT_CLASSIFIER_PAUSED"; message.status = "queued"; message.intentStatus = "pending"; delete message.intentFailureCode;
        } else if (message.status !== "cancelled") { message.status = "failed"; message.intentStatus = "failed"; }
      }
      if (attempt.state === "unknown") { value.transport!.queue.frozen = true; value.transport!.queue.reason = "user"; }
      const settled = settleConversationControl(value);
      return settled && value.state === "deleted";
    }, "intent.failed", { messageId, code });
    if (deleted) await this.api.purgeConversation(workspaceId, conversationId);
  }
  activeCount() { return Number(!!this.running) + Number(this.unresolved); }
  async idle() { await this.running?.promise; }
  async stop() { this.running?.controller.abort(); await this.idle(); if (this.unresolved) throw new Error("WAITING_RECONCILE"); }
}
