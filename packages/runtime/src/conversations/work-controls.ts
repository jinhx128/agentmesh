import type { Conversation, ConversationCommand } from "@agentmesh/core";
import { randomUUID } from "node:crypto";
import { ConversationControlError } from "./lifecycle.js";
import { clearSupplementGates, reactivateWorkTasks, workTerminal } from "./work-status.js";
import { cancelSessionDecisionDelivery, pendingSessionDecisions, resolveSessionDecision, unresolvedSessionDecisions } from "./session-decisions.js";

export function acceptWorkResult(value: Conversation, command: Extract<ConversationCommand, { kind: "work.accept" }>): void {
  const work = value.work?.find(work => work.goal.id === command.workItemId);
  if (!work) throw new ConversationControlError(404, "WORK_NOT_FOUND");
  if (work.goal.state !== "ready_for_user" || work.goal.revision !== command.expectedWorkRevision || work.resultRevision !== command.expectedResultRevision || work.supplements?.some(item => item.state === "pending") || !work.resultMessageId || work.tasks.some(task => task.required && task.state !== "done")) throw new ConversationControlError(409, "WORK_ACCEPT_STALE");
  for (const delivery of work.goal.deliveries) { delivery.state = "accepted"; delivery.acceptedVersionId = work.resultMessageId; }
  work.goal.state = "completed"; work.goal.revision++;
  work.goal.completion = { acceptedBy: "user", criteriaVersion: work.goal.criteriaVersion, deliveryVersionIds: [work.resultMessageId], reviewIds: [], taskIds: work.tasks.map(task => task.id), decisionIds: [], sequence: value.transport!.events.length + 1 };
}

export function closingInputMessageIds(value: Conversation, work: NonNullable<Conversation["work"]>[number]): string[] {
  const existing = (id: string) => !!value.transport?.messages.some(message => message.id === id);
  const retiredOutputs = new Set((work.retiredClosingMessageIds ?? []).flatMap(id =>
    (value.transport?.messages.find(message => message.id === id)?.deliveries ?? []).flatMap(delivery => delivery.outputMessageId ? [delivery.outputMessageId] : [])));
  return [...new Set([
    ...Object.values(work.taskInputs ?? {}).flatMap(input => input.resultMessageId ? [input.resultMessageId] : []),
    ...(work.supplements ?? []).filter(item => item.state === "pending" || item.state === "consumed").map(item => item.messageId),
    ...(work.resultMessageId ? [work.resultMessageId] : []),
    ...(work.closingEvidenceIds ?? []),
  ])].filter(id => existing(id) && !retiredOutputs.has(id));
}

export function queueWorkContinuation(value: Conversation, work: NonNullable<Conversation["work"]>[number], options?: { handoff?: boolean }): void {
  // Only an active goal needs a new continuation; paused, waiting and ready work keeps its state
  // and must not enqueue an unexecutable internal message ahead of ordinary member messages.
  if (work.goal.state !== "active") return;
  const pendingSupplement = (work.supplements ?? []).some(item => item.state === "pending" && value.transport?.messages.some(message => message.id === item.messageId));
  reactivateWorkTasks(value, work, pendingSupplement ? { awaitingSupplement: true } : undefined);
  if (!pendingSupplement) clearSupplementGates(work);
  // A pending choice still owns its own turn, but other interrupted steps stay schedulable and must
  // not be forgotten while it waits for the user.
  if (pendingSessionDecisions(value).some(record => record.workItemId === work.goal.id)) return;
  // A submitted result waiting for its review only needs the review dispatch; resuming work must
  // not also spend a coordinator continuation call.
  const reviewReady = work.tasks.some(task => {
    const input = work.taskInputs?.[task.id];
    if (task.state !== "in_review" || !task.reviewerId || !input || !input.resultMessageId || input.failure) return false;
    if (input.dispatchMessageId) {
      const previous = value.transport?.messages.find(message => message.id === input.dispatchMessageId);
      if (previous && ["queued", "running", "unknown"].includes(previous.status)) return previous.reviewTask === true;
    }
    const children = work.tasks.filter(child => work.taskInputs?.[child.id]?.parentTaskId === task.id);
    const dependencies = [...task.dependsOn, ...children.map(child => child.id)];
    if (dependencies.some(id => work.tasks.find(item => item.id === id)?.state !== "done")) return false;
    return value.participants.some(participant => participant.id === task.reviewerId && participant.enabled);
  });
  if (reviewReady) return;
  if (value.transport?.messages.some(message => message.workItemId === work.goal.id && !message.taskId && !message.senderParticipantId && ["queued", "running"].includes(message.status))) return;
  if (value.transport?.messages.some(message => message.workItemId === work.goal.id && !!message.taskId && ["queued", "running", "unknown"].includes(message.status))) return;
  // Necessary pending executions already have their own dispatch; do not spend a coordinator call first.
  const dispatchableTask = !options?.handoff && work.tasks.some(task => {
    const input = work.taskInputs?.[task.id];
    if (!input || !["ready", "waiting_dependency", "in_review"].includes(task.state)) return false;
    if (input.failure && input.failure.taskRevision === task.revision) return false;
    if (input.awaitingSupplement && pendingSupplement) return false;
    if (input.dispatchMessageId) {
      const previous = value.transport?.messages.find(message => message.id === input.dispatchMessageId);
      if (previous && ["queued", "running", "unknown"].includes(previous.status)) return false;
    }
    const children = work.tasks.filter(child => work.taskInputs?.[child.id]?.parentTaskId === task.id);
    const dependencies = [...task.dependsOn, ...children.map(child => child.id)];
    if (dependencies.some(id => work.tasks.find(item => item.id === id)?.state !== "done")) return false;
    const owner = task.state === "in_review" ? task.reviewerId : task.ownerId;
    return !!owner && value.participants.some(participant => participant.id === owner && participant.enabled);
  });
  if (dispatchableTask) return;
  const id = randomUUID();
  const delegated = work.tasks.filter(task => work.taskInputs?.[task.id]);
  const closing = delegated.length > 0 && delegated.every(task => task.state === "done");
  if (closing) work.closingMessageId = id;
  else delete work.closingMessageId;
  // Pending user supplements belong to the new continuation, even if their original delivery was cancelled by a handoff.
  const inputs = closing ? closingInputMessageIds(value, work) : [...new Set([
    work.authority.originMessageId, work.resultMessageId,
    ...(work.supplements ?? []).filter(item => item.state === "pending" && value.transport?.messages.some(message => message.id === item.messageId)).map(item => item.messageId),
  ].filter((item): item is string => !!item))];
  value.transport!.messages.push({ id, sequence: value.transport!.messages.length + 1, text: "用户已明确继续此工作。根据已提交的请求、进度和结果继续；被中断回合的副作用需先核对，不得宣称其已完成。", addressedParticipantIds: [work.authority.coordinatorParticipantId], primaryRevision: value.primaryRevision, workItemId: work.goal.id, internal: true, status: "queued", createdAt: new Date().toISOString(), inputMessageIds: inputs });
}

