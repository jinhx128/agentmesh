import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import type { Conversation, ConversationCommand } from "@agentmesh/core";
import { readStorageFile } from "../fs/transactions.js";
import { invocationProcessGroupGone } from "../invocations/process.js";
import { ConversationControlError } from "./control-error.js";
import { refreshParticipation } from "./message-executions.js";
import { cancelSessionDecisionDelivery, resolveSessionDecision, unresolvedSessionDecisions } from "./session-decisions.js";

function exitProof(value: Conversation, turn: NonNullable<Conversation["turns"]>[number], root: string): string | null {
  // Provider exit precedes runtime file actions, delivery ack and binding settlement.
  // Only a settled/unknown turn is safe to close; a dead child is insufficient.
  if (["starting", "running"].includes(turn.state)) return null;
  const m = value.transport?.messages.find(m => m.id === turn.messageId), attempt = m?.attempts?.find(a => a.id === turn.id);
  if (!["starting", "running", "unknown"].includes(turn.state) && attempt && attempt.state === turn.state && attempt.endedAt) return createHash("sha256").update(JSON.stringify(attempt)).digest("hex");
  try {
    const raw = readStorageFile(path.join(root, "activity", value.workspaceId, "conversation-invocations", `${turn.id}.json`));
    const proof = JSON.parse(raw.toString("utf8"));
    if (proof.schemaVersion !== 1 || proof.conversationId !== value.id || proof.participantId !== turn.participantId || proof.epoch !== turn.epoch
      || proof.host !== os.hostname() || proof.spawned !== true || !Number.isSafeInteger(proof.pid) || proof.pid <= 0
      || !proof.settledAt || !invocationProcessGroupGone(proof.pid)) return null;
    // kill(0) additionally rejects a non-group-leader live pid.
    try { process.kill(proof.pid, 0); return null; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") return null; }
    return createHash("sha256").update(raw).digest("hex");
  } catch { return null; }
}
export function requestCloseStatus(value: Conversation, target: { executionId?: string; workItemId?: string }, root: string) {
  const turns = value.turns?.filter(t => target.executionId ? t.executionId === target.executionId : t.workItemId === target.workItemId) ?? [];
  const proofs = turns.map(turn => ({ turnId: turn.id, evidenceHash: exitProof(value, turn, root) }));
  const execution = value.executions?.find(e => e.id === target.executionId), work = value.work?.find(w => w.goal.id === target.workItemId);
  const messages = value.transport?.messages.filter(m => target.executionId ? m.id === execution?.rootMessageId || m.executionId === target.executionId : m.workItemId === target.workItemId || m.id === work?.authority.originMessageId) ?? [];
  const verified = new Set(proofs.filter(p => p.evidenceHash !== null).map(p => p.turnId));
  const active = (state: string) => ["starting", "running", "unknown"].includes(state);
  const orphan = messages.some(m => m.classificationAttempts?.some(a => active(a.state))
    || m.attempts?.some(a => active(a.state) && !verified.has(a.id)) || m.deliveries?.some(d => active(d.state) && !verified.has(d.turnId))
    || active(m.status) && !turns.some(t => t.messageId === m.id))
    || work?.tasks.some(t => ["running", "in_review"].includes(t.state) && !turns.some(turn => turn.taskId === t.id));
  return { allowed: !orphan && proofs.every(p => p.evidenceHash !== null), turnProofs: proofs.filter((p): p is { turnId: string; evidenceHash: string } => p.evidenceHash !== null), participantIds: [...new Set([...turns.map(t => t.participantId), ...(execution?.delegations.map(d => d.ownerParticipantId) ?? []), ...(execution ? [execution.ownerParticipantId] : work ? [work.authority.coordinatorParticipantId] : [])])] };
}
export function closeConversationRequest(value: Conversation, command: Extract<ConversationCommand, { kind: "request.close" }>, requestId: string, root: string): void {
  const execution = command.executionId ? value.executions?.find(e => e.id === command.executionId) : undefined;
  const work = command.workItemId ? value.work?.find(w => w.goal.id === command.workItemId) : undefined;
  if (!execution && !work) throw new ConversationControlError(404, "REQUEST_NOT_FOUND");
  if (["completed", "cancelled"].includes(execution?.state ?? work!.goal.state)) throw new ConversationControlError(409, "REQUEST_TERMINAL");
  if ((execution?.revision ?? work!.goal.revision) !== command.expectedRequestRevision) throw new ConversationControlError(409, "REQUEST_REVISION_CONFLICT");
  if (execution?.manualClose || work?.manualClose) throw new ConversationControlError(409, "REQUEST_ALREADY_CLOSED");
  const target = execution ? { executionId: execution.id } : { workItemId: work!.goal.id };
  const status = requestCloseStatus(value, target, root);
  const related = value.transport?.messages.filter(m => execution ? m.id === execution.rootMessageId || m.executionId === execution.id : m.workItemId === work!.goal.id) ?? [];
  if (related.some(m => m.classificationAttempts?.some(a => ["running", "unknown"].includes(a.state)))) throw new ConversationControlError(409, "REQUEST_EXIT_UNCONFIRMED");
  if (!status.allowed) throw new ConversationControlError(409, "REQUEST_EXIT_UNCONFIRMED");
  const receipt = { requestId, closedAt: new Date().toISOString(), resultUnverified: true as const, turnProofs: status.turnProofs };
  if (execution) {
    execution.manualClose = receipt; execution.state = "cancelled"; execution.revision++; delete execution.pendingControl;
    for (const d of execution.delegations) if (!["done", "failed", "cancelled"].includes(d.state)) { d.state = "cancelled"; d.failureCode = "REQUEST_MANUALLY_CLOSED"; d.revision++; }
    // Closing cancels unfinished assignments; the round's participation record must follow.
    refreshParticipation(value, execution);
  } else {
    work!.manualClose = receipt; work!.goal.state = "cancelled"; work!.goal.revision++; delete work!.pendingControl;
    for (const t of work!.tasks) if (!["done", "failed", "cancelled"].includes(t.state)) { t.state = "cancelled"; t.revision++; }
    for (const s of work!.supplements ?? []) if (s.state === "pending") s.state = "undelivered";
  }
  for (const m of value.transport?.messages ?? []) if (!m.senderParticipantId && (execution ? m.id === execution.rootMessageId || m.executionId === execution.id : m.workItemId === work!.goal.id)) {
    if (["queued", "running", "unknown", "needs_user_choice"].includes(m.status)) { m.status = "cancelled"; m.disposition = "cancelled"; }
  }
  for (const record of unresolvedSessionDecisions(value).filter(item => execution ? item.executionId === execution.id : item.workItemId === work!.goal.id)) {
    cancelSessionDecisionDelivery(value, record);
    resolveSessionDecision(value, record.id, "cancelled", "cancel");
  }
  receipt.turnProofs = status.turnProofs.flatMap(proof => {
    const turn = value.turns?.find(item => item.id === proof.turnId);
    const evidenceHash = turn ? exitProof(value, turn, root) : null;
    return evidenceHash ? [{ turnId: proof.turnId, evidenceHash }] : [];
  });
}
