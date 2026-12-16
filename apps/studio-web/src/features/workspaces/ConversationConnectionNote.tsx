import { Loader, Title } from "@mantine/core";

const unconfirmed = (error?: string) => error?.includes("操作未收到确认") ? "刚才的操作未收到确认，恢复后请核对状态。" : "";

/** Page-level notice for views that are not a conversation. */
export function ConversationConnectionNote({ error }: { error?: string }) {
  return <div className="conversation-connection-note" role="status"><Loader size={14}/><span>正在重新连接本地服务…{unconfirmed(error)}</span></div>;
}

/** Shown at the end of a conversation that is still readable from its last snapshot. */
export function TimelineConnectionNote({ error }: { error?: string }) {
  return <div className="timeline-connection-note" role="status"><Loader size={12}/><span>正在重新连接本地服务，这里显示的是断开前读取的记录，恢复后自动刷新。{unconfirmed(error)}</span></div>;
}

/** Where the history will appear. Normally blank for the moment before it arrives; only a lost
 * connection gets a note, at the end of the timeline like a progress row. */
export function ConversationLoadingBody({ reconnecting, error }: { reconnecting: boolean; error?: string }) {
  return <div className="conversation-loading-body" aria-busy="true">{reconnecting && <div className="timeline-connection-note" role="status"><Loader size={12}/>
    <span>正在重新连接本地服务，恢复后自动加载这段会话的历史。{unconfirmed(error)}</span></div>}</div>;
}

/** A selected conversation whose details have not been read in this window yet: keep the chat layout. */
export function ConversationPending({ title, reconnecting, error }: { title?: string; reconnecting: boolean; error?: string }) {
  return <div className="workspace-conversation conversation-pending">
    <header className="conversation-topbar" data-tauri-drag-region><div className="conversation-heading"><Title order={2} title={title}>{title ?? "会话"}</Title></div></header>
    <ConversationLoadingBody reconnecting={reconnecting} error={error}/>
    {reconnecting && <div className="conversation-composer conversation-composer-placeholder" aria-disabled="true">连接恢复后可以发送消息</div>}
  </div>;
}
