import { useEffect, useState } from "react";
import { clampNavigationWidth, readWorkspaceLayoutPreferences, writeWorkspaceLayoutPreferences } from "./storage.js";

const SIDEBAR_WIDTH_EVENT = "agentmesh:sidebar-width";

export function readSidebarWidth(): number {
  return readWorkspaceLayoutPreferences().navigationWidth;
}

export function writeSidebarWidth(value: number): number {
  const width = clampNavigationWidth(value);
  try {
    writeWorkspaceLayoutPreferences({ ...readWorkspaceLayoutPreferences(), navigationWidth: width });
    if (typeof window !== "undefined")
      window.dispatchEvent(new CustomEvent<number>(SIDEBAR_WIDTH_EVENT, { detail: width }));
  }
  catch {
    // Layout preferences are optional and must not block the workspace.
  }
  return width;
}

/** One persisted left-column width shared by conversations, records, recovery and settings. */
export function useSidebarWidth(): [number, (value: number) => void] {
  const [width, setWidth] = useState(readSidebarWidth);
  useEffect(() => {
    if (typeof window === "undefined")
      return;
    const sync = () => setWidth(readSidebarWidth());
    const onWidth = (event: Event) => {
      const detail = (event as CustomEvent<number>).detail;
      if (typeof detail === "number")
        setWidth(detail);
    };
    window.addEventListener(SIDEBAR_WIDTH_EVENT, onWidth);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(SIDEBAR_WIDTH_EVENT, onWidth);
      window.removeEventListener("storage", sync);
    };
  }, []);
  return [width, (value: number) => setWidth(writeSidebarWidth(value))];
}