export function settleWorkControl(value: Conversation, workId: string): boolean {
  const work = value.work?.find(work => work.goal.id === workId);
  if (!work?.pendingControl) return false;
  if (value.turns?.some(turn => turn.workItemId === workId && ["starting", "running", "unknown"].includes(turn.state))) return false;
  const action = work.pendingControl.kind;
  work.goal.state = action === "pause" ? "paused" : action === "fail" ? "failed" : "cancelled"; work.goal.revision++;
  if (action !== "pause") {
    for (const supplement of work.supplements ?? []) if (supplement.state === "pending") supplement.state = "undelivered";
    for (const message of value.transport?.messages ?? []) if (message.workItemId === workId && message.status === "queued") message.status = "cancelled";
    for (const task of work.tasks) if (!["done", "failed", "cancelled"].includes(task.state)) { task.state = "cancelled"; task.revision++; }
    for (const record of unresolvedSessionDecisions(value).filter(item => item.workItemId === workId)) {
      cancelSessionDecisionDelivery(value, record);
      resolveSessionDecision(value, record.id, "cancelled", "cancel");
    }
  }
  delete work.pendingControl; return true;
}
export function applyWorkControl(value: Conversation, command: Extract<ConversationCommand, { kind: "work.control" }>): void {
  const work = value.work?.find(work => work.goal.id === command.workItemId);
  if (!work) throw new ConversationControlError(404, "WORK_NOT_FOUND");
  if (work.goal.revision !== command.expectedWorkRevision || work.authority.authorityRevision !== command.expectedAuthorityRevision) throw new ConversationControlError(409, "WORK_REVISION_CONFLICT");
  if (command.action === "progress") return;
  if (workTerminal(work.goal.state)) throw new ConversationControlError(409, "WORK_TERMINAL");
  if (value.turns?.some(turn => turn.workItemId === work.goal.id && (turn.state === "unknown" || turn.failureCode === "RESULT_UNCONFIRMED"
    || value.transport?.messages.find(message => message.id === turn.messageId)?.attempts?.some(attempt => attempt.id === turn.id && (attempt.state === "unknown" || attempt.code === "RESULT_UNCONFIRMED"))))) throw new ConversationControlError(409, "WAITING_RECONCILE");
  if (command.action === "resume") {
    if (work.pendingControl || value.state !== "active" || value.transport?.queue.frozen) throw new ConversationControlError(409, "QUEUE_FROZEN");
    if (!["paused", "waiting_user"].includes(work.goal.state)) return;
    const restore = work.workSuspendedState ?? work.conversationSuspendedState ?? "active";
    if (restore === "active" && (work.goal.budget.chargedCalls >= work.goal.budget.maxCalls || work.goal.budget.activeElapsedMs >= work.goal.budget.activeDurationMs)) {
      if (work.goal.state === "paused") {
        delete work.workSuspendedState; delete work.conversationSuspendedState;
        work.goal.state = "waiting_user"; work.goal.revision++;
        return;
      }
      throw new ConversationControlError(409, 'WORK_BUDGET_EXHAUSTED');
    }
    delete work.workSuspendedState; delete work.conversationSuspendedState;
    if (restore === "active") for (const input of Object.values(work.taskInputs ?? {})) delete input.cancelledDecision;
    work.goal.state = restore; work.goal.revision++;
    if (restore === "active") queueWorkContinuation(value, work);
    return;
  }
  if (command.action === "pause") {
    if (["active", "waiting_user", "ready_for_user", "queued"].includes(work.goal.state)) {
      work.workSuspendedState ??= work.goal.state as NonNullable<typeof work.workSuspendedState>;
    } else if (work.goal.state === "paused" && work.conversationSuspendedState) {
      // A work-level pause during a conversation pause takes precedence over conversation resume.
      work.workSuspendedState ??= work.conversationSuspendedState;
      delete work.conversationSuspendedState;
    }
  } else { delete work.workSuspendedState; delete work.conversationSuspendedState; }
  work.pendingControl = { kind: command.action, requestedAt: new Date().toISOString() };
  settleWorkControl(value, work.goal.id);
}
