import { useEffect, useMemo, useState } from "react";
import type { ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { formatLocalDateTime } from "../../app/time.js";
import { attachmentSizeLabel } from "./AttachmentPreview.js";
import { FileIcon } from "./WorkspaceIcons.js";
import { isPreviewableImage, useThumbnail, type ThumbnailLoader } from "./AttachmentThumbnail.js";
import { ImageZoomViewer } from "./ImageZoom.js";

/** A square preview for an image attachment; other files and failed previews keep the file icon. */
function FileThumb({ id, mimeType, cacheKey, load }: { id: string; mimeType: string; cacheKey: string; load: ThumbnailLoader }) {
  const image = isPreviewableImage(mimeType), thumbnail = useThumbnail(id, cacheKey, load, image);
  if (!image || thumbnail?.failed) return <span className="info-file-icon"><FileIcon size={22}/></span>;
  return <span className="info-file-thumb">{thumbnail?.url && <img src={thumbnail.url} alt=""/>}</span>;
}

type Reader = { id: string; name: string; access: "read" | "edit" };
type FileAccess = { memberCount: number; files: Array<{ id: string; readers: Reader[] }> };

export function ConversationInfoFiles({ client, conversation, onAttachment, onZoomChange }: {
  client: StudioApiClient; conversation: ConversationView; onAttachment: (id: string) => void; onZoomChange?: (open: boolean) => void;
}) {
  const files = conversation.attachments ?? [];
  const route = `/api/v1/conversations/${encodeURIComponent(conversation.id)}/attachment-access?workspaceId=${encodeURIComponent(conversation.workspaceId)}`;
  // Message deliveries do not change file access. A parent file or a member's session can.
  const scope = JSON.stringify([files.map(f => [f.id, f.permissionRevision]), conversation.participants.map(p => [p.id, p.name, p.enabled, p.sessionEpoch])]);
  const [result, setResult] = useState<{ scope: string; access?: FileAccess }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!files.length) return;
    let current = true;
    void client.getJson<FileAccess>(route).then(access => { if (current) setResult({ scope, access }); })
      .catch(() => { if (current) setResult({ scope }); });
    return () => { current = false; };
  }, [client, route, files.length, scope, retry]);
  const access = result?.scope === scope ? result.access : undefined;
  const thumbnails = useMemo<ThumbnailLoader>(() => id => client.getJson<{ mimeType: string; data: string }>(
    `/api/v1/conversations/${encodeURIComponent(conversation.id)}/files?workspaceId=${encodeURIComponent(conversation.workspaceId)}&operation=thumbnail&attachmentId=${encodeURIComponent(id)}`), [client, conversation.id, conversation.workspaceId]);
  const byId = new Map(access?.files.map(file => [file.id, file.readers]));
  const loading = files.length > 0 && !access && result?.scope !== scope;
  const [zoom, setZoom] = useState<{ src: string; alt: string }>();
  const zoomOpen = !!zoom;
  useEffect(() => {
    onZoomChange?.(zoomOpen);
    return () => { onZoomChange?.(false); };
  }, [onZoomChange, zoomOpen]);
  return <div className={`info-files-panel${loading ? " is-loading" : ""}`}>
    <h3>会话附件 <small>{files.length}</small></h3>
    {!files.length ? <p className="info-empty">这个会话还没有附件。</p> : <>
      {loading && <p role="status" className="info-tab-state">正在读取可见范围…</p>}
      {!loading && !access && <p role="status" className="info-scope-status">暂时无法读取可见范围。<button className="info-inline-action" onClick={() => { setResult(undefined); setRetry(n => n + 1); }}>重试</button></p>}
      <ul className="info-file-list">{files.slice().sort((a, b) => (Date.parse(b.createdAt ?? "") || 0) - (Date.parse(a.createdAt ?? "") || 0)).map((file, index) => {
        const readers = byId.get(file.id);
        const image = isPreviewableImage(file.mimeType);
        return <li key={file.id}>
          <button type="button" aria-label={`${image ? "放大查看" : "预览"} ${file.name}`} onClick={() => image
            ? setZoom({ src: `/api/v1/conversations/${encodeURIComponent(conversation.id)}/attachments/${encodeURIComponent(file.id)}/content?workspaceId=${encodeURIComponent(conversation.workspaceId)}`, alt: file.name })
            : onAttachment(file.id)}><span className="info-file-index">{index + 1}</span><FileThumb id={file.id} mimeType={file.mimeType} cacheKey={conversation.id} load={thumbnails}/><span><strong>{file.name}</strong><small>{attachmentSizeLabel(file.size)}{file.createdAt && <> · <time dateTime={file.createdAt}>{formatLocalDateTime(file.createdAt)}</time></>}</small></span><span aria-hidden="true">›</span></button>
          {readers?.length === 0 ? <span className="info-scope-empty">暂无成员可见</span> : readers && access && readers.length < access.memberCount && <details className="info-file-scope">
            <summary>仅 {readers.length} 人可见</summary>
            <dl>{readers.map(reader => <div key={reader.id}><dt>{reader.name}</dt><dd>{reader.access === "edit" ? "可编辑" : "只读"}</dd></div>)}</dl>
          </details>}
        </li>;
      })}</ul>
      <ImageZoomViewer opened={!!zoom} onClose={() => setZoom(undefined)} src={zoom?.src ?? ""} alt={zoom?.alt ?? ""}/>
    </>}
  </div>;
}
