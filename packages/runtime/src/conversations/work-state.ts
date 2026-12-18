import type { Conversation, ConversationTransport, ConversationWorkOutput } from "@agentmesh/core";
import { clearSupplementGates, hasCancelledDecisionTask, pendingReviewCalls, reactivateWorkTasks, rollbackSupplementGates, taskDependencyBlocked, workTerminal } from "./work-status.js";
import { ConversationControlError } from "./lifecycle.js";
import { settleWorkControl } from "./work-controls.js";
import { queuedWorkRetryCount } from "./message-executions.js";
import { pendingSessionDecisionForMessage, pendingSessionDecisions, unresolvedSessionDecisions } from "./session-decisions.js";
import { abandonSessionDecision } from "./session-decision-cleanup.js";
type Message = ConversationTransport["messages"][number];
type Turn = NonNullable<Conversation["turns"]>[number];

/** Budget ceiling for a work message; delegated and non-closing calls keep the closing reserve. */
export function workBudgetLimit(work: NonNullable<Conversation["work"]>[number], closingMessage: boolean): number {
  const reserve = !closingMessage && (!!work.closingMessageId || Object.keys(work.taskInputs ?? {}).length > 0)
    ? work.goal.budget.reservedClosingCalls : 0;
  return Math.max(0, work.goal.budget.maxCalls - reserve);
}

/** True when no further non-closing (or closing) call fits the work's budget. */
export function workBudgetExhausted(work: NonNullable<Conversation["work"]>[number], closingMessage: boolean): boolean {
  const budget = work.goal.budget;
  return budget.chargedCalls >= workBudgetLimit(work, closingMessage) || budget.activeElapsedMs >= budget.activeDurationMs;
}

function recordWorkBudgetExhausted(value: Conversation, workItemId: string): void {
  if (!value.transport) return;
  value.transport.events.push({ sequence: value.transport.events.length + 1, kind: "work.budget_exhausted", requestId: null,
    payload: { workItemId, workState: "waiting_user", conversationState: value.state, controlState: value.pendingControl?.state ?? null },
    createdAt: new Date().toISOString(), messageSequence: value.transport.messages.length });
}

function applyWorkExhaustion(value: Conversation, work: NonNullable<Conversation["work"]>[number]): void {
  work.goal.state = 'waiting_user'; work.goal.revision++;
  for (const task of work.tasks) {
    if (['done', 'failed', 'cancelled'].includes(task.state)) continue;
    if (task.state !== 'waiting_user') { task.state = 'waiting_user'; task.revision++; }
    task.nextStep = '工作预算已用尽，需要用户处理';
  }
  // Pending choices the exhausted work can no longer service settle through the common cleanup path.
  for (const record of unresolvedSessionDecisions(value).filter(item => item.workItemId === work.goal.id)) {
    abandonSessionDecision(value, record, "cancelled", "cancel");
  }
  // Queued work messages cannot be admitted once the reserve is gone; release them so they do not
  // remain at the front of a member's queue. Pending supplements become undelivered; tasks stay resumable.
  const pendingSupplements = new Map((work.supplements ?? []).filter(item => item.state === 'pending').map(item => [item.messageId, item]));
  for (const supplement of pendingSupplements.values()) supplement.state = 'undelivered';
  clearSupplementGates(work);
  for (const message of value.transport?.messages ?? []) {
    if (message.workItemId !== work.goal.id || message.status !== 'queued') continue;
    if (message.internal || pendingSupplements.has(message.id)) message.status = 'cancelled';
  }
  const closing = work.closingMessageId ? value.transport?.messages.find(message => message.id === work.closingMessageId) : undefined;
  if (closing && ["cancelled", "failed"].includes(closing.status)) work.closingMessageId = null;
  recordWorkBudgetExhausted(value, work.goal.id);
}

export function retiredClosingMessage(work: NonNullable<Conversation["work"]>[number], messageId: string | undefined): boolean {
  return !!messageId && (work.retiredClosingMessageIds ?? []).includes(messageId);
}

export interface PendingWorkCalls { reviews: number; executions: number; futureReviews: number; supplement: number; total: number }

