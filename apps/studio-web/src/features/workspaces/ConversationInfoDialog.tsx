import { Modal, Tabs } from "@mantine/core";
import { useEffect, useState } from "react";
import type { ConversationEvent, ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { formatLocalDateTime } from "../../app/time.js";
import { attachmentSizeLabel } from "./AttachmentPreview.js";
import type { ToolOption, WorkspaceMeta } from "./model.js";
import { ConversationRecentActivity } from "./ConversationRecentActivity.js";
import { FileIcon } from "./WorkspaceIcons.js";

type Info = { conversation: ConversationView; workspace?: WorkspaceMeta; tools: ToolOption[]; status: string };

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
          {!!grants?.length && <p>{selected.size ? `旧记录已选 ${selected.size} 条` : "未选择旧记录"}</p>}
        </div>
      </li>;
    })}</ul>
    {former.length > 0 && <details className="info-former"><summary>已退出成员（{former.length}）</summary><p>{former.map(member => member.name).join("、")}</p></details>}
  </>;
}

function InfoTabs({ conversation, workspace, tools, status, client, createdAt, onAttachment }: Info & { client: StudioApiClient; createdAt?: string | null; onAttachment: (id: string) => void }) {
  const primary = conversation.participants.find(member => member.id === conversation.primaryParticipantId);
  const isTeam = conversation.participants.filter(member => member.enabled).length > 1;
  const root = conversation.executionRoot;
  const attachments = conversation.attachments ?? [];
  return <Tabs defaultValue="overview" keepMounted={false} className="conversation-info-tabs">
    <Tabs.List aria-label="会话信息分类"><Tabs.Tab value="overview">概览</Tabs.Tab><Tabs.Tab value="members">成员</Tabs.Tab><Tabs.Tab value="files">附件</Tabs.Tab><Tabs.Tab value="activity">最近动态</Tabs.Tab></Tabs.List>
    <Tabs.Panel value="overview">
      <div className="info-heading"><h3>{conversation.title}</h3></div>
      <dl className="info-facts">
        <div><dt>会话状态</dt><dd>{status}</dd></div>
        {createdAt && <div><dt>创建时间</dt><dd><time dateTime={createdAt}>{formatLocalDateTime(createdAt)}</time></dd></div>}
        {primary && <div><dt>主 Agent</dt><dd>{primary.name}</dd></div>}
        {isTeam && <div><dt>主 Agent 全程协调</dt><dd>{conversation.primaryCoordination ? "开启" : "关闭"}</dd></div>}
      </dl>
      <h3>工作空间</h3><dl className="info-facts info-workspace"><div><dt>名称</dt><dd>{workspace?.label ?? conversation.workspaceId}</dd></div>
        {workspace?.path && <div><dt>目录</dt><dd>{workspace.path}</dd></div>}
        {root?.path && root.path !== workspace?.path && <div><dt>执行目录</dt><dd>{root.path}</dd></div>}
      </dl>
    </Tabs.Panel>
    <Tabs.Panel value="members"><MemberList conversation={conversation} tools={tools}/></Tabs.Panel>
    <Tabs.Panel value="files"><h3>会话附件 <small>{attachments.length}</small></h3>
      {attachments.length ? <ul className="info-file-list">{attachments.slice().reverse().map(file => <li key={file.id}>
        <button type="button" aria-label={`预览 ${file.name}`} onClick={() => onAttachment(file.id)}><FileIcon size={22}/><span><strong>{file.name}</strong><small>{attachmentSizeLabel(file.size)}{file.createdAt && <> · <time dateTime={file.createdAt}>{formatLocalDateTime(file.createdAt)}</time></>}</small></span><span aria-hidden="true">›</span></button>
      </li>)}</ul> : <p className="info-empty">这个会话还没有附件。</p>}
    </Tabs.Panel>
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
