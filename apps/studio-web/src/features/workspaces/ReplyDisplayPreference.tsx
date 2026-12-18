import { createContext, useContext, type ReactNode } from "react";
import { useGeneralSettings } from "./useGeneralSettings.js";

const ReplyDisplay = createContext<{ folded: boolean }>({ folded: true });
export const useReplyDisplay = () => useContext(ReplyDisplay);

/** Global display preference shared by every conversation. */
export function ReplyDisplayPreference({ children }: { children: ReactNode }) {
  const { defaultReplyFolded } = useGeneralSettings();
  return <ReplyDisplay.Provider value={{ folded: defaultReplyFolded }}>{children}</ReplyDisplay.Provider>;
}
