import type { ConversationView } from "@agentmesh/sdk";
import { composerControl } from "./composer-control.js";
import { MessageStatusIcon } from "./WorkspaceIcons.js";

export function ConversationQueueNotice({ conversation, reconnecting, showContinue = false, continueBusy = false, onContinue }: {
  conversation: ConversationView; reconnecting: boolean; showContinue?: boolean; continueBusy?: boolean; onContinue?: () => Promise<void>;
}) {
  if (reconnecting || !conversation.transport?.queue.frozen) return null;
  const control = composerControl(conversation);
  if (control === "restoring") return null; // The conversation header already shows recovery.
  const blocked = control === "reconcile";
  return <div className="conversation-connection-note is-paused" role="status">
    <MessageStatusIcon blocked={blocked}/>
    <span>{blocked ? "有执行结果待核对，请查看投递证据。" : control === "stopping" ? "正在停止本轮调用…" : "会话已暂停"}</span>
    {showContinue && !blocked && control !== "stopping" && onContinue && <button type="button" className="text-action" disabled={continueBusy} onClick={() => void onContinue()}>继续</button>}
  </div>;
}
