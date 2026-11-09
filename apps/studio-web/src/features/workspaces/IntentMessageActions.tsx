import { useState } from "react";
import { Loader } from "@mantine/core";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";
import { MessageStatusIcon, SendMessageIcon } from "./WorkspaceIcons.js";
type Message = NonNullable<ConversationView["transport"]>["messages"][number];

/** Only historical, never-delivered messages need this explicit transition. */
export function IntentMessageActions({ message, onCommand }: {
  message: Message;
  onCommand: (command: ConversationCommand) => Promise<void>;
  onChoice?: (message: Message) => void;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>();
  if (message.status === "cancelled" || !["pending", "classifying", "needs_user_choice", "failed"].includes(message.intentStatus ?? "")) return null;
  const unresolved = message.classificationAttempts?.some(attempt => ["running", "unknown"].includes(attempt.state)) || message.intentStatus === "classifying";
  const explanation = unresolved ? "旧版判断进程尚未确认结束，请先核对执行证据；确认前不会重新发送。" : "这条旧版消息尚未投递，需手动发送给原接收成员，无需选择消息类型。";
  return <div className="message-delivery-note" role="status">
    <span className="message-delivery-state" title={explanation}><MessageStatusIcon blocked={unresolved}/>{unresolved ? "待核对" : "未发送"}</span>
    {!unresolved && <button className="message-delivery-send" disabled={busy} title="将这条消息发送给原接收成员" onClick={() => {
      setBusy(true); setError(undefined);
      void onCommand({ kind: "message.deliver", messageId: message.id }).catch(() => setError("发送未完成，请刷新并核对消息状态后再试。")).finally(() => setBusy(false));
    }}>{busy ? <Loader size={12}/> : <SendMessageIcon/>}发送给原成员</button>}
    {error && <span className="message-delivery-error" role="alert">{error}</span>}
  </div>;
}
