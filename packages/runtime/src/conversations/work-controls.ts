import type { Conversation, ConversationCommand } from "@agentmesh/core";
import { ConversationControlError } from "./lifecycle.js";
import { workTerminal } from "./intent-routing.js";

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
    work.goal.state = "active"; work.goal.revision++; return;
  }
  work.pendingControl = { kind: command.action, requestedAt: new Date().toISOString() };
  settleWorkControl(value, work.goal.id);
}
