import type { Conversation, ConversationTransport } from "@agentmesh/core";
import { workLive, workTerminal } from "./intent-routing.js";
import { ConversationControlError } from "./lifecycle.js";
import { settleWorkControl } from "./work-controls.js";
type Message = ConversationTransport["messages"][number];
type Turn = NonNullable<Conversation["turns"]>[number];

export function prepareWorkMessage(value: Conversation, message: Message): boolean {
  if (!message.workItemId) return true;
  const work = value.work?.find(work => work.goal.id === message.workItemId);
  if (!work || workTerminal(work.goal.state)) return false;
  if (work.goal.state === "queued") {
    if (value.work!.some(other => other !== work && workLive(other.goal.state))) return false;
    work.goal.state = "active"; work.goal.revision++;
  }
  if (work.goal.state !== "active") return false;
  if (value.turns?.some(turn => turn.workItemId === work.goal.id && ["starting", "running", "unknown"].includes(turn.state))) return false;
  if (work.goal.budget.chargedCalls >= work.goal.budget.maxCalls || work.goal.budget.activeElapsedMs >= work.goal.budget.activeDurationMs) throw new ConversationControlError(409, "WORK_BUDGET_EXHAUSTED");
  // Existing work always uses its current authority, regardless of the current primary.
  message.effectiveParticipantIds = [work.authority.coordinatorParticipantId]; message.effectiveAuthorityRevision = work.authority.authorityRevision;
  return true;
}

export function settleWorkTurn(value: Conversation, turn: Turn, state: Turn["state"], outputMessageId: string | null, startedAt?: string | null, endedAt?: string | null): void {
  if (!turn.workItemId) return;
  const work = value.work?.find(work => work.goal.id === turn.workItemId);
  if (!work || workTerminal(work.goal.state)) return;
  if (startedAt) work.goal.budget.startedCalls = Math.min(work.goal.budget.chargedCalls, work.goal.budget.startedCalls + 1);
  if (startedAt && endedAt) work.goal.budget.activeElapsedMs += Math.max(0, Date.parse(endedAt) - Date.parse(startedAt));
  const supplements = work.supplements ?? [];
  if (state === "unknown") return;
  if (work.pendingControl) { settleWorkControl(value, work.goal.id); return; }
  if (state === "failed" || state === "cancelled") {
    work.goal.state = state === "failed" ? "failed" : "paused"; work.goal.revision++;
    if (state === "failed") for (const item of supplements) if (item.state === "pending") item.state = "undelivered";
    return;
  }
  if (state !== "succeeded" || !outputMessageId) return;
  // A successful commit receipts the exact inputs frozen for this turn, never later inputs.
  for (const item of supplements) if (item.state === "pending" && turn.supplementIds?.includes(item.id)) { item.state = "consumed"; item.consumedTurnId = turn.id; }
  work.resultMessageId = outputMessageId; work.resultRevision = (work.resultRevision ?? 0) + 1;
  if (supplements.some(item => item.state === "pending")) {
    if (work.goal.budget.chargedCalls >= work.goal.budget.maxCalls) { work.goal.state = "waiting_user"; for (const task of work.tasks) if (task.state !== "done") task.nextStep = "调用预算已用尽，补充仍未消费，需要用户处理"; }
    return;
  }
  if (work.goal.state === "paused" || work.goal.state === "waiting_user") return;
  // P4 text delivery can finish from a committed result. File/check deliveries keep their own P5 gates.
  for (const task of work.tasks) {
    if (task.reviewerId || task.ownerId !== work.authority.coordinatorParticipantId) continue;
    task.state = "done"; task.revision++; task.nextStep = null;
    task.acceptance = { acceptedBy: "runtime", criteria: task.criteria, evidence: [{ kind: "message", id: outputMessageId }], sequence: value.transport!.events.length + 1 };
  }
  if (work.tasks.some(task => task.required && task.state !== "done")) return;
  if (work.goal.deliveries.some(delivery => delivery.reviewRequired)) { work.goal.state = "ready_for_user"; return; }
  for (const delivery of work.goal.deliveries) { delivery.state = "accepted"; delivery.acceptedVersionId = outputMessageId; }
  work.goal.state = "completed"; work.goal.revision++;
  work.goal.completion = { acceptedBy: "runtime", criteriaVersion: work.goal.criteriaVersion, deliveryVersionIds: [outputMessageId], reviewIds: [], taskIds: work.tasks.map(task => task.id), decisionIds: [], sequence: value.transport!.events.length + 1 };
}
