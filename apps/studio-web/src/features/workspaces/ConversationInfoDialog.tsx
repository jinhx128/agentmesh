import { Modal, Switch, Tabs, TextInput } from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import type { ConversationCommand, ConversationEvent, ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { formatLocalDateTime } from "../../app/time.js";
import { ConversationInfoFiles } from "./ConversationInfoFiles.js";
import { FullAccessConfirmation, levelOf, MemberPermissionLimits, MemberPermissionSelect, permissionLevels, type PermissionLevel } from "./SessionPermissions.js";
import { composerControl } from "./composer-control.js";
import { conversationErrorMessage } from "./errors.js";
import { MAX_CONVERSATION_MEMBERS, type ToolOption, type WorkspaceMeta } from "./model.js";
import { ConversationRecentActivity } from "./ConversationRecentActivity.js";
import { ConversationChatHistory } from "./ConversationChatHistory.js";
import { HelpHint } from "./HelpHint.js";
import { contextLabel, latestUsage, memberSpend, spendLabel } from "./context-usage.js";
import { MemberSelect } from "./MemberSelect.js";
import { MemberSettingsDialog } from "./MemberActions.js";

type Info = { conversation: ConversationView; workspace?: WorkspaceMeta; tools: ToolOption[]; reconnecting: boolean; busy: boolean; onResume: () => Promise<void>; onCommand: (command: ConversationCommand, revision?: number) => Promise<void>; onInvite?: () => void };

const HELP = {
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
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [draftTitle, setDraftTitle] = useState(conversation.title);
  const [pendingPermission, setPendingPermission] = useState<{ level: PermissionLevel; names: string[]; revision: number }>();
  const revisionRef = useRef(conversation.revision);

  useEffect(() => { revisionRef.current = conversation.revision; }, [conversation.revision]);
  useEffect(() => { setDraftTitle(conversation.title); }, [conversation.title]);

  const primary = conversation.participants.find(m => m.id === conversation.primaryParticipantId);
  const enabled = conversation.participants.filter(m => m.enabled);
  const isTeam = enabled.length > 1;
  const level = levelOf(conversation.permissionMode, conversation.confirmChanges);
  const autoParticipation = conversation.coordinatorAutoParticipation === true;
  const primaryLocked = conversation.primaryChange?.allowed === false;
  const locked = reconnecting || busy || conversation.state === "deleted";
  const disabled = locked || saving;
  // A connected conversation needs no status line; paused, reconciling or restoring ones keep theirs (and the resume button).
  const showStatus = reconnecting || !["send", "pause"].includes(composerControl(conversation));

  const runCommand = async (command: ConversationCommand, revision = revisionRef.current): Promise<boolean> => {
    setSaving(true);
    setError(undefined);
    try {
      await onCommand(command, revision);
      revisionRef.current = revision + 1;
      return true;
    } catch (failure) {
      setError(conversationErrorMessage(failure));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const commitTitle = async () => {
    if (locked || saving) return;
    const title = draftTitle.trim();
    if (title === conversation.title) {
      if (title !== draftTitle) setDraftTitle(title);
      return;
    }
    if (!title) {
      setError("会话名称不能为空。");
      setDraftTitle(conversation.title);
      return;
    }
    setDraftTitle(title);
    if (!await runCommand({ kind: "title.set", title })) setDraftTitle(conversation.title);
  };

  const applyPermission = async (nextLevel: PermissionLevel, confirmedFullAccess = false, revision = revisionRef.current) => {
    const spec = permissionLevels[nextLevel];
    await runCommand({ kind: "permission.set", permissionMode: spec.mode, confirmedFullAccess, confirmChanges: spec.confirmChanges }, revision);
  };

  const selectPermission = (nextLevel: PermissionLevel) => {
    if (nextLevel === level || disabled) return;
    const spec = permissionLevels[nextLevel];
    // Same rule as the permission menu: raising the conversation to full access asks first, before anything is sent.
    if (spec.mode === "full-access" && conversation.permissionMode !== "full-access") {
      setPendingPermission({
        level: nextLevel,
        names: conversation.participants.filter(m => m.enabled && !m.permissionMode).map(m => m.name),
        revision: revisionRef.current,
      });
      return;
    }
    void applyPermission(nextLevel);
  };

  const confirmFullAccess = () => {
    const pending = pendingPermission;
    setPendingPermission(undefined);
    if (pending) void applyPermission(pending.level, true, pending.revision);
  };

  const changePrimary = (next: string | null) => {
    if (!next || next === conversation.primaryParticipantId || disabled) return;
    void runCommand({ kind: "primary.set", targetParticipantId: next, expectedPrimaryRevision: conversation.primaryRevision });
  };

  const changeAutoParticipation = (checked: boolean) => {
    if (disabled || checked === autoParticipation) return;
    void runCommand({ kind: "participation.set", enabled: checked });
  };

  const root = conversation.executionRoot;
  const hasExecutionRoot = !!root?.path && root.path !== workspace?.path;

  return <section className="info-overview-section">
    <div className="info-overview-card">
      <div className="info-overview-row">
        <span className="info-overview-label">名称</span>
        <div className="info-overview-value">
          <TextInput className="info-row-input" size="sm" aria-label="会话名称" value={draftTitle} maxLength={120} disabled={disabled}
            onChange={event => setDraftTitle(event.currentTarget.value)}
            onBlur={() => void commitTitle()}
            onKeyDown={event => {
              if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); }
              else if (event.key === "Escape") { event.preventDefault(); setDraftTitle(conversation.title); }
            }}/>
        </div>
      </div>
      {showStatus && <div className="info-overview-row">
        <span className="info-overview-label">会话状态</span>
        <div className="info-overview-value is-static"><SessionStatus conversation={conversation} reconnecting={reconnecting} busy={busy} onResume={onResume}/></div>
      </div>}
      <div className="info-overview-row">
        <span className="info-overview-label">权限模式</span>
        <div className="info-overview-value">
          <div className="info-row-select">
            <MemberPermissionSelect session value={level} disabled={disabled} onChange={next => { if (next) selectPermission(next); }}/>
          </div>
        </div>
      </div>
      {primary && <div className="info-overview-row">
        <span className="info-overview-label">主 Agent</span>
        <div className="info-overview-value">
          {isTeam ? <>
            <MemberSelect className="info-row-select" aria-label="主 Agent" disabled={disabled || primaryLocked} value={conversation.primaryParticipantId} data={enabled.map(m => ({ value: m.id, label: m.name }))} onChange={changePrimary}/>
            {primaryLocked && <small className="info-field-note">请先完成或取消当前请求，再切换主 Agent。</small>}
          </> : <span>{primary.name}</span>}
        </div>
      </div>}
      {isTeam && <div className="info-overview-row">
        <span className="info-overview-label">协调者自主组队 <HelpHint title="协调者自主组队" label={HELP.autoParticipation} width={300}/></span>
        <div className="info-overview-value info-overview-switch">
          <Switch size="sm" aria-label="协调者自主组队" checked={autoParticipation} disabled={disabled} onChange={event => changeAutoParticipation(event.currentTarget.checked)}/>
        </div>
      </div>}
      <div className="info-overview-row">
        <span className="info-overview-label">创建时间</span>
        <div className="info-overview-value is-static">
          {createdAt ? <time dateTime={createdAt}>{formatLocalDateTime(createdAt)}</time> : "—"}
        </div>
      </div>
      {workspace?.path && <div className="info-overview-row is-top">
        <span className="info-overview-label">目录</span>
        <div className="info-overview-value is-static"><span className="info-workspace-path">{workspace.path}</span></div>
      </div>}
      {hasExecutionRoot && <div className="info-overview-row is-top">
        <span className="info-overview-label">执行目录</span>
        <div className="info-overview-value is-static"><span className="info-workspace-path">{root!.path}</span></div>
      </div>}
    </div>
    {error && <small role="alert" className="info-error">{error}</small>}
    <FullAccessConfirmation names={pendingPermission?.names} onClose={() => setPendingPermission(undefined)} onConfirm={confirmFullAccess}/>
  </section>;
}

function InfoTabs({ conversation, workspace, tools, reconnecting, busy, onResume, onCommand, client, createdAt, onAttachment, onClose, onInvite, onZoomChange, onOverlayOpenChange }: Info & { client: StudioApiClient; createdAt?: string | null; onAttachment: (id: string) => void; onClose: () => void; onZoomChange: (open: boolean) => void; onOverlayOpenChange: (open: boolean) => void }) {
  const locateMessage = (messageId: string) => {
    const node = [...document.querySelectorAll<HTMLElement>("[data-message-id]")].find(node => node.dataset.messageId === messageId);
    if (!node) return false;
    onClose();
    requestAnimationFrame(() => node.scrollIntoView({ block: "center", behavior: "smooth" }));
    return true;
  };
  return <Tabs defaultValue="overview" keepMounted={false} className="conversation-info-tabs">
    <Tabs.List aria-label="会话信息分类"><Tabs.Tab value="overview">基础</Tabs.Tab><Tabs.Tab value="members">成员</Tabs.Tab><Tabs.Tab value="files">附件</Tabs.Tab><Tabs.Tab value="activity">最近动态</Tabs.Tab><Tabs.Tab value="records">会话记录</Tabs.Tab></Tabs.List>
    <Tabs.Panel value="overview">
      <ConversationOverviewPanel conversation={conversation} workspace={workspace} reconnecting={reconnecting} busy={busy} createdAt={createdAt} onResume={onResume} onCommand={onCommand}/>
    </Tabs.Panel>
    <Tabs.Panel value="members"><MemberList conversation={conversation} tools={tools} client={client} onCommand={onCommand} onLocateMessage={locateMessage} onInvite={onInvite}/></Tabs.Panel>
    <Tabs.Panel value="files"><ConversationInfoFiles client={client} conversation={conversation} onAttachment={onAttachment} onZoomChange={onZoomChange}/></Tabs.Panel>
    <Tabs.Panel value="activity"><ConversationRecentActivity client={client} workspaceId={conversation.workspaceId} conversationId={conversation.id} version={conversation.transport?.eventCount ?? conversation.revision}/></Tabs.Panel>
    <Tabs.Panel value="records"><ConversationChatHistory client={client} conversation={conversation} version={conversation.transport?.messageCount ?? conversation.revision} onAttachment={onAttachment} onOverlayOpenChange={onOverlayOpenChange}/></Tabs.Panel>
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
    <InfoTabs {...info} client={client} createdAt={createdAt} onClose={onClose} onZoomChange={setZoomOpen} onOverlayOpenChange={setZoomOpen} onAttachment={id => { onClose(); onAttachment(id); }}/>
  </Modal>;
}
