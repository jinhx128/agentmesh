import { Text, Title } from "@mantine/core";
import { useState, type ReactNode } from "react";
import { ConversationInfoDialog } from "./ConversationInfoDialog.js";
import type { StudioApiClient } from "../../api/client.js";
import type { ConversationView } from "@agentmesh/sdk";
import { shouldAutoResumeOnOpen, type ToolOption, type WorkspaceMeta } from "./model.js";

export function ConversationHeader({ conversation, workspace, tools, reconnecting, onInvite, client, onAttachment, children }: {
  conversation: ConversationView;
  workspace?: WorkspaceMeta;
  tools: ToolOption[];
  reconnecting: boolean;
  onInvite: () => void;
  client: StudioApiClient;
  onAttachment: (id: string) => void;
  children: ReactNode;
}) {
  const [infoOpen, setInfoOpen] = useState(false);
  const members = conversation.participants.filter(member => member.enabled);
  const kind = members.length === 1 ? "单人会话" : "团队会话";
  const status = reconnecting ? "正在重连" : conversation.pendingControl ? "正在停止并核对" : shouldAutoResumeOnOpen(conversation) ? "正在恢复"
    : conversation.state === "deleted" ? "已删除" : conversation.state === "paused" || conversation.transport?.queue.frozen ? "已暂停" : "会话已连接";

  return <>
    <header className="conversation-topbar">
      <div className="conversation-heading"><Title order={2} title={conversation.title}>{conversation.title}</Title><Text size="xs" c="dimmed">{kind}</Text></div>
      {conversation.state !== "deleted" && <div className="conversation-members-row" aria-label="本会话成员列表">
        {children}
        <button type="button" className="conversation-invite" aria-label="添加成员" title="添加成员" onClick={onInvite}>
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M10 4v12M4 10h12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
        </button>
      </div>}
      <button type="button" className="conversation-info-trigger" aria-haspopup="dialog" onClick={() => setInfoOpen(true)}>会话信息</button>
    </header>
    <ConversationInfoDialog opened={infoOpen} conversation={conversation} workspace={workspace} tools={tools} client={client} status={status} onClose={() => setInfoOpen(false)} onAttachment={onAttachment}/>
  </>;
}
