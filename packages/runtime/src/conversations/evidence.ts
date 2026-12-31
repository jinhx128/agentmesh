import { deliveryFailureReason, type Conversation, type ConversationTransport } from "@agentmesh/core";
import { canGrantPausedDispatch } from "./dispatch-grants.js";
import { responseFailureDetails } from "./response-diagnostic.js";
import { pendingSessionDecisions } from "./session-decisions.js";
import { executionRetryBlocked, workTaskRetryBlocked } from "./message-executions.js";

export function conversationMessageEvidence(conversation: Conversation, message: ConversationTransport["messages"][number], root?: string) {
  const attempts = message.attempts ?? [], latest = attempts.at(-1);
  const code = latest?.code ?? (message.status === "failed" || message.status === "unknown" ? "unknown" : message.status);
  const needsBinding = code === "NATIVE_BINDING_CONFIG_CHANGED";
  const bindingCheck = needsBinding && attempts.every(a => a.state === "failed" && a.unspawned && a.startedAt === null);
  const recipients = message.effectiveParticipantIds ?? message.addressedParticipantIds;
  const pendingDecision = pendingSessionDecisions(conversation).some(decision => decision.messageId === message.id
    || attempts.some(attempt => attempt.id === decision.attemptId) || recipients.includes(decision.participantId));
  const work = message.workItemId ? conversation.work?.find(item => item.goal.id === message.workItemId) : undefined;
  const workClosed = !!work && ["completed", "failed", "cancelled"].includes(work.goal.state);
  const retiredClosing = !!work?.retiredClosingMessageIds?.includes(message.id);
  // Paused conversations still admit an explicitly granted retry of a confirmed-unstarted failure.
  const canDispatch = conversation.state === "active" && !conversation.pendingControl && !conversation.transport?.queue.frozen
    || canGrantPausedDispatch(conversation);
  const canRetry = !pendingDecision && !workClosed && !retiredClosing && !executionRetryBlocked(conversation, message) && !workTaskRetryBlocked(conversation, message) && canDispatch && message.status === "failed" && latest?.state === "failed"
    && latest.unspawned && latest.startedAt === null && (needsBinding ? bindingCheck : attempts.length < 3) && !message.supersededBy
    && !["CONTEXT_LIMIT_REQUIRES_NEW_EPOCH", "HISTORY_SCOPE_DENIED", "PARTICIPANT_NOT_FOUND", "PROFILE_UNAVAILABLE", "RESULT_UNCONFIRMED"].includes(latest?.code ?? "")
    && (message.effectiveParticipantIds ?? message.addressedParticipantIds).length === 1
    && (message.effectiveParticipantIds ?? message.addressedParticipantIds).every(id => conversation.participants.some(p => p.id === id && p.enabled)
      && !conversation.turns?.some(turn => turn.participantId === id && ["starting", "running", "unknown"].includes(turn.state)));
  const failure = root && latest && code === "PROVIDER_RESPONSE_INVALID" ? responseFailureDetails(root, conversation, message.id, latest.id) : undefined;
  return { messageId: message.id, code, attempts, reason: failure?.reason ?? deliveryFailureReason(code), ...(failure?.withheld ? { withheld: failure.withheld } : {}), canRetry: Boolean(canRetry),
    nextAction: pendingDecision ? "answer_session_decision" : canRetry && bindingCheck ? "check_binding" : canRetry ? "retry_unspawned" : code === "resource" ? "permit_recovery" : "inspect_evidence" };
}
