import { useState } from 'react';
import type { ConversationView } from '@agentmesh/sdk';
import type { WorkspaceMeta } from './model.js';
import { ChevronIcon, FolderIcon } from './WorkspaceIcons.js';
export function WorkspaceNavigation({ workspaces, conversations, selected, workspaceId, busy, onSelect, onCreate, onOpen, onDeleteConversation, onRecords, onSettings, onManual }: {
    workspaces: WorkspaceMeta[];
    conversations: ConversationView[];
    selected?: string;
    workspaceId?: string;
    busy?: boolean;
    onSelect: (conversationId: string, workspaceId?: string) => void;
    onCreate: (workspaceId?: string) => void;
    onOpen: () => void;
    onDeleteConversation?: (conversation: ConversationView) => void;
    onRecords?: () => void;
    onSettings?: () => void;
    onManual?: () => void;
}) {
    const [closed, setClosed] = useState<Set<string>>(() => new Set());
    return <><div className="workspace-brand"><img src="/brand/agentmesh.svg" alt="AgentMesh logo" width="34" height="34"/><span>AgentMesh</span></div><button className="workspace-new" disabled={busy || !workspaces.length} onClick={() => onCreate(workspaceId)}><span aria-hidden="true">＋</span>新会话<kbd>⌘ N</kbd></button><div className="workspace-section-label"><span>工作空间</span><button aria-label="打开工作空间" title="打开目录" onClick={onOpen}>＋</button></div><nav className="workspace-groups" aria-label="按工作空间分组的会话">{workspaces.filter(w => w.enabled !== false).map(w => { const items = conversations.filter(c => c.workspaceId === w.id && c.state !== 'deleted'), open = !closed.has(w.id); return <section key={w.id} aria-label={`工作空间 ${w.label}`} className="workspace-group"><div className="workspace-group-heading"><button aria-expanded={open} aria-controls={`workspace-${w.id}`} className="workspace-group-toggle" title={w.path} onClick={() => setClosed(old => { const next = new Set(old); if (open)
        next.add(w.id);
    else
        next.delete(w.id); return next; })}><span className="workspace-chevron"><ChevronIcon size={17} open={open}/></span><span className="workspace-folder-icon"><FolderIcon size={18} open={open}/></span><span>{w.label}</span><small>{items.length}</small></button><button className="workspace-group-create" aria-label={`在 ${w.label} 中新建会话`} disabled={busy} onClick={() => onCreate(w.id)}>＋</button></div><div id={`workspace-${w.id}`} hidden={!open}>{items.map(c => <div key={c.id} className={`workspace-conversation-row ${selected === c.id && workspaceId === w.id ? 'is-selected' : ''}`}><button className="workspace-conversation-link" aria-current={selected === c.id && workspaceId === w.id ? 'page' : undefined} onClick={() => onSelect(c.id, w.id)}><span aria-hidden="true">◌</span><span>{c.title}</span>{c.state === 'active' && <i className="workspace-live-dot" aria-label="会话启用"/>}</button>{onDeleteConversation && <button className="workspace-conversation-delete" aria-label={`删除会话 ${c.title}`} title="删除会话" disabled={busy} onClick={() => onDeleteConversation(c)}>×</button>}</div>)}{!items.length && <p className="workspace-no-conversations">还没有会话</p>}</div></section>; })}{!workspaces.length && <p className="workspace-no-conversations">打开一个目录，开始独立会话。</p>}</nav><footer className="workspace-nav-footer"><button disabled={busy} onClick={onRecords}>▤ <span>运行记录</span></button><button onClick={onSettings}>⚙ <span>设置与恢复</span></button><button onClick={onManual}>? <span>使用手册</span></button></footer></>;
}
