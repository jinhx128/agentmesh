import { deliveryFailureReason, type Conversation, type ConversationTransport } from "@agentmesh/core";
import { responseFailureReason } from "./response-diagnostic.js";

export function conversationMessageEvidence(conversation: Conversation, message: ConversationTransport["messages"][number], root?: string) {
  const attempts = message.attempts ?? [], latest = attempts.at(-1);
  const code = latest?.code ?? (message.status === "failed" || message.status === "unknown" ? "unknown" : message.status);
  const needsBinding = code === "NATIVE_BINDING_CONFIG_CHANGED" || code === "NATIVE_RESUME_CHECK_UNAVAILABLE";
  const bindingCheck = needsBinding && attempts.every(a => a.state === "failed" && a.unspawned && a.startedAt === null);
  const canRetry = conversation.state === "active" && message.status === "failed" && latest?.state === "failed"
    && latest.unspawned && latest.startedAt === null && (needsBinding ? bindingCheck : attempts.length < 3) && !message.supersededBy && !conversation.pendingControl && !conversation.transport?.queue.frozen
    && !["CONTEXT_LIMIT_REQUIRES_NEW_EPOCH", "HISTORY_SCOPE_DENIED", "PARTICIPANT_NOT_FOUND", "PROFILE_UNAVAILABLE"].includes(latest?.code ?? "")
    && (message.effectiveParticipantIds ?? message.addressedParticipantIds).length === 1
    && (message.effectiveParticipantIds ?? message.addressedParticipantIds).every(id => conversation.participants.some(p => p.id === id && p.enabled)
      && !conversation.turns?.some(turn => turn.participantId === id && ["starting", "running", "unknown"].includes(turn.state)));
  const detail = root && latest && code === "PROVIDER_RESPONSE_INVALID" ? responseFailureReason(root, conversation, message.id, latest.id) : undefined;
  return { messageId: message.id, code, attempts, reason: detail ?? (bindingCheck && code !== "NATIVE_RESUME_CHECK_UNAVAILABLE" ? "工具尚未启动。检查原会话后，可以查看这条消息的恢复选项。" : deliveryFailureReason(code)), canRetry: Boolean(canRetry),
    nextAction: canRetry && bindingCheck ? "check_binding" : canRetry ? "retry_unspawned" : code === "resource" ? "permit_recovery" : "inspect_evidence" };
}
