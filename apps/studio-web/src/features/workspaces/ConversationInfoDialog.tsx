import { Modal, SegmentedControl, Switch, Tabs, TextInput } from "@mantine/core";
import { useEffect, useState } from "react";
import type { ConversationCommand, ConversationEvent, ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { formatLocalDateTime } from "../../app/time.js";
import { ConversationInfoFiles } from "./ConversationInfoFiles.js";
import { MemberPermissionLimits, permissionLabel } from "./SessionPermissions.js";
import { composerControl } from "./composer-control.js";
import { conversationErrorMessage } from "./errors.js";
import type { ToolOption, WorkspaceMeta } from "./model.js";
import { ConversationRecentActivity } from "./ConversationRecentActivity.js";
import { HelpHint } from "./HelpHint.js";
import { contextLabel, latestUsage } from "./context-usage.js";
import { useReplyDisplay } from "./ReplyDisplayPreference.js";

type Info = { conversation: ConversationView; workspace?: WorkspaceMeta; tools: ToolOption[]; reconnecting: boolean; busy: boolean; onResume: () => Promise<void>; onCommand: (command: ConversationCommand, revision?: number) => Promise<void> };

const DURATIONS = [300000, 600000, 900000, 1800000] as const;
/** Same as the runtime's default request duration, which the frontend does not bundle. */
const DEFAULT_DURATION = 1800000;
/** How long each new request may run, all its calls together. */
function RequestDuration({ conversation, disabled, onCommand }: { conversation: ConversationView; disabled: boolean; onCommand: Info["onCommand"] }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>();
  const value = conversation.requestDurationMs ?? DEFAULT_DURATION;
  return <div className="info-request-duration">
    <SegmentedControl size="xs" radius="md" aria-label="每条请求最长运行" value={String(value)} disabled={disabled || busy}
      data={DURATIONS.map(ms => ({ value: String(ms), label: `${ms / 60000} 分钟` }))}
      onChange={next => { const durationMs = Number(next) as typeof DURATIONS[number]; if (durationMs === value) return; setBusy(true); setError(undefined);
        void onCommand({ kind: "request.duration.set", durationMs }).catch(failure => setError(conversationErrorMessage(failure))).finally(() => setBusy(false)); }}/>
    {error && <small role="alert" className="info-request-duration-error">{error}</small>}
  </div>;
}

function MemberList({ conversation, tools }: Pick<Info, "conversation" | "tools">) {
  const current = conversation.participants.filter(member => member.enabled);
  const former = conversation.participants.filter(member => !member.enabled);
  return <>
    <h3>当前成员 <small>{current.length}</small></h3>
    <ul className="info-member-list">{current.map(member => {
      const isPrimary = member.id === conversation.primaryParticipantId;
      const profile = member.profile;
      const grants = conversation.historyGrants?.filter(grant => grant.recipientParticipantId === member.id && grant.epoch === member.sessionEpoch);
      const selected = new Set(grants?.flatMap(grant => [...grant.selectedMessageIds, ...grant.sourceRefs, ...(grant.summaryRef ? [grant.summaryRef] : [])]));
      return <li key={member.id}>
        <span aria-hidden="true" className={isPrimary ? "info-avatar is-primary" : "info-avatar"}>{Array.from(member.name)[0]}</span>
        <div><strong>{member.name}</strong>{isPrimary && <span className="draft-primary-badge">主</span>}
          {profile && <dl className="info-profile">
            <div><dt>工具</dt><dd>{tools.find(tool => tool.id === profile.toolId)?.name ?? profile.toolId}</dd></div>
            <div><dt>模型</dt><dd>{profile.model}</dd></div>
            <div><dt>思考强度</dt><dd>{profile.reasoningEffort && profile.reasoningEffort !== "none" ? profile.reasoningEffort : "工具默认"}</dd></div>
          </dl>}
          <MemberPermissionLimits conversation={conversation} member={member}/>
          {(() => { const usage = latestUsage(conversation, member.id); return usage && <p className="info-context-usage">上下文 {contextLabel(usage)}</p>; })()}          {!!grants?.length && <p>{selected.size ? `旧记录已选 ${selected.size} 条` : "未选择旧记录"}</p>}
        </div>
      </li>;
    })}</ul>
    {former.length > 0 && <details className="info-former"><summary>已退出成员（{former.length}）</summary><p>{former.map(member => member.name).join("、")}</p></details>}
  </>;
}

function SessionStatus({ conversation, reconnecting, busy, onResume }: Pick<Info, "conversation" | "reconnecting" | "busy" | "onResume">) {
  const [pending, setPending] = useState(false);
  const [accepted, setAccepted] = useState<number>();
  const [error, setError] = useState<string>();
  if (reconnecting) return <>正在重新连接本地服务…</>;
  const control = composerControl(conversation);
  if (control === "resume") {
    const resume = async () => {
      setPending(true);
      setError(undefined);
      try { await onResume(); setAccepted(conversation.revision); }
      catch (failure) { setError(conversationErrorMessage(failure)); }
      finally { setPending(false); }
    };
    return <>{conversation.state === "paused" && conversation.transport?.queue.reason === "user" ? "会话已手动暂停" : "会话已暂停"}
      <button className="info-inline-action" type="button" disabled={busy || pending || accepted === conversation.revision} onClick={resume}>恢复</button>
      {error && <small role="alert">{error}</small>}</>;
  }
  if (control === "reconcile") return <>有执行结果待核对，请查看消息的投递证据。</>;
  if (control === "stopping") return <>正在停止成员调用，等待执行结果。</>;
  if (control === "restoring") return <>后台服务已重启，正在恢复会话…</>;
  return <>{control === "deleted" ? "已删除" : "会话已连接"}</>;
}

/** A person-chosen title replaces the automatic one and is no longer rewritten by the coordinator. */
function ConversationTitle({ conversation, busy, onCommand }: Pick<Info, "conversation" | "busy" | "onCommand">) {
  const [editing, setEditing] = useState(false), [draft, setDraft] = useState(conversation.title), [saving, setSaving] = useState(false), [error, setError] = useState<string>();
  useEffect(() => { if (!editing) setDraft(conversation.title); }, [conversation.title, editing]);
  const save = async () => {
    const title = draft.trim();
    if (!title) { setError("会话名称不能为空。"); return; }
    if (title === conversation.title) { setEditing(false); setError(undefined); return; }
    setSaving(true); setError(undefined);
    try { await onCommand({ kind: "title.set", title }); setEditing(false); }
    catch (failure) { setError(conversationErrorMessage(failure)); }
    finally { setSaving(false); }
  };
  if (!editing) return <div className="info-heading"><h3>{conversation.title}</h3>
    <button type="button" className="info-inline-action" disabled={busy} onClick={() => setEditing(true)}>重命名</button></div>;
  return <div className="info-heading info-heading-edit">
    <TextInput size="xs" aria-label="会话名称" value={draft} maxLength={120} autoFocus disabled={saving} onChange={event => { setDraft(event.currentTarget.value); setError(undefined); }}
      onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void save(); } else if (event.key === "Escape") { setEditing(false); setError(undefined); } }}/>
    <button type="button" className="info-inline-action" disabled={saving} onClick={() => void save()}>保存</button>
    <button type="button" className="info-inline-action" disabled={saving} onClick={() => { setEditing(false); setError(undefined); }}>取消</button>
    {error && <small role="alert">{error}</small>}
  </div>;
}

