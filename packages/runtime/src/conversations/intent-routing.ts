import { randomUUID } from "node:crypto";
import { ConversationIntentProposalSchema, type Conversation, type ConversationIntentProposal } from "@agentmesh/core";
import { applyMemberControl, ConversationControlError } from "./lifecycle.js";
import { workGoalForProposal } from "./intent.js";
import { attachmentAccess } from "./attachments.js";

import { hasCancelledDecisionTask, reactivateWorkTasks, workTerminal } from "./work-status.js";
import { applyWorkControl } from "./work-controls.js";
import { abandonWorkSessionDecisions } from "./session-decision-cleanup.js";
import { pendingSessionDecisionForMessage } from "./session-decisions.js";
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
    const budget = work.goal.budget;
    const suspendedState = work.goal.state === "paused" ? (work.workSuspendedState ?? work.conversationSuspendedState) : undefined;
    const effectiveState = suspendedState ?? work.goal.state;
    const fullyExhausted = budget.chargedCalls >= budget.maxCalls || budget.activeElapsedMs >= budget.activeDurationMs;
    if ((effectiveState === "ready_for_user" || effectiveState === "waiting_user" || work.goal.state === "paused" && effectiveState === "active") && fullyExhausted) {
      // No call remains to consume a supplement; keep the accepted/waited or paused state addressable.
      for (const item of supplements) if (item.messageId === message.id && item.state === "pending") item.state = "undelivered";
      message.status = "cancelled";
      return;
    }
    const queuedClosing = work.closingMessageId ? value.transport?.messages.find(item => item.id === work.closingMessageId) : undefined;
    if (queuedClosing?.status === "queued" && !queuedClosing.inputMessageIds?.includes(message.id)) {
      // A queued closing that predates this supplement cannot carry a later input; replace it,
      // keeping confirmed tool receipts for the closing that follows.
      if (queuedClosing.runtime === "read-result") work.closingEvidenceIds = [...new Set([...(work.closingEvidenceIds ?? []), queuedClosing.id])];
      queuedClosing.status = "cancelled";
      work.closingMessageId = null;
    }
    if (work.goal.state === "paused") {
      if (suspendedState === "waiting_user" || suspendedState === "ready_for_user") {
        if (suspendedState === "waiting_user" && work.closingMessageId) {
          const closing = value.transport?.messages.find(item => item.id === work.closingMessageId);
          if (closing && !pendingSessionDecisionForMessage(value, closing.id) && !["queued", "running", "unknown"].includes(closing.status)) work.closingMessageId = null;
        } else if (suspendedState === "ready_for_user" && work.closingMessageId
          && budget.chargedCalls >= budget.maxCalls - budget.reservedClosingCalls) {
          const closing = value.transport?.messages.find(item => item.id === work.closingMessageId);
          if (closing?.status === "queued") closing.status = "cancelled";
          work.closingMessageId = null;
        }
        // Resume the goal into active with a continuation carrying the supplement; cancelling it
        // while paused restores this pre-supplement goal state.
        work.pendingSupplementState ??= suspendedState;
        if (work.workSuspendedState) work.workSuspendedState = "active";
        else work.conversationSuspendedState = "active";
      }
      return;
    }
    if (work.goal.state === "waiting_user" || work.goal.state === "ready_for_user") {
      if (work.goal.state === "waiting_user" && hasCancelledDecisionTask(work)) return;
      if (work.goal.state === "waiting_user" && work.closingMessageId) {
        // Older persisted waits can still point at an ended closing; a supplement needs a fresh one.
        const closing = value.transport?.messages.find(message => message.id === work.closingMessageId);
        if (closing && !pendingSessionDecisionForMessage(value, closing.id) && !["queued", "running", "unknown"].includes(closing.status)) work.closingMessageId = null;
      } else if (work.goal.state === "ready_for_user" && work.closingMessageId
        && budget.chargedCalls >= budget.maxCalls - budget.reservedClosingCalls) {
        // Only the closing reserve is left: a fresh closing must carry the supplement directly.
        const closing = value.transport?.messages.find(message => message.id === work.closingMessageId);
        if (closing?.status === "queued") closing.status = "cancelled";
        work.closingMessageId = null;
      }
      work.pendingSupplementState ??= work.goal.state; work.goal.state = "active"; work.goal.revision++; reactivateWorkTasks(value, work, { awaitingSupplement: true });
    } else if (work.goal.state === "active") {
      reactivateWorkTasks(value, work, { awaitingSupplement: true });
    }
    // This is a durable saved/pending receipt, not a claim of provider consumption.
    return;
  }
  if (proposal.kind !== "control") { choose(); return; }
  if (proposal.action === "work.progress") { message.status = "succeeded"; return; }
  if (proposal.action === "work.handoff" && proposal.targetParticipantId) {
    applyMemberControl(value, { kind: "work.handoff", workItemId: work.goal.id, targetParticipantId: proposal.targetParticipantId, expectedAuthorityRevision: work.authority.authorityRevision, reason: "用户明确交接工作" }, message.id);
    message.status = "succeeded";
    abandonWorkSessionDecisions(value, work.goal.id);
    return;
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
