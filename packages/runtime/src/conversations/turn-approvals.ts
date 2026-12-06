import { randomUUID } from "node:crypto";
import type { Conversation, ConversationApproval, ConversationQuestion } from "@agentmesh/core";
import type { createConversationApi } from "./api.js";
import { APPROVAL_EXPIRE_MS, QUESTION_EXPIRE_MS, awaitApproval, awaitQuestion, deliverApproval, deliverQuestion } from "./approvals.js";
import type { ConversationTurn } from "./executor.js";
import { approvalRequest, questionRequest, workerEvent, type ApprovalRequest, type QuestionRequest } from "./native/protocol.js";

interface WorkerHandle { send(data: string): boolean; holdTimeout(): () => void; endInput(): void }

/** Keeps every pending item and the most recent finished ones, so a long conversation stays bounded. */
function keep<T extends { state: string }>(items: T[], limit = 200): T[] {
  const pending = items.filter(item => item.state === "pending"), done = items.filter(item => item.state !== "pending");
  return [...done.slice(-Math.max(0, limit - pending.length)), ...pending];
}

/**
 * One member call's confirmations and questions. Each becomes a pending item in the conversation;
 * the call's timeout is held while any of them waits, and the person's answer (or a refusal on
 * expiry, cancellation or the call ending) is sent back to the worker.
 */
export class TurnApprovals {
  private handle: WorkerHandle | undefined;
  private readonly queued: string[] = [];
  /** Worker request id → approval or question id, for items still waiting. */
  private readonly open = new Map<string, string>();
  private readonly openQuestions = new Map<string, string>();
  private readonly running = new Set<Promise<void>>();
  /** Time with at least one item waiting: overlapping waits are counted once. */
  private paused = 0;
  private waitingSince: number | undefined;
  private waiting = 0;
  private readonly key: string;
  constructor(private readonly api: ReturnType<typeof createConversationApi>, private readonly conversation: Conversation, private readonly turn: ConversationTurn,
    /** "Allow for this request" decisions, by request and member; kept by the runner across calls. */
    private readonly allowances: Map<string, Set<string>>, private readonly signal: AbortSignal,
    /** This call's hold on its workspace, marked while it waits for the person. */
    private readonly writer?: { waitingForPerson?: boolean }) {
    this.key = `${turn.executionId ?? turn.id}:${turn.participantId}`;
  }

  /** One line of the worker's stdout. Lines before the process handle exists are kept until it does. */
  receive(line: string) {
    if (!this.handle) { if (this.queued.length < 1000) this.queued.push(line); return; }
    const event = workerEvent(line);
    if (event?.event === "agentmesh.approval") {
      const request = approvalRequest(event);
      if (!request) { this.answer(String((event as { id?: unknown }).id ?? ""), false); return; }
      this.track(this.ask(request));
    } else if (event?.event === "agentmesh.question") {
      const request = questionRequest(event);
      if (!request) { this.reply(String((event as { id?: unknown }).id ?? ""), "skip"); return; }
      this.track(this.question(request));
    } else if (event?.event === "agentmesh.outcome") {
      // The member is done; nothing more will be asked or answered.
      this.handle.endInput();
    } else if (event?.event === "agentmesh.approval.closed") {
      const id = this.open.get(event.id);
      if (id) deliverApproval(id, { allow: false, scope: "once", reason: "cancelled" });
    } else if (event?.event === "agentmesh.question.closed") {
      const id = this.openQuestions.get(event.id);
      if (id) deliverQuestion(id, { action: "cancel", answers: {} });
    }
  }

  attach(handle: WorkerHandle) {
    this.handle = handle;
    for (const line of this.queued.splice(0)) this.receive(line);
  }

  /** The call ended: refuses what is still waiting and returns the time spent waiting for the person. */
  async finish(): Promise<number> {
    for (const id of this.open.values()) deliverApproval(id, { allow: false, scope: "once", reason: "cancelled" });
    for (const id of this.openQuestions.values()) deliverQuestion(id, { action: "cancel", answers: {} });
    await Promise.allSettled([...this.running]);
    return this.paused;
  }

  private track(task: Promise<void>) {
    const tracked = task.finally(() => this.running.delete(tracked));
    this.running.add(tracked);
  }

  /** Starts a wait for the person; returns its end. */
  private startWait() {
    const release = this.handle!.holdTimeout();
    if (this.waiting++ === 0) this.waitingSince = Date.now();
    if (this.writer) this.writer.waitingForPerson = true;
    let ended = false;
    return () => {
      if (ended) return; ended = true;
      if (--this.waiting === 0) { this.paused += Date.now() - (this.waitingSince ?? Date.now()); this.waitingSince = undefined; if (this.writer) this.writer.waitingForPerson = false; }
      release();
    };
  }

