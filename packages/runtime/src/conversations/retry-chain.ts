import type { Conversation } from "@agentmesh/core";

type Message = NonNullable<Conversation["transport"]>["messages"][number];

/** Follow retry links back to the user request that started this chain. */
export function originalRequestMessage(value: Conversation, executionId: string): Message | undefined {
  const seen = new Set<string>();
  let execution = value.executions?.find(e => e.id === executionId);
  while (execution && !seen.has(execution.id)) {
    seen.add(execution.id);
    const root = value.transport?.messages.find(m => m.id === execution!.rootMessageId);
    if (!root) return undefined;
    if (!root.retryOfExecutionId) return root;
    const previous = value.executions?.find(e => e.id === root.retryOfExecutionId);
    if (!previous) return root;
    execution = previous;
  }
  return undefined;
}

/** Members whose own dispatch failed before starting and who never produced a result in a completed round. */
export function completedUnstartedFailures(value: Conversation, execution: NonNullable<Conversation["executions"]>[number]): { participantId: string; messageIds: string[] }[] {
  if (execution.state !== "completed" || !execution.delegations.length || execution.delegations.some(edge => edge.state !== "done")) return [];
  const messages = value.transport?.messages ?? [], failures = new Map<string, string[]>();
  for (const message of messages) {
    if (message.executionId !== execution.id || !message.delegationId) continue;
    if (!execution.delegations.some(edge => edge.id === message.delegationId)) continue;
    for (const delivery of message.deliveries ?? []) {
      const participantId = delivery.participantId;
      if (participantId === execution.ownerParticipantId) continue;
      const attempt = message.attempts?.find(item => item.id === delivery.turnId);
      if (!attempt || attempt.state !== "failed" || !attempt.unspawned || attempt.startedAt !== null) continue;
      const recovered = messages.some(other => other.id !== message.id && other.executionId === execution.id
        && ((other.senderParticipantId === participantId && other.status === "succeeded")
          || other.deliveries?.some(item => item.participantId === participantId && (item.state === "succeeded" || !!item.outputMessageId))));
      if (recovered || execution.delegations.some(edge => edge.ownerParticipantId === participantId && edge.state === "done")) continue;
      const list = failures.get(participantId) ?? [];
      if (!list.includes(message.id)) list.push(message.id);
      failures.set(participantId, list);
    }
  }
  return [...failures].map(([participantId, messageIds]) => ({ participantId, messageIds }));
}
