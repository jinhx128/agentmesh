import type { Conversation, ConversationTransport, ConversationWorkOutput } from "@agentmesh/core";
import { workTerminal } from "./work-status.js";
import { ConversationControlError } from "./lifecycle.js";
import { settleWorkControl } from "./work-controls.js";
type Message = ConversationTransport["messages"][number];
type Turn = NonNullable<Conversation["turns"]>[number];

export function settleExhaustedWorkBudget(value: Conversation, workItemId: string): boolean {
  const work = value.work?.find(w => w.goal.id === workItemId);
  if (!work || workTerminal(work.goal.state) || work.goal.state === 'paused' || work.pendingControl) return false;
  const budget = work.goal.budget;
  // A step still to run cannot spend the calls reserved for the closing summary.
  const remaining = work.tasks.some(task => !['done', 'failed', 'cancelled'].includes(task.state));
  const limit = remaining ? Math.max(0, budget.maxCalls - budget.reservedClosingCalls) : budget.maxCalls;
  if (budget.chargedCalls < limit && budget.activeElapsedMs < budget.activeDurationMs) return false;
  if (work.goal.state !== 'waiting_user') { work.goal.state = 'waiting_user'; work.goal.revision++; }
  for (const task of work.tasks) {
    if (['done', 'failed', 'cancelled'].includes(task.state) || value.turns?.some(t => t.workItemId === workItemId && t.taskId === task.id && ['starting', 'running', 'unknown'].includes(t.state))) continue;
    if (task.state !== 'waiting_user') { task.state = 'waiting_user'; task.revision++; }
    task.nextStep = '工作预算已用尽，需要用户处理';
  }
  return true;
}

export function prepareWorkMessage(value: Conversation, message: Message): boolean {
  if (!message.workItemId) return true;
  const work = value.work?.find(work => work.goal.id === message.workItemId);
  if (!work || workTerminal(work.goal.state)) return false;
  if (work.goal.state === "queued") {
    if (value.work!.some(other => other !== work && other.authority.coordinatorParticipantId === work.authority.coordinatorParticipantId && (other.goal.state === "active" || !!other.pendingControl))) return false;
    work.goal.state = "active"; work.goal.revision++;
  }
  // Repair a saved supplement overtaken by the previous turn's waiting receipt; never replay its origin.
  if (["waiting_user", "ready_for_user"].includes(work.goal.state) && !work.pendingControl && message.intentKind === "work.update"
    && work.supplements?.some(item => item.messageId === message.id && item.state === "pending")) {
    work.goal.state = "active"; work.goal.revision++;
  }
  if (work.goal.state !== "active" || work.pendingControl) return false;
  if (value.turns?.some(turn => turn.workItemId === work.goal.id && ["starting", "running", "unknown"].includes(turn.state) && (!message.taskId || !turn.taskId || message.taskId === turn.taskId))) return false;
  // Only the closing call may spend the reserve kept for the final coordination.
  const reserve = work.closingMessageId && work.closingMessageId !== message.id ? work.goal.budget.reservedClosingCalls : 0;
  if (work.goal.budget.chargedCalls >= work.goal.budget.maxCalls - reserve || work.goal.budget.activeElapsedMs >= work.goal.budget.activeDurationMs) throw new ConversationControlError(409, "WORK_BUDGET_EXHAUSTED");
  // Existing work always uses its current authority, regardless of the current primary.
  const task = message.taskId ? work.tasks.find(task => task.id === message.taskId) : undefined;
  if (message.taskId && (!task || message.reviewTask && task.state !== "in_review" || !message.reviewTask && !["ready", "waiting_dependency"].includes(task.state))) return false;
  message.effectiveParticipantIds = [task ? (message.reviewTask ? task.reviewerId! : task.ownerId!) : work.authority.coordinatorParticipantId]; message.effectiveAuthorityRevision = work.authority.authorityRevision;
  return true;
}

export function settleWorkTurn(value: Conversation, turn: Turn, state: Turn["state"], outputMessageId: string | null, startedAt?: string | null, endedAt?: string | null, output?: ConversationWorkOutput, hasToolResults = false): void {
  if (!turn.workItemId) return;
  const work = value.work?.find(work => work.goal.id === turn.workItemId);
  if (!work || workTerminal(work.goal.state)) return;
  turn.state = state;
  if (startedAt) work.goal.budget.startedCalls = Math.min(work.goal.budget.chargedCalls, work.goal.budget.startedCalls + 1);
  if (startedAt && endedAt) work.goal.budget.activeElapsedMs += Math.max(0, Date.parse(endedAt) - Date.parse(startedAt));
  const supplements = work.supplements ?? [];
  if (state === "unknown") return;
  if (work.pendingControl) { settleWorkControl(value, work.goal.id); return; }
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
  for (const item of supplements) if (item.state === "pending" && turn.supplementIds?.includes(item.id)) { item.state = "consumed"; item.consumedTurnId = turn.id; }
  work.resultMessageId = outputMessageId; work.resultRevision = (work.resultRevision ?? 0) + 1;
  if (hasToolResults) return;
  if (output?.disposition === "wait" || output?.disposition === "continue" && !output.actions.length) {
    const pending = supplements.some(item => item.state === "pending");
    work.goal.state = pending ? "active" : "waiting_user"; work.goal.revision++;
    for (const task of work.tasks) if (!work.taskInputs?.[task.id]) { task.state = pending ? "ready" : "waiting_user"; task.nextStep = output.text; }
    return;
  }
  if (supplements.some(item => item.state === "pending")) {
    if (work.goal.budget.chargedCalls >= work.goal.budget.maxCalls) { work.goal.state = "waiting_user"; for (const task of work.tasks) if (task.state !== "done") task.nextStep = "调用预算已用尽，补充仍未消费，需要用户处理"; }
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
