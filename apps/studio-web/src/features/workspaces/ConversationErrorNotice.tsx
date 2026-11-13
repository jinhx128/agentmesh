import type { ReactNode } from "react";

export function ConversationErrorNotice({ message, children }: { message: string; children?: ReactNode }) {
  return <div className="conversation-error-note" role="alert">
    <svg className="conversation-error-icon" aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 3v1"/></svg>
    <span className="conversation-error-text">{message}</span>{children}
  </div>;
}
