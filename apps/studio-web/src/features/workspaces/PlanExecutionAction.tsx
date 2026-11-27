import { Button, Text } from "@mantine/core";
import { useRef, useState } from "react";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";
import { StudioApiError } from "../../api/client.js";
import { composerRoute, composerRoutingVersion } from "./composer.js";
import { conversationErrorMessage } from "./errors.js";
import type { ReplyRound, TimelineMessage } from "./reply-rounds.js";

/** A follow-up is a new request referencing the original plan and its completed replies. */
export function planExecutionCommand(conversation: ConversationView, message: TimelineMessage, round?: ReplyRound): ConversationCommand | undefined {
  if (!message.planOnly || message.senderParticipantId || message.internal || message.supersededBy || message.status !== "succeeded") return;
  const executions = round?.executions ?? [];
  if (executions.some(execution => execution.state !== "completed")) return;
  const replies = executions.length ? executions.map(execution => execution.resultMessageId) : message.deliveries?.map(delivery => delivery.state === "succeeded" && delivery.outputMessageId);
  if (!replies?.length || !replies.every((id): id is string => typeof id === "string")) return;
  const participantIds = message.addressedParticipantIds;
  if (!participantIds.length || participantIds.some(id => !conversation.participants.some(member => member.enabled && member.id === id))) return;
  const route = message.routing;
  const { manual } = composerRoute(conversation, participantIds, route?.version === 2 && route.mode === "coordinated" && route.coordinatorSource === "explicit" ? route.coordinatorParticipantId : undefined);
  return { kind: "send", text: `请按第 ${message.sequence} 条请求的方案执行。`, participantIds,
    inputMessageIds: [...new Set([message.id, ...replies])], routingVersion: composerRoutingVersion(conversation),
    ...(manual ? { coordinatorParticipantId: manual } : {}), expectedPrimaryRevision: conversation.primaryRevision,
    ...(conversation.primaryCoordination === undefined ? {} : { expectedPrimaryCoordination: conversation.primaryCoordination }) };
}

export function PlanExecutionAction({ command, revision, disabled, onCommand }: { command: ConversationCommand; revision: number; disabled?: boolean; onCommand: (command: ConversationCommand, revision: number, requestId: string) => Promise<void> }) {
  const submitting = useRef(false), [busy, setBusy] = useState(false), [sent, setSent] = useState(false), [error, setError] = useState<string>();
  const [envelope, setEnvelope] = useState<{ command: ConversationCommand; revision: number; requestId: string }>();
  const submit = async () => {
    if (submitting.current || sent || disabled) return;
    submitting.current = true; setBusy(true); setError(undefined);
    const request = envelope ?? { command, revision, requestId: crypto.randomUUID() };
    try { await onCommand(request.command, request.revision, request.requestId); setSent(true); }
    catch (failure) {
      const rejected = failure instanceof StudioApiError && failure.status && failure.status < 500;
      setEnvelope(rejected ? undefined : request);
      setError(rejected ? conversationErrorMessage(failure) : "尚未收到确认，可用原请求核对结果。");
    }
    finally { submitting.current = false; setBusy(false); }
  };
  return <div className="plan-execution-action"><Button size="compact-xs" variant="light" disabled={sent || disabled} loading={busy} onClick={() => void submit()} title="按成员当前权限发起新的执行请求">{sent ? "已发送执行请求" : envelope ? "核对执行请求" : "按方案执行"}</Button>
    {error && <Text size="xs" c="red" role="alert">{error}</Text>}</div>;
}
