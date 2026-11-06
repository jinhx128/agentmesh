import { deliveryFailureReason, type Conversation, type ConversationTransport } from "@agentmesh/core";

export function conversationMessageEvidence(conversation: Conversation, message: ConversationTransport["messages"][number]) {
  const attempts = message.attempts ?? [], latest = attempts.at(-1);
  const code = latest?.code ?? (message.status === "failed" || message.status === "unknown" ? "unknown" : message.status);
  const canRetry = conversation.state === "active" && message.status === "failed" && latest?.state === "failed"
    && latest.unspawned && latest.startedAt === null && attempts.length < 3 && !conversation.transport?.queue.frozen
    && !["CONTEXT_LIMIT_REQUIRES_NEW_EPOCH", "HISTORY_SCOPE_DENIED", "PARTICIPANT_NOT_FOUND", "PROFILE_UNAVAILABLE"].includes(latest?.code ?? "")
    && (message.effectiveParticipantIds ?? message.addressedParticipantIds).length === 1
    && (message.effectiveParticipantIds ?? message.addressedParticipantIds).every(id => conversation.participants.some(p => p.id === id && p.enabled)
      && !conversation.turns?.some(turn => turn.participantId === id && ["starting", "running", "unknown"].includes(turn.state)));
  return { messageId: message.id, code, attempts, reason: deliveryFailureReason(code), canRetry: Boolean(canRetry),
    nextAction: canRetry ? "retry_unspawned" : code === "resource" ? "permit_recovery" : "inspect_evidence" };
}
