import { randomUUID } from "node:crypto";
import type { Conversation } from "@agentmesh/core";
import { visibleConversationMessages } from "./context.js";
import { ConversationControlError } from "./control-error.js";
import { assertRoutingInputsVisible, freezeMessageRouting } from "./routing.js";
import { assertDelegationWaitGraph } from "./wait-graph.js";
import { originalRequestMessage } from "./retry-chain.js";

/** Retry the frozen v2 coordinator; retain the legacy v1 primary retry contract. The original receipts stay final. */
export function queueCoordinatedRetry(value: Conversation, executionId: string): string {
  const transport = value.transport!;
  const execution = value.executions?.find(e => e.id === executionId);
  const root = transport.messages.find(m => m.id === execution?.rootMessageId);
  if (!execution || !root) throw new ConversationControlError(404, "EXECUTION_NOT_FOUND");
  if (root.supersededBy) throw new ConversationControlError(409, "MESSAGE_SUPERSEDED");
  if (execution.superseded) throw new ConversationControlError(409, "MESSAGE_SUPERSEDED");
  if (execution.retryMessageId) return execution.retryMessageId;
  if (value.state !== "active" || value.pendingControl || transport.queue.frozen) throw new ConversationControlError(409, "CONVERSATION_NOT_ACTIVE");
  const missing = execution.delegations.filter(d => d.state === "failed" || d.state === "cancelled");
  // A coordinator that failed before creating any member step still leaves a user request to retry.
  const coordinatorFailure = !missing.length && !execution.delegations.length && execution.state === "failed"
    && execution.resultMessageId === null && root.status === "failed";
  if (root.routing?.mode !== "coordinated" || (!missing.length && !coordinatorFailure) || execution.state !== "failed" || execution.manualClose || execution.pendingControl
    || value.turns?.some(t => t.executionId === execution.id && ["running", "starting", "unknown"].includes(t.state))) {
    throw new ConversationControlError(409, "EXECUTION_RETRY_UNSAFE");
  }
  const original = originalRequestMessage(value, execution.id) ?? root;
  const inputs = [...new Set([original.id, root.id, execution.resultMessageId, ...execution.delegations.flatMap(d => [d.dispatchMessageId, d.resultMessageId, d.reviewMessageId])].filter((id): id is string => !!id))];
  const availableInputs = inputs.filter(id => transport.messages.find(m => m.id === id)?.status !== "cancelled");
  const frozen = root.routing.version === 2 ? root.routing : undefined;
  const coordinator = frozen?.coordinatorParticipantId ?? value.primaryParticipantId;
  if (!value.participants.some(p => p.id === coordinator && p.enabled)) throw new ConversationControlError(409, "ROUND_COORDINATOR_UNAVAILABLE");
  const candidates = [...new Set(missing.map(d => d.ownerParticipantId))].filter(id => id !== coordinator && value.participants.some(p => p.id === id && p.enabled));
  // Every still-enabled member is addressed again: the retry message becomes their new root, and a
  // delegated child only carries the history it may read, so an old scope mismatch must not exclude it.
  const eligible = candidates;
  const text = frozen ? "请本轮协调成员重试未完成的分工，沿用已完成的结果。" : "请主 Agent 协调重试本轮未完成的分工，沿用已完成的结果。";
  const coordinatorFailureText = `请重试第 ${original.sequence} 条请求（ID：${original.id}）；上次协调者调用未产出结果。`;
  const messageText = coordinatorFailure ? coordinatorFailureText : text;
  const enabledParticipants = new Set(value.participants.filter(p => p.enabled).map(p => p.id));
  const selected = coordinatorFailure
    ? [...new Set([...root.addressedParticipantIds.filter(id => enabledParticipants.has(id)), coordinator])]
    : [coordinator, ...eligible];
  assertRoutingInputsVisible(value, [coordinator], availableInputs);
  const routing = frozen ? { addressedParticipantIds: selected, effectiveParticipantIds: [coordinator], recipientSource: "explicit" as const,
    primaryRevision: frozen.primaryRevision, routing: frozen, inputMessageIds: availableInputs }
    : freezeMessageRouting(value, { kind: "send", text: messageText, participantIds: selected, routingVersion: 1,
      expectedPrimaryRevision: value.primaryRevision, inputMessageIds: availableInputs }, { coordinatorAutoParticipation: false });
  const id = randomUUID();
  transport.messages.push({ ...routing, id, sequence: transport.messages.length + 1, text: messageText, status: "queued", createdAt: new Date().toISOString(),
    retryOfExecutionId: execution.id });
  assertDelegationWaitGraph(value);
  execution.retryMessageId = id;
  return id;
}
