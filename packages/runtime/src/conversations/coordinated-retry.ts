import { randomUUID } from "node:crypto";
import type { Conversation } from "@agentmesh/core";
import { visibleConversationMessages } from "./context.js";
import { ConversationControlError } from "./control-error.js";
import { freezeMessageRouting } from "./routing.js";
import { assertDelegationWaitGraph } from "./wait-graph.js";

/** Start a new turn with the current primary. The original receipts stay final. */
export function queueCoordinatedRetry(value: Conversation, executionId: string): string {
  const transport = value.transport!;
  const execution = value.executions?.find(e => e.id === executionId);
  const root = transport.messages.find(m => m.id === execution?.rootMessageId);
  if (!execution || !root) throw new ConversationControlError(404, "EXECUTION_NOT_FOUND");
  if (root.supersededBy) throw new ConversationControlError(409, "MESSAGE_SUPERSEDED");
  if (execution.retryMessageId) return execution.retryMessageId;
  if (value.state !== "active" || value.pendingControl || transport.queue.frozen) throw new ConversationControlError(409, "CONVERSATION_NOT_ACTIVE");
  const missing = execution.delegations.filter(d => d.state === "failed" || d.state === "cancelled");
  if (root.routing?.mode !== "coordinated" || !missing.length || execution.state !== "failed" || execution.manualClose || execution.pendingControl
    || value.turns?.some(t => t.executionId === execution.id && ["running", "starting", "unknown"].includes(t.state))) {
    throw new ConversationControlError(409, "EXECUTION_RETRY_UNSAFE");
  }
  const inputs = [...new Set([root.id, execution.resultMessageId, ...execution.delegations.flatMap(d => [d.dispatchMessageId, d.resultMessageId, d.reviewMessageId])].filter((id): id is string => !!id))];
  const availableInputs = inputs.filter(id => transport.messages.find(m => m.id === id)?.status !== "cancelled");
  const primary = value.primaryParticipantId;
  const candidates = [...new Set(missing.map(d => d.ownerParticipantId))].filter(id => id !== primary && value.participants.some(p => p.id === id && p.enabled));
  // A member whose history scope changed may no longer receive the linked turn.
  const eligible = candidates.filter(id => {
    const visible = new Set(visibleConversationMessages(value, id).map(m => m.id));
    return availableInputs.every(source => visible.has(source));
  });
  const text = "请主 Agent 协调重试本轮未完成的分工，沿用已完成的结果。";
  const routing = freezeMessageRouting(value, { kind: "send", text, participantIds: [primary, ...eligible], routingVersion: 1,
    expectedPrimaryRevision: value.primaryRevision, inputMessageIds: availableInputs });
  const id = randomUUID();
  transport.messages.push({ ...routing, id, sequence: transport.messages.length + 1, text, status: "queued", createdAt: new Date().toISOString(),
    routing: { mode: "coordinated", version: 1, coordinatorParticipantId: primary, primaryRevision: value.primaryRevision }, retryOfExecutionId: execution.id });
  assertDelegationWaitGraph(value);
  execution.retryMessageId = id;
  return id;
}
