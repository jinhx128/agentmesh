import { createContext, useContext, useState, type ReactNode } from "react";

/** Which member's reply the person is looking at in the conversation; the context pill follows it. */
const ReplyFocus = createContext<{ participantId?: string; setFocus?: (participantId?: string) => void }>({});
export const useReplyFocus = () => useContext(ReplyFocus);

export function ReplyFocusProvider({ children }: { children: ReactNode }) {
  const [participantId, setFocus] = useState<string>();
  return <ReplyFocus.Provider value={{ participantId, setFocus }}>{children}</ReplyFocus.Provider>;
}
