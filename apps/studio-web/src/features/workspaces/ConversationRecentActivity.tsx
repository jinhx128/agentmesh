import { useEffect, useState } from "react";
import type { StudioApiClient } from "../../api/client.js";
import { formatLocalDateTime } from "../../app/time.js";

type ActivityItem = { sequence: number; createdAt?: string; title: string; details: string[] };

export function ConversationRecentActivity({ client, workspaceId, conversationId, version }: {
  client: StudioApiClient; workspaceId: string; conversationId: string; version: number;
}) {
  const [items, setItems] = useState<ActivityItem[]>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let current = true;
    const route = `/api/v1/conversations/${encodeURIComponent(conversationId)}/activity?workspaceId=${encodeURIComponent(workspaceId)}`;
    void client.getJson<{ items: ActivityItem[] }>(route).then(page => {
      if (current) { setItems(page.items); setFailed(false); }
    }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [client, workspaceId, conversationId, version, retry]);

  return <div className="info-activity-panel">
    {failed && <p role="status" className="info-activity-error">最近动态读取失败。<button type="button" onClick={() => { setFailed(false); setRetry(n => n + 1); }}>重试</button></p>}
    {!items && !failed && <p role="status" className="info-tab-state">正在读取最近动态…</p>}
    {items?.length === 0 && !failed && <p className="info-empty">这个会话还没有动态记录。</p>}
    {!!items?.length && <ol className="info-activity-list" aria-label="最近动态">{items.map((item, index) => {
      const row = <><span className="info-activity-index">{index + 1}</span><span className="info-activity-title">{item.title}</span>{item.createdAt && <time dateTime={item.createdAt}>{formatLocalDateTime(item.createdAt)}</time>}</>;
      return <li key={item.sequence}>{item.details.length ? <details><summary>{row}</summary>
        <ul>{item.details.map((line, index) => <li key={index}>{line}</li>)}</ul>
      </details> : <div className="info-activity-row">{row}</div>}</li>;
    })}</ol>}
  </div>;
}
