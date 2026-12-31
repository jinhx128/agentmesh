import { PlanExecutionAction, planExecutionCommand } from "./PlanExecutionAction.js";
import { BindingRetryActions } from "./BindingRetryActions.js";
import { memo, useState, type ReactNode } from "react";
import { ApprovalPanel } from "./ApprovalPanel.js";
import { renderWebLinks } from "../../app/web-links.js";
import { renderMarkdownBlocks } from "../../app/markdown.js";
import { Alert, Button, Popover } from "@mantine/core";
import type { ConversationView, ConversationCommand, MessageEvidence, MessageExecution, ConversationTimelineEntry } from "@agentmesh/sdk";
import { conversationHasUnresolvedUnknown, deliveryExplanation } from "./model.js";
import { canChangeQueuedMessage, MessageFooter } from "./MessageFooter.js";
import { RoundActivity, type RoundLog } from "./RoundActivity.js";
import { roundActivity, type RoundActivityTurn } from "./round-activity.js";
import { MessageProgress } from "./MessageProgress.js";
import { IntentMessageActions } from "./IntentMessageActions.js";
import { ConversationReplyRound } from "./ConversationReplyRound.js";
import { PendingReply, pendingMembers, pendingPhase } from "./PendingReply.js";
import { AttachmentReference, type ThumbnailLoader } from "./AttachmentThumbnail.js";
import { useReplyDisplay } from "./ReplyDisplayPreference.js";
import { coordinatorReport, historicalRoles, memberRole, replyRows, roundPhase, summaryOnlyFailure, type ReplyRound } from "./reply-rounds.js";
import type { RoundRequeue } from "./round-activity.js";
import { timeOf } from "./elapsed.js";
import { dispatchGrantedForRoot, isOrdinaryRun, MessageExecutionStatus, SessionDecisionPrompts, unstartedFailedMembers } from "./MessageExecutionStatus.js";
import { coordinatedLabel } from "./composer.js";
import { RequestCloseAction } from "./RequestCloseAction.js";
type Message = NonNullable<ConversationView["transport"]>["messages"][number];

export function messageActionsReady(conversation: ConversationView): boolean {
  if (conversation.state === "deleted" || conversation.pendingControl) return false;
  if (conversation.transport?.messages?.some(message => message.status === "unknown"
    || message.classificationAttempts?.some(attempt => attempt.state === "unknown" || attempt.state === "running"))) return false;
  const turns = (conversation as { turns?: { state: string; messageId?: string }[] }).turns ?? [];
  if (turns.some(turn => ["starting", "running", "unknown"].includes(turn.state))) return false;
  if (conversation.executions?.some(execution => execution.state === "active")) return false;
  if (conversation.work?.some(work => work.goal.state === "active")) return false;
  if (conversation.state === "active" && conversation.transport?.messages?.some(message => !message.supersededBy
    && (["queued", "running", "needs_user_choice"].includes(message.status) || ["pending", "classifying"].includes(message.intentStatus ?? "")))) return false;
  return true;
}

function firstResumableMessageId(conversation: ConversationView, messages: Message[]): string | null {
  if (conversation.state !== "paused") return null;
  if (conversation.messageRevisionStatus?.continueMessageId !== undefined) return conversation.messageRevisionStatus.continueMessageId;
  // Compatibility fallback for an older runtime without the server resume projection.
  if (!messageActionsReady(conversation)) return null;
  const pausedRoots = new Set(conversation.executions?.filter(execution => execution.state === "paused").map(execution => execution.rootMessageId));
  return messages.find(message => !message.senderParticipantId && !message.internal && !message.supersededBy
    && (pausedRoots.has(message.id) || message.status === "queued"))?.id ?? null;
}

