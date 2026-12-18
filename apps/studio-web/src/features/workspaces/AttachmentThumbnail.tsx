import { useEffect, useState } from "react";
import { ImageZoom } from "./ImageZoom.js";
import { attachmentSizeLabel } from "./AttachmentPreview.js";

export type ThumbnailLoader = (attachmentId: string) => Promise<{ mimeType: string; data: string } | undefined>;

/** Loaded thumbnails, shared by every message that shows the same attachment. */
const loaded = new Map<string, Promise<string | undefined>>();

export const isPreviewableImage = (mimeType?: string) => !!mimeType && /^image\/(png|jpeg|gif|webp)$/.test(mimeType);

/** A data URL for the attachment's thumbnail; failed is true once it cannot be shown. */
export function useThumbnail(id: string, cacheKey: string, load: ThumbnailLoader | undefined, enabled: boolean) {
  const [state, setState] = useState<{ key: string; url?: string; failed?: boolean }>();
  const key = `${cacheKey}:${id}`;
  useEffect(() => {
    if (!enabled || !load) return;
    let pending = loaded.get(key);
    if (!pending) {
      pending = load(id).then(result => result && `data:${result.mimeType};base64,${result.data}`).catch(() => undefined);
      loaded.set(key, pending);
    }
    let active = true;
    void pending.then(url => { if (!active) return; if (!url) loaded.delete(key); setState({ key, url, failed: !url }); });
    return () => { active = false; };
  }, [enabled, key, id, load]);
  return state?.key === key ? state : undefined;
}

/** An attachment in a message: images as a thumbnail, other files as their name and size. */
export function AttachmentReference({ id, name, size, mimeType, cacheKey, load, onOpen, fullSrc }: {
  id: string; name?: string; size?: number; mimeType?: string;
  /** Distinguishes conversations; the content of an attachment ID never changes. */
  cacheKey: string; load?: ThumbnailLoader; onOpen: (id: string) => void; fullSrc?: string;
}) {
  const image = !!load && isPreviewableImage(mimeType);
  const thumbnail = useThumbnail(id, cacheKey, load, image), url = thumbnail?.url, failed = !!thumbnail?.failed;
  const label = name ?? "附件不可用", detail = size !== undefined ? attachmentSizeLabel(size) : "";
  if (image && !failed && url) return <ImageZoom src={url} fullSrc={fullSrc} alt={label} buttonClassName="timeline-image-reference" className="timeline-image-reference-img"/>;
  // Until the thumbnail arrives there is nothing to zoom, but the name and size still identify it.
  if (image && !failed) return <span className="timeline-image-reference" title={`${label}${detail ? " · " + detail : ""}`} aria-label={`图片 ${label} 加载中`}><span className="timeline-image-placeholder" aria-hidden="true"/></span>;
  return <button type="button" className="timeline-file-reference" onClick={() => onOpen(id)}>▱ {label}{detail ? ` · ${detail}` : ""}</button>;
}
