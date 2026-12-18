import { Modal, Switch, Tabs, TextInput } from "@mantine/core";
import { useEffect, useState } from "react";
import type { ConversationCommand, ConversationEvent, ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { formatLocalDateTime } from "../../app/time.js";
import { ConversationInfoFiles } from "./ConversationInfoFiles.js";
import { FullAccessConfirmation, levelOf, MemberPermissionLimits, MemberPermissionSelect, permissionLevels, type PermissionLevel } from "./SessionPermissions.js";
import { composerControl } from "./composer-control.js";
import { conversationErrorMessage } from "./errors.js";
import { MAX_CONVERSATION_MEMBERS, type ToolOption, type WorkspaceMeta } from "./model.js";
import { ConversationRecentActivity } from "./ConversationRecentActivity.js";
import { HelpHint } from "./HelpHint.js";
import { contextLabel, latestUsage, memberSpend, spendLabel } from "./context-usage.js";
import { useReplyDisplay } from "./ReplyDisplayPreference.js";
import { MemberSelect } from "./MemberSelect.js";
import { MemberSettingsDialog } from "./MemberActions.js";

type Info = { conversation: ConversationView; workspace?: WorkspaceMeta; tools: ToolOption[]; reconnecting: boolean; busy: boolean; onResume: () => Promise<void>; onCommand: (command: ConversationCommand, revision?: number) => Promise<void>; onInvite?: () => void };

const DURATIONS = [300000, 600000, 900000, 1800000] as const;
type Duration = typeof DURATIONS[number];
/** Same as the runtime's default request duration, which the frontend does not bundle. */
const DEFAULT_DURATION: Duration = 1800000;
const durationOf = (conversation: ConversationView) => (conversation.requestDurationMs ?? DEFAULT_DURATION) as Duration;
const HELP = {
  duration: "一条消息从发出到最终回复，协调、各成员和汇总合计最多用这么久；单个成员一次最长 10 分钟。改动从下一条消息开始生效。",
  rebind: "默认关闭：成员的服务地址、账号或模型变化时，原工具会话不会发往新服务；只换凭据或键顺序变化时会直接沿用。打开后，任何配置变化（工具本身除外）都继续原会话，聊天记录和已授权内容保留。",
  autoParticipation: "开启后，你 @ 的成员作为候选人，由协调者决定实际让谁参与：简单问题可自己回答或只叫少数成员，每轮最多 4 位成员参与。改动从下一条消息开始生效。",
};

function MemberList({ conversation, tools, client, onCommand, onLocateMessage, onInvite }: Pick<Info, "conversation" | "tools" | "onInvite"> & { client: StudioApiClient; onCommand: Info["onCommand"]; onLocateMessage: (messageId: string) => boolean }) {
  const [editingMember, setEditingMember] = useState<{ id: string; intent: "settings" | "remove" }>();
  const current = conversation.participants.filter(member => member.enabled);
  const full = current.length >= MAX_CONVERSATION_MEMBERS;
  const former = conversation.participants.filter(member => !member.enabled);
  return <>
    <div className="info-members-head"><h3>当前成员 <small>{current.length}/{MAX_CONVERSATION_MEMBERS}</small></h3>{onInvite && <button type="button" className="info-member-add" disabled={full} title={full ? `最多 ${MAX_CONVERSATION_MEMBERS} 位成员` : "添加成员"} onClick={onInvite}>＋ 添加成员</button>}</div>
    <ul className="info-member-list">{current.map(member => {
      const isPrimary = member.id === conversation.primaryParticipantId;
      const profile = member.profile;
      const grants = conversation.historyGrants?.filter(grant => grant.recipientParticipantId === member.id && grant.epoch === member.sessionEpoch);
      const selected = new Set(grants?.flatMap(grant => [...grant.selectedMessageIds, ...grant.sourceRefs, ...(grant.summaryRef ? [grant.summaryRef] : [])]));
      const usage = latestUsage(conversation, member.id), spend = spendLabel(memberSpend(conversation, member.id));
      const usageText = [usage && `上下文 ${contextLabel(usage)}`, spend].filter(Boolean).join(" · ");
      return <li key={member.id}>
        <div className="info-member-head">
          <span aria-hidden="true" className={isPrimary ? "info-avatar is-primary" : "info-avatar"}>{Array.from(member.name)[0]}</span>
          <div className="info-member-title"><strong title={member.name}>{member.name}</strong>{isPrimary && <span className="draft-primary-badge">主</span>}</div>
          <div className="info-member-actions">
            <button type="button" className="info-member-action" aria-label={`设置 ${member.name}`} aria-haspopup="dialog" onClick={() => setEditingMember({ id: member.id, intent: "settings" })}>设置</button>
            {!isPrimary && <button type="button" className="info-member-action is-danger" aria-label={`移除 ${member.name}`} aria-haspopup="dialog" onClick={() => setEditingMember({ id: member.id, intent: "remove" })}>移除</button>}
          </div>
        </div>
        <div className="info-member-details">
          {profile && <dl className="info-profile">
            <div><dt>工具</dt><dd>{tools.find(tool => tool.id === profile.toolId)?.name ?? profile.toolId}</dd></div>
            <div><dt>模型</dt><dd>{profile.model}</dd></div>
            <div><dt>思考强度</dt><dd>{profile.reasoningEffort && profile.reasoningEffort !== "none" ? profile.reasoningEffort : "工具默认"}</dd></div>
          </dl>}
          <MemberPermissionLimits conversation={conversation} member={member}/>
          {usageText && <p className="info-context-usage">{usageText}</p>}
          {!!grants?.length && <p>{selected.size ? `旧记录已选 ${selected.size} 条` : "未选择旧记录"}</p>}
        </div>
      </li>;
    })}</ul>
    {former.length > 0 && <details className="info-former"><summary>已退出成员（{former.length}）</summary><p>{former.map(member => member.name).join("、")}</p></details>}
    <MemberSettingsDialog conversation={conversation} client={client} onCommand={onCommand} participantId={editingMember?.id} intent={editingMember?.intent} onClose={() => setEditingMember(undefined)} onLocateMessage={onLocateMessage}/>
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

function ConversationOverviewPanel({ conversation, workspace, reconnecting, busy, createdAt, onResume, onCommand }: Pick<Info, "conversation" | "workspace" | "reconnecting" | "busy" | "onResume" | "onCommand"> & { createdAt?: string | null }) {
  const { folded, setFolded } = useReplyDisplay();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [needsConfirm, setNeedsConfirm] = useState<string[] | undefined>();

  const primary = conversation.participants.find(m => m.id === conversation.primaryParticipantId);
  const enabled = conversation.participants.filter(m => m.enabled);
  const isTeam = enabled.length > 1;
  const level = levelOf(conversation.permissionMode, conversation.confirmChanges);
  const autoParticipation = conversation.coordinatorAutoParticipation === true;
  const rebindOnRouteChange = conversation.rebindOnRouteChange === true;
  const duration = durationOf(conversation);
  const primaryLocked = conversation.primaryChange?.allowed === false;
  const locked = reconnecting || busy || conversation.state === "deleted";
  // A connected conversation needs no status line; paused, reconciling or restoring ones keep theirs (and the resume button).
  const showStatus = reconnecting || !["send", "pause"].includes(composerControl(conversation));

  const [draftTitle, setDraftTitle] = useState(conversation.title);
  const [draftFolded, setDraftFolded] = useState(folded);
  const [draftPermission, setDraftPermission] = useState<PermissionLevel | undefined>(level);
  const [draftPrimary, setDraftPrimary] = useState(conversation.primaryParticipantId);
  const [draftAutoParticipation, setDraftAutoParticipation] = useState(autoParticipation);
  const [draftRebind, setDraftRebind] = useState(rebindOnRouteChange);
  const [draftDuration, setDraftDuration] = useState<Duration>(duration);

  const startEdit = () => {
    setDraftTitle(conversation.title);
    setDraftFolded(folded);
    setDraftPermission(level);
    setDraftPrimary(conversation.primaryParticipantId);
    setDraftAutoParticipation(autoParticipation);
    setDraftRebind(rebindOnRouteChange);
    setDraftDuration(duration);
    setEditing(true);
    setError(undefined);
  };

  const cancel = () => {
    setEditing(false);
    setError(undefined);
    setNeedsConfirm(undefined);
  };

  // Each command advances the conversation revision by exactly one, so the next one has to expect the following number.
  // Sending them with the revision of this render would fail the second command with REVISION_CONFLICT.
  const save = async (confirmedFullAccess = false) => {
    const title = draftTitle.trim();
    if (!title) { setError("会话名称不能为空。"); return; }
    const spec = draftPermission && draftPermission !== level ? permissionLevels[draftPermission] : undefined;
    // Same rule as the permission menu: raising the conversation to full access asks first, before anything is sent.
    if (spec?.mode === "full-access" && conversation.permissionMode !== "full-access" && !confirmedFullAccess) {
      setNeedsConfirm(conversation.participants.filter(m => m.enabled && !m.permissionMode).map(m => m.name));
      return;
    }
    setError(undefined);
    setSaving(true);
    let revision = conversation.revision;
    const send = async (command: ConversationCommand) => { await onCommand(command, revision); revision++; };
    try {
      if (title !== conversation.title) await send({ kind: "title.set", title });
      if (spec) await send({ kind: "permission.set", permissionMode: spec.mode, confirmedFullAccess, confirmChanges: spec.confirmChanges });
      if (draftPrimary !== conversation.primaryParticipantId) await send({ kind: "primary.set", targetParticipantId: draftPrimary, expectedPrimaryRevision: conversation.primaryRevision });
      if (isTeam && draftAutoParticipation !== autoParticipation) await send({ kind: "participation.set", enabled: draftAutoParticipation });
      if (draftRebind !== rebindOnRouteChange) await send({ kind: "rebind.set", enabled: draftRebind });
      if (draftDuration !== duration) await send({ kind: "request.duration.set", durationMs: draftDuration });
      if (draftFolded !== folded) setFolded?.(draftFolded);
      setEditing(false);
    } catch (failure) {
      setError(conversationErrorMessage(failure));
    } finally {
      setSaving(false);
    }
  };

  const durationChoices = DURATIONS.map(ms => ({ value: String(ms), label: `${ms / 60000} 分钟` }));
  const createdRow = <div><dt>创建时间</dt><dd>{createdAt ? <time dateTime={createdAt}>{formatLocalDateTime(createdAt)}</time> : "—"}</dd></div>;
  const root = conversation.executionRoot;
  const hasExecutionRoot = !!root?.path && root.path !== workspace?.path;
  const pathRow = (workspace?.path || hasExecutionRoot) && <div className="info-facts-wide info-facts-path">
    {workspace?.path && <div><dt>目录</dt><dd className="info-workspace-path">{workspace.path}</dd></div>}
    {hasExecutionRoot && <div><dt>执行目录</dt><dd className="info-workspace-path">{root!.path}</dd></div>}
  </div>;
  const statusRow = showStatus && <div className="info-facts-wide"><dt>会话状态</dt><dd><SessionStatus conversation={conversation} reconnecting={reconnecting} busy={busy} onResume={onResume}/></dd></div>;

  return <section className="info-overview-section">
    {!editing ? (
      <><dl className="info-facts">
        <div><dt>名称</dt><dd>{conversation.title}</dd></div>
        {createdRow}
        {statusRow}
        <div><dt>权限模式</dt><dd>{level ? permissionLevels[level].label : "沿用原设置"}</dd></div>
        <div><dt>折叠成员回复</dt><dd>{folded ? "开启" : "关闭"}</dd></div>
        {primary && <div><dt>主 Agent</dt><dd>{primary.name}</dd></div>}
        {isTeam && <div><dt>协调者自主组队 <HelpHint title="协调者自主组队" label={HELP.autoParticipation} width={300}/></dt><dd>{autoParticipation ? "开启" : "关闭"}</dd></div>}
        <div><dt>每条请求最长运行 <HelpHint title="每条请求最长运行" label={HELP.duration} width={300}/></dt><dd>{duration / 60000} 分钟</dd></div>
        <div><dt>服务配置变化 <HelpHint title="服务配置变化" label={HELP.rebind} width={300}/></dt><dd>{rebindOnRouteChange ? "开启" : "关闭"}</dd></div>
        {pathRow}
      </dl>
      <div className="info-settings-actions">
        <button type="button" className="info-action-button is-primary" disabled={locked} onClick={startEdit}>修改</button>
      </div></>
    ) : (
      <><dl className="info-facts">
        <div><dt>名称</dt>
          <dd><TextInput size="xs" aria-label="会话名称" value={draftTitle} maxLength={120} disabled={saving}
            onChange={event => setDraftTitle(event.currentTarget.value)}/></dd></div>
        {createdRow}
        {statusRow}
        <div><dt>权限模式</dt><dd><MemberPermissionSelect session value={draftPermission} disabled={saving} onChange={setDraftPermission}/></dd></div>
        <div><dt>折叠成员回复</dt><dd className="info-facts-switch">
          <Switch size="xs" aria-label="折叠成员回复" checked={draftFolded} disabled={saving || !setFolded} onChange={event => setDraftFolded(event.currentTarget.checked)}/></dd></div>
        {primary && <div><dt>主 Agent</dt><dd>{isTeam ? <>
          <MemberSelect aria-label="主 Agent" disabled={saving || primaryLocked} value={draftPrimary} data={enabled.map(m => ({ value: m.id, label: m.name }))} onChange={next => setDraftPrimary(next ?? draftPrimary)}/>
          {primaryLocked && <small className="info-field-note">请先完成或取消当前请求，再切换主 Agent。</small>}</> : primary.name}</dd></div>}
        {isTeam && <div><dt>协调者自主组队 <HelpHint title="协调者自主组队" label={HELP.autoParticipation} width={300}/></dt><dd className="info-facts-switch">
          <Switch size="xs" aria-label="协调者自主组队" checked={draftAutoParticipation} disabled={saving} onChange={event => setDraftAutoParticipation(event.currentTarget.checked)}/></dd></div>}
        <div><dt>每条请求最长运行 <HelpHint title="每条请求最长运行" label={HELP.duration} width={300}/></dt>
          <dd><MemberSelect aria-label="每条请求最长运行" disabled={saving} value={String(draftDuration)} data={durationChoices} onChange={next => { if (next) setDraftDuration(Number(next) as Duration); }}/></dd></div>
        <div><dt>服务配置变化 <HelpHint title="服务配置变化" label={HELP.rebind} width={300}/></dt>
          <dd className="info-facts-switch"><Switch size="xs" aria-label="服务配置变化时沿用原会话" checked={draftRebind} disabled={saving} onChange={event => setDraftRebind(event.currentTarget.checked)}/></dd></div>
        {pathRow}
      </dl>
      {error && <small role="alert" className="info-error">{error}</small>}
      <div className="info-settings-actions">
        <button type="button" className="info-action-button" disabled={saving} onClick={cancel}>取消</button>
        <button type="button" className="info-action-button is-primary" disabled={saving} onClick={() => void save()}>确认</button>
      </div></>
    )}

    <FullAccessConfirmation names={needsConfirm} onClose={() => setNeedsConfirm(undefined)} onConfirm={() => { setNeedsConfirm(undefined); void save(true); }}/>
  </section>;
}

function InfoTabs({ conversation, workspace, tools, reconnecting, busy, onResume, onCommand, client, createdAt, onAttachment, onClose, onInvite, onZoomChange }: Info & { client: StudioApiClient; createdAt?: string | null; onAttachment: (id: string) => void; onClose: () => void; onZoomChange: (open: boolean) => void }) {
  const locateMessage = (messageId: string) => {
    const node = [...document.querySelectorAll<HTMLElement>("[data-message-id]")].find(node => node.dataset.messageId === messageId);
    if (!node) return false;
    onClose();
    requestAnimationFrame(() => node.scrollIntoView({ block: "center", behavior: "smooth" }));
    return true;
  };
  return <Tabs defaultValue="overview" keepMounted={false} className="conversation-info-tabs">
    <Tabs.List aria-label="会话信息分类"><Tabs.Tab value="overview">基础</Tabs.Tab><Tabs.Tab value="members">成员</Tabs.Tab><Tabs.Tab value="files">附件</Tabs.Tab><Tabs.Tab value="activity">最近动态</Tabs.Tab></Tabs.List>
    <Tabs.Panel value="overview">
      <ConversationOverviewPanel conversation={conversation} workspace={workspace} reconnecting={reconnecting} busy={busy} createdAt={createdAt} onResume={onResume} onCommand={onCommand}/>
    </Tabs.Panel>
    <Tabs.Panel value="members"><MemberList conversation={conversation} tools={tools} client={client} onCommand={onCommand} onLocateMessage={locateMessage} onInvite={onInvite}/></Tabs.Panel>
    <Tabs.Panel value="files"><ConversationInfoFiles client={client} conversation={conversation} onAttachment={onAttachment} onZoomChange={onZoomChange}/></Tabs.Panel>
    <Tabs.Panel value="activity"><ConversationRecentActivity client={client} workspaceId={conversation.workspaceId} conversationId={conversation.id} version={conversation.transport?.eventCount ?? conversation.revision}/></Tabs.Panel>
  </Tabs>;
}

export function ConversationInfoDialog({ opened, client, onClose, onAttachment, ...info }: Info & {
  opened: boolean; client: StudioApiClient; onClose: () => void; onAttachment: (id: string) => void;
}) {
  const { id, workspaceId } = info.conversation;
  const [createdAt, setCreatedAt] = useState<string | null>();
  const [zoomOpen, setZoomOpen] = useState(false);
  useEffect(() => { if (!opened) setZoomOpen(false); }, [opened]);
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
  return <Modal opened={opened} onClose={onClose} closeOnEscape={!zoomOpen} title="会话信息" centered size={720} classNames={{ content: "conversation-info-dialog", body: "conversation-info-body" }} closeButtonProps={{ "aria-label": "关闭会话信息" }}>
    <InfoTabs {...info} client={client} createdAt={createdAt} onClose={onClose} onZoomChange={setZoomOpen} onAttachment={id => { onClose(); onAttachment(id); }}/>
  </Modal>;
}