function InfoTabs({ conversation, workspace, tools, reconnecting, busy, onResume, onCommand, client, createdAt, onAttachment }: Info & { client: StudioApiClient; createdAt?: string | null; onAttachment: (id: string) => void }) {
  const { folded, setFolded } = useReplyDisplay();
  const primary = conversation.participants.find(member => member.id === conversation.primaryParticipantId);
  const isTeam = conversation.participants.filter(member => member.enabled).length > 1;
  const root = conversation.executionRoot;
  return <Tabs defaultValue="overview" keepMounted={false} className="conversation-info-tabs">
    <Tabs.List aria-label="会话信息分类"><Tabs.Tab value="overview">概览</Tabs.Tab><Tabs.Tab value="members">成员</Tabs.Tab><Tabs.Tab value="files">附件</Tabs.Tab><Tabs.Tab value="activity">最近动态</Tabs.Tab></Tabs.List>
    <Tabs.Panel value="overview">
      <ConversationTitle conversation={conversation} busy={busy} onCommand={onCommand}/>
      <dl className="info-facts">
        <div><dt>会话状态</dt><dd><SessionStatus conversation={conversation} reconnecting={reconnecting} busy={busy} onResume={onResume}/></dd></div>
        <div><dt>会话操作权限</dt><dd>{permissionLabel(conversation.permissionMode, conversation.confirmChanges)}</dd></div>
        <div><dt>折叠成员回复</dt><dd><Switch size="xs" aria-label="折叠成员回复" checked={folded} disabled={!setFolded} onChange={event => setFolded?.(event.currentTarget.checked)}/></dd></div>
        {createdAt && <div><dt>创建时间</dt><dd><time dateTime={createdAt}>{formatLocalDateTime(createdAt)}</time></dd></div>}
        {primary && <div><dt>主 Agent</dt><dd>{primary.name}</dd></div>}
        {isTeam && <div><dt>协调者自主组队</dt><dd>{conversation.coordinatorAutoParticipation ? "开启" : "关闭"}</dd></div>}
        <div className="info-facts-wide"><dt>每条请求最长运行 <HelpHint label="一条消息从发出到最终回复，协调、各成员和汇总合计最多用这么久；单个成员一次最长 10 分钟。改动从下一条消息开始生效。" width={300}/></dt><dd><RequestDuration conversation={conversation} disabled={reconnecting || busy || conversation.state === "deleted"} onCommand={onCommand}/></dd></div>
      </dl>
      <h3>工作空间</h3><dl className="info-facts info-workspace"><div><dt>名称</dt><dd>{workspace?.label ?? conversation.workspaceId}</dd></div>
        {workspace?.path && <div><dt>目录</dt><dd>{workspace.path}</dd></div>}
        {root?.path && root.path !== workspace?.path && <div><dt>执行目录</dt><dd>{root.path}</dd></div>}
      </dl>
    </Tabs.Panel>
    <Tabs.Panel value="members"><MemberList conversation={conversation} tools={tools}/></Tabs.Panel>
    <Tabs.Panel value="files"><ConversationInfoFiles client={client} conversation={conversation} onAttachment={onAttachment}/></Tabs.Panel>
    <Tabs.Panel value="activity"><ConversationRecentActivity client={client} workspaceId={conversation.workspaceId} conversationId={conversation.id} version={conversation.transport?.eventCount ?? conversation.revision}/></Tabs.Panel>
  </Tabs>;
}

