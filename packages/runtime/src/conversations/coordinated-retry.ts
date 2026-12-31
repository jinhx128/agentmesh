import { randomUUID } from "node:crypto";
import type { Conversation, ConversationExecution } from "@agentmesh/core";
import { visibleConversationMessages } from "./context.js";
import { ConversationControlError } from "./control-error.js";
import { canGrantPausedDispatch, grantMessageDispatch, hasUnresolvedDispatchUnknown } from "./dispatch-grants.js";
import { queueDispositionRetry } from "./message-executions.js";
import { assertRoutingInputsVisible, freezeMessageRouting } from "./routing.js";
import { assertDelegationWaitGraph } from "./wait-graph.js";
import { completedUnstartedFailures, originalRequestMessage } from "./retry-chain.js";

export function queueCoordinatedRetry(value: Conversation, executionId: string): string {
  const transport = value.transport!;
  const execution = value.executions?.find(e => e.id === executionId);
  const root = transport.messages.find(m => m.id === execution?.rootMessageId);
  if (!execution || !root) throw new ConversationControlError(404, "EXECUTION_NOT_FOUND");
  if (root.supersededBy) throw new ConversationControlError(409, "MESSAGE_SUPERSEDED");
  if (execution.superseded) throw new ConversationControlError(409, "MESSAGE_SUPERSEDED");
  if (execution.retryMessageId) return execution.retryMessageId;
  const pausedRetry = canGrantPausedDispatch(value);
  if ((!pausedRetry && (value.state !== "active" || transport.queue.frozen)) || value.pendingControl) throw new ConversationControlError(409, "CONVERSATION_NOT_ACTIVE");
  const completedFailures = completedUnstartedFailures(value, execution);
  const missing = execution.delegations.filter(d => d.state === "failed" || d.state === "cancelled");
  // A coordinator that failed before creating any member step still leaves a user request to retry.
  const coordinatorFailure = !missing.length && !execution.delegations.length && execution.state === "failed"
    && execution.resultMessageId === null && root.status === "failed";
  const closing = execution.closingMessageId ? transport.messages.find(m => m.id === execution.closingMessageId) : undefined;
  // Every assignment finished; only the final summary call failed, so only that step is retried.
  const closingFailure = !missing.length && execution.delegations.length > 0 && execution.delegations.every(d => d.state === "done")
    && execution.state === "failed" && closing?.status === "failed";
  const disposition = execution.dispositionMessageId ? transport.messages.find(m => m.id === execution.dispositionMessageId) : undefined;
  const dispositionDelivery = disposition?.deliveries?.find(item => item.participantId === execution.ownerParticipantId);
  const dispositionAttempt = disposition?.attempts?.find(item => item.id === dispositionDelivery?.turnId) ?? disposition?.attempts?.at(-1);
  // Only a disposition reply rejected by response validation is retried in place; other failures
  // keep the original new-round coordinator retry.
  const dispositionFailure = !closingFailure && execution.state === "failed" && execution.delegations.length > 0
    && execution.delegations.every(d => ["done", "failed", "cancelled"].includes(d.state)) && execution.delegations.some(d => d.state === "failed")
    && !!disposition && disposition.status === "failed" && dispositionAttempt?.code === "PROVIDER_RESPONSE_INVALID";
  const unconfirmed = value.turns?.some(turn => {
    if (turn.executionId !== execution.id) return false;
    if (turn.state === "unknown" || turn.failureCode === "RESULT_UNCONFIRMED") return true;
    const message = transport.messages.find(item => item.id === turn.messageId);
    const attempt = message?.attempts?.find(item => item.id === turn.id);
    return attempt?.state === "unknown" || attempt?.code === "RESULT_UNCONFIRMED";
  }) || transport.messages.some(message => (message.executionId === execution.id || message.id === execution.rootMessageId || message.id === execution.closingMessageId || message.id === execution.dispositionMessageId)
    && (message.status === "unknown" || message.attempts?.some(item => item.state === "unknown" || item.code === "RESULT_UNCONFIRMED")
      || message.deliveries?.some(item => item.state === "unknown")));
  if (unconfirmed || hasUnresolvedDispatchUnknown(value) || root.routing?.mode !== "coordinated" || (!missing.length && !coordinatorFailure && !closingFailure && !dispositionFailure && !completedFailures.length) || (execution.state !== "failed" && !completedFailures.length) || execution.manualClose || execution.pendingControl
    || value.turns?.some(t => t.executionId === execution.id && ["running", "starting", "unknown"].includes(t.state))) {
    throw new ConversationControlError(409, "EXECUTION_RETRY_UNSAFE");
  }
  if (dispositionFailure) {
    if (!value.participants.some(p => p.id === execution.ownerParticipantId && p.enabled)) throw new ConversationControlError(409, "ROUND_COORDINATOR_UNAVAILABLE");
    const id = queueDispositionRetry(value, execution);
    // The retried disposition message belongs to the same root; paused dispatch needs its grant.
    if (pausedRetry) grantMessageDispatch(value, execution.rootMessageId);
    return id;
  }
  const original = originalRequestMessage(value, execution.id) ?? root;
  const inputs = [...new Set([original.id, root.id, execution.resultMessageId, ...execution.delegations.flatMap(d => [d.dispatchMessageId, d.resultMessageId, d.reviewMessageId]), ...completedFailures.flatMap(item => item.messageIds)].filter((id): id is string => !!id))];
  const availableInputs = inputs.filter(id => transport.messages.find(m => m.id === id)?.status !== "cancelled");
  const frozen = root.routing.version === 2 ? root.routing : undefined;
  const coordinator = frozen?.coordinatorParticipantId ?? value.primaryParticipantId;
  if (!value.participants.some(p => p.id === coordinator && p.enabled)) throw new ConversationControlError(409, "ROUND_COORDINATOR_UNAVAILABLE");
  const failingParticipant = (edge: ConversationExecution["delegations"][number]) =>
    edge.reviewerParticipantId && edge.state === "failed" && !!edge.resultMessageId && !edge.reviewMessageId ? edge.reviewerParticipantId : edge.ownerParticipantId;
  const failedOwners = completedFailures.length ? completedFailures.map(item => item.participantId) : missing.map(failingParticipant);
  const candidates = [...new Set(failedOwners)].filter(id => id !== coordinator && value.participants.some(p => p.id === id && p.enabled));
  if (completedFailures.length && !candidates.length) throw new ConversationControlError(409, "ROUND_COORDINATOR_UNAVAILABLE");
  // Every still-enabled member is addressed again: the retry message becomes their new root, and a
  // delegated child only carries the history it may read, so an old scope mismatch must not exclude it.
  const eligible = candidates;
  const text = frozen ? "请本轮协调成员重试未完成的分工，沿用已完成的结果。" : "请主 Agent 协调重试本轮未完成的分工，沿用已完成的结果。";
  const coordinatorFailureText = `请重试第 ${original.sequence} 条请求（ID：${original.id}）；上次协调者调用未产出结果。`;
  const retryMemberNames = candidates.map(id => value.participants.find(p => p.id === id)?.name ?? id).join("、");
  const messageText = coordinatorFailure ? coordinatorFailureText
    : closingFailure ? "请本轮协调者沿用已完成的分工结果，重新生成最终汇总。"
    : completedFailures.length ? `请本轮协调成员重试未启动的成员分工（${retryMemberNames}），沿用已完成的结果。` : text;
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
  if (pausedRetry) grantMessageDispatch(value, id);
  assertDelegationWaitGraph(value);
  execution.retryMessageId = id;
  return id;
}
