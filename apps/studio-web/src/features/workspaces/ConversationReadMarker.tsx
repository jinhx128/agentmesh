import { useEffect, useRef } from "react";
import type { StudioApiClient } from "../../api/client.js";

/** Only acknowledge a rendered timeline whose newest content the user can actually see. */
export function ConversationReadMarker({ client, workspaceId, conversationId, sequence }: {
  client: StudioApiClient; workspaceId: string; conversationId: string; sequence: number;
}) {
  const end = useRef<HTMLDivElement>(null), acknowledged = useRef(0), focused = useRef(document.hasFocus()), gestureAwaited = useRef(false);
  useEffect(() => {
    if (!end.current || !("__TAURI_INTERNALS__" in window) || !navigator.platform.startsWith("Mac") || sequence <= acknowledged.current) return;
    // Messages that arrived while the window was in the background stay unread until the person
    // comes back and does something; merely regaining focus must not clear them.
    if (!focused.current) gestureAwaited.current = true;
    const marker = end.current;
    let visible = false, pending = false, disposed = false, retry: ReturnType<typeof setTimeout>;
    const read = () => {
      // The webview can keep document.hasFocus() true while another app is in front; the window's own
      // focus state from the desktop shell is the reliable one.
      if (disposed || pending || !visible || document.visibilityState !== "visible" || !focused.current || gestureAwaited.current || sequence <= acknowledged.current) return;
      pending = true;
      void client.postJson("/api/desktop/inbox/read", { workspaceId, conversationId, sequence }).then(() => {
        acknowledged.current = Math.max(acknowledged.current, sequence);
        window.dispatchEvent(new Event("agentmesh:inbox-read"));
      }).catch(() => { if (!disposed) retry = setTimeout(read, 2500); }).finally(() => { pending = false; });
    };
    const gesture = () => {
      if (!gestureAwaited.current) return;
      gestureAwaited.current = false;
      read();
    };
    // Only opening this conversation again, or acting inside its own message area, counts; clicking
    // anywhere else in the window (including activating it) must leave the reply unread.
    const opened = (event: Event) => {
      const detail = (event as CustomEvent<{ workspaceId?: string; conversationId?: string }>).detail;
      if (detail?.workspaceId === workspaceId && detail.conversationId === conversationId) gesture();
    };
    const onFocus = () => { focused.current = true; read(); };
    const onBlur = () => { focused.current = false; };
    const area = marker.closest(".workspace-messages");
    const observer = new IntersectionObserver(entries => { visible = entries[entries.length - 1].isIntersecting; read(); });
    observer.observe(marker);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    window.addEventListener("agentmesh:conversation-opened", opened);
    area?.addEventListener("pointerdown", gesture, true);
    area?.addEventListener("keydown", gesture, true);
    area?.addEventListener("wheel", gesture, { capture: true, passive: true });
    document.addEventListener("visibilitychange", read);
    // Follow the desktop window's real focus, not just the webview's idea of it.
    let stopTauri: (() => void) | undefined;
    // Resolved at runtime in the desktop shell; typed loosely so the bundle's d.ts style does not leak in.
    const windowModule = "@tauri-apps/api/window";
    if ("__TAURI_INTERNALS__" in window) void import(/* @vite-ignore */ windowModule).then(async (module: any) => {
      if (disposed) return;
      const appWindow = module.getCurrentWindow();
      try { focused.current = await appWindow.isFocused(); } catch { /* keep the fallback */ }
      const unlisten = await appWindow.onFocusChanged(({ payload }: { payload: boolean }) => {
        focused.current = payload;
        if (payload) read();
      });
      if (disposed) unlisten(); else stopTauri = unlisten;
    }).catch(() => undefined);
    return () => { disposed = true; observer.disconnect(); clearTimeout(retry); stopTauri?.(); window.removeEventListener("focus", onFocus); window.removeEventListener("blur", onBlur); window.removeEventListener("agentmesh:conversation-opened", opened); area?.removeEventListener("pointerdown", gesture, true); area?.removeEventListener("keydown", gesture, true); area?.removeEventListener("wheel", gesture, true); document.removeEventListener("visibilitychange", read); };
  }, [client, workspaceId, conversationId, sequence]);
  return <div ref={end} style={{ height: 1 }} aria-hidden="true"/>;
}