export function ConversationInfoDialog({ opened, client, onClose, onAttachment, ...info }: Info & {
  opened: boolean; client: StudioApiClient; onClose: () => void; onAttachment: (id: string) => void;
}) {
  const { id, workspaceId } = info.conversation;
  const [createdAt, setCreatedAt] = useState<string | null>();
  useEffect(() => {
    if (!opened || createdAt !== undefined) return;
    let current = true;
    const route = `/api/v1/conversations/${encodeURIComponent(id)}/events?workspaceId=${encodeURIComponent(workspaceId)}&limit=1`;
    void client.getJson<{ events: ConversationEvent[] }>(route).then(page => {
      const first = page.events[0];
      if (current) setCreatedAt(first?.kind === "conversation.created" ? first.createdAt ?? null : null);
    }).catch(() => { /* Creation time is optional. Retry on the next open. */ });
    return () => { current = false; };
  }, [opened, createdAt, client, id, workspaceId]);
  return <Modal opened={opened} onClose={onClose} title="会话信息" centered size={720} classNames={{ content: "conversation-info-dialog", body: "conversation-info-body" }} closeButtonProps={{ "aria-label": "关闭会话信息" }}>
    <InfoTabs {...info} client={client} createdAt={createdAt} onAttachment={id => { onClose(); onAttachment(id); }}/>
  </Modal>;
}
