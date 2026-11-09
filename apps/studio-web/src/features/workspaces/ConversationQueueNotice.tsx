import { Button, Loader } from "@mantine/core";
import type { ConversationView } from "@agentmesh/sdk";
import { shouldAutoResumeOnOpen } from "./model.js";
import { MessageStatusIcon } from "./WorkspaceIcons.js";

export function ConversationQueueNotice({ conversation, reconnecting, onResume }: { conversation: ConversationView; reconnecting: boolean; onResume: () => void }) {
  if (reconnecting || !conversation.transport?.queue.frozen) return null;
  const restoring = shouldAutoResumeOnOpen(conversation);
  const blocked = !!conversation.pendingControl || conversation.transport.messages.some(m => m.status === "unknown" || m.classificationAttempts?.some(a => a.state === "unknown"));
  return <div className={`conversation-connection-note${restoring ? "" : " is-paused"}`} role="status">
    {restoring ? <Loader size={14}/> : <MessageStatusIcon blocked={blocked}/>}
    <span>{restoring ? "正在恢复会话…" : blocked ? "有执行结果待核对，请查看投递证据。" : "会话已暂停"}</span>
    {!restoring && !blocked && <Button size="compact-xs" variant="subtle" onClick={onResume}>继续会话</Button>}
  </div>;
}
