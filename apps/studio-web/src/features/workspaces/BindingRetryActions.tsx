import { useRef, useState } from "react";
import { Alert, Button, Group, List, Modal, Stack, Text } from "@mantine/core";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";
import { StudioApiError } from "../../api/client.js";
import { conversationErrorMessage } from "./errors.js";

type Member = ConversationView["participants"][number];
/**
 * One retry for a message whose member session is bound to another service route. A plain retry
 * goes through once the configuration matches again; otherwise the user sees what changed and may
 * switch the member to a new session.
 */
export function BindingRetryActions({ messageId, member, attemptEpoch, onCommand }: {
  messageId: string; member?: Member; attemptEpoch: number;
  onCommand: (command: ConversationCommand) => Promise<void>;
}) {
  const [changes, setChanges] = useState<string[]>(), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const running = useRef(false);
  const canReplace = !!member?.enabled && !!member.profile && member.sessionEpoch === attemptEpoch && !member.pendingConfig;
  const retry = async (replace: boolean) => {
    if (running.current || (replace && !canReplace)) return;
    running.current = true; setBusy(true); setError("");
    try {
      await onCommand({ kind: "retry", messageId, ...(replace && member ? { replacement: { participantId: member.id, expectedEpoch: attemptEpoch } } : {}) });
      setChanges(undefined);
    } catch (failure) {
      const changed = !replace && failure instanceof StudioApiError && failure.message === "RETRY_BINDING_CONFIG_CHANGED" ? failure.details?.configChanges ?? [] : undefined;
      setChanges(changed);
      if (!changed) setError(conversationErrorMessage(failure));
    }
    finally { running.current = false; setBusy(false); }
  };
  const name = member?.name ?? "该成员";
  return <Stack gap="xs">
    {error && <Alert color="orange" role="alert">{error}</Alert>}
    <Group gap="xs"><Button type="button" size="compact-xs" variant="light" color="red" radius="xl" className="execution-action-button" disabled={busy} aria-busy={busy} onClick={() => void retry(false)}>{busy ? "重试中…" : "重试"}</Button></Group>
    <Modal opened={!!changes} onClose={() => { if (!busy) setChanges(undefined); }} title={`${name} 的服务配置已变化`} size="var(--studio-dialog-confirm)" centered>
      {changes && <Stack>
        <Text size="sm">当前配置与{name}原会话使用的不同，原会话不会发往新的服务。</Text>
        {changes.length > 0 && <List size="sm" spacing={2}>{changes.map(change => <List.Item key={change}>{change}</List.Item>)}</List>}
        <Text size="sm" c="dimmed">改回原配置后可以直接重试。{canReplace ? "也可以换新会话重试：聊天记录和已授权的内容会保留，原会话里的私有记忆不会带入。" : ""}</Text>
        <Group justify="flex-end">
          <Button variant="default" disabled={busy} onClick={() => setChanges(undefined)}>取消</Button>
          {canReplace && <Button loading={busy} onClick={() => void retry(true)}>换新会话并重试</Button>}
        </Group>
      </Stack>}
    </Modal>
  </Stack>;
}
