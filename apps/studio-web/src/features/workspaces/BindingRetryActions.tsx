import { useRef, useState } from "react";
import { Alert, Button, Group, Modal, Stack, Text } from "@mantine/core";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";
import { StudioApiError } from "../../api/client.js";
import { conversationErrorMessage } from "./errors.js";

type Member = ConversationView["participants"][number];
export function BindingRetryActions({ messageId, member, attemptEpoch, checkOnly = false, onCommand }: {
  messageId: string; member?: Member; attemptEpoch: number; checkOnly?: boolean;
  onCommand: (command: ConversationCommand) => Promise<void>;
}) {
  const [confirm, setConfirm] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [original, setOriginal] = useState<{ confirmation: string; provider: string; host?: string }>();
  const running = useRef(false);
  const alreadyReplaced = !!member && (member.sessionEpoch > attemptEpoch || !!member.pendingConfig?.replaceSession);
  const canReplace = !checkOnly && member?.enabled && member.profile && member.sessionEpoch === attemptEpoch && !member.pendingConfig;
  const retry = async (replace: boolean, confirmOriginal?: string) => {
    if (running.current || (replace && !canReplace)) return;
    running.current = true; setBusy(true); setError("");
    try {
      await onCommand({ kind: "retry", messageId, ...(confirmOriginal && { confirmOriginal }), ...(replace && member ? { replacement: { participantId: member.id, expectedEpoch: attemptEpoch } } : {}) });
      setConfirm(false); setOriginal(undefined);
    } catch (failure) {
      setConfirm(false);
      const recovery = failure instanceof StudioApiError ? failure.details?.recovery : undefined;
      setOriginal(recovery);
      if (!recovery) setError(conversationErrorMessage(failure));
    }
    finally { running.current = false; setBusy(false); }
  };
  return <Stack gap="xs">
    {error && <Alert color="orange" role="alert">{error}</Alert>}
    <Group gap="xs">
      <Button size="compact-xs" loading={busy} onClick={() => void retry(false)}>{alreadyReplaced ? "重试这条消息" : "检查并继续原会话"}</Button>
      {canReplace && <Button size="compact-xs" variant="subtle" disabled={busy} onClick={() => setConfirm(true)}>用新工具会话重试</Button>}
    </Group>
    <Modal opened={!!original} onClose={() => { if (!busy) setOriginal(undefined); }} title="继续原 Codex 会话？" size="var(--studio-dialog-confirm)" centered>
      {original && <Stack>
        <Text size="sm">已找到该成员的原会话。确认后，这条消息会带着原会话的上下文，发给当前配置的服务 {original.provider}{original.host ? "（" + original.host + "）" : ""}。旧绑定没有记录上次的服务地址和账号。请核对当前服务和账号是否可以接收原会话历史。</Text>
        <Group justify="flex-end"><Button variant="default" disabled={busy} onClick={() => setOriginal(undefined)}>取消</Button><Button loading={busy} onClick={() => void retry(false, original.confirmation)}>继续原会话并重试</Button></Group>
      </Stack>}
    </Modal>
    <Modal opened={confirm} onClose={() => { if (!busy) setConfirm(false); }} title={`为 ${member?.name ?? "该成员"} 启用新工具会话？`} size="var(--studio-dialog-confirm)" centered><Stack>
      <Text size="sm">这条消息会重新排队，该成员之后也会使用新工具会话。聊天记录和已授权的内容会保留，原工具会话里的私有记忆不会带入。</Text>
      <Group justify="flex-end"><Button variant="default" disabled={busy} onClick={() => setConfirm(false)}>保留原会话</Button><Button loading={busy} onClick={() => void retry(true)}>确认并重试</Button></Group>
    </Stack></Modal>
  </Stack>;
}
