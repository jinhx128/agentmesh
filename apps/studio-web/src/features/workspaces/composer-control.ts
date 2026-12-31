import type { ConversationView } from "@agentmesh/sdk";
import { shouldAutoResumeOnOpen } from "./model.js";

export function composerControl(conversation: ConversationView) {
  if (conversation.state === "deleted") return "deleted";
  if (conversation.pendingControl?.state === "waiting_reconcile") return "reconcile";
  if (conversation.pendingControl) return "stopping";
  if (conversation.state === "paused" || conversation.transport?.queue.frozen) {
    if (shouldAutoResumeOnOpen(conversation)) return "restoring";
    const unknown = conversation.transport?.messages.some(message => message.status === "unknown" || message.classificationAttempts?.some(attempt => attempt.state === "unknown"));
    // Continuing lives under the first resumable message. The composer always creates a new
    // message; while paused that send receives one finite grant and does not wake old work.
    return unknown ? "reconcile" : "send";
  }
  const blockedExecution = (message: NonNullable<ConversationView["transport"]>["messages"][number]) => {
    const execution = conversation.executions?.find(item => item.id === message.executionId || item.rootMessageId === message.id
      || item.closingMessageId === message.id || item.dispositionMessageId === message.id);
    return !!execution && (execution.state === "waiting" || execution.state === "paused" || !!execution.manualClose);
  };
  const running = conversation.executions?.some(execution => execution.state === "active" && !execution.manualClose)
    || conversation.primaryChange?.reasons.some(reason => reason.code === "MEMBER_RUNNING")
    || conversation.transport?.messages.some(message => !message.supersededBy && !blockedExecution(message)
      && (message.status === "queued" || message.status === "running" || message.intentStatus === "classifying"))
    || conversation.work?.some(work => work.goal.state === "active");
  return running ? "pause" : "send";
}
