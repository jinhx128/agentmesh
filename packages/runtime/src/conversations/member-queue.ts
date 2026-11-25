import type { Conversation, ConversationTransport } from "@agentmesh/core";

type Message = ConversationTransport["messages"][number];
export function deliveryStatus(message: Message): Message["status"] {
  const deliveries = message.deliveries ?? [];
  if (deliveries.some(item => item.state === "unknown")) return "unknown";
  if (deliveries.some(item => item.state === "starting" || item.state === "running")) return "running";
  const recipients = message.effectiveParticipantIds ?? message.addressedParticipantIds;
  if (recipients.some(id => !deliveries.some(item => item.participantId === id))) return "queued";
  if (deliveries.some(item => item.state === "failed")) return "failed";
  return deliveries.every(item => item.state === "succeeded") ? "succeeded" : "cancelled";
}

export function coordinatedQueueHolders(value: Conversation) {
  return (value.executions ?? []).filter(e => !e.manualClose && (!["completed", "failed", "cancelled"].includes(e.state) || value.turns?.some(t => t.executionId === e.id && ["starting", "running", "unknown"].includes(t.state))))
    .flatMap(e => {
      const root = value.transport?.messages.find(m => m.id === e.rootMessageId);
      return root?.routing?.mode === "coordinated" ? [{ root, execution: e, participantId: root.routing.coordinatorParticipantId }] : [];
    });
}
/** Tool continuations and delegated steps remain part of the original request's place in the queue. */
export function queueSequence(value: Conversation, message: Message): number {
  if (message.executionId) {
    const execution = value.executions?.find(e => e.id === message.executionId);
    return value.transport?.messages.find(source => source.id === execution?.rootMessageId)?.sequence ?? message.sequence;
  }
  const work = message.internal ? value.work?.find(work => work.goal.id === message.workItemId) : undefined;
  if (!work) return message.sequence;
  return value.transport?.messages.find(source => source.id === work.authority.originMessageId)?.sequence ?? message.sequence;
}

export function queueRecipients(value: Conversation, message: Message): string[] {
  const work = value.work?.find(work => work.goal.id === message.workItemId);
  const task = work?.tasks.find(task => task.id === message.taskId);
  return work ? [task ? (message.reviewTask ? task.reviewerId! : task.ownerId!) : work.authority.coordinatorParticipantId]
    : message.effectiveParticipantIds ?? message.addressedParticipantIds;
}

/** A delivery is ordered only against earlier messages for this member, including unresolved routing. */
export function isMemberQueueHead(value: Conversation, message: Message, participantId: string): boolean {
  const sequence = queueSequence(value, message);
  if (coordinatedQueueHolders(value).some(holder => holder.participantId === participantId && holder.root.id !== (message.executionId ? value.executions?.find(e => e.id === message.executionId)?.rootMessageId : message.id))) return false;
  return !(value.transport?.messages ?? []).some(previous => {
    if (previous.senderParticipantId || previous.status === "cancelled") return false;
    const earlier = queueSequence(value, previous);
    if (earlier > sequence || earlier === sequence && previous.sequence >= message.sequence || !queueRecipients(value, previous).includes(participantId)) return false;
    if (["pending", "classifying", "needs_user_choice"].includes(previous.intentStatus ?? "")) return true;
    if (previous.intentStatus === "failed" || !["queued", "running", "unknown"].includes(previous.status)) return false;
    const work = value.work?.find(work => work.goal.id === previous.workItemId);
    if (work && ["completed", "cancelled", "failed"].includes(work.goal.state)) return false;
    if (previous.executionId && value.executions?.find(e => e.id === previous.executionId)?.state !== "active") return false;
    const delivery = previous.deliveries?.find(delivery => delivery.participantId === participantId);
    return !delivery || ["starting", "running", "unknown"].includes(delivery.state);
  });
}
