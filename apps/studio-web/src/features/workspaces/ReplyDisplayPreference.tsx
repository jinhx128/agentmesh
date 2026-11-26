import { createContext, useContext, useState, type ReactNode } from "react";

const ReplyDisplay = createContext<{ folded: boolean; setFolded?: (folded: boolean) => void }>({ folded: true });
export const useReplyDisplay = () => useContext(ReplyDisplay);

export function ReplyDisplayPreference({ conversationKey, children }: { conversationKey: string; children: ReactNode }) {
  const storageKey = `agentmesh.replies.folded:${conversationKey}`;
  const [folded, setFolded] = useState(() => {
    try { return window.localStorage.getItem(storageKey) !== "false"; }
    catch { return true; }
  });
  const apply = (value: boolean) => {
    setFolded(value);
    try {
      if (value) window.localStorage.removeItem(storageKey);
      else window.localStorage.setItem(storageKey, "false");
    } catch { /* Keep the preference for this view when storage is unavailable. */ }
  };
  return <ReplyDisplay.Provider value={{ folded, setFolded: apply }}>{children}</ReplyDisplay.Provider>;
}
