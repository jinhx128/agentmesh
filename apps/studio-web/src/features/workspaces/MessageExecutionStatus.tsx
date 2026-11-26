import { useState, type ReactNode } from "react";
import { Alert, Button, Group, Modal, Stack, Text, Textarea } from "@mantine/core";
import type { ConversationCommand, ConversationView, MessageExecution } from "@agentmesh/sdk";
import { deliveryExplanation } from "./model.js";
import { conversationErrorMessage } from "./errors.js";
import { RequestCloseAction } from "./RequestCloseAction.js";

export function executionStatusLabel(execution: MessageExecution): string {
  if (execution.manualClose) return "已结束 · 结果未核实";
  if (execution.pendingControl) return "正在停止并核对";
  if (execution.state === "waiting") return execution.waitingReason === "budget" ? "本次执行额度已用尽" : "等待你补充后继续";
  return ({ active: "成员处理中", paused: "已暂停", completed: "已回复", failed: "未完成，请查看执行证据", cancelled: "已取消" })[execution.state];
}

type Message = NonNullable<ConversationView["transport"]>["messages"][number];

export function MessageExecutionStatus({ execution, conversation, messages, onCommand, onDetails, renderEvidence }: {
  messages?: ReadonlyMap<string, Message>; onDetails?: (id: string, readOnly?: boolean) => void; renderEvidence?: (id: string) => ReactNode;
  execution: MessageExecution; conversation: ConversationView; onCommand: (command: ConversationCommand) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false), [confirm, setConfirm] = useState(false), [error, setError] = useState<string>();
  const [replaceConfirm, setReplaceConfirm] = useState(false), [replacementScheduled, setReplacementScheduled] = useState(false);
  const [selectedReceipt, setSelectedReceipt] = useState<string>();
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
  const stepAttempt = (step: MessageExecution["delegations"][number]) => {
    const dispatch = findMessage(step.dispatchMessageId);
    const delivery = dispatch?.deliveries?.find(item => item.participantId === step.ownerParticipantId || item.participantId === step.reviewerParticipantId);
    return dispatch?.attempts?.find(item => item.id === delivery?.turnId);
  };
  const failedAttempt = failedSteps.length === 1 ? stepAttempt(failedSteps[0]) : undefined;
  const failedNames = [...new Set(failedSteps.map(d => member(d.ownerParticipantId)))].join("、");
  const missingNames = execution.nonParticipation?.map(p => member(p.participantId)).join("、");
  // When several assignments fail, the original message's receipt belongs to the coordinator.
  let detailId: string | undefined = execution.rootMessageId;
  if (closing?.status === "failed") detailId = closing.id;
  else if (failedSteps.length === 1) detailId = failedSteps[0].dispatchMessageId ?? detailId;
  else if (failedSteps.length > 1 && source?.status !== "failed" && source?.status !== "unknown") detailId = undefined;
  if (selectedReceipt && failedSteps.some(step => step.dispatchMessageId === selectedReceipt)) detailId = selectedReceipt;
  const delivery = source?.deliveries?.find(item => item.participantId === execution.ownerParticipantId);
  const attempt = source?.attempts?.find(item => item.id === delivery?.turnId);
  const failureCode = execution.state === "failed" ? attempt?.code : undefined;
  const target = conversation.participants.find(p => p.id === execution.ownerParticipantId);
  const unavailable = failureCode === "NATIVE_SESSION_UNAVAILABLE" || failureCode === "NATIVE_BINDING_MISSING";
  const replacementPending = replacementScheduled || !!target?.pendingConfig?.replaceSession || !!attempt && !!target && target.sessionEpoch > attempt.epoch;
  const canReplace = unavailable && !!target?.enabled && !!target.profile && target.sessionEpoch === attempt?.epoch && !target.pendingConfig && !replacementPending;
  const cancellationCode = execution.state === "cancelled" ? attempt?.code : undefined;
  const missingResult = summarized && failedNames ? failedAttempt?.code === "PROVIDER_RESPONSE_INVALID"
    ? `${failedNames} 的回复未能解析，本次汇总未包含它的结果。` : `本次汇总缺少 ${failedNames} 的结果。` : undefined;
  const notice = missingResult ?? (execution.manualClose ? "整条请求已人工结束，保留已有结果与原始执行证据，不再生成主 Agent 汇总。"
    : unavailable && replacementPending ? "已确认下次发送时启用新工具会话；当前消息不会自动重发。"
    : failureCode ? deliveryExplanation("failed", failureCode)
    : cancellationCode === "CANCELLED_SESSION_REUSABLE" ? "当前执行已取消；下条消息将继续原工具会话，保留上下文。"
    : cancellationCode === "CANCELLED_SESSION_UNCONFIRMED" ? "当前执行已取消；原工具会话的状态尚未确认，请先核对执行回执。" : undefined);
  const label = failureCode === "NATIVE_BINDING_CONFIG_CHANGED" ? "原工具会话的配置已变化，本次未启动"
    : failureCode?.startsWith("NATIVE_BINDING_") ? "未启动，绑定需核对"
    : failureCode === "WORKSPACE_UNAVAILABLE" || failureCode === "WORKSPACE_IDENTITY_CHANGED" ? "未启动，工作空间需核对"
    : failureCode === "PROVIDER_PROTOCOL_INVALID" ? "回复校验未通过"
    : failureCode === "PROVIDER_RESPONSE_INVALID" ? "成员回复格式有误" : executionStatusLabel(execution);
  const execute = async (action: "resume" | "cancel") => {
    setBusy(true); setError(undefined);
    try {
      await onCommand({ kind: "execution.control", executionId: execution.id, action, expectedExecutionRevision: execution.revision,
        ...(action === "resume" && needsReply && reply.trim() ? { text: reply.trim() } : {}),
        ...(action === "resume" && execution.waitingReason === "budget" ? { allowance: { calls: 8, durationMs: 300000 } } : {}) });
      setConfirm(false);
      if (action === "resume") setReply("");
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
  if (execution.state === "completed" && !missingNames) return null;
  const detailCode = detailId === execution.rootMessageId ? failureCode ?? cancellationCode
    : failedSteps.length === 1 && detailId === failedSteps[0].dispatchMessageId ? failedAttempt?.code : undefined;
  const compactFailure = failureCode === "PROVIDER_RESPONSE_INVALID" || failureCode === "NATIVE_BINDING_CONFIG_CHANGED";
  const unresolved = source?.status === "unknown" || conversation.primaryChange?.reasons.some(r => r.code === "RESULT_UNKNOWN" && r.messageId === execution.rootMessageId)
    || [...(messages?.values() ?? conversation.transport?.messages ?? [])].some(m => m.executionId === execution.id && (m.status === "unknown" || m.attempts?.some(a => a.state === "unknown")));
  const inProgress = execution.state === "active" && !execution.pendingControl && execution.delegations.length > 0;
  const headline = missingResult ? undefined : missingNames && execution.state === "completed" ? `未参与：${missingNames}`
    : execution.state === "failed" && !failureCode && execution.delegations.length ? `未生成最终汇总${failedNames ? ` · ${failedNames} 未完成` : ""}`
    : inProgress ? `成员协作 · ${execution.delegations.filter(d => d.state === "done").length}/${execution.delegations.length} 已回复` : `${member(execution.ownerParticipantId)} · ${label}`;
  return <div className={`message-execution-status${terminal ? " is-terminal" : ""}`} data-execution-id={execution.id}>
    {(headline || !terminal) && <Group gap="xs" justify="center">{headline && <span>{headline}</span>}
      {!terminal && <>
        {execution.state !== "active" && <Button size="compact-xs" variant="subtle" disabled={frozen || !!execution.pendingControl || busy} onClick={() => void execute("resume")}>{execution.waitingReason === "budget" ? "增加8次调用/5分钟额度并继续" : needsReply && reply.trim() ? "补充并继续" : "继续"}</Button>}
        <Button size="compact-xs" variant="subtle" color="gray" disabled={frozen || !!execution.pendingControl || busy} onClick={() => setConfirm(true)}>取消本次请求</Button>
      </>}
    </Group>}
    {needsReply && <Textarea aria-label="补充这条请求" placeholder="补充这条请求，继续原会话上下文" value={reply} onChange={event => setReply(event.currentTarget.value)} autosize minRows={1} maxRows={4} maxLength={65536} disabled={frozen || busy || !!execution.pendingControl}/>}
    {notice && !compactFailure && <div className="message-session-notice"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7v1"/></svg><span>{notice}</span>{canReplace && <Button size="compact-xs" variant="subtle" disabled={frozen || busy} onClick={() => setReplaceConfirm(true)}>新建工具会话</Button>}</div>}
    {unresolved && <RequestCloseAction closure={conversation.requestClosures?.find(item => item.executionId === execution.id)} conversation={conversation} onCommand={onCommand}/>}
    {terminal && <details onToggle={e => { if (e.currentTarget.open && detailId) onDetails?.(detailId, summarized && failedSteps.some(step => step.dispatchMessageId === detailId)); }}><summary>查看详情</summary>
    <div className="execution-detail-body">
    {!!execution.delegations.length && <ul>{execution.delegations.map(step => {
      const dispatchId = step.dispatchMessageId;
      const receipt = step.state === "failed" ? stepAttempt(step) : undefined;
      const reason = receipt?.code === "NATIVE_BINDING_CONFIG_CHANGED" ? "工具配置与原会话不匹配，本次未启动"
        : receipt?.code ? deliveryExplanation(receipt.state, receipt.code) : undefined;
      const state = ({ queued: "排队中", running: "处理中", waiting: "等待成员回复", reviewing: "复核中", changes_requested: "待修改", done: "已回复", failed: "未完成", cancelled: "已取消" })[step.state];
      return <li key={step.id}><strong>{member(step.ownerParticipantId)}</strong> · {state}{step.failureCode === "DELEGATION_DEPENDENCY_FAILED" && "（前置分工未完成）"}
        {reason && <span className="execution-step-reason">{reason}</span>}
        {failedSteps.length > 1 && dispatchId && step.state === "failed" && onDetails && <button type="button" className="info-inline-action" aria-pressed={detailId === dispatchId}
          aria-label={`查看 ${member(step.ownerParticipantId)} 的回执`} onClick={() => { setSelectedReceipt(dispatchId); onDetails(dispatchId, summarized); }}>查看回执</button>}
      </li>;
    })}{execution.nonParticipation?.map(item => <li key={item.participantId}>{member(item.participantId)} · 未参与：{item.reason}</li>)}</ul>}
    {compactFailure && notice && <p>{notice}</p>}
    {detailCode && <code>{detailCode}</code>}
    {detailId && renderEvidence?.(detailId)}
    <Text size="xs">已用执行额度 {execution.budget.calls}/{execution.budget.maxCalls} 次 · 累计耗时 {Math.ceil(execution.budget.elapsedMs / 1000)} 秒 · {execution.id}</Text></div></details>}
    {error && <Alert color="orange">{error}</Alert>}
    <Modal opened={confirm} onClose={() => setConfirm(false)} title="取消本次请求？" size="var(--studio-dialog-confirm)" centered><Stack><Text>参与这条请求的成员将停止处理它，其他请求可以继续。已产生的文件改动和执行记录会保留。</Text><Group justify="flex-end"><Button variant="default" onClick={() => setConfirm(false)}>保留请求</Button><Button color="orange" loading={busy} onClick={() => void execute("cancel")}>取消请求</Button></Group></Stack></Modal>
    <Modal opened={replaceConfirm} onClose={() => { if (!busy) setReplaceConfirm(false); }} title={`为 ${target?.name ?? "该成员"} 新建工具会话？`} size="var(--studio-dialog-confirm)" centered><Stack><Text size="sm">原工具会话当前无法读取。新会话将在下次发送时启用，旧工具内部的记忆可能无法保留；公开聊天记录与已授权的内容范围保留。当前消息不会自动重发。</Text><Group justify="flex-end"><Button variant="default" disabled={busy} onClick={() => setReplaceConfirm(false)}>保留原会话</Button><Button loading={busy} disabled={!canReplace || frozen} onClick={() => void replace()}>确认新建</Button></Group></Stack></Modal>
  </div>;
}
