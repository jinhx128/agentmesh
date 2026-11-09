import { useState } from "react";
import { Alert, Button, Group, Stack, Text } from "@mantine/core";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";
type Message = NonNullable<ConversationView["transport"]>["messages"][number];

export function classificationExplanation(code?: string | null): string {
  const descriptions: Record<string, string> = {
    INTENT_CLASSIFIER_QUEUE_TIMEOUT: "分类等待超时，消息尚未交给成员。可以重试、修改或取消这条消息。",
    INTENT_CLASSIFIER_TIMEOUT: "判断消息意图超时，消息尚未交给成员。请重试或修改消息。",
    INTENT_CLASSIFIER_PROVIDER_ERROR: "分类工具暂时无法响应，请检查工具登录和连接后重试。",
    INTENT_CLASSIFIER_PROVIDER_POLICY_REJECTED: "分类请求被工具拒绝，请调整消息内容或工具配置后重试。",
    INTENT_CLASSIFIER_CANCELLED: "本次分类已停止，可以重试或修改消息。",
    INTENT_CLASSIFIER_QUEUE_FULL: "等待分类的消息过多，请稍后重试。",
    INTENT_CLASSIFIER_INVALID_OUTPUT: "未能读懂分类工具的返回结果，请重试。",
    INTENT_CLASSIFIER_STOP_CONFIRMED: "分类进程已确认结束，原消息尚未执行。请明确重试、修改或取消。",
  };
  return descriptions[code ?? ""] ?? "暂时无法判断这条消息的处理方式，消息尚未交给成员。可以重试、修改或取消。";
}

export function IntentMessageActions({ message, onCommand, onChoice }: {
  message: Message;
  onCommand: (command: ConversationCommand) => Promise<void>;
  onChoice: (message: Message) => void;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>();
  const unknown = message.classificationAttempts?.some(attempt => attempt.state === "unknown"), failed = message.intentStatus === "failed";
  if (!unknown && (message.status === "cancelled" || !["needs_user_choice", "failed"].includes(message.intentStatus ?? ""))) return null;
  const execute = async (decision: "chat" | "work.create" | "retry_classification") => {
    setBusy(true); setError(undefined);
    try { await onCommand({ kind: "intent.resolve", messageId: message.id, decision }); }
    catch (failure) { const text = failure instanceof Error ? failure.message : ""; setError(text.includes("REVISION_CONFLICT") ? "消息状态已更新，请稍后再试。" : text.includes("INTENT_ATTEMPT_LIMIT") ? "分类记录已达上限，请取消后重新发送。" : text.includes("INTENT_RETRY_LIMIT") ? "分类重试次数已用完，请修改这条消息后再提交。" : "操作未完成，请刷新消息后重试。"); }
    finally { setBusy(false); }
  };
  return <Alert color="yellow" mt="xs"><Stack gap="xs">
    <Text size="sm">{unknown ? "分类进程尚未确认结束，已冻结分类队列。请保留证据核对进程；确认前不会继续或自动重试。" : failed ? classificationExplanation(message.intentFailureCode ?? message.classificationAttempts?.at(-1)?.code) : "这条消息的目标不明确，请选择作为普通讨论，或明确交办一个新工作。"}</Text>
    {!unknown && <Group gap="xs">
      {!failed && <>
        {["work.cancel", "work.accept"].includes(message.intentProposal?.action ?? "") && <Button size="compact-xs" color="orange" disabled={busy} onClick={() => onChoice(message)}>{message.intentProposal?.action === "work.accept" ? "确认采纳成果…" : "确认取消原目标…"}</Button>}
        <Button size="compact-xs" variant="light" disabled={busy} onClick={() => void execute("chat")}>作为普通讨论</Button>
        <Button size="compact-xs" variant="light" disabled={busy} onClick={() => void execute("work.create")}>明确新建工作</Button>
      </>}
      {failed && <Button size="compact-xs" variant="light" loading={busy} onClick={() => void execute("retry_classification")}>重试分类</Button>}
    </Group>}
    {error && <Text size="sm" c="red" role="alert">{error}</Text>}
  </Stack></Alert>;
}