/** Non-closing calls still needed by work: queued/cancelled reviews, pending executions, future reviews and supplement handling. */
export function pendingWorkCalls(value: Conversation, work: NonNullable<Conversation["work"]>[number], options?: { excludeAwaitingSupplement?: boolean; excludeMessageId?: string }): PendingWorkCalls {
  const reviews = pendingReviewCalls(value, work);
  const pendingSupplement = (work.supplements ?? []).some(item => item.state === "pending");
  const queuedToolContinuations = (value.transport?.messages ?? []).filter(message => message.workItemId === work.goal.id
    && message.internal && message.runtime === "read-result" && message.status === "queued" && !message.taskId
    && message.id !== work.closingMessageId && message.id !== options?.excludeMessageId && !retiredClosingMessage(work, message.id)).length;
  const executions = work.tasks.filter(task => {
    const input = work.taskInputs?.[task.id];
    if (!input || input.failure && input.failure.taskRevision === task.revision) return false;
    if (taskDependencyBlocked(work, task, options)) return false;
    if (options?.excludeAwaitingSupplement && pendingSupplement && input.awaitingSupplement) return false;
    if (["ready", "waiting_dependency", "interrupted"].includes(task.state)) return true;
    return task.state === "waiting_user" && pendingSupplement && !input.cancelledDecision;
  }).length + queuedToolContinuations;
  const futureReviews = work.tasks.filter(task => {
    const input = work.taskInputs?.[task.id];
    if (!input || !task.reviewerId || ["done", "failed", "cancelled", "in_review", "needs_revision", "interrupted"].includes(task.state)) return false;
    if (input.failure && input.failure.taskRevision === task.revision) return false;
    if (taskDependencyBlocked(work, task, options)) return false;
    if (options?.excludeAwaitingSupplement && pendingSupplement && input.awaitingSupplement) return false;
    if (task.state === "waiting_user" && !(pendingSupplement && !input.cancelledDecision)) return false;
    return true;
  }).length;
  const pendingItems = (work.supplements ?? []).filter(item => item.state === "pending" && value.transport?.messages.some(message => message.id === item.messageId));
  const needsSupplement = pendingItems.length > 0
    && work.tasks.some(task => {
      const input = work.taskInputs?.[task.id];
      if (!input) return false;
      if (input.awaitingSupplement || pendingSupplement && task.state === "interrupted") return true;
      if (input.cancelledDecision) return false;
      return task.state === "waiting_user" && pendingSupplement;
    });
  let supplement = 0;
  if (needsSupplement) {
    const covered = new Set<string>();
    for (const turn of value.turns ?? []) {
      if (turn.workItemId !== work.goal.id || !["starting", "running", "unknown"].includes(turn.state)) continue;
      for (const id of turn.supplementIds ?? []) {
        const item = pendingItems.find(candidate => candidate.id === id);
        if (item) covered.add(item.messageId);
      }
    }
    const liveMessages = value.transport?.messages.filter(message => message.workItemId === work.goal.id
      && ["queued", "running", "unknown"].includes(message.status) && !message.taskId && !message.senderParticipantId) ?? [];
    for (const message of liveMessages) {
      const hit = pendingItems.filter(item => !covered.has(item.messageId) && (message.id === item.messageId || message.inputMessageIds?.includes(item.messageId)));
      if (!hit.length) continue;
      supplement++;
      for (const item of hit) covered.add(item.messageId);
    }
    supplement += pendingItems.filter(item => !covered.has(item.messageId)).length;
  }
  return { reviews, executions, futureReviews, supplement, total: reviews + executions + futureReviews + supplement };
}

export function settleExhaustedWorkBudget(value: Conversation, workItemId: string, messageId?: string): boolean {
  const work = value.work?.find(w => w.goal.id === workItemId);
  if (!work || !['active', 'waiting_user'].includes(work.goal.state) || work.pendingControl) return false;
  // A running call may still refund an unspawned session decision. Defer irreversible cleanup
  // until every live turn of this work has settled, so a refund can restore the budget.
  if (value.turns?.some(turn => turn.workItemId === workItemId && ['starting', 'running', 'unknown'].includes(turn.state))) return false;
  const budget = work.goal.budget;
  // All delegated steps finished but no closing identity exists yet: the remaining reserve can
  // still create and run the closing call, so a racing non-closing candidate must not exhaust it.
  const delegated = work.tasks.filter(task => work.taskInputs?.[task.id]);
  const closingPending = delegated.length > 0 && delegated.every(task => task.state === "done")
    && !work.closingMessageId && budget.chargedCalls < budget.maxCalls && budget.activeElapsedMs < budget.activeDurationMs;
  if (closingPending) return false;
  // Use the same ceiling as prepareWorkMessage for the blocked message; without a message the
  // work's own closing/delegation reserve decides, matching workBudgetLimit.
  const limit = messageId ? workBudgetLimit(work, work.closingMessageId === messageId) : workBudgetLimit(work, false);
  if (budget.chargedCalls < limit && budget.activeElapsedMs < budget.activeDurationMs) return false;
  applyWorkExhaustion(value, work);
  return true;
}

