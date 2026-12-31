import type { ConversationView } from "@agentmesh/sdk";
import { composerControl } from "./composer-control.js";
import { MessageStatusIcon } from "./WorkspaceIcons.js";
import { showStudioError } from "../../app/mutation-feedback.js";

export function ConversationQueueNotice({ conversation, reconnecting, showContinue = false, continueBusy = false, onContinue,
  continueTarget, showQueue = false, queueCount = 0, onResumeQueue }: {
  conversation: ConversationView; reconnecting: boolean; showContinue?: boolean; continueBusy?: boolean; onContinue?: () => Promise<void>;
  continueTarget?: { sequence: number; preview?: string };
  showQueue?: boolean; queueCount?: number; onResumeQueue?: () => Promise<void>;
}) {
  if (reconnecting || !conversation.transport?.queue.frozen) return null;
  const control = composerControl(conversation);
  if (control === "restoring" || control === "stopping") return null;
  const blocked = control === "reconcile";
  const run = async (operation: () => Promise<void>) => {
    try { await operation(); }
    catch { showStudioError("未能继续会话", "继续目标可能已变化，请刷新后核对再试。"); }
  };
  // Paused state is already represented by the timeline event and the message-level continue action.
  if (!blocked && !showContinue && !showQueue) return null;
  const text = blocked ? "有执行结果待核对，请查看投递证据。"
    : showContinue ? continueTarget
      ? `第 ${continueTarget.sequence} 条请求已暂停${continueTarget.preview ? `：${continueTarget.preview}` : ""}，可继续该请求。`
      : "会话已暂停，可继续当前中断的请求。"
    : `会话已暂停，还有 ${queueCount} 条排队消息。`;
  return <div className="conversation-connection-note is-paused" role="status">
    <MessageStatusIcon blocked={blocked}/>
    <span>{text}</span>
    {showContinue && !blocked && onContinue && <button type="button" className="text-action" disabled={continueBusy} onClick={() => void run(onContinue)}>继续</button>}
    {showQueue && !blocked && !showContinue && onResumeQueue && <button type="button" className="text-action" disabled={continueBusy} onClick={() => void run(onResumeQueue)}>恢复队列（{queueCount}）</button>}
  </div>;
}
