import type { Conversation, ConversationCommand } from "@agentmesh/core";
import { randomUUID } from "node:crypto";
import { ConversationControlError } from "./lifecycle.js";
import { workTerminal } from "./work-status.js";

export function acceptWorkResult(value: Conversation, command: Extract<ConversationCommand, { kind: "work.accept" }>): void {
  const work = value.work?.find(work => work.goal.id === command.workItemId);
  if (!work) throw new ConversationControlError(404, "WORK_NOT_FOUND");
  if (work.goal.state !== "ready_for_user" || work.goal.revision !== command.expectedWorkRevision || work.resultRevision !== command.expectedResultRevision || work.supplements?.some(item => item.state === "pending") || !work.resultMessageId || work.tasks.some(task => task.required && task.state !== "done")) throw new ConversationControlError(409, "WORK_ACCEPT_STALE");
  for (const delivery of work.goal.deliveries) { delivery.state = "accepted"; delivery.acceptedVersionId = work.resultMessageId; }
  work.goal.state = "completed"; work.goal.revision++;
  work.goal.completion = { acceptedBy: "user", criteriaVersion: work.goal.criteriaVersion, deliveryVersionIds: [work.resultMessageId], reviewIds: [], taskIds: work.tasks.map(task => task.id), decisionIds: [], sequence: value.transport!.events.length + 1 };
}

export function queueWorkContinuation(value: Conversation, work: NonNullable<Conversation["work"]>[number]): void {
  for (const task of work.tasks) if (work.taskInputs?.[task.id] && ["waiting_user", "interrupted"].includes(task.state)) {
    const pending = value.transport?.messages.find(message => message.workItemId === work.goal.id && message.taskId === task.id && ["queued", "running"].includes(message.status));
    task.state = pending?.reviewTask ? 'in_review' : 'ready'; task.revision++;
    if (!pending) work.taskInputs[task.id].dispatchMessageId = null;
  }
  if (value.transport?.messages.some(message => message.workItemId === work.goal.id && !message.taskId && !message.senderParticipantId && ["queued", "running"].includes(message.status))) return;
  const id = randomUUID();
  const delegated = work.tasks.filter(task => work.taskInputs?.[task.id]);
  if (delegated.length && delegated.every(task => task.state === "done")) work.closingMessageId = id;
  else delete work.closingMessageId;
  value.transport!.messages.push({ id, sequence: value.transport!.messages.length + 1, text: "用户已明确继续此工作。根据已提交的请求、进度和结果继续；被中断回合的副作用需先核对，不得宣称其已完成。", addressedParticipantIds: [work.authority.coordinatorParticipantId], primaryRevision: value.primaryRevision, workItemId: work.goal.id, internal: true, status: "queued", createdAt: new Date().toISOString(), inputMessageIds: [work.authority.originMessageId, work.resultMessageId].filter((id): id is string => !!id) });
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
  }
  delete work.pendingControl; return true;
}
export function applyWorkControl(value: Conversation, command: Extract<ConversationCommand, { kind: "work.control" }>): void {
  const work = value.work?.find(work => work.goal.id === command.workItemId);
  if (!work) throw new ConversationControlError(404, "WORK_NOT_FOUND");
  if (work.goal.revision !== command.expectedWorkRevision || work.authority.authorityRevision !== command.expectedAuthorityRevision) throw new ConversationControlError(409, "WORK_REVISION_CONFLICT");
  if (command.action === "progress") return;
  if (workTerminal(work.goal.state)) throw new ConversationControlError(409, "WORK_TERMINAL");
  if (value.turns?.some(turn => turn.workItemId === work.goal.id && turn.state === "unknown")) throw new ConversationControlError(409, "WAITING_RECONCILE");
  if (command.action === "resume") {
    if (work.pendingControl || value.state !== "active" || value.transport?.queue.frozen) throw new ConversationControlError(409, "QUEUE_FROZEN");
    if (!["paused", "waiting_user"].includes(work.goal.state)) return;
    if (work.goal.budget.chargedCalls >= work.goal.budget.maxCalls || work.goal.budget.activeElapsedMs >= work.goal.budget.activeDurationMs) throw new ConversationControlError(409, 'WORK_BUDGET_EXHAUSTED');
    delete work.conversationSuspendedState;
    work.goal.state = "active"; work.goal.revision++; queueWorkContinuation(value, work); return;
  }
  delete work.conversationSuspendedState;
  work.pendingControl = { kind: command.action, requestedAt: new Date().toISOString() };
  settleWorkControl(value, work.goal.id);
}
