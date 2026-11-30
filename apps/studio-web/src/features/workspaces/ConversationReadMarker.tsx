import { useEffect, useRef } from "react";
import type { StudioApiClient } from "../../api/client.js";

/** Only acknowledge a rendered timeline whose newest content the user can actually see. */
export function ConversationReadMarker({ client, workspaceId, conversationId, sequence }: {
  client: StudioApiClient; workspaceId: string; conversationId: string; sequence: number;
}) {
  const end = useRef<HTMLDivElement>(null), acknowledged = useRef(0);
  useEffect(() => {
    if (!end.current || !("__TAURI_INTERNALS__" in window) || !navigator.platform.startsWith("Mac") || sequence <= acknowledged.current) return;
    const marker = end.current;
    let visible = false, pending = false, disposed = false, retry: ReturnType<typeof setTimeout>;
    const read = () => {
      if (disposed || pending || !visible || document.visibilityState !== "visible" || !document.hasFocus() || sequence <= acknowledged.current) return;
      pending = true;
      void client.postJson("/api/desktop/inbox/read", { workspaceId, conversationId, sequence }).then(() => {
        acknowledged.current = Math.max(acknowledged.current, sequence);
        window.dispatchEvent(new Event("agentmesh:inbox-read"));
      }).catch(() => { if (!disposed) retry = setTimeout(read, 2500); }).finally(() => { pending = false; });
    };
    const observer = new IntersectionObserver(entries => { visible = entries[entries.length - 1].isIntersecting; read(); });
    observer.observe(marker);
    window.addEventListener("focus", read);
    document.addEventListener("visibilitychange", read);
    return () => { disposed = true; observer.disconnect(); clearTimeout(retry); window.removeEventListener("focus", read); document.removeEventListener("visibilitychange", read); };
  }, [client, workspaceId, conversationId, sequence]);
  return <div ref={end} style={{ height: 1 }} aria-hidden="true"/>;
}
