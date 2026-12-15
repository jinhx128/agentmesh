import { useEffect, useState, type ReactNode } from "react";
import { Alert, Button, Group, Modal, Stack, Text, Textarea } from "@mantine/core";
import type { ConversationCommand, ConversationView, MessageExecution } from "@agentmesh/sdk";
import { attemptCliReason, deliveryExplanation } from "./model.js";
import { conversationErrorMessage } from "./errors.js";
import { RequestCloseAction } from "./RequestCloseAction.js";
import { MessageProgress } from "./MessageProgress.js";
import { ChevronIcon } from "./WorkspaceIcons.js";
import { formatElapsed } from "./elapsed.js";
import { RoundActivity, RoundActivityList, type RoundLog } from "./RoundActivity.js";
import { useReplyFocus } from "./ReplyFocus.js";

export function executionStatusLabel(execution: MessageExecution): string {
  if (execution.manualClose) return "已结束 · 结果未核实";
  if (execution.pendingControl) return "正在停止并核对";
  if (execution.state === "waiting") return execution.waitingReason === "budget" ? "本次执行额度已用尽" : "等待你补充后继续";
  return ({ active: "成员处理中", paused: "已暂停", completed: "已回复", failed: "未完成，请查看执行证据", cancelled: "已取消" })[execution.state];
}

type Message = NonNullable<ConversationView["transport"]>["messages"][number];

export function isOrdinaryRun(e: MessageExecution, conversation: ConversationView, unresolved: boolean) {
  return e.state === "active" && !e.pendingControl && !conversation.pendingControl && conversation.state === "active" && !conversation.transport?.queue.frozen
    && !(unresolved && conversation.requestClosures?.some(c => c.executionId === e.id && c.allowed));
}

