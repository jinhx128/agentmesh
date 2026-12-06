import { useEffect, useState, type ReactNode } from "react";
import { ImageZoom } from "./ImageZoom.js";

export function attachmentSizeLabel(size: number): string {
    return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${Math.ceil(size / 1024)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/** Object URLs belong to one preview and are released on removal or replacement. */
export function AttachmentPreview({ name, size, mimeType, source, onRemove, disabled, children }: {
    name: string;
    size: number;
    mimeType: string;
    source: string | Blob;
    onRemove: () => void;
    disabled?: boolean;
    children?: ReactNode;
}) {
    const isImage = /^image\/(png|jpeg|gif|webp)$/.test(mimeType);
    const [local, setLocal] = useState<{ source: Blob; url: string }>();
    const [failedSource, setFailedSource] = useState<string>();
    useEffect(() => {
        if (!isImage || typeof source === "string") return;
        const url = URL.createObjectURL(source);
        setLocal({ source, url });
        return () => URL.revokeObjectURL(url);
    }, [source, isImage]);
    const url = typeof source === "string" ? source : local?.source === source ? local.url : undefined;
    const description = attachmentSizeLabel(size);
    return <div className={`composer-attachment-preview ${isImage ? "is-image" : "is-file"}`} title={`${name} · ${description}`}>
      {isImage && url && failedSource !== url ? <ImageZoom src={url} alt={name} buttonClassName="composer-image-zoom" className="composer-image-zoom-img" onError={() => setFailedSource(url)}/> : <span className="composer-attachment-placeholder" aria-label={isImage ? "图片预览暂不可用" : undefined}><svg width="28" height="28" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Zm0 0v6h6M8 13h8m-8 4h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg></span>}
      <span className="composer-attachment-caption"><strong>{name}</strong>{!isImage && <small>{description}</small>}</span>
      <button type="button" className="composer-attachment-remove" aria-label={`移除附件 ${name}`} title="移除附件" disabled={disabled} onClick={onRemove}><svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/></svg></button>
      {children}
    </div>;
}
