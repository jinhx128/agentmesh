import { useState } from "react";
import { Alert, Button, Stack, Text } from "@mantine/core";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";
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
  return <Alert color="yellow" mt="xs"><Stack gap="xs">
    <Text size="sm">{unresolved ? "旧版判断进程尚未确认结束，请先核对执行证据；确认前不会重新发送。" : "这条旧版消息尚未投递。现在可直接发送给原接收成员，无需选择消息类型。"}</Text>
    {!unresolved && <Button size="compact-xs" variant="light" loading={busy} onClick={() => {
      setBusy(true); setError(undefined);
      void onCommand({ kind: "message.deliver", messageId: message.id }).catch(() => setError("发送未完成，请刷新并核对消息状态后再试。")).finally(() => setBusy(false));
    }}>发送给原成员</Button>}
    {error && <Text size="sm" c="red" role="alert">{error}</Text>}
  </Stack></Alert>;
}