const statusName = (s: string) => ({ queued: "已保存 · 排队中", running: "处理中", succeeded: "已送达", failed: "未完成", cancelled: "已取消", unknown: "结果待核对", needs_user_choice: "尚未投递", pending: "尚未投递", classifying: "旧版进程待核对", classified: "已确定", completed: "已完成", active: "执行中", paused: "已暂停", waiting_user: "等待你的补充", ready_for_user: "等待采纳" } as Record<string, string>)[s] ?? s;
export function ConversationTimeline({ conversation, reconnecting, messages, entries, onCommand, onEvidence, receipts, onSelectReceipt, onRecovery, onAttachment, onFileLink, onEdit, onQueueEdit, thumbnail }: {
  conversation: ConversationView; reconnecting?: boolean; messages: Message[]; entries?: ConversationTimelineEntry[];
  onCommand: (command: ConversationCommand, revision?: number, requestId?: string) => Promise<void>;
  onChoice?: (message: Message) => void; onEvidence: (id: string) => void; receipts?: ReadonlyMap<string, MessageEvidence | string>; onSelectReceipt?: (id?: string) => void;
  onRecovery: () => void; onAttachment: (id: string) => void;
  onFileLink?: (href: string) => void;
  onEdit?: (message: Message) => void;
  onQueueEdit?: (message: Message) => void;
  /** Loads a small preview of an image attachment; without it attachments show as file names. */
  thumbnail?: ThumbnailLoader;
}) {
  const { folded } = useReplyDisplay();
  const [commandError, setCommandError] = useState<string>();
  const actionsReady = messageActionsReady(conversation), resumableId = firstResumableMessageId(conversation, messages);
  const member = (id: string) => conversation.participants.find(p => p.id === id)?.name ?? "已退出成员";
  const singleMember = conversation.participants.filter(participant => participant.enabled !== false).length <= 1;
  const allMessages = [...new Map([...(conversation.transport?.messages ?? []), ...messages].map(message => [message.id, message])).values()];
  const rejectedByExecution = new Map<string, Message[]>();
  for (const source of allMessages) for (const delivery of source.deliveries ?? []) {
    const attempt = source.attempts?.find(item => item.id === delivery.turnId);
    if (!delivery.outputMessageId || attempt?.state !== "failed" || !["DELEGATION_WAIT_CYCLE", "DELEGATION_WAIT_GRAPH_LIMIT"].includes(attempt.code ?? "")) continue;
    const reply = allMessages.find(message => message.id === delivery.outputMessageId);
    if (!reply?.executionId) continue;
    const rejected = rejectedByExecution.get(reply.executionId) ?? [];
    rejected.push(reply); rejectedByExecution.set(reply.executionId, rejected);
  }
  const hiddenReplyIds = new Set<string>();
  for (const [executionId, rejected] of rejectedByExecution) {
    rejected.sort((left, right) => left.sequence - right.sequence);
    if (rejected.length > 1) {
      // Old runtimes retried a rejected delegation graph repeatedly. One direct-answer retry was
      // useful; later rejected attempts and their operational wrap-up are not separate answers.
      const keep = rejected[1];
      for (const reply of rejected) if (reply.id !== keep.id) hiddenReplyIds.add(reply.id);
      for (const later of allMessages) if (later.executionId === executionId && later.sequence > keep.sequence && !!later.senderParticipantId)
        hiddenReplyIds.add(later.id);
    } else if (rejected[0] && allMessages.some(later => later.sequence > rejected[0].sequence && later.executionId === executionId
      && !!later.senderParticipantId && later.status === "succeeded" && !rejected.some(item => item.id === later.id))) {
      hiddenReplyIds.add(rejected[0].id);
    }
  }
  const visible = messages.filter(message => !(message.internal && message.executionId) && !hiddenReplyIds.has(message.id));
  const lookup = new Map(allMessages.map(m => [m.id, m]));
  /** Retry is offered only while the server confirms every attempt never started. */
  const retryControls = (id: string, readOnly = false) => {
    const evidence = receipts?.get(id);
    if (!evidence || typeof evidence === "string") return null;
    const message = lookup.get(id), latest = evidence.attempts.at(-1);
    const liveAllowed = !conversation.pendingControl && !conversationHasUnresolvedUnknown(conversation)
      && ((conversation.state === "active" && conversation.transport?.queue.frozen !== true)
        || (conversation.state === "paused" && conversation.transport?.queue.frozen === true && conversation.transport.queue.reason === "user"))
      && !(conversation.sessionDecisions ?? []).some(decision => decision.messageId === id
        || (message?.effectiveParticipantIds ?? message?.addressedParticipantIds ?? []).includes(decision.participantId));
    if (readOnly || !evidence.canRetry || message?.status !== "failed" || !liveAllowed) return null;
    return evidence.nextAction === "check_binding" && latest
      ? <BindingRetryActions key={id} messageId={id} member={conversation.participants.find(p => p.id === message.deliveries?.find(d => d.turnId === latest.id)?.participantId)} attemptEpoch={latest.epoch} onCommand={onCommand}/>
      : <Button type="button" size="compact-xs" variant="light" color="red" radius="xl" className="execution-action-button execution-message-retry" title="重试这条消息" onClick={() => void onCommand({ kind: "retry", messageId: id }).catch(failure => setCommandError(failure instanceof Error ? failure.message : "重试未完成，请核对后再试。"))}>重试</Button>;
  };
  /** reasonShown: the cause is already on screen, so only add what the receipt says beyond it. */
  const renderEvidence = (id: string, readOnly = false, includeRetry = true, reasonShown = false) => {
    const evidence = receipts?.get(id);
    if (typeof evidence === "string") return <span role="alert">{evidence}</span>;
    if (!evidence) return reasonShown ? null : <span>读取证据中…</span>;
    const message = lookup.get(id), latest = evidence.attempts.at(-1);
    const reason = evidence.code === "succeeded" ? "这条消息已处理完成。"
      : evidence.code === "NATIVE_BINDING_CONFIG_CHANGED" && (readOnly || !evidence.canRetry) ? "工具配置或启动环境与原会话不匹配，本次未启动。" : evidence.reason;
    // A single attempt that ended normally adds nothing once its cause is shown.
    const attempts = !reasonShown || evidence.attempts.length > 1 || evidence.attempts.some(a => a.state === "unknown") ? evidence.attempts : [];
    const recovery = evidence.nextAction === "permit_recovery", retry = includeRetry ? retryControls(id, readOnly) : null;
    if (evidence.code === "succeeded" && evidence.attempts.length === 1 && evidence.attempts[0]?.state === "succeeded"
      && !recovery && !retry && !message?.classificationAttempts?.length) return null;
    if (reasonShown && !attempts.length && !recovery && !retry && !evidence.withheld && !message?.classificationAttempts?.length) return null;
    return <div className="timeline-evidence">{!reasonShown && <p>{reason}</p>}
      {evidence.withheld && <WithheldReply withheld={evidence.withheld} member={member}/>}
      {message?.classificationAttempts?.map(attempt => <p key={attempt.id}>旧版判断 · {statusName(attempt.state)}{attempt.code ? ` · ${attempt.code}` : ""}{attempt.processGroup ? ` · 进程组 ${attempt.processGroup.pid}` : ""}</p>)}
      {attempts.map((attempt, index) => <p key={attempt.id}>第 {index + 1} 次 · {statusName(attempt.state)}{attempt.unspawned ? " · 确认未启动" : attempt.state === "succeeded" ? "" : attempt.startedAt ? " · 已启动" : " · 可能已执行"}{attempt.cliError && <span className="execution-step-reason">{deliveryExplanation(attempt.state, attempt.code, attempt.cliError)}</span>}</p>)}
      {recovery && <Button size="compact-xs" onClick={onRecovery}>打开恢复中心</Button>}
      {retry}
    </div>;
  };
  const visibleIds = new Set(visible.map(message => message.id));
  const timeline: ConversationTimelineEntry[] = entries
    ? entries.filter(entry => entry.type !== "message" || visibleIds.has(entry.message.id))
    : visible.map(message => ({ type: "message", message, position: message.sequence }));
  const hiddenNotice = (entry: Extract<ConversationTimelineEntry, { type: "system" }>) => {
    const title = entry.event.notice?.title ?? "";
    const controlNotice = /^(?:正在停止|已继续|已暂停|已取消)第 \d+ 条消息的执行$/.test(title);
    return title === "正在停止会话" || title === "消息执行控制已完成" || title === "会话已恢复" || title === "会话已暂停" || controlNotice || entry.event.kind === "conversation.message.revise" || /^修改了第 \d+ 条消息$/.test(title);
  };
  const legacy = timeline.filter((entry): entry is Extract<ConversationTimelineEntry, { type: "system" }> => entry.type === "system" && !!entry.legacy && !hiddenNotice(entry));
  const { rows, rounds, byReply } = replyRows(timeline, lookup, conversation.executions ?? [], folded);
  /** Logs the person opened or closed; the rest follow the request: open while it runs, closed once it ends. */
  const [openRecords, setOpenRecords] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  // Requeues are bookkeeping: keep them in their request's log, not as chat rows.
  const requeues = new Map<string, RoundRequeue[]>();
  for (const entry of timeline) if (entry.type === "system" && entry.event.kind === "conversation.retry" && typeof entry.event.payload?.messageId === "string") {
    const list = requeues.get(entry.event.payload.messageId) ?? [];
    list.push({ id: String(entry.event.sequence), at: entry.event.createdAt, title: entry.event.notice?.title ?? "消息已重新排队" });
    requeues.set(entry.event.payload.messageId, list);
  }
  /** The current wait starts at the latest requeue, not at the original send. */
  const waitStart = (rootId: string, sent?: string | null) => requeues.get(rootId)?.map(item => item.at).filter((at): at is string => !!at).sort().at(-1) ?? sent;
  const roundLog = (rootId: string, running = false): RoundLog => {
    // A choice made while the request runs lasts until it ends; then the log closes by itself.
    const key = conversation.id + ":" + rootId + (running ? ":running" : ""), open = openRecords.get(key) ?? running;
    const turns = (conversation as { turns?: RoundActivityTurn[] }).turns ?? [];
    return { open, member, onToggle: () => setOpenRecords(current => new Map(current).set(key, !open)),
      records: () => roundActivity(rootId, rounds.get(rootId)?.executions ?? [], lookup, requeues.get(rootId), turns) };
  };
  const activity = (rootId: string, status?: ReactNode, toggle = true, running = false) =>
    <RoundActivity key={conversation.id + ":" + rootId} {...roundLog(rootId, running)} toggle={toggle}>{status}</RoundActivity>;
  const superseded = new Set(conversation.messageRevisionStatus?.supersededMessageIds);
  const unknownRoots = new Set(conversation.executionRecovery?.unconfirmedRootMessageIds ?? []);
  const unknownExecutions = new Set(conversation.executionRecovery?.unconfirmedExecutionIds ?? []);
  const allTurns = (conversation as { turns?: Array<{ id?: string; messageId?: string; executionId?: string; state?: string; failureCode?: string }> }).turns ?? [];
  const closedExecutions = new Set((conversation.executions ?? []).filter(execution => execution.manualClose).map(execution => execution.id));
  const closedWorks = new Set((conversation.work ?? []).filter(work => work.manualClose).map(work => work.goal.id));
  const closedTurn = (turnId?: string) => {
    const turn = allTurns.find(item => item.id === turnId);
    return !!turn?.executionId && closedExecutions.has(turn.executionId);
  };
  const turnUnknown = (turn: { state?: string; failureCode?: string }) => turn.state === "unknown" || turn.failureCode === "RESULT_UNCONFIRMED";
  for (const m of lookup.values()) {
    if (m.supersededBy) {
      superseded.add(m.id);
      for (const d of m.deliveries ?? []) if (d.outputMessageId) superseded.add(d.outputMessageId);
    }
    if ((m.executionId && closedExecutions.has(m.executionId)) || (m.workItemId && closedWorks.has(m.workItemId))) continue;
    const unknownTurns = allTurns.filter(turn => turn.messageId === m.id && turnUnknown(turn));
    const unknownDeliveries = (m.deliveries ?? []).filter(delivery => delivery.state === "unknown");
    const unknownAttempts = (m.attempts ?? []).filter(attempt => attempt.state === "unknown" || attempt.code === "RESULT_UNCONFIRMED");
    const unclosedUnknown = unknownTurns.some(turn => !(turn.executionId && closedExecutions.has(turn.executionId)))
      || unknownDeliveries.some(delivery => !closedTurn(delivery.turnId))
      || unknownAttempts.some(attempt => !closedTurn(attempt.id))
      || m.status === "unknown" && !unknownTurns.length && !unknownDeliveries.length && !unknownAttempts.length && !allTurns.some(turn => turn.messageId === m.id)
      || !!m.classificationAttempts?.some(attempt => attempt.state === "unknown");
    if (unclosedUnknown) {
      if (!m.senderParticipantId && !m.executionId) unknownRoots.add(m.id);
      if (m.executionId) unknownExecutions.add(m.executionId);
      for (const turn of unknownTurns) if (turn.executionId && !closedExecutions.has(turn.executionId)) unknownExecutions.add(turn.executionId);
    }
  }
  const unresolvedUnknown = conversationHasUnresolvedUnknown(conversation);
  const workDecisions = (conversation.sessionDecisions ?? []).filter(decision => !decision.executionId && (decision.workItemId || lookup.get(decision.messageId)?.workItemId));
  const renderedExecutionIds = new Set(rows.flatMap(row => row.type === "round" ? row.round.executions.map(execution => execution.id) : []));
  const offPageExecutionDecisions = (conversation.sessionDecisions ?? []).filter(decision => !!decision.executionId && !renderedExecutionIds.has(decision.executionId));
  // An explicit coordinator retry supersedes the failed attempt: keep the original request and latest retry only.
  const retriedExecutionIds = new Set<string>();
  for (const message of lookup.values()) if (message.retryOfExecutionId) retriedExecutionIds.add(message.retryOfExecutionId);
  for (const execution of conversation.executions ?? []) if (execution.retryMessageId) retriedExecutionIds.add(execution.id);
  const retryRootsWithExecution = new Set((conversation.executions ?? []).map(execution => execution.rootMessageId));
  const renderMessage = (message: Message, compact = false, duration?: number, slots?: { beforeContent?: ReactNode; afterContent?: ReactNode; insideContent?: ReactNode }) => {
    const round = byReply.get(message.id);
    const roles = historicalRoles(round ? round.root : message, conversation);
    const failureCode = message.attempts?.at(-1)?.code, name = message.senderParticipantId ? member(message.senderParticipantId) : "你";
    const recipients = (message.effectiveParticipantIds ?? message.addressedParticipantIds).map(member).join("、");
    const work = conversation.work?.find(w => w.authority.originMessageId === message.id);
    const hasExecution = !!rounds.get(message.id)?.executions.length;
    const deliveryProblem = !message.senderParticipantId && ["failed", "unknown"].includes(message.status) && !hasExecution;
    const recipientLabel = message.routing?.mode === "coordinated" ? coordinatedLabel(conversation, message.addressedParticipantIds, message.routing.coordinatorParticipantId, message.routing.coordinatorAutoParticipation === true) : recipients ? `${recipients} 接收` : "";
    const execution = message.executionId ? conversation.executions?.find(entry => entry.id === message.executionId) : undefined;
    // The coordinator writes a public update whenever it delegates; label it so it is not mistaken for the answer.
    const progressNote = !!execution && execution.ownerParticipantId === message.senderParticipantId && !message.delegationId
      && execution.delegations.length > 0 && message.id !== execution.resultMessageId;
    const roleText = message.senderParticipantId
      ? [singleMember && !compact ? "" : memberRole(message.senderParticipantId, roles) || "会话成员", progressNote ? "进度说明" : ""].filter(Boolean).join(" · ")
      : recipientLabel;
    const headerRole = [roleText, message.disposition === "redirected" ? "已明确改投" : ""].filter(Boolean).join(" · ");
    const editableMessageId = conversation.messageRevisionStatus?.editable?.messageId;
    const canRevise = !!onEdit && conversation.capabilities?.messageRevisions && editableMessageId === message.id
      && !message.senderParticipantId && !message.internal && !message.supersededBy && message.status !== "unknown";
    const canQueueEdit = !canRevise && !!onQueueEdit && !message.supersededBy && canChangeQueuedMessage(message);
    const old = superseded.has(message.id) || superseded.has(byReply.get(message.id)?.id ?? "");
    if (old) return null;
    const waitingForStop = conversation.messageRevisionStatus?.waitingMessageIds.includes(message.id);
    const body = message.internal ? `历史工作步骤已派发给 ${recipients}，实际结果见成员回复与执行证据。` : coordinatorReport(round, message, member, lookup);
    const workResumeTarget = work ? conversation.messageRevisionStatus?.resumeTargets?.find(target => target.rootMessageId === message.id && target.workItemIds.length > 0) : undefined;
    const workClosure = work ? conversation.requestClosures?.find(item => item.workItemId === work.goal.id) : undefined;
    const workUnresolved = !!work && (conversation.executionRecovery?.unconfirmedWorkItemIds?.includes(work.goal.id) === true
      || conversation.executionRecovery?.unconfirmedRootMessageIds?.includes(message.id) === true
      || allMessages.some(item => (item.id === message.id || item.workItemId === work.goal.id)
        && (item.status === "unknown" || item.attempts?.some(attempt => attempt.state === "unknown" || attempt.code === "RESULT_UNCONFIRMED")
          || item.deliveries?.some(delivery => delivery.state === "unknown"))));
    const explicitWorkResume = !old && !!workResumeTarget && !workResumeTarget.isDefault;
    const independentWorkPaused = !old && !!work && work.goal.state === "paused" && !work.manualClose
      && !!(work as { workSuspendedState?: string }).workSuspendedState
      && conversation.state === "active" && !conversation.pendingControl && conversation.transport?.queue.frozen !== true && !unresolvedUnknown;
    const continueCommand: ConversationCommand | undefined = explicitWorkResume ? { kind: "resume", target: { kind: "roots", rootMessageIds: [message.id] } }
      : independentWorkPaused && work ? { kind: "work.control", workItemId: work.goal.id, action: "resume", expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision }
      : message.id === resumableId ? { kind: "resume" } : undefined;
    const pausedExecutionOwnsMessage = !!conversation.executions?.some(execution => execution.state === "paused"
      && (execution.rootMessageId === message.id || conversation.messageRevisionStatus?.resumeTargets?.some(target =>
        target.rootMessageId === message.id && target.executionIds.includes(execution.id))));
    const executePlan = !old && planExecutionCommand(conversation, message, rounds.get(message.id));
    const article = <article key={message.id} className={`timeline-message${compact ? " is-grouped" : ""} ${message.senderParticipantId ? "is-agent" : "is-user"}`} data-message-id={message.id}>
      {!compact && <><span className={`timeline-avatar ${message.senderParticipantId && message.senderParticipantId === roles.primary ? "is-primary" : ""}`} aria-hidden="true">{message.senderParticipantId ? name.slice(0, 1) : "你"}</span>
      <div className="timeline-message-header">{message.senderParticipantId && <strong title={name}>{name}</strong>}{headerRole && <span className="timeline-message-role" title={message.senderParticipantId ? undefined : recipientLabel}>{headerRole}</span>}</div></>}
      <div className="timeline-message-content">
        {slots?.beforeContent}
        {progressNote && <span className="message-revision-label">进度说明</span>}
        {message.planOnly && !message.senderParticipantId && <span className="message-revision-label">先出方案 · 本轮只读</span>}
        {message.senderParticipantId && !message.internal ? <MemberReply text={body} onFileLink={onFileLink}>{slots?.insideContent}</MemberReply> :
          <div className="timeline-message-text">{renderWebLinks(body, false, message.id, onFileLink)}{message.revisionOf && <span className="message-revision-corner" role="img" aria-label="已修改" title="已修改">改</span>}{slots?.insideContent}</div>}
        {!!message.attachmentIds?.length && <div className="timeline-message-files">{message.attachmentIds.map(id => { const attachment = conversation.attachments?.find(a => a.id === id); return <AttachmentReference key={id} id={id} name={attachment?.name} size={attachment?.size} mimeType={attachment?.mimeType} cacheKey={conversation.id} load={thumbnail} onOpen={onAttachment} fullSrc={`/api/v1/conversations/${encodeURIComponent(conversation.id)}/attachments/${encodeURIComponent(id)}/content?workspaceId=${encodeURIComponent(conversation.workspaceId)}`}/>; })}</div>}
        {work && <details className="timeline-legacy-work"><summary>历史工作 · {work.goal.title} · {statusName(work.goal.state)}</summary><ul>{work.tasks.map(t => <li key={t.id}>{statusName(t.state)} · {t.title}{t.ownerId ? ` · ${member(t.ownerId)}` : ""}</li>)}</ul></details>}
        {executePlan && <PlanExecutionAction revision={conversation.revision} command={executePlan} disabled={reconnecting || conversation.state !== "active" || !!conversation.pendingControl || conversation.transport?.queue.frozen} onCommand={onCommand}/>}
        {!old && <IntentMessageActions message={message} onCommand={onCommand}/>}
        {deliveryProblem && message.intentStatus !== "failed" && <Alert color="orange" mt="xs">{deliveryExplanation(message.status, failureCode, message.attempts?.at(-1)?.cliError)}</Alert>}
        {(waitingForStop || deliveryProblem) && <div className="timeline-message-footer">
          {waitingForStop && <span>等待原请求停止 · 暂未发送修正版</span>}
          {deliveryProblem && <details onToggle={event => { if (event.currentTarget.open) { onSelectReceipt?.(old ? undefined : message.id); onEvidence(message.id); } }}><summary>查看详情</summary>{renderEvidence(message.id, old)}</details>}
        </div>}
        <MessageFooter message={message} body={body} duration={duration} revision={conversation.revision} superseded={old} disabled={!!conversation.pendingControl || conversation.state === "deleted"}
          continueLabel={explicitWorkResume ? "继续此请求" : "继续"}
          continueTitle={explicitWorkResume ? "显式继续此请求，不会恢复其他历史暂停" : independentWorkPaused ? "继续此工作" : undefined}
          onContinue={continueCommand && !pausedExecutionOwnsMessage && !unresolvedUnknown ? () => onCommand(continueCommand) : undefined}
          onRevise={canRevise ? () => onEdit(message) : canQueueEdit ? () => onQueueEdit!(message) : undefined} onCommand={onCommand}/>
        {slots?.afterContent}
      </div>
      {work && workClosure && <RequestCloseAction closure={workClosure} unresolved={workUnresolved} conversation={conversation} onCommand={onCommand}/>}
    </article>;
    return article;
  };
  const queue = conversation.transport?.queue;
  const processing = conversation.state === "active" && !conversation.pendingControl;
  const grantDispatchAllowed = conversation.state === "paused" && !conversation.pendingControl && queue?.frozen === true && queue.reason === "user";
  const activeGrantRoots = new Set(grantDispatchAllowed ? conversation.dispatchGrants?.filter(grant => grant.state === "active" && dispatchGrantedForRoot(conversation, grant.rootMessageId)).map(grant => grant.rootMessageId) ?? [] : []);
  const waitingForConnection = reconnecting || queue?.frozen && queue.reason === "service_restart";
  const progress = new Map<string, { label: string; showLabel?: boolean; since?: string | null }>();
  const content = rows.map(row => {
    if (row.type === "system") return row.event.kind === "conversation.retry" || hiddenNotice(row) ? null : <SystemNotice key={`system:${row.event.sequence}`} entry={row}/>;
    if (row.type === "message") {
      const message = row.message;
      if (!message.senderParticipantId && !rounds.get(message.id)?.executions.length && ["queued", "running"].includes(message.status)
        && (!message.intentStatus || message.intentStatus === "classified") && processing && (!queue?.frozen || waitingForConnection)
        && !superseded.has(message.id) && !conversation.messageRevisionStatus?.waitingMessageIds.includes(message.id)) {
        progress.set(message.id, { label: waitingForConnection ? "已排队 · 等待重连" : message.status === "queued" ? "排队中" : "处理中", since: waitStart(message.id, message.createdAt) });
      }
      if (message.retryOfExecutionId && (retryRootsWithExecution.has(message.id) || ["queued", "running"].includes(message.status))) return null;
      if (!rounds.has(message.id) && !message.internal && !message.senderParticipantId && message.deliveries?.length && !progress.has(message.id)) {
        return <div key={message.id}>{renderMessage(message)}{activity(message.id)}</div>;
      }
      return renderMessage(message);
    }
    const { round } = row;
    const retried = round.executions.some(execution => retriedExecutionIds.has(execution.id) && execution.state !== "completed");
    if (retried && !round.replies.length) return null;
    const roundSuperseded = superseded.has(round.id) || retried;
    if (roundSuperseded) return null;
    const active = round.executions.filter(e => isOrdinaryRun(e, conversation, unknownRoots.has(round.id) || unknownExecutions.has(e.id)));
    if (((processing && !queue?.frozen) || activeGrantRoots.has(round.id)) && !superseded.has(round.id)) {
      const phase = roundPhase(round, active, lookup, member);
      if (phase) progress.set(round.id, { label: phase, showLabel: true, since: waitStart(round.id, round.root?.createdAt) });
    }
    const summaryFailure = summaryOnlyFailure(round);
    const finished = round.executions.filter(e => !active.includes(e) && e.id !== summaryFailure?.id);
    // One finished request: its status line carries the 详细记录 toggle, so the round has one details entry.
    const merged = !summaryFailure && !progress.has(round.id) && finished.length === 1 && ["completed", "failed", "cancelled"].includes(finished[0].state);
    const renderStatus = (execution: MessageExecution, section: "all" | "status" | "retry" = "all") => <MessageExecutionStatus key={`${section}:${execution.id}`} section={section} closeInRetry={summaryFailure?.id === execution.id} log={merged ? roundLog(round.id) : undefined} execution={execution} conversation={conversation} messages={lookup} onCommand={onCommand} onDetails={onEvidence} onSelectReceipt={onSelectReceipt} superseded={roundSuperseded} renderEvidence={(id, readOnly, reasonShown) => renderEvidence(id, readOnly, false, reasonShown)} renderRetry={retryControls}/>;
    const statuses = finished.filter(execution => execution.state !== "waiting" && execution.state !== "paused").map(execution => renderStatus(execution, "status"));
    const retries = finished.filter(execution => execution.state === "failed" || execution.state === "cancelled" || !!execution.manualClose
      || unstartedFailedMembers(execution, [...lookup.values()], conversation.executionRecovery ? conversation.executionRecovery.partialFailures?.[execution.id] ?? [] : undefined).length > 0).map(execution => renderStatus(execution, "retry"));
    const summaryRetry = summaryFailure ? renderStatus(summaryFailure, "retry") : undefined;
    const followUp = finished.filter(execution => execution.state === "waiting" || execution.state === "paused").map(execution => renderStatus(execution));
    // Any member still producing output keeps the round alive; only total silence is called out.
    const lastActivity = ((conversation as { turns?: { messageId?: string; state?: string; lastActivityAt?: string }[] }).turns ?? [])
      .filter(turn => turn.messageId === round.id && ["starting", "running"].includes(turn.state ?? "") && turn.lastActivityAt)
      .map(turn => turn.lastActivityAt!).sort().at(-1);
    return <ConversationReplyRound key={`round:${round.id}`} round={round} messages={lookup} folded={folded} roles={historicalRoles(round.root, conversation)} singleMember={singleMember} member={member} renderMessage={renderMessage}
      statuses={statuses} retry={summaryFailure ? summaryRetry : retries.length ? retries : undefined} followUp={followUp} activity={merged || summaryFailure ? undefined : activity(round.id, progress.has(round.id) ? <MessageProgress {...progress.get(round.id)!} lastActivity={lastActivity}/> : undefined, true, progress.has(round.id))} duration={progress.has(round.id) ? undefined : roundDuration(round, lookup, waitStart(round.id, round.root?.createdAt))} superseded={roundSuperseded}/>;
  });
  return <div className="conversation-timeline" role="log" aria-label="当前会话全部成员的统一消息记录">
    {commandError && <Alert color="orange">{commandError}</Alert>}
    {!!legacy.length && <details className="timeline-early-events"><summary>早期操作记录（未记录时间）</summary>{legacy.map(entry => <SystemNotice key={entry.event.sequence} entry={entry}/>)}</details>}
    {content}
    {workDecisions.length > 0 && <div className="timeline-work-decisions"><SessionDecisionPrompts decisions={workDecisions} conversation={conversation} onCommand={onCommand} messages={lookup}/></div>}
    {offPageExecutionDecisions.length > 0 && <div className="timeline-work-decisions"><SessionDecisionPrompts decisions={offPageExecutionDecisions} conversation={conversation} onCommand={onCommand} messages={lookup}/></div>}
    {!visible.length && <div className="timeline-empty"><p>还没有消息。</p></div>}
    {/* What members are waiting on is part of the conversation: the latest thing in it, where the reply will continue. */}
    <ApprovalPanel conversation={conversation} disabled={reconnecting || conversation.state === "deleted"} onCommand={command => onCommand(command)}/>
    {/* A request with a reply round shows its progress on that round's 详细记录 line. Before there is a
        round, each member it waits on gets its reply's avatar and name, with what it is doing now. */}
    {[...progress.keys()].some(id => !rounds.has(id)) && <div className="timeline-progress-footer">
      {Array.from(progress).filter(([id]) => !rounds.has(id)).flatMap(([id, props]) => {
        const message = lookup.get(id), members = message ? pendingMembers(message) : [];
        // No member chosen yet (e.g. still routing): the progress alone, with its label.
        if (!message || !members.length) return [activity(id, <MessageProgress {...props} showLabel/>, false)];
        const roles = historicalRoles(message, conversation);
        const turns = (conversation as { turns?: { id: string; messageId?: string; participantId?: string; waitingFor?: string; lastActivityAt?: string }[] }).turns ?? [];
        return members.map((participantId, index) => {
          const label = waitingForConnection ? props.label : pendingPhase(message, participantId, turns);
          const turn = turns.find(item => item.messageId === message.id && item.participantId === participantId);
          const attempt = message.attempts?.find(item => item.id === turn?.id) as { startedAt?: string | null; claimedAt?: string } | undefined;
          const lastActivity = turn?.lastActivityAt ?? attempt?.startedAt ?? attempt?.claimedAt ?? null;
          return <PendingReply key={`${id}:${participantId}`} name={member(participantId)} role={singleMember ? undefined : memberRole(participantId, roles) || "会话成员"} primary={participantId === roles.primary}>
            {activity(id, <MessageProgress label={label} showLabel since={props.since} lastActivity={lastActivity}/>, index === 0, true)}
          </PendingReply>;
        });
      })}
    </div>}
  </div>;
}

