import { MessageActionButton } from "./MessageActionButton.js";
import { formatDurationMs } from "./elapsed.js";
import { showStudioError } from "../../app/mutation-feedback.js";
import { useEffect, useState } from "react";
import { Button } from "@mantine/core";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";

type Message = NonNullable<ConversationView["transport"]>["messages"][number];

/** A never-consumed message can still use the independent queue-edit command. */
export function canChangeQueuedMessage(message: Message): boolean {
  return !message.senderParticipantId && !message.internal && !message.executionId
    && ["queued", "needs_user_choice", "failed"].includes(message.status)
    && (message.status !== "failed" || message.intentStatus === "failed")
    && !message.deliveries?.length && !message.attempts?.length
    && !message.classificationAttempts?.some(attempt => attempt.state === "unknown");
}

export function MessageFooter({ message, body, onRevise, onContinue, continueLabel = "继续", continueTitle, superseded, duration, disabled, onCommand }: {
  message: Message;
  duration?: number;
  body: string;
  revision?: number;
  disabled?: boolean;
  onRevise?: () => void;
  onContinue?: () => void | Promise<void>;
  continueLabel?: string;
  continueTitle?: string;
  superseded: boolean;
  onCommand: (command: ConversationCommand, revision?: number) => Promise<void>;
}) {
  const [copied, setCopied] = useState(false), [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copyBody = async () => {
    try { await navigator.clipboard.writeText(body); setCopied(true); }
    catch { showStudioError("未能复制消息", "请选中正文后复制。"); }
  };
  const continueConversation = async () => {
    if (!onContinue || busy) return;
    setBusy(true);
    try { await onContinue(); }
    catch { showStudioError("未能继续会话", "继续目标可能已变化，请刷新后核对再试。"); }
    finally { setBusy(false); }
  };
  const sentAt = message.createdAt && new Date(message.createdAt);
  return <>
    {(body || onRevise || onContinue || sentAt) && <div className="timeline-message-tools">
      <div className="timeline-message-meta">
        {!!body && <MessageActionButton action={copied ? "copied" : "copy"} onClick={() => void copyBody()}/>}
        {onContinue && <Button size="compact-xs" variant="subtle" title={continueTitle} disabled={disabled || busy} loading={busy} onClick={() => void continueConversation()}>{continueLabel}</Button>}
        {onRevise && <MessageActionButton action="edit" label="修改消息" disabled={disabled || busy} onClick={onRevise}/>}
        {sentAt && <time dateTime={message.createdAt} title={sentAt.toLocaleString("zh-CN")}>{sentAt.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</time>}
        {duration !== undefined && <span className="round-duration" title="从发送到最后一条回复的总耗时">耗时 {formatDurationMs(duration)}</span>}
      </div>
    </div>}
  </>;
}