  private answer(requestId: string, allow: boolean, message?: string) {
    this.handle?.send(JSON.stringify({ type: "approval", id: requestId, allow, ...(message ? { message } : {}) }) + "\n");
  }

  private reply(requestId: string, action: "submit" | "skip" | "expire", answers: Record<string, string[]> = {}) {
    this.handle?.send(JSON.stringify({ type: "question", id: requestId, action, ...(action === "submit" ? { answers } : {}) }) + "\n");
  }

  private base() {
    return { turnId: this.turn.id, participantId: this.turn.participantId, messageId: this.turn.messageId, ...(this.turn.executionId ? { executionId: this.turn.executionId } : {}) };
  }

  private async ask(request: ApprovalRequest) {
    const id = randomUUID(), createdAt = new Date().toISOString();
    const base = { id, ...this.base(), kind: request.kind, title: request.title, ...(request.detail ? { detail: request.detail } : {}), createdAt };
    if (this.allowances.get(this.key)?.has(request.kind)) {
      this.answer(request.id, true);
      await this.record({ ...base, state: "allowed", scope: "request", decidedAt: createdAt }).catch(() => undefined);
      return;
    }
    const end = this.startWait();
    this.open.set(request.id, id);
    // Wait first, so an answer given right after the card appears is never missed.
    const decision = awaitApproval(id, APPROVAL_EXPIRE_MS, this.signal);
    try {
      await this.record({ ...base, state: "pending" });
      const result = await decision;
      if (result.allow && result.scope === "request") {
        if (this.allowances.size > 500) this.allowances.clear();
        const kinds = this.allowances.get(this.key) ?? new Set<string>(); kinds.add(request.kind); this.allowances.set(this.key, kinds);
      }
      this.answer(request.id, result.allow, result.message);
      if (result.reason !== "answered") await this.settle(id, result.reason === "expired" ? "expired" : "cancelled");
    } catch {
      deliverApproval(id, { allow: false, scope: "once", reason: "cancelled" });
      this.answer(request.id, false);
      await this.settle(id, "cancelled").catch(() => undefined);
    } finally {
      this.open.delete(request.id);
      end();
    }
  }

  private async question(request: QuestionRequest) {
    const id = randomUUID();
    const end = this.startWait();
    this.openQuestions.set(request.id, id);
    const answer = awaitQuestion(id, QUESTION_EXPIRE_MS, this.signal);
    try {
      await this.api.update(this.conversation.workspaceId, this.conversation.id, value => {
        const item: ConversationQuestion = { id, ...this.base(), questions: request.questions, state: "pending", createdAt: new Date().toISOString() };
        value.questions = keep([...(value.questions ?? []), item]);
      }, "question.request", { turnId: this.turn.id, questionId: id });
      const result = await answer;
      // The answer itself was saved by the API; only an ending without one is recorded here.
      if (result.action === "submit" || result.action === "skip") this.reply(request.id, result.action, result.answers);
      else { this.reply(request.id, "expire"); await this.settleQuestion(id, result.action === "expire" ? "expired" : "cancelled"); }
    } catch {
      deliverQuestion(id, { action: "cancel", answers: {} });
      this.reply(request.id, "expire");
      await this.settleQuestion(id, "cancelled").catch(() => undefined);
    } finally {
      this.openQuestions.delete(request.id);
      end();
    }
  }

  private record(approval: ConversationApproval) {
    return this.api.update(this.conversation.workspaceId, this.conversation.id, value => {
      value.approvals = keep([...(value.approvals ?? []), approval]);
    }, "approval.request", { turnId: this.turn.id, approvalId: approval.id });
  }

  private settle(id: string, state: "expired" | "cancelled") {
    return this.api.update(this.conversation.workspaceId, this.conversation.id, value => {
      const approval = value.approvals?.find(item => item.id === id);
      if (approval?.state === "pending") { approval.state = state; approval.decidedAt = new Date().toISOString(); }
    }, "approval.settle", { turnId: this.turn.id, approvalId: id });
  }

  private settleQuestion(id: string, state: "expired" | "cancelled") {
    return this.api.update(this.conversation.workspaceId, this.conversation.id, value => {
      const question = value.questions?.find(item => item.id === id);
      if (question?.state === "pending") { question.state = state; question.decidedAt = new Date().toISOString(); }
    }, "question.settle", { turnId: this.turn.id, questionId: id });
  }
}
