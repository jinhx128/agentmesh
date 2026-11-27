import { Title } from "@mantine/core";
import { useState, type ReactNode } from "react";
import { ConversationInfoDialog } from "./ConversationInfoDialog.js";
import type { StudioApiClient } from "../../api/client.js";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";
import { type ToolOption, type WorkspaceMeta } from "./model.js";

export function ConversationHeader({ conversation, workspace, tools, reconnecting, onInvite, client, onAttachment, onResume, onCommand, busy, children }: {
  conversation: ConversationView;
  workspace?: WorkspaceMeta;
  tools: ToolOption[];
  reconnecting: boolean;
  onInvite: () => void;
  client: StudioApiClient;
  onAttachment: (id: string) => void;
  busy: boolean;
  onResume: () => Promise<void>;
  onCommand: (command: ConversationCommand, revision?: number) => Promise<void>;
  children: ReactNode;
}) {
  const [infoOpen, setInfoOpen] = useState(false);
  return <>
    <header className="conversation-topbar">
      <div className="conversation-heading"><Title order={2} title={conversation.title}>{conversation.title}</Title></div>
      {conversation.state !== "deleted" && <div className="conversation-members-row" aria-label="本会话成员列表">
        {children}
        <button type="button" className="conversation-invite" aria-label="添加成员" title="添加成员" onClick={onInvite}>
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M10 4v12M4 10h12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
        </button>
      </div>}
      <button type="button" className="conversation-info-trigger" aria-haspopup="dialog" onClick={() => setInfoOpen(true)}>会话信息</button>
    </header>
    <ConversationInfoDialog opened={infoOpen} conversation={conversation} workspace={workspace} tools={tools} client={client} reconnecting={reconnecting} busy={busy} onResume={onResume} onCommand={onCommand} onClose={() => setInfoOpen(false)} onAttachment={onAttachment}/>
  </>;
}
