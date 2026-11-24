import { Loader } from "@mantine/core";
import type { ConversationView } from "@agentmesh/sdk";
import { composerControl } from "./composer-control.js";
import { MessageStatusIcon } from "./WorkspaceIcons.js";

export function ConversationQueueNotice({ conversation, reconnecting }: { conversation: ConversationView; reconnecting: boolean }) {
  if (reconnecting || !conversation.transport?.queue.frozen) return null;
  const control = composerControl(conversation);
  const restoring = control === "restoring";
  const blocked = control === "reconcile";
  return <div className={`conversation-connection-note${restoring ? "" : " is-paused"}`} role="status">
    {restoring ? <Loader size={14}/> : <MessageStatusIcon blocked={blocked}/>}
    <span>{restoring ? "正在恢复会话…" : blocked ? "有执行结果待核对，请查看投递证据。" : control === "stopping" ? "正在停止本轮调用…" : "会话已暂停"}</span>
  </div>;
}
