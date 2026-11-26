import { deliveryFailureReason, type Conversation, type ConversationTransport } from "@agentmesh/core";

export function conversationMessageEvidence(conversation: Conversation, message: ConversationTransport["messages"][number]) {
  const attempts = message.attempts ?? [], latest = attempts.at(-1);
  const code = latest?.code ?? (message.status === "failed" || message.status === "unknown" ? "unknown" : message.status);
  const bindingCheck = code === "NATIVE_BINDING_CONFIG_CHANGED" && attempts.every(a => a.state === "failed" && a.unspawned && a.startedAt === null);
  const canRetry = conversation.state === "active" && message.status === "failed" && latest?.state === "failed"
    && latest.unspawned && latest.startedAt === null && (code === "NATIVE_BINDING_CONFIG_CHANGED" ? bindingCheck : attempts.length < 3) && !message.supersededBy && !conversation.pendingControl && !conversation.transport?.queue.frozen
    && !["CONTEXT_LIMIT_REQUIRES_NEW_EPOCH", "HISTORY_SCOPE_DENIED", "PARTICIPANT_NOT_FOUND", "PROFILE_UNAVAILABLE"].includes(latest?.code ?? "")
    && (message.effectiveParticipantIds ?? message.addressedParticipantIds).length === 1
    && (message.effectiveParticipantIds ?? message.addressedParticipantIds).every(id => conversation.participants.some(p => p.id === id && p.enabled)
      && !conversation.turns?.some(turn => turn.participantId === id && ["starting", "running", "unknown"].includes(turn.state)));
  return { messageId: message.id, code, attempts, reason: bindingCheck ? "工具未启动。可以先检查原工具会话，配置一致时会继续处理这条消息。" : deliveryFailureReason(code), canRetry: Boolean(canRetry),
    nextAction: canRetry && bindingCheck ? "check_binding" : canRetry ? "retry_unspawned" : code === "resource" ? "permit_recovery" : "inspect_evidence" };
}
