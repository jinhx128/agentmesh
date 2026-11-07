import type { Conversation } from "@agentmesh/core";
import type { createConversationApi } from "./api.js";
import type { conversationContext } from "./context.js";
import { conversationContext as buildContext } from "./context.js";
import { freezeConversationTurn, assertParticipantIdle, settleConversationControl } from "./lifecycle.js";
import { randomUUID } from "node:crypto";
import type { ConversationIntentProposal } from "@agentmesh/core";

export type ConversationTurn = NonNullable<Conversation["turns"]>[number];
export interface ConversationTurnResult { state: "succeeded" | "failed" | "cancelled" | "unknown"; code: string | null; text: string; unspawned: boolean; startedAt: string | null; endedAt: string | null }
export interface ConversationTurnRunner { run(input: { conversation: Conversation; turn: ConversationTurn; context: ReturnType<typeof conversationContext>; signal: AbortSignal }): Promise<ConversationTurnResult> }
export interface ConversationIntentClassifierLike { classify(value: Conversation, messageId: string, text: string, participantIds?: string[]): Promise<ConversationIntentProposal> }
export class ConversationExecutor {
  private readonly active = new Map<string, { participant: string; controller: AbortController; promise: Promise<void> }>();
  private readonly unresolved = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private ticking?: Promise<void>;
  private starting?: Promise<void>;
  private closed = false;
  private offset = 0;
  constructor(readonly api: ReturnType<typeof createConversationApi>, readonly runner: ConversationTurnRunner, readonly classifier?: ConversationIntentClassifierLike) {}
  start(): Promise<void> {
    if (this.starting) return this.starting;
    if (this.timer) return Promise.resolve();
    const operation = this.api.snapshot().then(values => {
      for (const value of values) if (value.turns?.some(turn => turn.state === "unknown") || value.transport?.messages.some(message => message.status === "unknown")) this.unresolved.add(`${value.workspaceId}:${value.id}`);
      if (!this.closed) this.timer = setInterval(() => { void this.tick().catch(() => {}); }, 200);
    }).finally(() => { this.starting = undefined; });
    this.starting = operation; return operation;
  }
  resume() { this.closed = false; clearInterval(this.timer); this.timer = undefined; void this.start().catch(() => {}); }
  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    const current = this.dispatch().finally(() => { this.ticking = undefined; }); this.ticking = current; return current;
  }
  private async dispatch(): Promise<void> {
    if (this.closed) return;
    const all = await this.api.snapshot(); if (!all.length) return;
    if (this.classifier) for (const value of all) {
      if (value.transport?.messages.some(message => message.intentStatus === "needs_user_choice")) continue;
      for (const message of value.transport?.messages ?? []) if (message.intentStatus === "pending") {
      try {
        const proposal = await this.classifier.classify(value, message.id, message.text, message.addressedParticipantIds);
        await this.api.update(value.workspaceId, value.id, current => {
          const target = current.transport?.messages.find(item => item.id === message.id); if (!target || target.intentStatus !== "pending") return;
          target.intentStatus = proposal.kind === "clarify" ? "needs_user_choice" : "classified"; target.intentKind = proposal.kind; target.intentProposal = proposal; target.addressedParticipantIds = proposal.participantIds; target.status = proposal.kind === "clarify" ? "needs_user_choice" : "queued";
          if (proposal.kind === "work.create") { const workId = `g-${randomUUID()}`; target.workItemId = workId; (current.work ??= []).push({ goal: { id: workId, revision: 0, title: proposal.title, request: proposal.request, state: "queued", generation: 1, criteriaVersion: 1, criteria: ["完成用户交办并在会话中公开结果"], deliveries: [{ id: `d-${randomUUID()}`, kind: "custom", title: "会话成果", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null }], budget: { maxCalls: 4, reservedClosingCalls: 1, activeDurationMs: 120000, maxConcurrency: 2, chargedCalls: 0, startedCalls: 0, activeElapsedMs: 0 }, completion: null }, authority: { id: workId, conversationId: current.id, originMessageId: target.id, presentation: "lightweight", ownerParticipantId: proposal.participantIds[0], coordinatorParticipantId: proposal.participantIds[0], authorityRevision: 0, budgetRevision: 0 }, tasks: proposal.proposedSteps.map((title, index) => ({ id: `t-${randomUUID()}`, goalId: workId, revision: 0, title, ownerId: proposal.participantIds[0], reviewerId: null, reviewBaselineRevision: 0, stale: false, criteria: ["在会话内输出步骤结果"], required: true, waiver: null, acceptance: null, state: index === 0 ? "ready" : "todo", suspended: false, dependsOn: [], waitingOn: [], priority: index, nextStep: title })) }); }
        }, "intent.classified", { messageId: message.id, kind: proposal.kind });
        if (proposal.kind === "clarify") break;
      } catch (error) {
        const code = error instanceof Error && /^INTENT_CLASSIFIER_[A-Z_]+/.test(error.message) ? error.message.split(":", 1)[0] : "INTENT_CLASSIFIER_FAILED";
        await this.api.update(value.workspaceId, value.id, current => { const target = current.transport?.messages.find(item => item.id === message.id); if (target) { target.intentStatus = "failed"; target.intentKind = "clarify"; target.status = "failed"; (target.attempts ??= []).push({ id: randomUUID(), epoch: current.participants.find(p => p.id === target.addressedParticipantIds[0])?.sessionEpoch ?? 1, state: "failed", code, unspawned: true, startedAt: null, endedAt: new Date().toISOString() }); } }, "intent.failed", { messageId: message.id, code });
      }
      }
    }
    for (const value of all) if (value.pendingControl) for (const active of this.active.values()) if (active.participant.startsWith(`${value.workspaceId}:${value.id}:`)) active.controller.abort();
    if (this.active.size >= 2) return;
    const offset = this.offset++ % all.length, conversations = [...all.slice(offset), ...all.slice(0, offset)];
    for (const conversation of conversations) {
      if (this.closed || this.active.size >= 2) break;
      if (conversation.state !== "active" || !conversation.transport || conversation.transport.queue.frozen) continue;
      let candidate: { messageId: string; participantId: string } | undefined;
      for (const message of conversation.transport.messages) {
        if (message.senderParticipantId || ["pending", "needs_user_choice", "failed"].includes(message.intentStatus ?? "") || !["queued", "running"].includes(message.status)) continue;
        for (const participantId of message.effectiveParticipantIds ?? message.addressedParticipantIds) {
          const key = `${conversation.workspaceId}:${conversation.id}:${participantId}`;
          if (!conversation.participants.some(participant => participant.id === participantId && participant.enabled)) continue;
          if (message.deliveries?.some(delivery => delivery.participantId === participantId) || [...this.active.values()].some(active => active.participant === key)) continue;
          try { assertParticipantIdle(conversation, participantId); candidate = { messageId: message.id, participantId }; break; } catch { /* preserve the busy/unknown member's queue */ }
        }
        if (candidate) break;
      }
      if (!candidate) continue;
      const { messageId, participantId } = candidate;
      let prepared: { conversation: Conversation; turn: ConversationTurn; context: ReturnType<typeof buildContext>; blocked: boolean };
      try {
        prepared = await this.api.update(conversation.workspaceId, conversation.id, value => {
          const turn = freezeConversationTurn(value, messageId, participantId), source = value.transport!.messages.find(message => message.id === messageId)!;
          const context = buildContext(value, participantId, 128 * 1024, messageId);
          context.messages = context.messages.filter(message => message.sequence <= source.sequence);
          context.inputMessageIds = context.messages.map(message => message.id);
          const inherited = (value.turns ?? []).filter(previous => previous.id !== turn.id && previous.participantId === participantId && previous.epoch === turn.epoch).flatMap(previous => previous.inputMessageIds ?? []);
          const inputs = [...new Set([...inherited, ...context.inputMessageIds])];
          const blocked = inputs.length > 1000;
          value.turns!.find(current => current.id === turn.id)!.inputMessageIds = blocked ? context.inputMessageIds : inputs;
          return { conversation: structuredClone(value), turn: structuredClone(value.turns!.find(current => current.id === turn.id)!), context, blocked };
        }, "turn.prepared", { messageId, participantId });
      } catch (error) {
        await this.api.update(conversation.workspaceId, conversation.id, value => {
          const source = value.transport?.messages.find(message => message.id === messageId);
          if (!source || source.senderParticipantId || ["succeeded", "cancelled"].includes(source.status)) return;
          const code = error instanceof Error && "code" in error && typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "preflight";
          source.status = "failed";
          (source.attempts ??= []).push({ id: randomUUID(), epoch: value.participants.find(participant => participant.id === participantId)?.sessionEpoch ?? 1, state: "failed", code, unspawned: true, startedAt: null, endedAt: new Date().toISOString() });
        }, "turn.preflight_failed", { messageId, participantId });
        continue;
      }
      const controller = new AbortController(), key = prepared.turn.id;
      const promise = (prepared.blocked ? Promise.resolve<ConversationTurnResult>({ state: "failed", code: "CONTEXT_LIMIT_REQUIRES_NEW_EPOCH", text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString() })
        : Promise.resolve().then(() => this.runner.run({ ...prepared, signal: controller.signal }))).catch(() => ({ state: "unknown" as const, code: "INVOCATION_UNKNOWN", text: "", unspawned: false, startedAt: null, endedAt: null }))
        .then(result => this.finish(conversation.workspaceId, conversation.id, prepared.turn.id, result))
        .catch(() => { this.unresolved.add(`${conversation.workspaceId}:${conversation.id}`); })
        .finally(() => { this.active.delete(key); });
      this.active.set(key, { participant: `${conversation.workspaceId}:${conversation.id}:${participantId}`, controller, promise });
    }
  }
  private async finish(workspaceId: string, conversationId: string, turnId: string, result: ConversationTurnResult): Promise<void> {
    await this.api.update(workspaceId, conversationId, value => {
      const turn = value.turns?.find(turn => turn.id === turnId);
      if (!turn || !["starting", "running"].includes(turn.state)) throw new Error("TURN_OWNERSHIP_CONFLICT");
      const message = value.transport!.messages.find(message => message.id === turn.messageId)!, delivery = message.deliveries!.find(delivery => delivery.turnId === turnId)!, attempt = message.attempts!.find(attempt => attempt.id === turnId)!;
      const state = result.state === "succeeded" && !result.text.trim() ? "failed" : result.state;
      turn.state = state; delivery.state = state;
      Object.assign(attempt, { state, code: state === "failed" && result.state === "succeeded" ? "EMPTY_PROVIDER_OUTPUT" : result.code, unspawned: result.unspawned, startedAt: result.startedAt, endedAt: result.endedAt });
      if (state === "succeeded") {
        const id = randomUUID(); delivery.outputMessageId = id;
        value.transport!.messages.push({ id, sequence: value.transport!.messages.length + 1, text: result.text.length > 65536 ? `${result.text.slice(0, 65480)}\n[输出已截断，请查看调用证据]` : result.text,
          addressedParticipantIds: [turn.participantId], senderParticipantId: turn.participantId, primaryRevision: message.primaryRevision, status: "succeeded", createdAt: new Date().toISOString(), inputMessageIds: turn.inputMessageIds });
      }
      const recipients = message.effectiveParticipantIds ?? message.addressedParticipantIds;
      if (message.deliveries!.some(item => item.state === "unknown")) { message.status = "unknown"; value.transport!.queue.frozen = true; value.transport!.queue.reason = "user"; }
      else if (recipients.every(id => message.deliveries!.some(item => item.participantId === id && !["starting", "running"].includes(item.state)))) {
        message.status = message.deliveries!.every(item => item.state === "succeeded") ? "succeeded" : message.deliveries!.some(item => item.state === "failed") ? "failed" : "cancelled";
      } else message.status = message.deliveries!.some(item => ["starting", "running"].includes(item.state)) ? "running" : "queued";
      settleConversationControl(value);
    }, "turn.settled", { turnId, state: result.state });
    if (result.state === "unknown") this.unresolved.add(`${workspaceId}:${conversationId}`);
  }
  activeCount() { return this.active.size + this.unresolved.size + (this.starting ? 1 : 0); }
  async inspectImpact() {
    const values = await this.api.snapshot(), workspaces = this.api.store.listClientWorkspaces();
    const items = workspaces.map(workspace => {
      const turns = values.filter(value => value.workspaceId === workspace.id).flatMap(value => value.turns ?? []);
      return { path: workspace.path, activeCalls: turns.filter(turn => ["starting", "running"].includes(turn.state)).length, unknownCalls: turns.filter(turn => turn.state === "unknown").length };
    }).filter(item => item.activeCalls || item.unknownCalls);
    const uncommitted = [...this.unresolved].filter(key => !values.some(value => `${value.workspaceId}:${value.id}` === key && value.turns?.some(turn => turn.state === "unknown"))).length;
    return { workspaces: items, activeCalls: items.reduce((total, item) => total + item.activeCalls, 0), unknownCalls: items.reduce((total, item) => total + item.unknownCalls, 0) + uncommitted };
  }
  async idle(): Promise<void> { await Promise.allSettled([...this.active.values()].map(active => active.promise)); }
  async stop(): Promise<void> {
    const wasRunning = !!this.timer;
    this.closed = true; clearInterval(this.timer); this.timer = undefined; await this.starting; await this.ticking;
    for (const active of this.active.values()) active.controller.abort();
    await this.idle();
    if (this.unresolved.size || (await this.api.snapshot()).some(value => value.turns?.some(turn => turn.state === "unknown"))) { this.closed = false; if (wasRunning) void this.start().catch(() => {}); throw new Error("WAITING_RECONCILE"); }
  }
}
