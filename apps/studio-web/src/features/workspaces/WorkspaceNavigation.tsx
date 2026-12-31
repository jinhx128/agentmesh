import { Menu } from '@mantine/core';
import { useState } from 'react';
import type { ConversationView } from '@agentmesh/sdk';
import type { WorkspaceMeta } from './model.js';
import { ChevronIcon, TrashIcon } from './WorkspaceIcons.js';
export type SidebarConversation = Pick<ConversationView, 'id' | 'workspaceId' | 'title' | 'state'> & { lastChatAt: string | null;
  /** Confirmations and questions members are waiting on in this conversation. */
  pendingApprovals?: number; pendingQuestions?: number;
  /** Member calls currently starting or running in this conversation. */
  running?: number };

/** A small pulsing dot: the conversation has member calls in progress. */
export function RunningMark({ count }: { count?: number }) {
  const label = count && count > 1 ? `${count} 个成员处理中` : "处理中";
  return <span className="workspace-running" role="status" aria-label={label} title={label}/>;
}

function byLastChat(a: SidebarConversation, b: SidebarConversation) {
    const time = (b.lastChatAt ? Date.parse(b.lastChatAt) : -Infinity) - (a.lastChatAt ? Date.parse(a.lastChatAt) : -Infinity);
    return time || a.id.localeCompare(b.id);
}

export const unreadKey = (workspaceId: string, conversationId: string) => `${workspaceId}\u0000${conversationId}`;
/** A small dot: whether there is something new, not how much. */
export const UnreadDot = () => <span className="workspace-unread-dot" role="img" aria-label="有未读回复"/>;
/** A member is waiting for the person; shown instead of the unread dot. */
const ApprovalMark = ({ approvals = 0, questions = 0 }: { approvals?: number; questions?: number }) => {
  const label = [questions && `${questions} 个提问待回答`, approvals && `${approvals} 项操作待确认`].filter(Boolean).join("，");
  return <span className="workspace-approval-mark" role="img" aria-label={label} title={label}>{questions ? "待回答" : "待确认"}</span>;
};

export function WorkspaceBrand() {
    return <div className="workspace-brand"><img src="/brand/agentmesh.svg" alt="AgentMesh logo" width="34" height="34"/><span>AgentMesh</span></div>;
}

export function WorkspaceNavigation({ workspaces, conversations, selected, workspaceId, busy, unread, onSelect, onCreate, onDeleteConversation, onRemoveWorkspace }: {
    workspaces: WorkspaceMeta[];
    /** Unread replies per conversation (unreadKey), matching the Dock badge. */
    unread?: ReadonlyMap<string, number>;
    conversations: SidebarConversation[];
    selected?: string;
    workspaceId?: string;
    busy?: boolean;
    onSelect: (conversationId: string, workspaceId?: string) => void;
    onCreate: (workspaceId?: string) => void;
    onDeleteConversation?: (conversation: SidebarConversation) => void;
    onRemoveWorkspace?: (workspace: WorkspaceMeta) => void;
}) {
    const [closed, setClosed] = useState<Set<string>>(() => new Set());
    return <><WorkspaceBrand /><button className="workspace-new" disabled={busy} onClick={() => onCreate()}><span aria-hidden="true">＋</span>新会话</button><div className="workspace-nav-divider" role="separator"/><nav className="workspace-groups" aria-label="按工作空间分组的会话">{workspaces.filter(w => w.enabled !== false).map(w => { const items = conversations.filter(c => c.workspaceId === w.id && c.state !== 'deleted').sort(byLastChat), open = !closed.has(w.id), hidden = open ? 0 : items.reduce((sum, c) => sum + (unread?.get(unreadKey(w.id, c.id)) ?? 0), 0), waiting = open ? 0 : items.reduce((sum, c) => sum + (c.pendingApprovals ?? 0), 0), asking = open ? 0 : items.reduce((sum, c) => sum + (c.pendingQuestions ?? 0), 0); return <section key={w.id} aria-label={`工作空间 ${w.label}`} className="workspace-group">
      <div className="workspace-group-heading">
        <button aria-expanded={open} aria-controls={`workspace-${w.id}`} className="workspace-group-toggle" title={w.path} onClick={() => setClosed(old => { const next = new Set(old); if (open)
          next.add(w.id);
        else
          next.delete(w.id); return next; })}><ChevronIcon className="workspace-group-chevron" size={14} open={open}/><span className="workspace-group-label">{w.label}</span>{waiting + asking > 0 ? <ApprovalMark approvals={waiting} questions={asking}/> : hidden > 0 && <UnreadDot/>}</button>
        {onRemoveWorkspace && <Menu position="bottom-end" withinPortal>
          <Menu.Target><button type="button" className="workspace-group-more" aria-label={`${w.label} 更多操作`} title="更多操作">⋯</button></Menu.Target>
          <Menu.Dropdown className="workspace-group-menu">
            <Menu.Item className="workspace-group-menu-item" leftSection={<TrashIcon size={14}/>} onClick={() => onRemoveWorkspace(w)}>移除项目</Menu.Item>
          </Menu.Dropdown>
        </Menu>}
        <button className="workspace-group-create" aria-label={`在 ${w.label} 中新建会话`} disabled={busy} onClick={() => onCreate(w.id)}>＋</button>
      </div>
      <div id={`workspace-${w.id}`} className="workspace-group-items" hidden={!open}>{items.map(c => { const pending = (c.pendingApprovals ?? 0) + (c.pendingQuestions ?? 0), hasUnread = pending === 0 && (unread?.get(unreadKey(w.id, c.id)) ?? 0) > 0; return <div key={c.id} className={`workspace-conversation-row ${selected === c.id && workspaceId === w.id ? 'is-selected' : ''}`}><button className="workspace-conversation-link" aria-current={selected === c.id && workspaceId === w.id ? 'page' : undefined} title={c.title} onClick={() => onSelect(c.id, w.id)}><span>{c.title}</span>{pending > 0 && <ApprovalMark approvals={c.pendingApprovals} questions={c.pendingQuestions}/>}</button>{(c.running ?? 0) > 0 ? <RunningMark count={c.running}/> : hasUnread ? <UnreadDot/> : onDeleteConversation && <button type="button" className="workspace-conversation-delete" aria-label={`删除会话 ${c.title}`} title="删除会话" disabled={busy} onClick={() => onDeleteConversation(c)}><TrashIcon size={14}/></button>}</div>; })}{!items.length && <div className="workspace-no-conversations"><span>暂无会话</span></div>}</div>
    </section>; })}{!workspaces.length && <p className="workspace-no-conversations">点击新会话，选择目录开始。</p>}</nav></>;
}
