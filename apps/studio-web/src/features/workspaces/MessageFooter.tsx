import { MessageActionButton } from "./MessageActionButton.js";
import { formatElapsed } from "./elapsed.js";
import { showStudioError } from "../../app/mutation-feedback.js";
import { useEffect, useState } from "react";
import { Button } from "@mantine/core";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";

type Message = NonNullable<ConversationView["transport"]>["messages"][number];

/** Legacy fallback used only by old servers without the message revision capability. */
export function canChangeQueuedMessage(message: Message): boolean {
  return !message.senderParticipantId && !message.internal && !message.executionId
    && ["queued", "needs_user_choice", "failed"].includes(message.status)
    && (message.status !== "failed" || message.intentStatus === "failed")
    && !message.deliveries?.length && !message.attempts?.length
    && !message.classificationAttempts?.some(attempt => attempt.state === "unknown");
}

export function MessageFooter({ message, body, onRevise, onContinue, superseded, duration, disabled, onCommand }: {
  message: Message;
  duration?: number;
  body: string;
  revision?: number;
  disabled?: boolean;
  onRevise?: () => void;
  onContinue?: () => void;
  superseded: boolean;
  allowQueueEdit?: boolean;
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
    try { await onCommand({ kind: "resume" }); }
    finally { setBusy(false); }
  };
  const sentAt = message.createdAt && new Date(message.createdAt);
  return <>
    {(body || onRevise || onContinue || sentAt) && <div className="timeline-message-tools">
      <div className="timeline-message-meta">
        {!!body && <MessageActionButton action={copied ? "copied" : "copy"} onClick={() => void copyBody()}/>}
        {onContinue && <Button size="compact-xs" variant="subtle" disabled={disabled || busy} loading={busy} onClick={() => void continueConversation()}>继续</Button>}
        {onRevise && <Button size="compact-xs" variant="subtle" disabled={disabled || busy} onClick={onRevise}aria-label="修改消息">修改</Button>}
        {sentAt && <time dateTime={message.createdAt} title={sentAt.toLocaleString("zh-CN")}>{sentAt.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</time>}
        {duration !== undefined && <span className="round-duration" title="从发送到最后一条回复的总耗时">用时 {formatElapsed(duration)}</span>}
      </div>
    </div>}
  </>;
}
