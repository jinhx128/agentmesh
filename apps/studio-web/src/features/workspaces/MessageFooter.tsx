import { MessageActionButton } from "./MessageActionButton.js";
import { formatElapsed } from "./elapsed.js";
import { showStudioError } from "../../app/mutation-feedback.js";
import { useEffect, useState } from "react";
import { Alert, Button, Group, Stack, Text, Textarea } from "@mantine/core";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";

type Message = NonNullable<ConversationView["transport"]>["messages"][number];

export function canChangeQueuedMessage(message: Message): boolean {
  return !message.senderParticipantId && !message.internal && !message.executionId
    && ["queued", "needs_user_choice", "failed"].includes(message.status)
    && (message.status !== "failed" || message.intentStatus === "failed")
    && !message.deliveries?.length && !message.attempts?.length
    && !message.classificationAttempts?.some(attempt => attempt.state === "unknown");
}

function queueError(error: unknown): string {
  const text = error instanceof Error ? error.message : "";
  if (text.includes("REVISION_CONFLICT")) return "消息状态已更新，修改内容已保留。请核对后点击“重试保存”。";
  if (text.includes("MESSAGE_ALREADY_STARTED")) return "这条消息已开始处理或结果待核对，无法再修改或取消。";
  if (text.includes("CONTROL_PENDING")) return "会话正在停止，请稍后再试。";
  if (text.includes("INTENT_ATTEMPT_LIMIT")) return "这条消息已达到分类记录上限，请取消后重新发送。";
  return text || "操作未完成，请稍后重试。";
}

export function MessageFooter({ message, body, revision, disabled, onCommand, onRevise, superseded, allowQueueEdit = true, duration }: {
  message: Message;
  /** Total time of the round this reply finished, shown after its time. */
  duration?: number;
  body: string;
  revision: number;
  disabled?: boolean;
  onRevise?: () => void;
  superseded: boolean;
  allowQueueEdit?: boolean;
  onCommand: (command: ConversationCommand, revision?: number) => Promise<void>;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copyBody = async () => {
    try {
      await navigator.clipboard.writeText(body);
      setCopied(true);
    } catch {
      showStudioError("未能复制消息", "请选中正文后复制。");
    }
  };
  const [editing, setEditing] = useState(false), [text, setText] = useState(message.text);
  const [editRevision, setEditRevision] = useState(revision), [busy, setBusy] = useState(false), [error, setError] = useState<string>();
  const [conflicted, setConflicted] = useState(false);
  const execute = async (command: ConversationCommand) => {
    setBusy(true); setError(undefined);
    try { await onCommand(command, command.kind === "message.edit" && !conflicted ? editRevision : revision); setEditing(false); setConflicted(false); }
    catch (failure) { setError(queueError(failure)); if (failure instanceof Error && failure.message.includes("REVISION_CONFLICT")) setConflicted(true); }
    finally { setBusy(false); }
  };
  const changeable = allowQueueEdit && !superseded && canChangeQueuedMessage(message);
  const onEdit = onRevise ?? (changeable && !editing ? () => {
    setText(message.text); setEditRevision(revision); setConflicted(false); setError(undefined); setEditing(true);
  } : undefined);
  const sentAt = message.createdAt && new Date(message.createdAt);
  return <>
    {editing && <Stack gap="xs" className="queued-message-actions">
      <Textarea aria-label="修改排队消息" value={text} onChange={event => setText(event.currentTarget.value)} autosize minRows={2} maxRows={8} maxLength={65536} disabled={busy || disabled} autoFocus />
      {!changeable && <Text size="sm" c="dimmed">消息已开始处理或结果待核对，不能再保存修改。修改内容保留在此，可复制后另发。</Text>}
      <Group gap="xs"><Button size="compact-xs" disabled={busy || disabled || !changeable || !text.trim()} loading={busy} onClick={() => void execute({ kind: "message.edit", messageId: message.id, text: text.trim() })}>{conflicted ? "重试保存" : "保存修改"}</Button>
        <Button size="compact-xs" variant="subtle" disabled={busy} onClick={() => { setEditing(false); setError(undefined); }}>放弃修改</Button></Group>
    </Stack>}
    {error && <Alert color="orange" role="alert">{error}</Alert>}
    {(body || onEdit || sentAt) && <div className="timeline-message-tools">
      <div className="timeline-message-meta">
        {!!body && <MessageActionButton action={copied ? "copied" : "copy"} onClick={() => void copyBody()}/>}
        {onEdit && <MessageActionButton action="edit" disabled={!onRevise && (busy || disabled)} onClick={onEdit}/>}
        {sentAt && <time dateTime={message.createdAt} title={sentAt.toLocaleString("zh-CN")}>{sentAt.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</time>}
        {duration !== undefined && <span className="round-duration" title="从发送到最后一条回复的总耗时">用时 {formatElapsed(duration)}</span>}
      </div>
    </div>}
  </>;
}
