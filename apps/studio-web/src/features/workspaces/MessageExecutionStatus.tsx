import { useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Button, Group, Modal, Stack, Text, Textarea } from "@mantine/core";
import type { ConversationCommand, ConversationView, MessageExecution } from "@agentmesh/sdk";
import { attemptCliReason, conversationHasUnresolvedUnknown, deliveryExplanation } from "./model.js";
import { conversationErrorMessage } from "./errors.js";
import { RequestCloseAction } from "./RequestCloseAction.js";
import { MessageProgress } from "./MessageProgress.js";
import { ChevronIcon } from "./WorkspaceIcons.js";
import { formatDurationMs } from "./elapsed.js";
import { RoundActivity, RoundActivityList, type RoundLog } from "./RoundActivity.js";
import { useReplyFocus } from "./ReplyFocus.js";
import { executionBudgetExpansion, executionBudgetLabel } from "./execution-budget.js";

function ExecutionActionRow({ reason, children }: { reason?: ReactNode; children?: ReactNode }) {
  if (!reason && !children) return null;
  return <div className="execution-action-row">
    {reason && <span className="execution-action-state">
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7v1"/></svg>
      <span>{reason}</span>
    </span>}
    {children}
  </div>;
}

/** A paused conversation's active grant admits resume for its own waiting execution only. */
export function dispatchGrantedForRoot(conversation: ConversationView, rootMessageId: string | null | undefined): boolean {
  const queue = conversation.transport?.queue;
  return conversation.state === "paused" && !conversation.pendingControl && queue?.frozen === true && queue.reason === "user"
    && !conversationHasUnresolvedUnknown(conversation)
    && !!rootMessageId && !!conversation.dispatchGrants?.some(grant => grant.state === "active" && grant.rootMessageId === rootMessageId);
}

export function executionStatusLabel(execution: MessageExecution): string {
  if (execution.manualClose) return "已结束 · 结果未核实";
  if (execution.pendingControl) return "正在停止并核对";
  if (execution.state === "waiting") return execution.waitingReason === "budget" ? "额度已用尽" : "等待你补充后继续";
  return ({ active: "成员处理中", paused: "已暂停", completed: "已回复", failed: "未完成，请查看执行证据", cancelled: "已取消" })[execution.state];
}

type Message = NonNullable<ConversationView["transport"]>["messages"][number];

export interface UnstartedFailedMember { participantId: string; messageId: string }

/** Members whose own dispatch failed before start, were later taken over, and never produced a result. */
export function unstartedFailedMembers(execution: MessageExecution, messages: readonly Message[], projected?: UnstartedFailedMember[]): UnstartedFailedMember[] {
  if (execution.state !== "completed" || !execution.delegations.length || execution.delegations.some(step => step.state !== "done")) return [];
  if (projected !== undefined) return projected;
  const found = new Map<string, string>();
  for (const message of messages) {
    if (message.executionId !== execution.id || !message.delegationId) continue;
    if (!execution.delegations.some(step => step.id === message.delegationId)) continue;
    for (const delivery of message.deliveries ?? []) {
      const participantId = delivery.participantId;
      if (participantId === execution.ownerParticipantId) continue;
      const attempt = message.attempts?.find(item => item.id === delivery.turnId);
      if (!attempt || attempt.state !== "failed" || !attempt.unspawned || attempt.startedAt !== null) continue;
      const recovered = messages.some(other => other.id !== message.id && other.executionId === execution.id
        && ((other.senderParticipantId === participantId && other.status === "succeeded")
          || other.deliveries?.some(item => item.participantId === participantId && (item.state === "succeeded" || !!item.outputMessageId))));
      if (recovered) continue;
      if (execution.delegations.some(step => step.ownerParticipantId === participantId && step.state === "done")) continue;
      if (!found.has(participantId)) found.set(participantId, message.id);
    }
  }
  return [...found].map(([participantId, messageId]) => ({ participantId, messageId }));
}

