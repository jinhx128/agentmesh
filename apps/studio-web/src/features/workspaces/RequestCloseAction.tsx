import { useRef, useState } from "react";
import { Button, Group, Modal, Stack, Text } from "@mantine/core";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";
import { ConversationErrorNotice } from "./ConversationErrorNotice.js";
import { conversationErrorMessage } from "./errors.js";

type Closure = NonNullable<ConversationView["requestClosures"]>[number];
export function RequestCloseAction({ closure, conversation, onCommand, summaryLabel = "最终汇总" }: {
  closure?: Closure; conversation: ConversationView; onCommand: (command: ConversationCommand) => Promise<void>; summaryLabel?: string;
}) {
  const [opened, setOpened] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState<string>();
  // Freeze the target revision while the user reviews the consequences.
  const snapshot = useRef<Closure | undefined>(undefined);
  if (!closure) return null;
  const stopping = !!conversation.pendingControl || !!conversation.executions?.find(e => e.id === closure.executionId)?.pendingControl;
  const unknown = conversation.transport?.messages.some(m => (m.id === closure.messageId || closure.executionId && m.executionId === closure.executionId || closure.workItemId && m.workItemId === closure.workItemId)
    && (m.status === "unknown" || m.attempts?.some(a => a.state === "unknown")))
    || conversation.primaryChange?.reasons.some(r => r.code === "RESULT_UNKNOWN" && r.messageId === closure.messageId);
  if (!closure.allowed && !stopping && !unknown) return null;
  const names = (snapshot.current ?? closure).participantIds.map(id => conversation.participants.find(p => p.id === id)?.name ?? "已退出成员").join("、");
  const close = async () => {
    const target = snapshot.current; if (!target?.allowed) return;
    setBusy(true); setError(undefined);
    try {
      await onCommand({ kind: "request.close", expectedRequestRevision: target.expectedRequestRevision, ...(target.executionId ? { executionId: target.executionId } : { workItemId: target.workItemId! }) });
      setOpened(false);
    } catch (failure) { setError(conversationErrorMessage(failure)); }
    finally { setBusy(false); }
  };
  return <div className="request-close-action">
    <Button size="compact-xs" variant="subtle" color="gray" disabled={!closure.allowed} onClick={() => { snapshot.current = closure; setError(undefined); setOpened(true); }}>结束此请求（结果未核实）</Button>
    {!closure.allowed && <span>关联进程的退出尚未确认，请先核对执行证据。</span>}
    <Modal opened={opened} onClose={() => { if (!busy) setOpened(false); }} title="结束整条请求？" size="var(--studio-dialog-confirm)" centered>
      <Stack gap="sm"><Text size="sm">结束整条请求，保留已有结果，不再生成{summaryLabel}。结果与文件变更仍未核实，不会自动重发或恢复工具会话。</Text>
        {names && <Text size="sm" c="dimmed">关联成员：{names}</Text>}
        {error && <ConversationErrorNotice message={error}/>}
        <Group justify="flex-end"><Button variant="default" disabled={busy} onClick={() => setOpened(false)}>保留请求</Button><Button color="orange" loading={busy} onClick={() => void close()}>结束并保留证据</Button></Group>
      </Stack>
    </Modal>
  </div>;
}