const MemberReply = memo(function MemberReply({ text, onFileLink, children }: { text: string; onFileLink?: (href: string) => void; children?: ReactNode }) {
  return <div className="timeline-message-text timeline-markdown">{renderMarkdownBlocks(text, { preserveLineBreaks: true, onFileLink })}{children}</div>;
});

/** What a refused but parseable reply wanted to do: shown as a draft, never as an executed reply. */
function WithheldReply({ withheld, member }: { withheld: NonNullable<MessageEvidence["withheld"]>; member: (id: string) => string }) {
  const parts = [
    withheld.actions.length ? `${withheld.actions.length} 项分工` : "",
    withheld.contextRead ? "历史读取请求" : "",
    withheld.review ? "复核结论" : "",
  ].filter(Boolean);
  return <div className="timeline-withheld" aria-label="未执行的内容">
    {parts.length > 0 && <p className="timeline-withheld-summary">以下内容未执行：{parts.join("、")}。</p>}
    {withheld.actions.length > 0 && <ul className="timeline-withheld-actions">{withheld.actions.map((action, index) =>
      <li key={index}><strong>{action.title}</strong>{action.ownerParticipantId && <span> · {member(action.ownerParticipantId)}</span>}</li>)}</ul>}
    {withheld.text && <details className="timeline-withheld-draft"><summary>查看未执行的公开回复</summary><div>{withheld.text}</div></details>}
  </div>;
}

