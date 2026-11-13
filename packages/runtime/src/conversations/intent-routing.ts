import { randomUUID } from "node:crypto";
import { ConversationIntentProposalSchema, type Conversation, type ConversationIntentProposal } from "@agentmesh/core";
import { applyMemberControl, ConversationControlError } from "./lifecycle.js";
import { workGoalForProposal } from "./intent.js";
import { attachmentAccess } from "./attachments.js";

import { workTerminal } from "./work-status.js";
import { applyWorkControl } from "./work-controls.js";
export function commitConversationIntent(value: Conversation, input: ConversationIntentProposal): void {
  const proposal = ConversationIntentProposalSchema.parse(input);
  const message = value.transport?.messages.find(message => message.id === proposal.messageId && !message.senderParticipantId);
  if (!message) throw new ConversationControlError(404, "INTENT_MESSAGE_NOT_FOUND");
  // The durable originating message is the application receipt, independent of classifier kind.
  if (message.intentStatus === "classified" || message.intentStatus === "needs_user_choice" || message.status === "cancelled") return;
  if (value.state === "deleted" || value.pendingControl?.kind === "delete") return;
  if (proposal.participantIds.some(id => !value.participants.some(participant => participant.id === id && participant.enabled))) throw new ConversationControlError(409, "INTENT_RECIPIENT_INVALID");
  if (proposal.targetParticipantId && !value.participants.some(participant => participant.id === proposal.targetParticipantId && participant.enabled)) throw new ConversationControlError(409, "INTENT_RECIPIENT_INVALID");
  // request and message identity always come from the accepted user message.
  proposal.request = message.text;
  if (message.recipientSource === "explicit") proposal.participantIds = message.addressedParticipantIds;
  if ((message.attachmentIds ?? []).some(id => proposal.participantIds.some(participantId => !attachmentAccess(value, id, participantId)))) throw new ConversationControlError(403, "ATTACHMENT_SCOPE_DENIED");
  message.intentProposal = proposal; message.intentKind = proposal.kind; message.intentStatus = "classified";
  const choose = () => { message.intentStatus = "needs_user_choice"; message.status = "needs_user_choice"; };
  if (proposal.kind === "clarify" || proposal.ambiguity !== "none") { choose(); return; }
  if (proposal.kind === "chat") { delete message.workItemId; delete message.effectiveAuthorityRevision; message.effectiveParticipantIds = proposal.participantIds; return; }
  if (proposal.kind === "work.create") {
    if (value.work?.some(work => work.authority.originMessageId === message.id)) return;
    const work = workGoalForProposal(proposal, value.id, proposal.participantIds[0], value.work?.some(work => work.authority.coordinatorParticipantId === proposal.participantIds[0] && (work.goal.state === "active" || !!work.pendingControl)) ? "queued" : "active");
    if(value.executionRootId&&(value.fileScope?.grants.length||message.attachmentIds?.length))Object.assign(work,{execution:{rootId:value.executionRootId,scopeRevision:value.fileScope?.revision??0}});
    (value.work ??= []).push(work); message.workItemId = work.goal.id;
    message.effectiveParticipantIds = [work.authority.coordinatorParticipantId]; message.effectiveAuthorityRevision = work.authority.authorityRevision;
    return;
  }
  if (proposal.kind === "control" && proposal.action === "primary.set") {
    if (!proposal.targetParticipantId) { choose(); return; }
    // The control request itself is consumed atomically; every other unfinished
    // request still participates in the same idle guard.
    const previousStatus = message.status; message.status = "succeeded";
    try { applyMemberControl(value, { kind: "primary.set", targetParticipantId: proposal.targetParticipantId, expectedPrimaryRevision: value.primaryRevision }, message.id); }
    catch (error) { message.status = previousStatus; throw error; }
    return;
  }
  const work = value.work?.find(work => work.goal.id === proposal.targetWorkItemId);
  if (!work) { choose(); return; }
  if (proposal.kind === "control" && proposal.action === "work.summary") {
    delete message.workItemId; delete message.effectiveAuthorityRevision;
    message.effectiveParticipantIds = [value.participants.some(member => member.id === work.authority.coordinatorParticipantId && member.enabled) ? work.authority.coordinatorParticipantId : value.primaryParticipantId];
    message.inputMessageIds = [...new Set([work.authority.originMessageId, work.resultMessageId, ...work.tasks.flatMap(task => work.taskInputs?.[task.id]?.resultMessageId ?? [])].filter((id): id is string => !!id))];
    // Summaries are discussions over the authorized results, never a new work turn.
    message.status = "queued"; return;
  }
  if (workTerminal(work.goal.state)) { choose(); return; }
  message.workItemId = work.goal.id;
  message.effectiveAuthorityRevision = work.authority.authorityRevision;
  message.effectiveParticipantIds = [work.authority.coordinatorParticipantId];
  if (proposal.kind === "work.update") {
    const supplements = work.supplements ??= [];
    if (!supplements.some(item => item.messageId === message.id)) supplements.push({ id: randomUUID(), messageId: message.id, deliveryId: randomUUID(), state: "pending", authorityRevision: work.authority.authorityRevision, consumedTurnId: null });
    if (work.goal.state === "waiting_user" || work.goal.state === "ready_for_user") { work.pendingSupplementState ??= work.goal.state; work.goal.state = "active"; work.goal.revision++; }
    // This is a durable saved/pending receipt, not a claim of provider consumption.
    return;
  }
  if (proposal.kind !== "control") { choose(); return; }
  if (proposal.action === "work.progress") { message.status = "succeeded"; return; }
  if (proposal.action === "work.handoff" && proposal.targetParticipantId) {
    applyMemberControl(value, { kind: "work.handoff", workItemId: work.goal.id, targetParticipantId: proposal.targetParticipantId, expectedAuthorityRevision: work.authority.authorityRevision, reason: "用户明确交接工作" }, message.id);
    message.status = "succeeded"; return;
  }
  if (proposal.action === "work.cancel") { choose(); return; }
  if (proposal.action === "work.pause" || proposal.action === "work.resume") {
    // Control messages are receipts and must never become member work turns.
    message.status = "succeeded";
    applyWorkControl(value, { kind: "work.control", workItemId: work.goal.id, action: proposal.action === "work.pause" ? "pause" : "resume", expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision });
    return;
  }
  choose();
}
