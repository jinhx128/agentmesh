import { Modal } from "@mantine/core";
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 8;

interface ZoomView { scale: number; x: number; y: number }
interface PinchState { startDistance: number; startScale: number; startMidX: number; startMidY: number; startX: number; startY: number }

/** Image is centered in the stage content box, which may not match the stage center when padding is asymmetric. */
function stageBaseDelta(stage: HTMLElement) {
  const style = getComputedStyle(stage);
  const px = (value: string) => parseFloat(value) || 0;
  return { x: (px(style.paddingLeft) - px(style.paddingRight)) / 2, y: (px(style.paddingTop) - px(style.paddingBottom)) / 2 };
}
const directImageSource = (value: string) => /^(?:data|blob):/.test(value);

/** Detect the four previewable image formats from leading bytes when the response is generic binary. */
function imageMimeFromBytes(bytes: Uint8Array) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return "image/gif";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
  return undefined;
}

/** Full-screen image viewer with wheel/pinch zoom, drag-to-pan and bounded zoom range. */
export function ImageZoomViewer({ opened, onClose, src, fullSrc, alt }: {
  opened: boolean; onClose: () => void; src: string; fullSrc?: string; alt: string;
}) {
  const [failed, setFailed] = useState<string>();
  const [resolved, setResolved] = useState<{ input: string; url: string }>();
  const [view, setView] = useState<ZoomView>({ scale: 1, x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [stageNode, setStageNode] = useState<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const viewRef = useRef(view);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number; moved: boolean; fromBackdrop: boolean } | undefined>(undefined);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchRef = useRef<PinchState | undefined>(undefined);
  const gestureScaleRef = useRef(1);
  const closeRef = useRef(onClose); closeRef.current = onClose;
  const full = fullSrc ?? src;
  const modalSrc = failed === full ? src : full;
  const imageSrc = resolved?.input === modalSrc ? resolved.url : directImageSource(modalSrc) ? modalSrc : undefined;

  const clampView = useCallback((next: ZoomView): ZoomView => {
    const scale = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next.scale));
    const stage = stageRef.current;
    const img = imgRef.current;
    const width = img?.clientWidth ?? 0;
    const height = img?.clientHeight ?? 0;
    if (!stage || !width || !height) return { scale, x: next.x, y: next.y };
    const base = stageBaseDelta(stage);
    // Transform doesn't change layout size, so clientWidth/clientHeight remain the fitted base size.
    // When the scaled image fits inside the stage, clamp it so no edge is clipped (the asymmetric
    // padding shifts the image center by base); when it is larger, keep it covering the stage.
    const halfWidth = width * scale / 2, halfHeight = height * scale / 2;
    const stageWidth = stage.clientWidth, stageHeight = stage.clientHeight;
    const xLow = width * scale <= stageWidth ? halfWidth - stageWidth / 2 - base.x : stageWidth / 2 - halfWidth - base.x;
    const xHigh = width * scale <= stageWidth ? stageWidth / 2 - halfWidth - base.x : halfWidth - stageWidth / 2 - base.x;
    const yLow = height * scale <= stageHeight ? halfHeight - stageHeight / 2 - base.y : stageHeight / 2 - halfHeight - base.y;
    const yHigh = height * scale <= stageHeight ? stageHeight / 2 - halfHeight - base.y : halfHeight - stageHeight / 2 - base.y;
    const x = Math.min(xHigh, Math.max(xLow, next.x));
    const y = Math.min(yHigh, Math.max(yLow, next.y));
    return { scale, x, y };
  }, []);

  const updateView = useCallback((next: ZoomView) => {
    const applied = clampView(next);
    viewRef.current = applied;
    setView(applied);
  }, [clampView]);

  const zoomAt = useCallback((targetScale: number, clientX?: number, clientY?: number) => {
    const current = viewRef.current;
    const scale = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, targetScale));
    if (scale === current.scale) return;
    const stage = stageRef.current;
    const ratio = scale / current.scale;
    let x = current.x * ratio;
    let y = current.y * ratio;
    if (stage && clientX !== undefined && clientY !== undefined) {
      const rect = stage.getBoundingClientRect(), base = stageBaseDelta(stage);
      const cx = clientX - (rect.left + rect.width / 2) - base.x;
      const cy = clientY - (rect.top + rect.height / 2) - base.y;
      x = cx - (cx - current.x) * ratio;
      y = cy - (cy - current.y) * ratio;
    }
    updateView({ scale, x, y });
  }, [updateView]);

  useEffect(() => {
    if (!opened || !modalSrc) { setResolved(undefined); return; }
    if (directImageSource(modalSrc)) {
      setResolved({ input: modalSrc, url: modalSrc });
      return;
    }
    let cancelled = false, objectUrl: string | undefined;
    const controller = new AbortController();
    void fetch(modalSrc, { credentials: "same-origin", signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error(`IMAGE_LOAD_${response.status}`);
        const blob = await response.blob();
        const headerType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
        const type = headerType && /^image\/(?:png|jpeg|gif|webp)$/.test(headerType)
          ? headerType
          : imageMimeFromBytes(new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
        if (!type) throw new Error("IMAGE_TYPE_UNSUPPORTED");
        const blobUrl = URL.createObjectURL(blob.type === type ? blob : new Blob([blob], { type }));
        if (cancelled) { URL.revokeObjectURL(blobUrl); return; }
        objectUrl = blobUrl;
        setResolved({ input: modalSrc, url: blobUrl });
      })
      .catch(() => {
        if (cancelled || controller.signal.aborted) return;
        setResolved({ input: modalSrc, url: modalSrc });
      });
    return () => {
      cancelled = true;
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
        setResolved(current => current?.url === objectUrl ? undefined : current);
      }
    };
  }, [opened, modalSrc]);

  useEffect(() => {
    if (opened) setFailed(undefined);
  }, [opened]);

  useEffect(() => {
    if (!opened) return;
    const next = { scale: 1, x: 0, y: 0 };
    viewRef.current = next;
    setView(next);
    pointersRef.current.clear();
    pinchRef.current = undefined;
    dragRef.current = undefined;
    setDragging(false);
  }, [opened, modalSrc]);

  useEffect(() => {
    if (!opened) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [opened]);

  useEffect(() => {
    if (!opened || !stageNode) return;
    const stage = stageNode;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
      const deltaX = event.deltaX * unit, deltaY = event.deltaY * unit;
      if (event.ctrlKey || event.metaKey) {
        zoomAt(viewRef.current.scale * Math.exp(-deltaY * 0.01), event.clientX, event.clientY);
        return;
      }
      // Plain wheel / two-finger scroll pans the image; pan is clamped to the image bounds.
      updateView({ scale: viewRef.current.scale, x: viewRef.current.x - deltaX, y: viewRef.current.y - deltaY });
    };
    type GestureEvent = Event & { scale: number; clientX: number; clientY: number };
    const gestureStart = (event: Event) => {
      event.preventDefault();
      gestureScaleRef.current = viewRef.current.scale;
    };
    const gestureChange = (event: Event) => {
      event.preventDefault();
      const gesture = event as GestureEvent;
      zoomAt(gestureScaleRef.current * gesture.scale, gesture.clientX, gesture.clientY);
    };
    stage.addEventListener("wheel", wheel, { passive: false });
    stage.addEventListener("gesturestart", gestureStart);
    stage.addEventListener("gesturechange", gestureChange);
    return () => {
      stage.removeEventListener("wheel", wheel);
      stage.removeEventListener("gesturestart", gestureStart);
      stage.removeEventListener("gesturechange", gestureChange);
    };
  }, [opened, modalSrc, zoomAt, updateView, stageNode]);

  useEffect(() => {
    if (!opened || !stageNode) return;
    const reclamp = () => updateView(viewRef.current);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(reclamp);
    observer?.observe(stageNode);
    if (imgRef.current) observer?.observe(imgRef.current);
    window.addEventListener("resize", reclamp);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", reclamp);
    };
  }, [opened, modalSrc, updateView, stageNode]);

  const attachStage = useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node;
    setStageNode(node);
  }, []);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (event.pointerType !== "mouse" && !event.isPrimary && pointersRef.current.size === 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const pointers = [...pointersRef.current.values()];
    if (pointers.length >= 2) {
      dragRef.current = undefined;
      const [first, second] = pointers;
      pinchRef.current = {
        startDistance: Math.hypot(second!.x - first!.x, second!.y - first!.y),
        startScale: viewRef.current.scale,
        startMidX: (first!.x + second!.x) / 2,
        startMidY: (first!.y + second!.y) / 2,
        startX: viewRef.current.x,
        startY: viewRef.current.y,
      };
      setDragging(true);
      return;
    }
    dragRef.current = {
      pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
      originX: viewRef.current.x, originY: viewRef.current.y, moved: false,
      fromBackdrop: event.target === event.currentTarget,
    };
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pointer = pointersRef.current.get(event.pointerId);
    if (!pointer) return;
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    const pinch = pinchRef.current;
    if (pinch && pointersRef.current.size >= 2) {
      const [first, second] = [...pointersRef.current.values()];
      const distance = Math.hypot(second!.x - first!.x, second!.y - first!.y);
      if (pinch.startDistance > 0 && distance > 0) {
        const midX = (first!.x + second!.x) / 2, midY = (first!.y + second!.y) / 2;
        const scale = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, pinch.startScale * distance / pinch.startDistance));
        const ratio = scale / pinch.startScale;
        const stage = stageRef.current;
        let x = pinch.startX * ratio, y = pinch.startY * ratio;
        if (stage) {
          const rect = stage.getBoundingClientRect(), base = stageBaseDelta(stage);
          const centerX = rect.left + rect.width / 2 + base.x, centerY = rect.top + rect.height / 2 + base.y;
          const startX = pinch.startMidX - centerX, startY = pinch.startMidY - centerY;
          const currentX = midX - centerX, currentY = midY - centerY;
          x = currentX - (startX - pinch.startX) * ratio;
          y = currentY - (startY - pinch.startY) * ratio;
        }
        updateView({ scale, x, y });
      }
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) > 3) {
      drag.moved = true;
      setDragging(true);
    }
    if (drag.moved) updateView({ scale: viewRef.current.scale, x: drag.originX + dx, y: drag.originY + dy });
  };
  const finishPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId)) return;
    const hadPinch = !!pinchRef.current;
    pointersRef.current.delete(event.pointerId);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (hadPinch) {
      if (pointersRef.current.size < 2) {
        pinchRef.current = undefined;
        setDragging(false);
      }
      dragRef.current = undefined;
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = undefined;
    setDragging(false);
    if (event.type === "pointerup" && !drag.moved && (viewRef.current.scale <= 1 || drag.fromBackdrop)) closeRef.current();
  };

  return <Modal opened={opened} onClose={onClose} closeOnEscape={false} fullScreen withCloseButton={false} padding={0} zIndex={400} className="image-zoom-modal"
    transitionProps={{ transition: "fade", duration: 120 }}>
    <div ref={attachStage} role="presentation"
      className={`image-zoom-backdrop${view.scale > 1 ? " is-zoomed" : ""}${dragging ? " is-dragging" : ""}`}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={finishPointer} onPointerCancel={finishPointer}>
      <img ref={imgRef} src={imageSrc} alt={alt} draggable={false}
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
        onError={() => { if (imageSrc && modalSrc !== src) setFailed(full); }}/>
    </div>
    <div className="image-zoom-controls" role="group" aria-label="图片缩放">
      <button type="button" className="image-zoom-control" aria-label="缩小图片" title="缩小" onClick={() => zoomAt(view.scale / 1.25)}>−</button>
      <button type="button" className="image-zoom-control image-zoom-scale" aria-label="重置缩放" title="重置缩放" onClick={() => updateView({ scale: 1, x: 0, y: 0 })}>{Math.round(view.scale * 100)}%</button>
      <button type="button" className="image-zoom-control" aria-label="放大图片" title="放大" onClick={() => zoomAt(view.scale * 1.25)}>＋</button>
    </div>
    <button type="button" className="image-zoom-close" aria-label="关闭大图" onClick={onClose}>×</button>
  </Modal>;
}

/** A small image; clicking it opens the full picture, where a click or Esc closes it again. */
export function ImageZoom({ src, fullSrc, alt, className, buttonClassName, onError }: {
  src: string; fullSrc?: string; alt: string; className?: string; buttonClassName?: string; onError?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className={buttonClassName} aria-label={`放大查看 ${alt}`} title="点击放大" onClick={() => setOpen(true)}>
      <img className={className} src={src} alt={alt} onError={onError}/>
    </button>
    <ImageZoomViewer opened={open} onClose={() => setOpen(false)} src={src} fullSrc={fullSrc} alt={alt}/>
  </>;
}
