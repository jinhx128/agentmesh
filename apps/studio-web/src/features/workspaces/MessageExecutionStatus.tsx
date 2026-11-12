import { useState } from "react";
import { Alert, Button, Group, Modal, Stack, Text } from "@mantine/core";
import type { ConversationCommand, ConversationView, MessageExecution } from "@agentmesh/sdk";
import { deliveryExplanation } from "./model.js";

export function executionStatusLabel(execution: MessageExecution): string {
  if (execution.pendingControl) return "正在停止并核对";
  if (execution.state === "waiting") return execution.waitingReason === "budget" ? "本次执行额度已用尽" : "等待你补充后继续";
  return ({ active: "成员处理中", paused: "已暂停", completed: "已回复", failed: "未完成，请查看执行证据", cancelled: "已取消" })[execution.state];
}

export function MessageExecutionStatus({ execution, conversation, onCommand }: {
  execution: MessageExecution; conversation: ConversationView; onCommand: (command: ConversationCommand) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false), [confirm, setConfirm] = useState(false), [error, setError] = useState<string>();
  const terminal = ["completed", "failed", "cancelled"].includes(execution.state);
  const frozen = !!conversation.pendingControl || conversation.state !== "active" || !!conversation.transport?.queue.frozen;
  const member = (id: string) => conversation.participants.find(p => p.id === id)?.name ?? "已退出成员";
  const source = conversation.transport?.messages.find(message => message.id === execution.rootMessageId);
  const delivery = source?.deliveries?.find(item => item.participantId === execution.ownerParticipantId);
  const attempt = source?.attempts?.find(item => item.id === delivery?.turnId);
  const failureCode = execution.state === "failed" ? attempt?.code : undefined;
  const label = failureCode?.startsWith("NATIVE_BINDING_") ? "未启动，绑定需核对"
    : failureCode === "PROVIDER_PROTOCOL_INVALID" ? "回复校验未通过" : executionStatusLabel(execution);
  const execute = async (action: "pause" | "resume" | "cancel") => {
    setBusy(true); setError(undefined);
    try {
      await onCommand({ kind: "execution.control", executionId: execution.id, action, expectedExecutionRevision: execution.revision,
        ...(action === "resume" && execution.waitingReason === "budget" ? { allowance: { calls: 8, durationMs: 300000 } } : {}) });
      setConfirm(false);
    } catch (failure) {
      const code = failure instanceof Error ? failure.message : "";
      setError(code.includes("WAITING_RECONCILE") ? "调用结果尚未确认，请先查看执行证据。" : "状态已更新或操作未完成，请刷新后核对。");
    } finally { setBusy(false); }
  };
  return <div className="message-execution-status" data-execution-id={execution.id}>
    <Group gap="xs"><span>{member(execution.ownerParticipantId)} · {label}</span>
      {!terminal && <>
        {execution.state === "active" ? <Button size="compact-xs" variant="subtle" disabled={frozen || !!execution.pendingControl || busy} onClick={() => void execute("pause")}>暂停</Button>
          : <Button size="compact-xs" variant="subtle" disabled={frozen || !!execution.pendingControl || busy} onClick={() => void execute("resume")}>{execution.waitingReason === "budget" ? "增加8次调用/5分钟额度并继续" : "继续"}</Button>}
        <Button size="compact-xs" variant="subtle" color="gray" disabled={frozen || !!execution.pendingControl || busy} onClick={() => setConfirm(true)}>取消</Button>
      </>}
    </Group>
    {!!execution.delegations.length && <details><summary>成员协作 · {execution.delegations.filter(d => d.state === "done").length}/{execution.delegations.length} 已回复</summary><ul>{execution.delegations.map(d => <li key={d.id}>{member(d.ownerParticipantId)} · {({ queued: "排队中", running: "处理中", waiting: "等待成员回复", reviewing: "复核中", changes_requested: "待修改", done: "已回复", failed: "未完成", cancelled: "已取消" })[d.state]}</li>)}</ul></details>}
    <details><summary>执行回执</summary>{failureCode && <Text size="sm">{deliveryExplanation("failed", failureCode)}</Text>}<Text size="xs">已调用 {execution.budget.calls}/{execution.budget.maxCalls} 次 · 累计耗时 {Math.ceil(execution.budget.elapsedMs / 1000)} 秒 · {execution.id}</Text></details>
    {error && <Alert color="orange">{error}</Alert>}
    <Modal opened={confirm} onClose={() => setConfirm(false)} title="取消这条请求？" size="var(--studio-dialog-confirm)" centered><Stack><Text>同时停止这条请求的成员子调用。已经产生的文件变更和执行证据会保留。</Text><Group justify="flex-end"><Button variant="default" onClick={() => setConfirm(false)}>保留</Button><Button color="orange" loading={busy} onClick={() => void execute("cancel")}>取消请求</Button></Group></Stack></Modal>
  </div>;
}
