import { Modal } from "@mantine/core";
import { useState } from "react";

/** A small image; clicking it opens the full picture, where a click or Esc closes it again. */
export function ImageZoom({ src, alt, className, buttonClassName, onError }: {
  src: string; alt: string; className?: string; buttonClassName?: string; onError?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className={buttonClassName} aria-label={`放大查看 ${alt}`} title="点击放大" onClick={() => setOpen(true)}>
      <img className={className} src={src} alt={alt} onError={onError}/>
    </button>
    <Modal opened={open} onClose={() => setOpen(false)} fullScreen withCloseButton={false} padding={0} className="image-zoom-modal"
      transitionProps={{ transition: "fade", duration: 120 }}>
      <button type="button" className="image-zoom-backdrop" aria-label="关闭大图" onClick={() => setOpen(false)}>
        <img src={src} alt={alt}/>
      </button>
      <button type="button" className="image-zoom-close" aria-label="关闭大图" onClick={() => setOpen(false)}>×</button>
    </Modal>
  </>;
}