/** Charges the turn's call and elapsed time before task/action settlement reads the budget. */
export function accountWorkTurn(value: Conversation, turn: Turn, startedAt?: string | null, endedAt?: string | null): void {
  if (!turn.workItemId) return;
  const work = value.work?.find(work => work.goal.id === turn.workItemId);
  if (!work || workTerminal(work.goal.state)) return;
  if (startedAt) work.goal.budget.startedCalls = Math.min(work.goal.budget.chargedCalls, work.goal.budget.startedCalls + 1);
  if (startedAt && endedAt) work.goal.budget.activeElapsedMs += Math.max(0, Date.parse(endedAt) - Date.parse(startedAt));
}

export function prepareWorkMessage(value: Conversation, message: Message): boolean {
  if (!message.workItemId) return true;
  const work = value.work?.find(work => work.goal.id === message.workItemId);
  if (!work || workTerminal(work.goal.state)) return false;
  if (retiredClosingMessage(work, message.id)) return false;
  // The closing message already carries this pending supplement; running the source message too
  // would duplicate the user request and consume the reserved closing call.
  if (work.closingMessageId && work.closingMessageId !== message.id) {
    const closing = value.transport?.messages.find(item => item.id === work.closingMessageId);
    if (closing?.inputMessageIds?.includes(message.id)
      && work.supplements?.some(item => item.messageId === message.id && item.state === "pending")) return false;
    if (pendingSessionDecisionForMessage(value, work.closingMessageId)) return false;
  }
  if (work.goal.state === "queued") {
    if (value.work!.some(other => other !== work && other.authority.coordinatorParticipantId === work.authority.coordinatorParticipantId && (other.goal.state === "active" || !!other.pendingControl))) return false;
    work.goal.state = "active"; work.goal.revision++;
  }
  // Repair a saved supplement overtaken by the previous turn's waiting receipt; never replay its origin.
  // A step whose decision the user cancelled must keep the waiting state until explicit resume.
  if (["waiting_user", "ready_for_user"].includes(work.goal.state) && !work.pendingControl && message.intentKind === "work.update"
    && work.supplements?.some(item => item.messageId === message.id && item.state === "pending")
    && !hasCancelledDecisionTask(work)) {
    const limit = workBudgetLimit(work, work.closingMessageId === message.id);
    if (work.goal.budget.chargedCalls >= limit || work.goal.budget.activeElapsedMs >= work.goal.budget.activeDurationMs) return false;
    if (work.closingMessageId) {
      const closing = value.transport?.messages.find(item => item.id === work.closingMessageId);
      if (!closing || !["queued", "running", "unknown"].includes(closing.status)) work.closingMessageId = null;
    }
    work.goal.state = "active"; work.goal.revision++; reactivateWorkTasks(value, work, { awaitingSupplement: true });
  }
  if (work.goal.state !== "active" || work.pendingControl) return false;
  const nonClosingLimit = Math.max(0, work.goal.budget.maxCalls - work.goal.budget.reservedClosingCalls);
  const supplementSource = message.intentKind === "work.update"
    && !!work.supplements?.some(item => item.messageId === message.id && item.state === "pending");
  // A second supplement submitted while an earlier supplement decision still waits cannot add a
  // call; it waits for the closing that the accepted replacement will create.
  if (supplementSource && work.goal.budget.chargedCalls >= nonClosingLimit
    && pendingSessionDecisions(value).some(record => record.workItemId === work.goal.id)) return false;
  // Pending reviews, necessary executions and future reviews have priority for the remaining
  // non-closing calls over supplement sources and ordinary coordinator continuations; the closing
  // carrying supplements uses the reserve. Steps waiting for this supplement cannot run until its
  // source call consumes it, so they do not make the source yield.
  if (work.closingMessageId !== message.id && !message.reviewTask) {
    if (supplementSource || !message.taskId && message.internal) {
      const pending = pendingWorkCalls(value, work, { excludeAwaitingSupplement: true, excludeMessageId: message.id });
      const futureCalls = pending.reviews + pending.executions + pending.futureReviews;
      if (futureCalls > 0 && nonClosingLimit - work.goal.budget.chargedCalls <= futureCalls) return false;
    }
  }
  if (value.turns?.some(turn => turn.workItemId === work.goal.id && ["starting", "running", "unknown"].includes(turn.state) && (!message.taskId || !turn.taskId || message.taskId === turn.taskId))) return false;
  // Only the closing call may spend the reserve kept for the final coordination. Delegated work
  // keeps that reserve before the closing message exists so an accepted step retry cannot consume it.
  const closing = work.closingMessageId === message.id;
  const limit = workBudgetLimit(work, closing);
  if (work.goal.budget.activeElapsedMs >= work.goal.budget.activeDurationMs) throw new ConversationControlError(409, "WORK_BUDGET_EXHAUSTED");
  let queued = queuedWorkRetryCount(value, work, closing ? [message.id, ...(message.inputMessageIds ?? [])] : message.id);
  // A pending review has priority for the last non-closing call; the supplement source waits for the
  // closing reserve instead of blocking the review through the queued retry count.
  if (!closing && message.taskId && message.reviewTask) {
    const supplementRetries = (work.supplements ?? []).filter(item => item.state === "pending").map(item => item.messageId)
      .filter(id => value.transport?.messages.some(item => item.id === id && item.status === "queued" && (item.attempts?.length ?? 0) > 0));
    if (supplementRetries.length) queued = queuedWorkRetryCount(value, work, [message.id, ...supplementRetries]);
  }
  if (work.goal.budget.chargedCalls + queued >= limit) {
    if (queued > 0) return false;
    throw new ConversationControlError(409, "WORK_BUDGET_EXHAUSTED");
  }
  if (closing && queued > 0) return false;
  // Existing work always uses its current authority, regardless of the current primary.
  const task = message.taskId ? work.tasks.find(task => task.id === message.taskId) : undefined;
  if (message.taskId && (!task || message.reviewTask && task.state !== "in_review" || !message.reviewTask && !["ready", "waiting_dependency"].includes(task.state))) return false;
  if (task) {
    const children = work.tasks.filter(child => work.taskInputs?.[child.id]?.parentTaskId === task.id);
    if ([...task.dependsOn, ...children.map(child => child.id)].some(id => work.tasks.find(item => item.id === id)?.state !== "done")) return false;
    const taskInput = work.taskInputs?.[task.id];
    if (taskInput?.awaitingSupplement && (work.supplements ?? []).some(item => item.state === "pending"
      && value.transport?.messages.some(candidate => candidate.id === item.messageId))) return false;
  }
  message.effectiveParticipantIds = [task ? (message.reviewTask ? task.reviewerId! : task.ownerId!) : work.authority.coordinatorParticipantId]; message.effectiveAuthorityRevision = work.authority.authorityRevision;
  return true;
}

