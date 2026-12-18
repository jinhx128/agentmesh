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