export function MessageExecutionStatus({ execution, conversation, messages, onCommand, onDetails, renderEvidence, renderRetry, onSelectReceipt, superseded, log }: {
  messages?: ReadonlyMap<string, Message>; onDetails?: (id: string) => void; renderEvidence?: (id: string, readOnly: boolean, reasonShown?: boolean) => ReactNode; renderRetry?: (id: string, readOnly: boolean) => ReactNode;
  onSelectReceipt?: (id?: string) => void; superseded?: boolean;
  /** The round's 详细记录: when given, it is the only details toggle and holds these details too. */
  log?: RoundLog;
  execution: MessageExecution; conversation: ConversationView; onCommand: (command: ConversationCommand) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>();
  const [replaceConfirm, setReplaceConfirm] = useState(false), [replacementScheduled, setReplacementScheduled] = useState(false);
  const [selectedReceipt, setSelectedReceipt] = useState<string>();
  /** undefined: the default, open only when nothing above explains the failure. */
  const [detailsOpen, setDetailsOpen] = useState<boolean>();
  const [reply, setReply] = useState("");
  const terminal = ["completed", "failed", "cancelled"].includes(execution.state);
  const frozen = !!conversation.pendingControl || conversation.state !== "active" || !!conversation.transport?.queue.frozen;
  const needsReply = execution.state === "waiting" && execution.waitingReason === "user";
  const member = (id: string) => conversation.participants.find(p => p.id === id)?.name ?? "已退出成员";
  const findMessage = (id?: string | null) => id ? messages?.get(id) ?? conversation.transport?.messages.find(m => m.id === id) : undefined;
  const source = findMessage(execution.rootMessageId);
  const closing = findMessage(execution.closingMessageId);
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
  const attempt = (closing?.status === "failed" && closing.attempts?.find(item => item.id === closingDelivery?.turnId)) || source?.attempts?.find(item => item.id === delivery?.turnId);
  // Participation comes from the runtime's receipt-derived record: every addressed member is either
  // listed in nonParticipation or took part, so both counts stay mutually exclusive without the UI
  // re-deriving preflight/adapter state.
  const missing = execution.nonParticipation ?? [];
  const missingNames = missing.map(p => member(p.participantId)).join("、");
  const skippedCount = missing.length;
  const addressed = new Set([execution.ownerParticipantId, ...(source?.addressedParticipantIds
    ?? execution.delegations.flatMap(step => [step.ownerParticipantId, ...(step.reviewerParticipantId ? [step.reviewerParticipantId] : [])]))]);
  // The coordinator is the one member the runtime never lists in nonParticipation: its own receipt
  // decides whether it started. An absent receipt (older records, partial pages) keeps the count.
  const coordinatorStarted = !attempt || !(attempt.unspawned && attempt.startedAt === null && (attempt.state === "failed" || attempt.state === "cancelled"));
  const involvedCount = Math.max(0, addressed.size - skippedCount - (coordinatorStarted ? 0 : 1));
  // "主 Agent 直接完成" only describes a frozen auto round that finished with no assignments.
  const autoRound = source?.routing?.mode === "coordinated" && source.routing.coordinatorAutoParticipation === true;
  const independentRound = execution.delegations.length === 0 && skippedCount > 0 && execution.state === "completed" && autoRound;
  // When several assignments fail, the original message's receipt belongs to the coordinator.
  let detailId: string | undefined = execution.rootMessageId;
  if (closing?.status === "failed") detailId = closing.id;
  else if (failedSteps.length === 1) detailId = failedSteps[0].dispatchMessageId ?? detailId;
  else if (failedSteps.length > 1 && source?.status !== "failed" && source?.status !== "unknown") detailId = undefined;
  if (selectedReceipt && failedSteps.some(step => step.dispatchMessageId === selectedReceipt)) detailId = selectedReceipt;
  const failureCode = execution.state === "failed" ? attempt?.code : undefined;
  const target = conversation.participants.find(p => p.id === execution.ownerParticipantId);
  const unavailable = failureCode === "NATIVE_SESSION_UNAVAILABLE" || failureCode === "NATIVE_BINDING_MISSING";
  const replacementPending = replacementScheduled || !!target?.pendingConfig?.replaceSession || !!attempt && !!target && target.sessionEpoch > attempt.epoch;
  const canReplace = unavailable && !!target?.enabled && !!target.profile && target.sessionEpoch === attempt?.epoch && !target.pendingConfig && !replacementPending;
  const cancellationCode = execution.state === "cancelled" ? attempt?.code : undefined;
  const failedReview = failedSteps.length === 1 && reviewFailure(failedSteps[0]);
  const missingResult = summarized && failedNames ? failedAttempt?.code === "PROVIDER_RESPONSE_INVALID"
    ? `${failedNames} 的${failedReview ? "复核结果" : "回复"}未能解析，本次汇总未包含它的结果。` : failedAttempt?.code === "timeout" ? `${failedNames} 超时，未交回${failedReview ? "复核结论" : "最终回复"}。`
    : `本次汇总缺少 ${failedNames} 的${failedReview ? "复核结果" : "结果"}。` : undefined;
  const route = source?.routing?.mode === "coordinated" ? source.routing : undefined;
  const canCoordinateRetry = !superseded && !execution.manualClose && execution.state === "failed" && failedSteps.length > 0 && !!route;
  const retryMember = route?.version === 2 ? conversation.participants.find(p => p.id === route.coordinatorParticipantId) : undefined;
  const retryUnavailable = route?.version === 2 && !retryMember?.enabled;
  const retryName = route?.version === 2 ? ` ${member(route.coordinatorParticipantId)}` : "主 Agent";
  const retryHelp = retryUnavailable ? "本轮协调者已退出，不能重试此轮分工。" : `由${route?.version === 2 ? `本轮协调者${retryName}` : "当前主 Agent"} 沿用已有回复，协调未完成的分工`;
  const summaryLabel = route?.version === 1 ? "主 Agent 汇总" : "最终汇总";
  const notice = missingResult ?? (execution.manualClose ? `整条请求已人工结束，保留已有结果与原始执行证据，不再生成${summaryLabel}。`
    : unavailable && replacementPending ? "已确认下次发送时换用新会话；当前消息不会自动重发。"
    : failureCode ? deliveryExplanation("failed", failureCode, attempt?.cliError)
    : cancellationCode === "CANCELLED_SESSION_REUSABLE" ? "当前执行已取消；下条消息将继续原工具会话，保留上下文。"
    : cancellationCode === "CANCELLED_SESSION_UNCONFIRMED" ? "当前执行已取消；原工具会话的状态尚未确认，请先核对执行回执。" : undefined);
  const label = failureCode === "NATIVE_BINDING_CONFIG_CHANGED" ? "服务配置与原会话不同，本次未发送"
    : failureCode?.startsWith("NATIVE_BINDING_") ? "未启动，绑定需核对"
    : failureCode === "WORKSPACE_UNAVAILABLE" || failureCode === "WORKSPACE_IDENTITY_CHANGED" ? "未启动，工作空间需核对"
    : failureCode === "PROVIDER_PROTOCOL_INVALID" ? "回复校验未通过"
    : failureCode === "PROVIDER_RESPONSE_INVALID" ? "成员回复格式有误" : executionStatusLabel(execution);
  const retryCoordinated = async () => {
    setBusy(true); setError(undefined);
    try { await onCommand({ kind: "execution.retryCoordinated", executionId: execution.id }); }
    catch (failure) { setError(conversationErrorMessage(failure)); }
    finally { setBusy(false); }
  };
  // What a budget wait ran out of; a coordinated request also keeps one call and some time for its summary.
  const shortOf = (() => {
    const calls = execution.budget.calls >= execution.budget.maxCalls - 1, time = execution.budget.maxDurationMs - execution.budget.elapsedMs < 60000;
    return calls || time ? { calls, time } : { calls: true, time: true };
  })();
  const resume = async () => {
    setBusy(true); setError(undefined);
    try {
      await onCommand({ kind: "execution.control", executionId: execution.id, action: "resume", expectedExecutionRevision: execution.revision,
        ...(needsReply && reply.trim() ? { text: reply.trim() } : {}),
        ...(execution.waitingReason === "budget" ? { allowance: { calls: shortOf.calls ? 8 : 0, durationMs: shortOf.time ? 300000 : 0 } } : {}) });
      setReply("");
    } catch (failure) {
      const code = failure instanceof Error ? failure.message : "";
      setError(code.includes("WAITING_RECONCILE") ? "调用结果尚未确认，请先查看执行证据。" : conversationErrorMessage(failure));
    } finally { setBusy(false); }
  };
  const replace = async () => {
    if (!canReplace || !target?.profile) return;
    setBusy(true); setError(undefined);
    try {
      await onCommand({ kind: "member.config", participantId: target.id, expectedEpoch: target.sessionEpoch, replaceSession: true, profile: target.profile });
      setReplacementScheduled(true); setReplaceConfirm(false);
    } catch (failure) { setError(conversationErrorMessage(failure)); }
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
  const showNotice = !!notice && !compactFailure && !(missingResult && coveredByCli);
  const open = log ? log.open : detailsOpen ?? (!superseded && !showNotice && cliFailures.size === 0);
  const readOnly = !!superseded || !!summarized && failedSteps.some(step => step.dispatchMessageId === detailId);
  useEffect(() => {
    // A failed request reads its receipt up front so a safe retry is offered without opening details.
    if (hasDetails && detailId && (open || (execution.state === "failed" && !readOnly && renderRetry))) onDetails?.(detailId);
  }, [hasDetails, open, detailId, onDetails, execution.state, readOnly, renderRetry]);
  if (execution.state === "completed" && !missingNames && !cliFailures.size) return log ? <RoundActivity {...log}/> : null;
  // Whether the receipt's own explanation would only repeat a reason already on screen.
  const detailStep = failedSteps.find(step => step.dispatchMessageId === detailId);
  const reasonShown = detailStep ? true : detailId === execution.rootMessageId && !!notice && !(compactFailure && failureCode === "PROVIDER_RESPONSE_INVALID");
  const unresolved = source?.status === "unknown" || conversation.primaryChange?.reasons.some(r => r.code === "RESULT_UNKNOWN" && r.messageId === execution.rootMessageId)
    || [...(messages?.values() ?? conversation.transport?.messages ?? [])].some(m => m.executionId === execution.id && (m.status === "unknown" || m.attempts?.some(a => a.state === "unknown")));
  const closure = conversation.requestClosures?.find(item => item.executionId === execution.id);
  if (isOrdinaryRun(execution, conversation, unresolved ?? false)) {
    const progress = execution.delegations.length ? `成员协作 · ${execution.delegations.filter(d => d.state === "done").length}/${execution.delegations.length} 已回复` : "成员处理中";
    return <MessageProgress executionId={execution.id} label={progress}/>;
  }
  const headline = missingResult ? undefined : missingNames && execution.state === "completed" ? `未参与：${missingNames}`
    : execution.state === "failed" && !failureCode && execution.delegations.length ? `未生成最终汇总${failedNames ? ` · ${failedNames} 未完成` : ""}`
    : `${member(execution.ownerParticipantId)} · ${label}`;
  return <div className={`message-execution-status${terminal ? " is-terminal" : ""}`} data-execution-id={execution.id}>
    {(headline || !terminal) && <Group gap="xs" justify="center">{headline && <span>{headline}</span>}
      {!terminal && execution.state !== "active" && <button type="button" className="text-action" disabled={frozen || !!execution.pendingControl || busy} onClick={() => void resume()}>{execution.waitingReason === "budget" ? `再加${[shortOf.calls && " 8 次调用", shortOf.time && " 5 分钟"].filter(Boolean).join(" 和")}并继续` : needsReply && reply.trim() ? "补充并继续" : "继续"}</button>}
    </Group>}
    {needsReply && <Textarea aria-label="补充这条请求" placeholder="补充这条请求，继续原会话上下文" value={reply} onChange={event => setReply(event.currentTarget.value)} autosize minRows={1} maxRows={4} maxLength={65536} disabled={frozen || busy || !!execution.pendingControl}/>}
    {showNotice && <div className="message-session-notice"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7v1"/></svg><span>{notice}</span>{canReplace && <button type="button" className="text-action" disabled={frozen || busy} onClick={() => setReplaceConfirm(true)}>新建工具会话</button>}</div>}
    {shownFailures.size > 0 && <ul className="execution-cli-errors" aria-label="成员报错">{[...shownFailures].map(([reason, ids]) =>
      <li key={reason}><strong>{[...ids].map(member).join("、")}</strong> · {reason}</li>)}</ul>}
    {terminal && <div className="message-execution-actions">
      <button type="button" className="text-action message-execution-details-toggle" aria-expanded={open} aria-controls={`execution-details-${execution.id}`}
        onClick={() => { if (!open) onSelectReceipt?.(readOnly ? undefined : detailId); if (log) log.onToggle(); else setDetailsOpen(!open); }}>{log ? "详细记录" : "查看详情"}<ChevronIcon size={13} open={open}/></button>
      {detailId && renderRetry && renderRetry(detailId, readOnly)}
      {canCoordinateRetry && <button type="button" className="text-action" title={retryHelp} disabled={frozen || busy || !!unresolved || !!execution.retryMessageId || retryUnavailable} onClick={() => void retryCoordinated()}>{execution.retryMessageId ? `已交给${retryName}` : `让${retryName} 重试`}</button>}
      {unresolved && <RequestCloseAction closure={closure} conversation={conversation} onCommand={onCommand} summaryLabel={summaryLabel}/>}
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
    <Text size="xs" title={execution.id}>已用 {execution.budget.calls}/{execution.budget.maxCalls} 次调用 · 本轮参与 {involvedCount} 人{independentRound ? "（主 Agent 直接完成）" : ""}{skippedCount ? ` · 跳过 ${skippedCount} 人` : ""} · 本轮用时 {formatElapsed(execution.budget.elapsedMs)}</Text></div>}
    {error && <Alert color="orange">{error}</Alert>}
    <Modal opened={replaceConfirm} onClose={() => { if (!busy) setReplaceConfirm(false); }} title={`为 ${target?.name ?? "该成员"} 新建工具会话？`} size="var(--studio-dialog-confirm)" centered><Stack><Text size="sm">原工具会话当前无法读取。新会话将在下次发送时启用，旧工具内部的记忆可能无法保留；公开聊天记录与已授权的内容范围保留。当前消息不会自动重发。</Text><Group justify="flex-end"><Button variant="default" disabled={busy} onClick={() => setReplaceConfirm(false)}>保留原会话</Button><Button loading={busy} disabled={!canReplace || frozen} onClick={() => void replace()}>确认新建</Button></Group></Stack></Modal>
  </div>;
}
