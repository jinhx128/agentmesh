import type { ConversationView } from "@agentmesh/sdk";
import { composerControl } from "./composer-control.js";
import { MessageStatusIcon } from "./WorkspaceIcons.js";

export function ConversationQueueNotice({ conversation, reconnecting, showContinue = false, continueBusy = false, onContinue }: {
  conversation: ConversationView; reconnecting: boolean; showContinue?: boolean; continueBusy?: boolean; onContinue?: () => Promise<void>;
}) {
  if (reconnecting || !conversation.transport?.queue.frozen) return null;
  const control = composerControl(conversation);
  if (control === "restoring" || control === "stopping") return null;
  const blocked = control === "reconcile";
  // Paused state is already represented by the timeline event and the message-level continue action.
  if (!blocked && !showContinue) return null;
  return <div className="conversation-connection-note is-paused" role="status">
    <MessageStatusIcon blocked={blocked}/>
    <span>{blocked ? "有执行结果待核对，请查看投递证据。" : "当前页没有可恢复消息入口，可从这里继续会话。"}</span>
    {showContinue && !blocked && onContinue && <button type="button" className="text-action" disabled={continueBusy} onClick={() => void onContinue()}>继续</button>}
  </div>;
}