function SystemNotice({ entry }: { entry: Extract<ConversationTimelineEntry, { type: "system" }> }) {
  const [opened, setOpened] = useState(false);
  const event = entry.event, notice = event.notice;
  if (!notice) return null;
  return <div className={`timeline-system is-${notice.category}`} data-system-event={event.sequence}>
    <Popover opened={opened} onChange={setOpened} position="top" width={360} shadow="md" radius="md" withinPortal returnFocus>
      <Popover.Target><button type="button" className="timeline-system-trigger" aria-label={`查看系统记录：${notice.title}`} title={notice.title} onClick={() => setOpened(value => !value)} onKeyDown={event => { if (event.key === "Escape") setOpened(false); }}>
        <span className="timeline-system-icon" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><circle cx="12" cy="12" r="9"/><path d="M12 10v6m0-10v1"/></svg></span>
        <span className="timeline-system-title">{notice.title}</span>{event.createdAt && !entry.legacy && <time dateTime={event.createdAt} title={new Date(event.createdAt).toLocaleString("zh-CN")}>{new Date(event.createdAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</time>}
      </button></Popover.Target>
      <Popover.Dropdown className="timeline-system-details" aria-label={`${notice.title}详情`}><strong>{notice.title}</strong>{entry.legacy && <span className="timeline-system-source">旧版记录 · 时间和详情未完整记录</span>}{notice.details.map((detail, index) => <p key={index}>{detail}</p>)}</Popover.Dropdown>
    </Popover>
  </div>;
}

/** From sending the request to the last reply or attempt that ended; undefined while unknown. */
export function roundDuration(round: ReplyRound, lookup: ReadonlyMap<string, Message>, since: string | null | undefined = round.root?.createdAt): number | undefined {
  const start = timeOf(since);
  if (start === undefined || !round.replies.length) return undefined;
  const sources = [round.root, ...[...lookup.values()].filter(message => round.executions.some(execution => execution.id === message.executionId))];
  const ends = [...round.replies.map(reply => timeOf(reply.createdAt)), ...sources.flatMap(message => (message?.attempts ?? []).map(attempt => timeOf(attempt.endedAt)))]
    .filter((value): value is number => value !== undefined && value >= start);
  return ends.length ? Math.max(...ends) - start : undefined;
}
