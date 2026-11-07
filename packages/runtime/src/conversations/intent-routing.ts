import { randomUUID } from "node:crypto";
import { ConversationIntentProposalSchema, type Conversation, type ConversationIntentProposal } from "@agentmesh/core";
import { applyMemberControl, assertParticipantIdle, ConversationControlError } from "./lifecycle.js";
import { workGoalForProposal } from "./intent.js";
import { attachmentAccess } from "./attachments.js";

export const workTerminal = (state: string) => ["completed", "failed", "cancelled"].includes(state);
export const workLive = (state: string) => ["active", "paused", "waiting_user", "ready_for_user"].includes(state);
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
  if (proposal.kind === "chat") { message.effectiveParticipantIds = proposal.participantIds; return; }
  if (proposal.kind === "work.create") {
    if (value.work?.some(work => work.authority.originMessageId === message.id)) return;
    const work = workGoalForProposal(proposal, value.id, proposal.participantIds[0], value.work?.some(work => workLive(work.goal.state)) ? "queued" : "active");
    (value.work ??= []).push(work); message.workItemId = work.goal.id;
    message.effectiveParticipantIds = [work.authority.coordinatorParticipantId]; message.effectiveAuthorityRevision = work.authority.authorityRevision;
    return;
  }
  if (proposal.kind === "control" && proposal.action === "primary.set") {
    if (!proposal.targetParticipantId) { choose(); return; }
    applyMemberControl(value, { kind: "primary.set", targetParticipantId: proposal.targetParticipantId, expectedPrimaryRevision: value.primaryRevision }, message.id);
    message.status = "succeeded"; return;
  }
  const work = value.work?.find(work => work.goal.id === proposal.targetWorkItemId);
  if (!work || workTerminal(work.goal.state)) { choose(); return; }
  message.workItemId = work.goal.id;
  message.effectiveAuthorityRevision = work.authority.authorityRevision;
  message.effectiveParticipantIds = [work.authority.coordinatorParticipantId];
  if (proposal.kind === "work.update") {
    const supplements = work.supplements ??= [];
    if (!supplements.some(item => item.messageId === message.id)) supplements.push({ id: randomUUID(), messageId: message.id, deliveryId: randomUUID(), state: "pending", authorityRevision: work.authority.authorityRevision, consumedTurnId: null });
    // This is a durable saved/pending receipt, not a claim of provider consumption.
    return;
  }
  if (proposal.kind !== "control") { choose(); return; }
  if (proposal.action === "work.progress") { message.status = "succeeded"; return; }
  if (proposal.action === "work.summary") { message.status = "queued"; return; }
  if (proposal.action === "work.handoff" && proposal.targetParticipantId) {
    applyMemberControl(value, { kind: "work.handoff", workItemId: work.goal.id, targetParticipantId: proposal.targetParticipantId, expectedAuthorityRevision: work.authority.authorityRevision, reason: "用户明确交接工作" }, message.id);
    message.status = "succeeded"; return;
  }
  if (proposal.action === "work.cancel") { choose(); return; }
  if (proposal.action === "work.pause") {
    for (const turn of value.turns ?? []) if (turn.workItemId === work.goal.id && turn.state === "unknown") throw new ConversationControlError(409, "WAITING_RECONCILE");
    if (value.turns?.some(turn => turn.workItemId === work.goal.id && ["starting", "running"].includes(turn.state))) { choose(); return; }
    work.goal.state = "paused"; work.goal.revision++;
    message.status = "succeeded"; return;
  }
  if (proposal.action === "work.resume" && work.goal.state === "paused") {
    assertParticipantIdle(value, work.authority.coordinatorParticipantId, work.goal.id);
    work.goal.state = "active"; work.goal.revision++; message.status = "succeeded"; return;
  }
  choose();
}
