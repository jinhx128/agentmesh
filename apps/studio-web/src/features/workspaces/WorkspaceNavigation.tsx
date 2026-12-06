import { useState } from 'react';
import type { ConversationView } from '@agentmesh/sdk';
import type { WorkspaceMeta } from './model.js';
import { FolderIcon } from './WorkspaceIcons.js';
export type SidebarConversation = Pick<ConversationView, 'id' | 'workspaceId' | 'title' | 'state'> & { lastChatAt: string | null;
  /** Confirmations and questions members are waiting on in this conversation. */
  pendingApprovals?: number; pendingQuestions?: number;
  /** Member calls currently starting or running in this conversation. */
  running?: number };

/** A small spinner: the conversation has member calls in progress. */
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
const UnreadDot = () => <span className="workspace-unread-dot" role="img" aria-label="有未读回复"/>;
/** A member is waiting for the person; shown instead of the unread dot. */
const ApprovalMark = ({ approvals = 0, questions = 0 }: { approvals?: number; questions?: number }) => {
  const label = [questions && `${questions} 个提问待回答`, approvals && `${approvals} 项操作待确认`].filter(Boolean).join("，");
  return <span className="workspace-approval-mark" role="img" aria-label={label} title={label}>{questions ? "待回答" : "待确认"}</span>;
};

export function WorkspaceNavigation({ workspaces, conversations, selected, workspaceId, busy, unread, onSelect, onCreate, onDeleteConversation, onRemoveWorkspace, onRecords, onSettings, onManual }: {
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
    onRecords?: () => void;
    onSettings?: () => void;
    onManual?: () => void;
}) {
    const [closed, setClosed] = useState<Set<string>>(() => new Set());
    return <><div className="workspace-brand"><img src="/brand/agentmesh.svg" alt="AgentMesh logo" width="34" height="34"/><span>AgentMesh</span></div><button className="workspace-new" disabled={busy} onClick={() => onCreate()}><span aria-hidden="true">＋</span>新会话<kbd>⌘ N</kbd></button><nav className="workspace-groups" aria-label="按工作空间分组的会话">{workspaces.filter(w => w.enabled !== false).map(w => { const items = conversations.filter(c => c.workspaceId === w.id && c.state !== 'deleted').sort(byLastChat), open = !closed.has(w.id), hidden = open ? 0 : items.reduce((sum, c) => sum + (unread?.get(unreadKey(w.id, c.id)) ?? 0), 0), waiting = open ? 0 : items.reduce((sum, c) => sum + (c.pendingApprovals ?? 0), 0), asking = open ? 0 : items.reduce((sum, c) => sum + (c.pendingQuestions ?? 0), 0); return <section key={w.id} aria-label={`工作空间 ${w.label}`} className="workspace-group"><div className="workspace-group-heading"><button aria-expanded={open} aria-controls={`workspace-${w.id}`} className="workspace-group-toggle" title={w.path} onClick={() => setClosed(old => { const next = new Set(old); if (open)
        next.add(w.id);
    else
        next.delete(w.id); return next; })}><span className="workspace-folder-icon"><FolderIcon size={18} open={open}/></span><span>{w.label}</span>{waiting + asking > 0 ? <ApprovalMark approvals={waiting} questions={asking}/> : hidden > 0 && <UnreadDot/>}<small>{items.length}</small></button><button className="workspace-group-create" aria-label={`在 ${w.label} 中新建会话`} disabled={busy} onClick={() => onCreate(w.id)}>＋</button></div><div id={`workspace-${w.id}`} hidden={!open}>{items.map(c => <div key={c.id} className={`workspace-conversation-row ${selected === c.id && workspaceId === w.id ? 'is-selected' : ''}`}><button className="workspace-conversation-link" aria-current={selected === c.id && workspaceId === w.id ? 'page' : undefined} title={c.title} onClick={() => onSelect(c.id, w.id)}><span>{c.title}</span>{(c.pendingApprovals ?? 0) + (c.pendingQuestions ?? 0) > 0 ? <ApprovalMark approvals={c.pendingApprovals} questions={c.pendingQuestions}/> : (c.running ?? 0) > 0 ? <RunningMark count={c.running}/> : (unread?.get(unreadKey(w.id, c.id)) ?? 0) > 0 && <UnreadDot/>}</button>{onDeleteConversation && <button className="workspace-conversation-delete" aria-label={`删除会话 ${c.title}`} title="删除会话" disabled={busy} onClick={() => onDeleteConversation(c)}>×</button>}</div>)}{!items.length && <div className="workspace-no-conversations"><span>还没有会话</span>{onRemoveWorkspace && <button type="button" className="workspace-remove-link" title="从侧栏移除" onClick={() => onRemoveWorkspace(w)}>移除</button>}</div>}</div></section>; })}{!workspaces.length && <p className="workspace-no-conversations">点击新会话，选择目录开始。</p>}</nav><footer className="workspace-nav-footer"><button disabled={busy} onClick={onRecords}>▤ <span>运行记录</span></button><button onClick={onSettings}>⚙ <span>设置与恢复</span></button><button onClick={onManual}>? <span>使用手册</span></button></footer></>;
}