type SessionDecision = NonNullable<ConversationView["sessionDecisions"]>[number];
export function sessionDecisionsForExecution(e: MessageExecution, conversation: ConversationView, messages?: ReadonlyMap<string, Message>) {
  const allMessages = [...(messages?.values() ?? []), ...(conversation.transport?.messages ?? [])];
  const decisions = (conversation.sessionDecisions ?? []).filter(decision => {
    if (decision.executionId) return decision.executionId === e.id;
    if (decision.messageId === e.rootMessageId || decision.messageId === e.closingMessageId) return true;
    if (e.delegations.some(step => step.dispatchMessageId === decision.messageId)) return true;
    return allMessages.find(message => message.id === decision.messageId)?.executionId === e.id;
  });
  return decisions.filter((decision, index) => decisions.findIndex(item => item.attemptId === decision.attemptId) === index);
}
export function SessionDecisionPrompts({ decisions, conversation, onCommand, messages, superseded }: {
  decisions: SessionDecision[]; conversation: ConversationView; onCommand: (command: ConversationCommand) => Promise<void>;
  messages?: ReadonlyMap<string, Message>; superseded?: boolean;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>();
  const [confirmId, setConfirmId] = useState<string>();
  const allMessages = [...(messages?.values() ?? []), ...(conversation.transport?.messages ?? [])];
  const decisionRoot = (decision: SessionDecision) => decision.executionId ? conversation.executions?.find(item => item.id === decision.executionId)?.rootMessageId
    : decision.workItemId ? conversation.work?.find(item => item.goal.id === decision.workItemId)?.authority.originMessageId
    : (() => { const message = allMessages.find(item => item.id === decision.messageId);
      return message?.executionId ? conversation.executions?.find(item => item.id === message.executionId)?.rootMessageId
        : message?.workItemId ? conversation.work?.find(item => item.goal.id === message.workItemId)?.authority.originMessageId : message?.id; })();
  const frozenFor = (decision: SessionDecision) => {
    const granted = dispatchGrantedForRoot(conversation, decisionRoot(decision));
    return !!conversation.pendingControl || (conversation.state !== "active" && !granted)
      || (!!conversation.transport?.queue.frozen && !granted);
  };
  const canDecide = (decision: SessionDecision) => {
    const member = conversation.participants.find(p => p.id === decision.participantId);
    const execution = decision.executionId ? conversation.executions?.find(item => item.id === decision.executionId) : undefined;
    const work = decision.workItemId ? conversation.work?.find(item => item.goal.id === decision.workItemId) : undefined;
    return !!member?.enabled && !!member.profile && member.sessionEpoch === decision.epoch && !member.pendingConfig
      && !frozenFor(decision) && !superseded && !execution?.pendingControl
      && !(work as { pendingControl?: unknown } | undefined)?.pendingControl;
  };
  const canReplace = (decision: SessionDecision) => {
    if (!canDecide(decision)) return false;
    if (decision.executionId) {
      const execution = conversation.executions?.find(item => item.id === decision.executionId);
      if (execution && (execution.state === "paused" || execution.pendingControl)) return false;
    }
    const work = decision.workItemId ? conversation.work?.find(item => item.goal.id === decision.workItemId) : undefined;
    if (work && (work.goal.state !== "active" || (work as { pendingControl?: unknown }).pendingControl)) return false;
    return true;
  };
  const answer = async (decision: SessionDecision, value: "replace" | "cancel") => {
    if (!canDecide(decision)) return;
    setBusy(true); setError(undefined);
    try {
      await onCommand({ kind: "sessionDecision.answer", participantId: decision.participantId, messageId: decision.messageId,
        attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: value });
      setConfirmId(undefined);
    } catch (failure) { setError(conversationErrorMessage(failure)); }
    finally { setBusy(false); }
  };
  const confirming = decisions.find(decision => decision.id === confirmId);
  const confirmingMember = confirming && conversation.participants.find(p => p.id === confirming.participantId);
  if (!decisions.length) return null;
  return <>
    {decisions.map(decision => {
      const member = conversation.participants.find(p => p.id === decision.participantId);
      const allowed = canDecide(decision);
      const prompt = decision.failureCode === "NATIVE_PROFILE_SWITCH_UNSUPPORTED"
        ? `${member?.name ?? "该成员"}：当前工具会话不支持直接切换到新配置，是否为该成员新建工具会话并继续当前消息？`
        : `${member?.name ?? "该成员"}：原工具会话无法读取，是否为该成员新建工具会话并继续当前消息？`;
      return <div key={decision.id} className="message-session-notice"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7v1"/></svg><span>{prompt}旧工具会话里的私有记忆不会带入。</span>
        {allowed && <>{canReplace(decision) && <button type="button" className="text-action" disabled={frozenFor(decision) || busy} onClick={() => setConfirmId(decision.id)}>新建工具会话并继续</button>}
          <button type="button" className="text-action" disabled={frozenFor(decision) || busy} onClick={() => void answer(decision, "cancel")}>{decision.previousConfig ? "取消并恢复原配置" : "取消本次"}</button></>}</div>;
    })}
    {error && <Alert color="orange">{error}</Alert>}
    <Modal opened={!!confirming} onClose={() => { if (!busy) setConfirmId(undefined); }} title={`为 ${confirmingMember?.name ?? "该成员"} 新建工具会话并继续？`} size="var(--studio-dialog-confirm)" centered><Stack><Text size="sm">会立即为该成员新建工具会话，并在原消息上继续本次请求。该成员其他通道的后续消息也会一起使用新会话。新会话看不到旧工具会话内部的私有记忆；公开聊天记录与已授权的内容范围保留。</Text><Group justify="flex-end"><Button variant="default" disabled={busy} onClick={() => setConfirmId(undefined)}>不新建</Button><Button loading={busy} disabled={!confirming || !canReplace(confirming) || frozenFor(confirming)} onClick={() => confirming && void answer(confirming, "replace")}>确认新建并继续</Button></Group></Stack></Modal>
  </>;
}
export function resumePausedExecutionCommand(conversation: ConversationView, execution: MessageExecution,
  resumeTarget?: { rootMessageId: string; executionIds: string[]; isDefault: boolean }, explicitPausedResume = false): ConversationCommand {
  if (conversation.state === "active" && resumeTarget?.executionIds.includes(execution.id))
    return { kind: "execution.control", executionId: execution.id, action: "resume", expectedExecutionRevision: execution.revision };
  return explicitPausedResume && resumeTarget
    ? { kind: "resume", target: { kind: "roots", rootMessageIds: [resumeTarget.rootMessageId] } }
    : { kind: "resume" };
}

export function isOrdinaryRun(e: MessageExecution, conversation: ConversationView, unresolved: boolean, decisions = sessionDecisionsForExecution(e, conversation)) {
  const normal = conversation.state === "active" && !conversation.transport?.queue.frozen;
  // A message sent while paused receives one finite dispatch grant and still runs normally while old work stays frozen.
  const granted = dispatchGrantedForRoot(conversation, e.rootMessageId);
  return e.state === "active" && !e.pendingControl && !conversation.pendingControl && (normal || granted)
    && !decisions.length
    && !unresolved;
}

export function MessageExecutionStatus({ execution, conversation, messages, onCommand, onDetails, renderEvidence, renderRetry, onSelectReceipt, superseded, log, section = "all", closeInRetry = false }: {
  messages?: ReadonlyMap<string, Message>; onDetails?: (id: string) => void; renderEvidence?: (id: string, readOnly: boolean, reasonShown?: boolean) => ReactNode; renderRetry?: (id: string, readOnly: boolean) => ReactNode;
  onSelectReceipt?: (id?: string) => void; superseded?: boolean;
  /** The round's 详细记录: when given, it is the only details toggle and holds these details too. */
  log?: RoundLog;
  /** Split status and retry controls so the round can place retry below the reply content. */
  section?: "all" | "status" | "retry";
  /** The status section is suppressed for summary-only failures, so the retry section owns their close action. */
  closeInRetry?: boolean;
  execution: MessageExecution; conversation: ConversationView; onCommand: (command: ConversationCommand) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>();
  const [selectedReceipt, setSelectedReceipt] = useState<string>();
  const requestedDetail = useRef<string | undefined>(undefined);
  /** undefined: the default, open only when nothing above explains the failure. */
  const [detailsOpen, setDetailsOpen] = useState<boolean>();
  const [reply, setReply] = useState("");
  const terminal = ["completed", "failed", "cancelled"].includes(execution.state);
  const isException = execution.state === "failed" || execution.state === "cancelled" || !!execution.manualClose;
  const granted = dispatchGrantedForRoot(conversation, execution.rootMessageId);
  const unknownBlocked = conversationHasUnresolvedUnknown(conversation);
  const pausedRetryAllowed = conversation.state === "paused" && !conversation.pendingControl && !unknownBlocked
    && conversation.transport?.queue.frozen === true && conversation.transport.queue.reason === "user";
  const frozen = !!conversation.pendingControl || (conversation.state !== "active" && !granted)
    || (!!conversation.transport?.queue.frozen && !granted);
  const retryFrozen = frozen && !pausedRetryAllowed;
  const needsReply = execution.state === "waiting" && execution.waitingReason === "user";
  const member = (id: string) => conversation.participants.find(p => p.id === id)?.name ?? "已退出成员";
  const participantNames = new Map(conversation.participants.map(participant => [participant.id, participant.name]));
  const findMessage = (id?: string | null) => id ? messages?.get(id) ?? conversation.transport?.messages.find(m => m.id === id) : undefined;
  const allMessages = [...(messages?.values() ?? []), ...(conversation.transport?.messages ?? [])];
  const recovery = conversation.executionRecovery;
  const unstartedFailures = unstartedFailedMembers(execution, allMessages,
    recovery ? recovery.partialFailures?.[execution.id] ?? [] : undefined);
  const unstartedFailedNames = unstartedFailures.map(entry => member(entry.participantId)).join("、");
  const completedPartialFailure = execution.state === "completed" && unstartedFailures.length > 0;
  const source = findMessage(execution.rootMessageId);
  const closing = findMessage(execution.closingMessageId);
  const disposition = findMessage(execution.dispositionMessageId);
  const result = findMessage(execution.resultMessageId);
  const summarized = !!execution.closingMessageId && !!execution.resultMessageId && (closing?.deliveries?.some(d => d.outputMessageId === execution.resultMessageId)
    || result?.inputMessageIds?.includes(execution.closingMessageId));
  const failedSteps = execution.delegations.filter(d => d.state === "failed" || d.state === "cancelled");
  const stepAttempt = (step: MessageExecution["delegations"][number], participantId = step.ownerParticipantId) => {
    const dispatch = findMessage(step.dispatchMessageId);
    const delivery = dispatch?.deliveries?.find(item => item.participantId === participantId);
    return dispatch?.attempts?.find(item => item.id === delivery?.turnId);
  };
  // A review that started and failed belongs to the reviewer, not to the member whose work it checked.
  const reviewFailure = (step: MessageExecution["delegations"][number]) => !!step.reviewerParticipantId && step.state === "failed" && !!step.resultMessageId && !step.reviewMessageId;
  const failingParticipant = (step: MessageExecution["delegations"][number]) => reviewFailure(step) ? step.reviewerParticipantId! : step.ownerParticipantId;
  const cliFailures = new Map<string, Set<string>>();
  for (const step of failedSteps) {
    const participantId = failingParticipant(step), receipt = stepAttempt(step, participantId);
    const reason = attemptCliReason(receipt);
    if (!reason || !receipt) continue;
    const ids = cliFailures.get(reason) ?? new Set<string>();
    ids.add(participantId); cliFailures.set(reason, ids);
  }
  const failedAttempt = failedSteps.length === 1 ? stepAttempt(failedSteps[0], failingParticipant(failedSteps[0])) : undefined;
  const failedNames = [...new Set(failedSteps.map(step => member(failingParticipant(step))))].join("、");
  const delivery = source?.deliveries?.find(item => item.participantId === execution.ownerParticipantId);
  const closingDelivery = closing?.deliveries?.find(item => item.participantId === execution.ownerParticipantId);
  const closingFailed = execution.state === "failed" && !!closing && closing.status === "failed" && execution.delegations.length > 0
    && execution.delegations.every(step => step.state === "done");
  const dispositionFailed = execution.state === "failed" && !!disposition && disposition.status === "failed" && !closingFailed;
  const dispositionDelivery = disposition?.deliveries?.find(item => item.participantId === execution.ownerParticipantId);
  // The failure that terminated the round outranks member step failures: closing, then disposition, then the root.
  const closingAttempt = closing?.status === "failed" ? closing.attempts?.find(item => item.id === closingDelivery?.turnId) : undefined;
  const dispositionAttempt = !closingFailed && dispositionFailed ? disposition.attempts?.find(item => item.id === dispositionDelivery?.turnId) : undefined;
  const attempt = closingAttempt || dispositionAttempt || source?.attempts?.find(item => item.id === delivery?.turnId);
  // Participation comes from the runtime's receipt-derived record: every addressed member is either
  // listed in nonParticipation or took part, so both counts stay mutually exclusive without the UI
  // re-deriving preflight/adapter state.
  const missing = execution.nonParticipation ?? [];
  const missingNames = missing.map(p => member(p.participantId)).join("、");
  const skippedCount = missing.length;
  const addressed = new Set([execution.ownerParticipantId, ...(source?.addressedParticipantIds
    ?? execution.delegations.flatMap(step => [step.ownerParticipantId, ...(step.reviewerParticipantId ? [step.reviewerParticipantId] : [])]))]);
  // The coordinator is the one member the runtime never lists in nonParticipation: its own receipts
  // decide whether it started. Look across every coordinator call in this execution, because a call
  // cancelled before start may be followed by a recovery call that succeeds. An absent receipt
  // (older records, partial pages) keeps the count.
  const coordinatorAttempts: NonNullable<Message["attempts"]> = [];
  const seenCoordinatorMessages = new Set<string>();
  for (const message of [...(conversation.transport?.messages ?? []), ...(messages?.values() ?? []), ...(source ? [source] : []), ...(closing ? [closing] : [])]) {
    if (seenCoordinatorMessages.has(message.id)) continue;
    seenCoordinatorMessages.add(message.id);
    if (message.senderParticipantId || message.delegationId || (message.executionId !== execution.id && message.id !== execution.rootMessageId && message.id !== execution.closingMessageId)) continue;
    for (const delivery of message.deliveries ?? []) {
      if (delivery.participantId !== execution.ownerParticipantId) continue;
      const receipt = message.attempts?.find(item => item.id === delivery.turnId);
      if (receipt) coordinatorAttempts.push(receipt);
    }
  }
  const coordinatorStarted = !coordinatorAttempts.length || coordinatorAttempts.some(receipt => !(receipt.unspawned && receipt.startedAt === null && (receipt.state === "failed" || receipt.state === "cancelled")));
  const skippedIds = new Set(missing.map(item => item.participantId));
  const participatingIds = [...addressed]
    .filter(id => !skippedIds.has(id) && (id !== execution.ownerParticipantId || coordinatorStarted));
  const participatingNames = participatingIds.map(member).join("、");
  const involvedCount = participatingIds.length;
  // "主 Agent 直接完成" only describes a frozen auto round that finished with no assignments.
  const autoRound = source?.routing?.mode === "coordinated" && source.routing.coordinatorAutoParticipation === true;
  const independentRound = execution.delegations.length === 0 && skippedCount > 0 && execution.state === "completed" && autoRound && coordinatorStarted;
  // When several assignments fail, the original message's receipt belongs to the coordinator.
  let detailId: string | undefined = execution.rootMessageId;
  if (closing?.status === "failed") detailId = closing.id;
  else if (dispositionFailed) detailId = disposition.id;
  else if (failedSteps.length === 1) detailId = failedSteps[0].dispatchMessageId ?? detailId;
  else if (failedSteps.length > 1 && source?.status !== "failed" && source?.status !== "unknown") detailId = undefined;
  if (selectedReceipt && failedSteps.some(step => step.dispatchMessageId === selectedReceipt)) detailId = selectedReceipt;
  const failureCode = execution.state === "failed" && attempt?.state === "failed" ? attempt.code : undefined;
  const target = conversation.participants.find(p => p.id === execution.ownerParticipantId);
  const sessionDecisions = sessionDecisionsForExecution(execution, conversation, messages);
  const unavailable = failureCode === "NATIVE_SESSION_UNAVAILABLE" || failureCode === "NATIVE_BINDING_MISSING";
  const replacementPending = !!target?.pendingConfig?.replaceSession || !!attempt && !!target && target.sessionEpoch > attempt.epoch;
  const cancellationCode = execution.state === "cancelled" ? attempt?.code : undefined;
  const failedReview = failedSteps.length === 1 && reviewFailure(failedSteps[0]);
  const missingResult = summarized && failedNames ? failedAttempt?.code === "PROVIDER_RESPONSE_INVALID"
    ? `${failedNames} 的${failedReview ? "复核结果" : "回复"}未能解析，本次汇总未包含它的结果。` : failedAttempt?.code === "timeout" ? `${failedNames} 超时，未交回${failedReview ? "复核结论" : "最终回复"}。`
    : `本次汇总缺少 ${failedNames} 的${failedReview ? "复核结果" : "结果"}。`
    : completedPartialFailure ? `本次汇总缺少 ${unstartedFailedNames} 的结果。` : undefined;
  const route = source?.routing?.mode === "coordinated" ? source.routing : undefined;
  const coordinatorFailed = execution.state === "failed" && !execution.delegations.length && source?.status === "failed";
  const canCoordinateRetry = !superseded && !execution.manualClose && !execution.pendingControl && !conversation.pendingControl && !!route
    && (completedPartialFailure || execution.state === "failed" && (failedSteps.length > 0 || coordinatorFailed || closingFailed || dispositionFailed));
  const coordinatorId = route?.version === 2 ? route.coordinatorParticipantId : conversation.primaryParticipantId;
  const retryMember = conversation.participants.find(p => p.id === coordinatorId);
  const retryCandidates = [...new Set(unstartedFailures.map(item => item.participantId))]
    .filter(id => id !== coordinatorId && conversation.participants.some(p => p.id === id && p.enabled));
  const retryUnavailable = !retryMember?.enabled || (completedPartialFailure && retryCandidates.length === 0);
  const retryName = route?.version === 2 ? ` ${member(route.coordinatorParticipantId)}` : "主 Agent";
  const retryHelp = retryUnavailable
    ? completedPartialFailure && !retryCandidates.length ? "未启动任务的成员已退出，不能重新分派。"
      : route?.version === 2 ? "本轮协调者已退出，不能重试此轮分工。" : "主 Agent 已退出，不能重试此轮分工。"
    : completedPartialFailure ? `由${route?.version === 2 ? `本轮协调者${retryName}` : "当前主 Agent"} 重新分派 ${unstartedFailedNames} 未启动的任务，沿用已完成的结果`
    : dispositionFailed ? `由${route?.version === 2 ? `本轮协调者${retryName}` : "当前主 Agent"} 重新处置失败步骤并生成最终汇总，沿用已完成的成员结果`
    : closingFailed ? `由${route?.version === 2 ? `本轮协调者${retryName}` : "当前主 Agent"} 沿用已有成员结果，重新生成最终汇总`
    : coordinatorFailed ? `由${route?.version === 2 ? `本轮协调者${retryName}` : "当前主 Agent"} 重新处理上一条请求`
    : `由${route?.version === 2 ? `本轮协调者${retryName}` : "当前主 Agent"} 沿用已有回复，协调未完成的分工`;
  const summaryLabel = route?.version === 1 ? "主 Agent 汇总" : "最终汇总";
  const coordinatorReplyInvalid = failureCode === "PROVIDER_RESPONSE_INVALID" && (dispositionFailed || closingFailed);
  const notice = missingResult ?? (execution.manualClose ? `此请求已人工结束，保留已有结果与原始执行证据，不再生成${summaryLabel}。`
    : unavailable && replacementPending ? "已确认下次发送时换用新会话；当前消息不会自动重发。"
    : failureCode ? deliveryExplanation("failed", failureCode, attempt?.cliError)
    : cancellationCode === "CANCELLED_SESSION_REUSABLE" ? "当前执行已取消；下条消息将继续原工具会话，保留上下文。"
    : cancellationCode === "CANCELLED_SESSION_UNCONFIRMED" ? "当前执行已取消；原工具会话的状态尚未确认，请先核对执行回执。" : undefined);
  const projectedUnresolved = recovery?.unconfirmedExecutionIds;
  const unconfirmedAttempt = (attempt: { state?: string | null; code?: string | null } | undefined) => attempt?.state === "unknown" || attempt?.code === "RESULT_UNCONFIRMED";
  const unresolved = projectedUnresolved ? projectedUnresolved.includes(execution.id)
    : source?.status === "unknown" || source?.attempts?.some(unconfirmedAttempt)
    || [...(messages?.values() ?? conversation.transport?.messages ?? [])].some(m => (m.executionId === execution.id || m.id === execution.rootMessageId || m.id === execution.closingMessageId || m.id === execution.dispositionMessageId)
      && (m.status === "unknown" || m.attempts?.some(unconfirmedAttempt)));
  const label = execution.manualClose ? executionStatusLabel(execution)
    : execution.pendingControl ? "正在停止并核对"
    : failureCode === "NATIVE_BINDING_CONFIG_CHANGED" ? "服务配置与原会话不同，本次未发送"
    : failureCode?.startsWith("NATIVE_BINDING_") ? "未启动，绑定需核对"
    : failureCode === "WORKSPACE_UNAVAILABLE" || failureCode === "WORKSPACE_IDENTITY_CHANGED" ? "未启动，工作空间需核对"
    : failureCode === "PROVIDER_PROTOCOL_INVALID" ? "回复校验未通过"
    : coordinatorReplyInvalid ? "协调者回复格式有误"
    : failureCode === "PROVIDER_RESPONSE_INVALID" ? "成员回复格式有误"
    : failureCode === "RESULT_UNCONFIRMED" ? "结果未确认" : unresolved ? "结果待核对" : executionStatusLabel(execution);
  const retryCoordinated = async () => {
    setBusy(true); setError(undefined);
    try { await onCommand({ kind: "execution.retryCoordinated", executionId: execution.id }); }
    catch (failure) { setError(conversationErrorMessage(failure)); }
    finally { setBusy(false); }
  };
  const budgetExhausted = execution.budget.calls >= execution.budget.maxCalls || execution.budget.elapsedMs >= execution.budget.maxDurationMs;
  const budgetExpansion = execution.waitingReason === "budget" ? executionBudgetExpansion(execution, participantNames, allMessages) : undefined;
  // A waiting reply whose calls or time already ran out needs the same explicit allowance as budget waiting.
  const replyExpansion = execution.state === "waiting" && execution.waitingReason === "user" && budgetExhausted
    ? executionBudgetExpansion(execution, participantNames, allMessages) : undefined;
  const activeExpansion = budgetExpansion ?? replyExpansion;
  const needsAllowance = execution.waitingReason === "budget" || (execution.state === "waiting" && execution.waitingReason === "user" && budgetExhausted);
  const budgetLabel = executionBudgetLabel(execution, participantNames);
  // What a budget wait ran out of. A call allowance expands one explicit role or member bucket.
  const shortOf = (() => {
    const calls = !!activeExpansion, time = execution.budget.maxDurationMs - execution.budget.elapsedMs < 60000;
    return { calls, time, expansion: activeExpansion };
  })();
  const budgetWaiting = execution.state === "waiting" && execution.waitingReason === "budget" && !terminal;
  const resume = async () => {
    setBusy(true); setError(undefined);
    try {
      await onCommand({ kind: "execution.control", executionId: execution.id, action: "resume", expectedExecutionRevision: execution.revision,
        ...(needsReply && reply.trim() ? { text: reply.trim() } : {}),
        ...(needsAllowance ? { allowance: { calls: shortOf.expansion?.calls ?? 0, durationMs: shortOf.time ? 300000 : 0,
          ...(shortOf.expansion ? { target: shortOf.expansion.target } : {}) } } : {}) });
      setReply("");
    } catch (failure) {
      const code = failure instanceof Error ? failure.message : "";
      setError(code.includes("WAITING_RECONCILE") ? "调用结果尚未确认，请先查看执行证据。" : conversationErrorMessage(failure));
    } finally { setBusy(false); }
  };
  const resumeStatus = conversation.messageRevisionStatus;
  const resumeTarget = resumeStatus?.resumeTargets?.find(target => target.rootMessageId === execution.rootMessageId || target.executionIds.includes(execution.id));
  const legacyTargetSelection = resumeStatus?.resumeTargets === undefined;
  const latestPaused = legacyTargetSelection ? [...(conversation.executions ?? [])].reverse().find(item => item.state === "paused") : undefined;
  // While the conversation stays active each paused execution resumes itself; a conversation
  // resume covers the whole root, so only the primary member execution renders its button.
  const representsTarget = resumeTarget ? (conversation.state === "active" ? resumeTarget.executionIds.includes(execution.id) : resumeTarget.executionIds[0] === execution.id)
    : legacyTargetSelection && (!latestPaused || latestPaused.id === execution.id);
  const explicitPausedResume = !!resumeTarget && !resumeTarget.isDefault;
  const resumableState = conversation.state === "paused"
    || conversation.state === "active" && conversation.transport?.queue.frozen !== true;
  const showPausedResume = resumableState && execution.state === "paused" && !conversation.pendingControl && !unresolved && !unknownBlocked
    && representsTarget && (!resumeStatus?.resumeTargets || !!resumeTarget);
  const resumeConversation = async () => {
    setBusy(true); setError(undefined);
    try {
      await onCommand(resumePausedExecutionCommand(conversation, execution, resumeTarget, explicitPausedResume));
    }
    catch (failure) { setError(conversationErrorMessage(failure)); }
    finally { setBusy(false); }
  };
  const hasDetails = terminal && (execution.state !== "completed" || !!missingNames || cliFailures.size > 0);
  const compactFailure = !attempt?.cliError && (failureCode === "PROVIDER_RESPONSE_INVALID" || failureCode === "NATIVE_BINDING_CONFIG_CHANGED");
  // The reason belongs to the member it happened to: only that member's column shows it.
  const focusedMember = useReplyFocus().participantId;
  const shownFailures = new Map<string, Set<string>>();
  for (const [reason, ids] of cliFailures) {
    const own = focusedMember ? new Set([...ids].filter(id => id === focusedMember)) : ids;
    if (own.size) shownFailures.set(reason, own);
  }
  // Members whose reason is already printed above the details.
  const cliShown = new Set([...shownFailures.values()].flatMap(ids => [...ids]));
  const coveredByCli = failedSteps.length > 0 && failedSteps.every(step => cliShown.has(failingParticipant(step)));
  const movedMissingResult = (isException || completedPartialFailure) && !!missingResult;
  const showNotice = !!notice && !compactFailure && !movedMissingResult && !(missingResult && coveredByCli);
  const open = log ? log.open : detailsOpen ?? (!superseded && !showNotice && cliFailures.size === 0);
  const readOnly = !!superseded || !!summarized && failedSteps.some(step => step.dispatchMessageId === detailId);
  useEffect(() => {
    // A failed request reads its receipt up front so a safe retry is offered without opening details.
    const requestKey = `${execution.id}:${section}:${detailId}`;
    if (section !== "retry" && hasDetails && detailId && (open || (execution.state === "failed" && !readOnly && renderRetry))
      && requestedDetail.current !== requestKey) {
      requestedDetail.current = requestKey;
      onDetails?.(detailId);
    }
  }, [section, hasDetails, open, detailId, onDetails, execution.state, readOnly, renderRetry, execution.id]);
  const closure = conversation.requestClosures?.find(item => item.executionId === execution.id);
  const messageRetry = section !== "status" && detailId && renderRetry ? renderRetry(detailId, readOnly) : null;
  const coordinateRetry = section !== "status" && canCoordinateRetry && !messageRetry ? <Button type="button" size="compact-xs" variant="light" color="red" radius="xl" className="execution-action-button execution-retry-action" title={retryHelp} disabled={retryFrozen || busy || !!unresolved || unknownBlocked || !!execution.retryMessageId || retryUnavailable} onClick={() => void retryCoordinated()}>{execution.retryMessageId ? `已交给${retryName}` : "重试"}</Button> : null;
  const retryControls = <>{messageRetry}{coordinateRetry}</>;
  if (execution.state === "completed" && !missingNames && !cliFailures.size && !completedPartialFailure && !unresolved) return log ? <RoundActivity {...log}/> : null;
  // Whether the receipt's own explanation would only repeat a reason already on screen.
  const detailStep = failedSteps.find(step => step.dispatchMessageId === detailId);
  const reasonShown = detailStep ? true : detailId === execution.rootMessageId && !!notice && !(compactFailure && failureCode === "PROVIDER_RESPONSE_INVALID");
  if (isOrdinaryRun(execution, conversation, unresolved ?? false, sessionDecisions)) {
    const progress = execution.delegations.length ? `成员协作 · ${execution.delegations.filter(d => d.state === "done").length}/${execution.delegations.length} 已回复` : "成员处理中";
    return <MessageProgress executionId={execution.id} label={progress}/>;
  }
  const waitingMemberId = execution.state === "waiting" && execution.waitingReason === "user"
    ? execution.delegations.find(edge => edge.state === "queued" && !edge.dispatchMessageId && edge.resultMessageId)?.ownerParticipantId ?? execution.ownerParticipantId
    : undefined;
  const waitingName = waitingMemberId ? member(waitingMemberId) : undefined;
  const headline = execution.state === "paused" ? (conversation.state === "paused" && !explicitPausedResume ? "会话已暂停" : "此请求已暂停，未自动继续")
    : dispositionFailed ? `未生成最终汇总 · ${failureCode === "PROVIDER_RESPONSE_INVALID" ? "协调者处置回复格式有误" : "协调者处置未完成"}`
    : closingFailed ? `未生成最终汇总${failureCode === "PROVIDER_RESPONSE_INVALID" ? " · 协调者回复格式有误" : ""}`
    : missingResult ? undefined : missingNames && execution.state === "completed" ? `参与：${participatingNames || "无"}`
    : execution.state === "failed" && !failureCode && execution.delegations.length ? `未生成最终汇总${failedNames ? ` · ${failedNames} 未完成` : ""}`
    : `${waitingMemberId ? waitingName : member(execution.ownerParticipantId)} · ${label}`;
  const exceptionReason = isException ? (headline ?? missingResult) : completedPartialFailure ? missingResult : undefined;
  if (section === "retry") {
    const closeAction = closeInRetry && unresolved && closure ? <RequestCloseAction closure={closure} unresolved={unresolved} conversation={conversation} onCommand={onCommand} summaryLabel={summaryLabel}/> : null;
    if (!exceptionReason && !messageRetry && !coordinateRetry && !closeAction) return null;
    return <div className="message-execution-retry"><ExecutionActionRow reason={exceptionReason}>{retryControls}{closeAction}</ExecutionActionRow>{error && <Alert color="orange">{error}</Alert>}</div>;
  }
  return <div className={`message-execution-status${terminal ? " is-terminal" : ""}${budgetWaiting ? " is-budget-wait" : ""}`} data-execution-id={execution.id}>
    {needsReply ? <div className="execution-reply-panel" role="group" aria-label={`回复 ${waitingName} 的追问`}>
      <div className="execution-reply-heading">
        <span className="execution-reply-mark" aria-hidden="true">补</span>
        <span><strong>{waitingName} 需要你补充</strong><small>填写后提交，会从当前请求继续。</small></span>
      </div>
      <div className="execution-reply-composer">
        <Textarea aria-label="回复成员的追问" placeholder="输入需要补充的信息…" value={reply} onChange={event => setReply(event.currentTarget.value)} autosize minRows={1} maxRows={4} maxLength={65536} disabled={frozen || busy || !!execution.pendingControl || unknownBlocked}/>
        <Button size="xs" color="dark" radius="md" loading={busy} disabled={frozen || !!execution.pendingControl || unknownBlocked} onClick={() => void resume()}>{reply.trim() ? "回复并继续" : "继续"}</Button>
      </div>
    </div> : budgetWaiting ? <div className="execution-budget-row">
      {headline && <span className="execution-budget-state">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7v1"/></svg>
        <span>{headline}</span>
      </span>}
      <Button type="button" size="compact-xs" variant="light" color="red" radius="xl" className="execution-budget-resume" disabled={frozen || !!execution.pendingControl || busy || unknownBlocked} onClick={() => void resume()}>继续</Button>
    </div> : execution.state === "paused" ? <ExecutionActionRow reason={headline}>
      {showPausedResume && <Button type="button" size="compact-xs" variant="light" color="red" radius="xl" className="execution-action-button execution-resume-action"
        title={explicitPausedResume ? "显式继续此请求，不会恢复其他历史暂停" : undefined}
        disabled={busy} loading={busy} onClick={() => void resumeConversation()}>{explicitPausedResume ? "继续此请求" : "继续"}</Button>}
    </ExecutionActionRow>
    : !isException && (headline || !terminal) && <Group gap="xs" justify="center">{headline && <span>{headline}</span>}</Group>}
    {showNotice && <div className="message-session-notice"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7v1"/></svg><span>{notice}</span></div>}
    <SessionDecisionPrompts decisions={sessionDecisions} conversation={conversation} onCommand={onCommand} messages={messages} superseded={superseded}/>
    {execution.state === "paused" && unresolved && <div className="message-execution-actions">
      <RequestCloseAction closure={closure} unresolved={unresolved} conversation={conversation} onCommand={onCommand} summaryLabel={summaryLabel}/>
    </div>}
    {!terminal && execution.state !== "paused" && unresolved && <div className="message-execution-actions">
      <RequestCloseAction closure={closure} unresolved={unresolved} conversation={conversation} onCommand={onCommand} summaryLabel={summaryLabel}/>
    </div>}
    {execution.state !== "paused" && shownFailures.size > 0 && <ul className="execution-cli-errors" aria-label="成员报错">{[...shownFailures].map(([reason, ids]) =>
      <li key={reason}><strong>{[...ids].map(member).join("、")}</strong> · {reason}</li>)}</ul>}
    {terminal && <div className="message-execution-actions">
      <button type="button" className="text-action message-execution-details-toggle" aria-expanded={open} aria-controls={`execution-details-${execution.id}`}
        onClick={() => { if (!open) onSelectReceipt?.(readOnly ? undefined : detailId); if (log) log.onToggle(); else setDetailsOpen(!open); }}>{log ? "详细记录" : "查看详情"}<ChevronIcon size={13} open={open}/></button>
      {unresolved && <RequestCloseAction closure={closure} unresolved={unresolved} conversation={conversation} onCommand={onCommand} summaryLabel={summaryLabel}/>}
    </div>}
    {terminal && <div id={`execution-details-${execution.id}`} className={`execution-detail-body${log ? " is-log" : ""}`} hidden={!open}>
    {log && open && <RoundActivityList records={log.records} member={log.member}/>}
    {/* The log already lists each member's steps; keep the member list only for what it adds. */}
    {!!execution.delegations.length && (!log || failedSteps.length > 1 || missing.length > 0) && <ul>{execution.delegations.map(step => {
      const dispatchId = step.dispatchMessageId;
      const failure = reviewFailure(step), failedBy = failingParticipant(step);
      // A reason printed above is not repeated here.
      const receipt = step.state === "failed" && !failure ? stepAttempt(step, step.ownerParticipantId) : undefined;
      const reason = cliShown.has(step.ownerParticipantId) ? undefined : attemptCliReason(receipt) ?? (receipt?.code === "NATIVE_BINDING_CONFIG_CHANGED" ? "工具配置与原会话不匹配，本次未启动"
        : receipt?.code ? deliveryExplanation(receipt.state, receipt.code) : undefined);
      const reviewerReceipt = failure ? stepAttempt(step, step.reviewerParticipantId!) : undefined;
      const reviewerReason = failure && !cliShown.has(step.reviewerParticipantId!) ? attemptCliReason(reviewerReceipt) ?? (reviewerReceipt?.code ? deliveryExplanation(reviewerReceipt.state, reviewerReceipt.code) : undefined) : undefined;
      const state = ({ queued: "排队中", running: "处理中", waiting: "等待成员回复", reviewing: "复核中", changes_requested: "待修改", done: "已回复", failed: "未完成", cancelled: "已取消" })[failure ? "done" : step.state];
      return [<li key={step.id}><strong>{member(step.ownerParticipantId)}</strong> · {state}{step.failureCode === "DELEGATION_DEPENDENCY_FAILED" && "（前置分工未完成）"}
        {reason && <span className="execution-step-reason">{reason}</span>}
        {failedSteps.length > 1 && dispatchId && step.state === "failed" && !failure && onDetails && <button type="button" className="info-inline-action" aria-pressed={detailId === dispatchId}
          aria-label={`查看 ${member(failedBy)} 的回执`} onClick={() => { setSelectedReceipt(dispatchId); onSelectReceipt?.(summarized || superseded ? undefined : dispatchId); }}>查看回执</button>}
      </li>,
      ...(failure ? [<li key={`${step.id}:review`}><strong>{member(step.reviewerParticipantId!)}</strong> · 复核未完成
        {reviewerReason && <span className="execution-step-reason">{reviewerReason}</span>}
        {failedSteps.length > 1 && dispatchId && onDetails && <button type="button" className="info-inline-action" aria-pressed={detailId === dispatchId}
          aria-label={`查看 ${member(step.reviewerParticipantId!)} 的回执`} onClick={() => { setSelectedReceipt(dispatchId); onSelectReceipt?.(summarized || superseded ? undefined : dispatchId); }}>查看回执</button>}
      </li>] : [])];
    })}{missing.filter(item => !execution.delegations.some(step => step.ownerParticipantId === item.participantId)).map(item => <li key={item.participantId}>{member(item.participantId)} · 未参与：{item.reason}</li>)}</ul>}
    {compactFailure && notice && !(failureCode === "PROVIDER_RESPONSE_INVALID" && detailId && renderEvidence) && <p>{notice}</p>}
    {detailId && renderEvidence?.(detailId, readOnly, reasonShown)}
    <Text size="xs" title={execution.id}>{budgetLabel} · 本轮参与 {involvedCount} 人{independentRound ? "（主 Agent 直接完成）" : ""}{skippedCount ? ` · 跳过 ${skippedCount} 人` : ""} · 本轮耗时 {formatDurationMs(execution.budget.elapsedMs)}</Text></div>}
    {section === "all" && (isException || completedPartialFailure) && <div className="message-execution-retry"><ExecutionActionRow reason={exceptionReason}>{retryControls}</ExecutionActionRow></div>}
    {error && <Alert color="orange">{error}</Alert>}
  </div>;
}
