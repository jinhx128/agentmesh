import type { Conversation, ConversationCommand } from "@agentmesh/core";
import { ConversationControlError } from "./lifecycle.js";
import { applyWorkControl } from "./work-controls.js";

/** Runs inside the same serialized transaction as classification and member turn claims. */
export function changeQueuedMessage(value: Conversation, command: Extract<ConversationCommand, { kind: "message.edit" | "message.cancel" }>): void {
  const message = value.transport?.messages.find(message => message.id === command.messageId);
  if (!message) throw new ConversationControlError(404, "MESSAGE_NOT_FOUND");
  if (value.pendingControl) throw new ConversationControlError(409, "CONTROL_PENDING");
  if (message.senderParticipantId || message.internal || message.executionId || !["queued", "needs_user_choice", "failed"].includes(message.status)
    || message.status === "failed" && message.intentStatus !== "failed"
    || message.deliveries?.length || message.attempts?.length
    || message.classificationAttempts?.some(attempt => attempt.state === "unknown")
    || value.turns?.some(turn => turn.messageId === message.id || turn.inputMessageIds?.includes(message.id)))
    throw new ConversationControlError(409, "MESSAGE_ALREADY_STARTED");
  const work = value.work?.find(work => work.goal.id === message.workItemId);
  if (command.kind === "message.edit" && message.intentStatus && work?.authority.originMessageId !== message.id && (message.classificationAttempts?.length ?? 0) >= 8)
    throw new ConversationControlError(409, "INTENT_ATTEMPT_LIMIT");
  const isOrigin = work?.authority.originMessageId === message.id;
  if (work && isOrigin && (work.pendingControl || ["completed", "cancelled", "failed"].includes(work.goal.state)
    || work.goal.budget.chargedCalls > 0 || work.resultMessageId
      || value.turns?.some(turn => turn.workItemId === work.goal.id)
      || (value.transport?.messages ?? []).some(other => other.id !== message.id && other.workItemId === work.goal.id)
      || Object.keys(work.taskInputs ?? {}).length))
    throw new ConversationControlError(409, "MESSAGE_ALREADY_STARTED");
  const structured = message.intentSource === "structured" || !message.intentSource && value.transport?.events.some(event => event.kind === "conversation.work.create" && event.payload.messageId === message.id);
  if (command.kind === "message.edit") {
    if ((message.previousVersions?.length ?? 0) >= 32) throw new ConversationControlError(409, "MESSAGE_REVISION_LIMIT");
    (message.previousVersions ??= []).push({ revision: message.messageRevision ?? 0, text: message.text, addressedParticipantIds: [...message.addressedParticipantIds], attachmentIds: [...(message.attachmentIds ?? [])], revisedAt: new Date().toISOString() });
    message.messageRevision = (message.messageRevision ?? 0) + 1;
  }
  if (work && isOrigin) {
    if (command.kind === "message.cancel" || !structured) {
      applyWorkControl(value, { kind: "work.control", workItemId: work.goal.id, action: "cancel", expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision });
      if (command.kind === "message.edit") work.authority.originMessageId = null;
    }
    else {
      work.goal.request = command.text; work.goal.title = command.text.slice(0, 80); work.goal.revision++;
      for (const task of work.tasks) { task.title = work.goal.title; task.nextStep = command.text; task.revision++; }
    }
  }
  if (work && !isOrigin) {
    for (const supplement of work.supplements ?? []) if (supplement.messageId === message.id && supplement.state === "pending") supplement.state = "undelivered";
    const otherPending = work.supplements?.some(item => item.state === "pending")
      || value.transport?.messages.some(other => other.id !== message.id && other.workItemId === work.goal.id && ["queued", "running"].includes(other.status))
      || value.turns?.some(turn => turn.workItemId === work.goal.id && ["starting", "running", "unknown"].includes(turn.state));
    if (!otherPending && work.pendingSupplementState) {
      if (work.goal.state === "active" && !work.pendingControl) { work.goal.state = work.pendingSupplementState; work.goal.revision++; }
      delete work.pendingSupplementState;
    }
  }
  delete message.intentClaim;
  delete message.intentFailureCode;
  if (command.kind === "message.cancel") {
    message.status = "cancelled"; message.disposition = "cancelled";
    if (work) for (const supplement of work.supplements ?? []) if (supplement.messageId === message.id && supplement.state === "pending") supplement.state = "undelivered";
    return;
  }
  message.text = command.text;
  message.status = "queued";
  if (work && isOrigin && structured) {
    if (message.intentProposal) { message.intentProposal.request = command.text; message.intentProposal.title = work.goal.title; }
  } else {
    if (work) work.supplements = work.supplements?.filter(supplement => supplement.messageId !== message.id);
    if (message.intentStatus) message.intentStatus = "pending";
    delete message.intentKind; delete message.intentProposal; delete message.workItemId;
    if (!message.routing) { delete message.effectiveParticipantIds; delete message.inputMessageIds; }
    delete message.effectiveAuthorityRevision;
  }
}