export function settleWorkTurn(value: Conversation, turn: Turn, state: Turn["state"], outputMessageId: string | null, output?: ConversationWorkOutput, hasToolResults = false, billed = false): void {
  if (!turn.workItemId) return;
  const work = value.work?.find(work => work.goal.id === turn.workItemId);
  if (!work || workTerminal(work.goal.state)) return;
  if (state === "cancelled" && !billed && work.goal.budget.chargedCalls > 0) work.goal.budget.chargedCalls--;
  turn.state = state;
  const supplements = work.supplements ?? [];
  if (state === "unknown") return;
  if (retiredClosingMessage(work, turn.messageId)) {
    if (work.pendingControl) settleWorkControl(value, work.goal.id);
    return;
  }
  if (work.pendingControl) {
    // A successful coordinator turn still consumes frozen supplements, propagates its answer to
    // waiting steps and settles a valid closing even when a pause/fail control settles now.
    if (work.pendingControl.kind === "pause" && state === "succeeded" && outputMessageId && !turn.taskId) {
      let consumedSupplement = false;
      const propagatedInputs: string[] = [];
      for (const item of supplements) if (item.state === "pending" && turn.supplementIds?.includes(item.id)) {
        item.state = "consumed"; item.consumedTurnId = turn.id; consumedSupplement = true;
        propagatedInputs.push(item.messageId);
        if (turn.messageId !== item.messageId) {
          const source = value.transport?.messages.find(message => message.id === item.messageId);
          if (source && ["queued", "running"].includes(source.status)) source.status = "succeeded";
        }
      }
      const waitReceipt = !hasToolResults && (output?.disposition === "wait" || output?.disposition === "continue" && !output.actions.length);
      if (consumedSupplement && !waitReceipt) clearSupplementGates(work);
      if (consumedSupplement) for (const task of work.tasks) {
        const input = work.taskInputs?.[task.id];
        if (!input || ["done", "failed", "cancelled"].includes(task.state)) continue;
        input.inputMessageIds = [...new Set([...input.inputMessageIds, outputMessageId, ...propagatedInputs]
          .filter(id => value.transport?.messages.some(message => message.id === id)))];
      }
      const closingTurn = work.closingMessageId === turn.messageId;
      if (work.closingMessageId) {
        if (closingTurn && !hasToolResults && supplements.some(item => item.state === "pending")) work.closingMessageId = null;
        else if (consumedSupplement && work.closingMessageId !== turn.messageId) work.closingMessageId = null;
      }
      work.resultMessageId = outputMessageId; work.resultRevision = (work.resultRevision ?? 0) + 1;
      if (!hasToolResults) {
        if (waitReceipt) {
          if (closingTurn) work.closingMessageId = null;
          const pending = supplements.some(item => item.state === "pending");
          if (consumedSupplement) {
            rollbackSupplementGates(value, work, true);
            clearSupplementGates(work);
          }
          work.goal.state = pending ? "active" : "waiting_user"; work.goal.revision++;
          const suspendTarget = pending ? "active" : "waiting_user";
          if (work.workSuspendedState !== undefined) work.workSuspendedState = suspendTarget;
          else if (work.conversationSuspendedState !== undefined) work.conversationSuspendedState = suspendTarget;
          else work.workSuspendedState = suspendTarget;
          for (const task of work.tasks) if (!work.taskInputs?.[task.id] && !["done", "failed", "cancelled"].includes(task.state)) {
            task.state = pending ? "ready" : "waiting_user"; task.nextStep = output.text;
          }
        } else if (!supplements.some(item => item.state === "pending") && closingTurn) {
          for (const task of work.tasks) {
            if (work.taskInputs?.[task.id] || task.reviewerId || task.ownerId !== work.authority.coordinatorParticipantId) continue;
            task.state = "done"; task.revision++; task.nextStep = null;
            task.acceptance = { acceptedBy: "runtime", criteria: task.criteria, evidence: [{ kind: "message", id: outputMessageId }], sequence: value.transport!.events.length + 1 };
          }
          const allRequiredDone = !work.tasks.some(task => task.required && task.state !== "done");
          const closingMatches = !Object.keys(work.taskInputs ?? {}).length || work.closingMessageId === turn.messageId;
          if (allRequiredDone && closingMatches) {
            if (work.requiresAcceptance || work.goal.deliveries.some(delivery => delivery.reviewRequired)) work.goal.state = "ready_for_user";
            else {
              for (const delivery of work.goal.deliveries) { delivery.state = "accepted"; delivery.acceptedVersionId = outputMessageId; }
              work.goal.state = "completed"; work.goal.revision++;
              work.goal.completion = { acceptedBy: "runtime", criteriaVersion: work.goal.criteriaVersion, deliveryVersionIds: [outputMessageId], reviewIds: [], taskIds: work.tasks.map(task => task.id), decisionIds: [], sequence: value.transport!.events.length + 1 };
            }
            if (work.goal.state === "completed") {
              delete work.pendingControl; delete work.workSuspendedState; delete work.conversationSuspendedState;
              return;
            }
            work.workSuspendedState = "ready_for_user";
          }
        }
      }
    }
    settleWorkControl(value, work.goal.id);
    return;
  }
  if (state === "failed" || state === "cancelled") {
    // A member step's failure stays on that step; the task settlement records it and the scheduler
    // gives the coordinator one chance to rework or take it over. Only the coordinator's own turn
    // failing ends the whole work. A cancelled step still settles the work control that stopped it.
    if (turn.taskId && state === "failed") return;
    work.pendingControl = { kind: state === "failed" ? "fail" : "pause", requestedAt: new Date().toISOString() };
    settleWorkControl(value, work.goal.id);
    return;
  }
  if (state !== "succeeded" || !outputMessageId) return;
  if (turn.taskId) return;
  // A successful commit receipts the exact inputs frozen for this turn, never later inputs.
  let consumedSupplement = false;
  const propagatedInputs: string[] = [];
  for (const item of supplements) if (item.state === "pending" && turn.supplementIds?.includes(item.id)) {
    item.state = "consumed"; item.consumedTurnId = turn.id; consumedSupplement = true;
    propagatedInputs.push(item.messageId);
    if (turn.messageId !== item.messageId) {
      const source = value.transport?.messages.find(message => message.id === item.messageId);
      if (source && ["queued", "running"].includes(source.status)) source.status = "succeeded";
    }
  }
  const waitReceipt = !hasToolResults && (output?.disposition === "wait" || output?.disposition === "continue" && !output.actions.length);
  if (consumedSupplement && !waitReceipt) clearSupplementGates(work);
  if (consumedSupplement && outputMessageId) for (const task of work.tasks) {
    const input = work.taskInputs?.[task.id];
    if (!input || ["done", "failed", "cancelled"].includes(task.state)) continue;
    input.inputMessageIds = [...new Set([...input.inputMessageIds, outputMessageId, ...propagatedInputs]
      .filter(id => value.transport?.messages.some(message => message.id === id)))];
  }
  // A closing turn that did not carry a supplement submitted later is stale, and a supplement
  // consumed after the closing message was replaced must trigger a fresh closing summary.
  const closingTurn = work.closingMessageId === turn.messageId;
  if (work.closingMessageId) {
    if (work.closingMessageId === turn.messageId && !hasToolResults && supplements.some(item => item.state === "pending")) work.closingMessageId = null;
    else if (consumedSupplement && work.closingMessageId !== turn.messageId) work.closingMessageId = null;
  }
  work.resultMessageId = outputMessageId; work.resultRevision = (work.resultRevision ?? 0) + 1;
  if (hasToolResults) return;
  if (waitReceipt) {
    // Waiting for the user ends this closing attempt; a user reply/supplement starts a fresh
    // closing call that can use the reserve.
    if (closingTurn) work.closingMessageId = null;
    const pending = supplements.some(item => item.state === "pending");
    if (consumedSupplement && !pending) {
      rollbackSupplementGates(value, work, true);
      clearSupplementGates(work);
    }
    work.goal.state = pending ? "active" : "waiting_user"; work.goal.revision++;
    for (const task of work.tasks) if (!work.taskInputs?.[task.id] && !["done", "failed", "cancelled"].includes(task.state)) {
      task.state = pending ? "ready" : "waiting_user"; task.nextStep = output.text;
    }
    return;
  }
  if (supplements.some(item => item.state === "pending")) {
    if (work.goal.budget.chargedCalls >= work.goal.budget.maxCalls || work.goal.budget.activeElapsedMs >= work.goal.budget.activeDurationMs)
      settleExhaustedWorkBudget(value, work.goal.id);
    return;
  }
  if (work.goal.state === "paused" || work.goal.state === "waiting_user") return;
  // P4 text delivery can finish from a committed result. File/check deliveries keep their own P5 gates.
  for (const task of work.tasks) {
    if (work.taskInputs?.[task.id] || task.reviewerId || task.ownerId !== work.authority.coordinatorParticipantId) continue;
    task.state = "done"; task.revision++; task.nextStep = null;
    task.acceptance = { acceptedBy: "runtime", criteria: task.criteria, evidence: [{ kind: "message", id: outputMessageId }], sequence: value.transport!.events.length + 1 };
  }
  if (work.tasks.some(task => task.required && task.state !== "done")) return;
  if (Object.keys(work.taskInputs ?? {}).length && work.closingMessageId !== turn.messageId) return;
  if (work.requiresAcceptance || work.goal.deliveries.some(delivery => delivery.reviewRequired)) { work.goal.state = "ready_for_user"; return; }
  for (const delivery of work.goal.deliveries) { delivery.state = "accepted"; delivery.acceptedVersionId = outputMessageId; }
  work.goal.state = "completed"; work.goal.revision++;
  work.goal.completion = { acceptedBy: "runtime", criteriaVersion: work.goal.criteriaVersion, deliveryVersionIds: [outputMessageId], reviewIds: [], taskIds: work.tasks.map(task => task.id), decisionIds: [], sequence: value.transport!.events.length + 1 };
}
