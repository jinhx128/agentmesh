import type { Conversation } from "@agentmesh/core";
import { ConversationControlError } from "./control-error.js";

type Turn = NonNullable<Conversation["turns"]>[number];
export function manuallyClosedTurn(value: Conversation, turn: Pick<Turn, "id" | "executionId" | "workItemId">): boolean {
  const receipt = turn.executionId ? value.executions?.find(e => e.id === turn.executionId)?.manualClose : value.work?.find(w => w.goal.id === turn.workItemId)?.manualClose;
  return !!receipt?.turnProofs.some(proof => proof.turnId === turn.id);
}
export function manuallyClosedMessage(value: Conversation, message: NonNullable<Conversation["transport"]>["messages"][number]): boolean {
  return !!value.executions?.some(e => e.manualClose && (e.rootMessageId === message.id || e.id === message.executionId))
    || !!value.work?.some(w => w.manualClose && (w.goal.id === message.workItemId || w.authority.originMessageId === message.id));
}
export function primaryChangeStatus(value: Conversation) {
  const reasons: Array<{ code: string; messageId?: string }> = [];
  const add = (code: string, messageId?: string) => { if (!reasons.some(r => r.code === code && r.messageId === messageId) && reasons.length < 32) reasons.push({ code, ...(messageId ? { messageId } : {}) }); };
  if (value.pendingControl || value.executionPending) add("STOP_PENDING");
  for (const turn of value.turns ?? []) if (["starting", "running", "unknown"].includes(turn.state) && !manuallyClosedTurn(value, turn)) add(turn.state === "unknown" ? "RESULT_UNKNOWN" : "MEMBER_RUNNING", turn.messageId);
  for (const m of value.transport?.messages ?? []) {
    if (m.senderParticipantId) continue;
    if (manuallyClosedMessage(value, m)) continue;
    if (["queued", "running", "unknown", "needs_user_choice"].includes(m.status) || ["pending", "classifying", "needs_user_choice"].includes(m.intentStatus ?? "")) add(m.status === "unknown" ? "RESULT_UNKNOWN" : "REQUEST_PENDING", m.id);
    if (m.deliveries?.some(d => ["starting", "running", "unknown"].includes(d.state)) || m.attempts?.some(a => ["starting", "running", "unknown"].includes(a.state)) || m.classificationAttempts?.some(a => ["running", "unknown"].includes(a.state))) add("RESULT_UNKNOWN", m.id);
  }
  for (const e of value.executions ?? []) if (!e.manualClose && (!["completed", "failed", "cancelled"].includes(e.state) || e.pendingControl || e.delegations.some(d => !["done", "failed", "cancelled"].includes(d.state)))) add(e.pendingControl ? "STOP_PENDING" : e.state === "paused" ? "REQUEST_PAUSED" : e.waitingReason === "budget" ? "BUDGET_WAITING" : "REQUEST_PENDING", e.rootMessageId);
  for (const w of value.work ?? []) if (!w.manualClose && (!["completed", "failed", "cancelled"].includes(w.goal.state) || w.pendingControl || w.tasks.some(t => ["running", "in_review"].includes(t.state)))) add("LEGACY_REQUEST_PENDING", w.authority.originMessageId ?? undefined);
  return { allowed: reasons.length === 0, reasons };
}
export function assertPrimaryChangeIdle(value: Conversation): void {
  const status = primaryChangeStatus(value);
  if (!status.allowed) throw new ConversationControlError(409, "PRIMARY_CHANGE_BUSY", { primaryChange: status });
}
