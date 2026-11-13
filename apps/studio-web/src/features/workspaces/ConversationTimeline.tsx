import { useState } from "react";
import { Alert, Button, Popover } from "@mantine/core";
import type { ConversationView, ConversationCommand, MessageEvidence, ConversationTimelineEntry } from "@agentmesh/sdk";
import { deliveryExplanation } from "./model.js";
import { QueuedMessageActions } from "./QueuedMessageActions.js";
import { IntentMessageActions } from "./IntentMessageActions.js";
import { MessageExecutionStatus } from "./MessageExecutionStatus.js";
import { coordinatedLabel } from "./composer.js";
import { RequestCloseAction } from "./RequestCloseAction.js";
type Message = NonNullable<ConversationView["transport"]>["messages"][number];
const statusName = (s: string) => ({ queued: "已保存 · 排队中", running: "处理中", succeeded: "已送达", failed: "未完成", cancelled: "已取消", unknown: "结果待核对", needs_user_choice: "尚未投递", pending: "尚未投递", classifying: "旧版进程待核对", classified: "已确定", completed: "已完成", active: "执行中", paused: "已暂停", waiting_user: "等待你的补充", ready_for_user: "等待采纳" } as Record<string, string>)[s] ?? s;
export function ConversationTimeline({ conversation, messages, entries, hasMore, onEarlier, onCommand, onEvidence, evidence, onRecovery, onAttachment }: {
  conversation: ConversationView; messages: Message[]; entries?: ConversationTimelineEntry[]; hasMore?: boolean; onEarlier: () => void;
  onCommand: (command: ConversationCommand, revision?: number) => Promise<void>;
  onChoice?: (message: Message) => void; onEvidence: (id: string) => void; evidence?: MessageEvidence;
  onRecovery: () => void; onAttachment: (id: string) => void;
}) {
  const [commandError, setCommandError] = useState<string>();
  const member = (id: string) => conversation.participants.find(p => p.id === id)?.name ?? "已退出成员";
  const visible = messages.filter(message => !message.internal || !message.executionId);
  const timeline: ConversationTimelineEntry[] = entries ?? visible.map(message => ({ type: "message", message, position: message.sequence }));
  const legacy = timeline.filter((entry): entry is Extract<ConversationTimelineEntry, { type: "system" }> => entry.type === "system" && !!entry.legacy);
  return <div className="conversation-timeline" role="log" aria-label="当前会话全部成员的统一消息记录">
    {commandError && <Alert color="orange">{commandError}</Alert>}
    {hasMore && <button className="timeline-load-more" onClick={onEarlier}>读取更早消息</button>}
    {!!legacy.length && <details className="timeline-early-events"><summary>早期操作记录（未记录时间）</summary>{legacy.map(entry => <SystemNotice key={entry.event.sequence} entry={entry}/>)}</details>}
    {timeline.filter(entry => entry.type !== "system" || !entry.legacy).map(entry => {
      if (entry.type === "system") return <SystemNotice key={`system:${entry.event.sequence}`} entry={entry}/>;
      const message = entry.message;
      if (message.internal && message.executionId) return null;
      const failureCode = message.attempts?.at(-1)?.code, name = message.senderParticipantId ? member(message.senderParticipantId) : "你";
      const recipients = (message.effectiveParticipantIds ?? message.addressedParticipantIds).map(member).join("、");
      const work = conversation.work?.find(w => w.authority.originMessageId === message.id);
      const executions = (conversation.executions ?? []).filter(e => e.rootMessageId === message.id || e.id === message.executionId
        && !visible.some(m => m.id === e.rootMessageId) && visible.filter(m => m.executionId === e.id).at(-1)?.id === message.id);
      const recipientLabel = message.routing?.mode === "coordinated" ? coordinatedLabel(conversation, message.addressedParticipantIds, message.routing.coordinatorParticipantId) : `发到本会话 · ${recipients} 接收`;
      return <article key={message.id} className={`timeline-message ${message.senderParticipantId ? "is-agent" : "is-user"}`} data-message-id={message.id}>
        <span className={`timeline-avatar ${message.senderParticipantId === conversation.primaryParticipantId ? "is-primary" : ""}`} aria-hidden="true">{message.senderParticipantId ? name.slice(0, 1) : "你"}</span>
        <div className="timeline-message-header"><strong title={name}>{name}</strong><span className="timeline-message-role" title={message.senderParticipantId ? undefined : recipientLabel}>{message.senderParticipantId ? message.senderParticipantId === conversation.primaryParticipantId ? "主 Agent" : "会话成员" : recipientLabel}{message.disposition === "redirected" ? " · 已明确改投" : ""}</span>{message.createdAt && <time dateTime={message.createdAt}>{new Date(message.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</time>}</div>
        <div className="timeline-message-content">
          <div className="timeline-message-text">{message.internal ? `历史工作步骤已派发给 ${recipients}，实际结果见成员回复与执行证据。` : message.text}</div>
          {(message.attachmentIds ?? []).map(id => { const attachment = conversation.attachments?.find(a => a.id === id); return <button key={id} className="timeline-file-reference" onClick={() => onAttachment(id)}>▱ {attachment?.name ?? "附件不可用"}{attachment ? ` · ${attachment.size} 字节` : ""}</button>; })}
          {executions.map(execution => <MessageExecutionStatus key={execution.id} execution={execution} conversation={conversation} onCommand={onCommand}/>)}
          {work && <><details className="timeline-legacy-work"><summary>历史工作 · {work.goal.title} · {statusName(work.goal.state)}</summary><ul>{work.tasks.map(t => <li key={t.id}>{statusName(t.state)} · {t.title}{t.ownerId ? ` · ${member(t.ownerId)}` : ""}</li>)}</ul></details><RequestCloseAction closure={conversation.requestClosures?.find(item => item.workItemId === work.goal.id)} conversation={conversation} onCommand={onCommand}/></>}
          <IntentMessageActions message={message} onCommand={onCommand}/>
          <QueuedMessageActions message={message} revision={conversation.revision} disabled={!!conversation.pendingControl || conversation.state === "deleted"} onCommand={onCommand}/>
          {(!executions.length || message.status === "unknown") && ["unknown", "failed"].includes(message.status) && message.intentStatus !== "failed" && <Alert color="orange" mt="xs">{deliveryExplanation(message.status, failureCode)}</Alert>}
          <div className="timeline-message-footer"><span>{message.senderParticipantId && message.status === "succeeded" ? "已回复" : statusName(message.status)}</span><details onToggle={event => { if (event.currentTarget.open) onEvidence(message.id); }}><summary>投递证据与恢复</summary>
            {evidence?.messageId === message.id ? <div className="timeline-evidence"><p>{evidence.reason}</p>{message.classificationAttempts?.map(attempt => <p key={attempt.id}>旧版判断 · {statusName(attempt.state)}{attempt.code ? ` · ${attempt.code}` : ""}{attempt.processGroup ? ` · 进程组 ${attempt.processGroup.pid}` : ""}</p>)}{evidence.attempts.map(a => <p key={a.id}>epoch {a.epoch} · {statusName(a.state)} · {a.unspawned ? "确认未启动" : "可能已执行"}</p>)}{evidence.nextAction === "permit_recovery" && <Button size="compact-xs" onClick={onRecovery}>打开恢复中心</Button>}{evidence.canRetry && <Button size="compact-xs" onClick={() => void onCommand({ kind: "retry", messageId: message.id }).catch(failure => setCommandError(failure instanceof Error ? failure.message : "重试未完成，请核对后再试。"))}>明确重试未启动的尝试</Button>}</div> : <span>读取证据中…</span>}
          </details></div>
        </div>
      </article>;
    })}
    {!visible.length && <div className="timeline-empty"><h2>从一个问题开始</h2><p>你和所有成员的消息会出现在这里。未 @ 时由主 Agent 接收。</p></div>}
  </div>;
}

function SystemNotice({ entry }: { entry: Extract<ConversationTimelineEntry, { type: "system" }> }) {
  const [opened, setOpened] = useState(false);
  const event = entry.event, notice = event.notice;
  if (!notice) return null;
  const actor = { desktop: "桌面客户端", sdk: "SDK", cli: "CLI", runtime: "后台服务", client: "客户端" }[notice.actor];
  return <div className={`timeline-system is-${notice.category}`} data-system-event={event.sequence}>
    <Popover opened={opened} onChange={setOpened} position="top" width={360} shadow="md" radius="md" withinPortal returnFocus>
      <Popover.Target><button type="button" className="timeline-system-trigger" aria-label={`查看系统记录：${notice.title}`} title={notice.title} onClick={() => setOpened(value => !value)} onKeyDown={event => { if (event.key === "Escape") setOpened(false); }}>
        <span className="timeline-system-icon" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><circle cx="12" cy="12" r="9"/><path d="M12 10v6m0-10v1"/></svg></span>
        <span className="timeline-system-title">{notice.title}</span>{event.createdAt && !entry.legacy && <time dateTime={event.createdAt} title={new Date(event.createdAt).toLocaleString("zh-CN")}>{new Date(event.createdAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</time>}
      </button></Popover.Target>
      <Popover.Dropdown className="timeline-system-details" aria-label={`${notice.title}详情`}><strong>{notice.title}</strong><span className="timeline-system-source">{entry.legacy ? "旧版记录 · 时间和详情未完整记录" : `操作来源：${actor}`}</span>{notice.details.map((detail, index) => <p key={index}>{detail}</p>)}</Popover.Dropdown>
    </Popover>
  </div>;
}
