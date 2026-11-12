import { Alert, Button, Group, Loader, Modal, Stack, Text } from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import type { ConversationView, Receipt } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { createDeletionAttempt, deletionErrorMessage, deletionNeedsRefresh, deletionTargetMissing, readDeletionSnapshot, type ConversationDeletionTarget } from "./conversation-deletion.js";

export function DeleteConversationDialog({ client, target, onClose, onResult }: {
  client: StudioApiClient;
  target: ConversationDeletionTarget;
  onClose: () => void;
  onResult: (receipt: Receipt) => void;
}) {
  const [snapshot, setSnapshot] = useState<ConversationView>();
  const [loading, setLoading] = useState(true), [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string>(), [needsRefresh, setNeedsRefresh] = useState(false);
  const [uncertain, setUncertain] = useState(false), [accepted, setAccepted] = useState(false);
  const [missing, setMissing] = useState(false);
  const attempt = useRef<ReturnType<typeof createDeletionAttempt> | undefined>(undefined);
  const alive = useRef(true), inFlight = useRef(false);
  const generation = useRef(0);
  const pending = accepted || snapshot?.pendingControl?.kind === "delete";
  const busy = loading || submitting;
  const load = async () => {
    if (inFlight.current) return;
    const round = ++generation.current;
    setLoading(true); setFailure(undefined);
    try {
      const value = await readDeletionSnapshot(client, target);
      if (!alive.current || round !== generation.current) return;
      setSnapshot(value); setNeedsRefresh(false); setUncertain(false);
      attempt.current = undefined;
    } catch (error) {
      if (!alive.current || round !== generation.current) return;
      if (deletionTargetMissing(error)) {
        setMissing(true);
        onResult({ conversationId: target.conversationId, revision: 0, sequence: 0, controlState: "deleted" });
      } else { setFailure("读取会话状态失败，请检查连接后刷新。"); setNeedsRefresh(true); }
    } finally { if (alive.current && round === generation.current) setLoading(false); }
  };
  useEffect(() => {
    alive.current = true;
    void load();
    return () => { alive.current = false; generation.current++; };
  }, [client, target.workspaceId, target.conversationId]);
  const submit = async () => {
    if (!snapshot || inFlight.current || loading || needsRefresh || pending || missing) return;
    inFlight.current = true; setSubmitting(true); setFailure(undefined);
    attempt.current ??= createDeletionAttempt(client, snapshot);
    try {
      const receipt = await attempt.current();
      if (!alive.current) return;
      setUncertain(false);
      if (receipt.controlState === "deleted") { onResult(receipt); onClose(); }
      else { setAccepted(true); onResult(receipt); }
    } catch (error) {
      if (!alive.current) return;
      if (deletionTargetMissing(error)) { await loadMissing(); }
      else {
        setFailure(deletionErrorMessage(error));
        const refresh = deletionNeedsRefresh(error);
        setNeedsRefresh(refresh); setUncertain(!refresh);
        if (refresh) attempt.current = undefined;
      }
    } finally { inFlight.current = false; if (alive.current) setSubmitting(false); }
  };
  // A delete may have committed even when its response was lost. Verify absence.
  const loadMissing = async () => {
    try {
      await readDeletionSnapshot(client, target);
      if (!alive.current) return;
      setFailure("删除未完成，请刷新状态后重试。"); setNeedsRefresh(true); setUncertain(false); attempt.current = undefined;
    } catch (error) {
      if (!alive.current) return;
      if (deletionTargetMissing(error)) {
        onResult({ conversationId: target.conversationId, revision: snapshot?.revision ?? 0, sequence: 0, controlState: "deleted" });
        onClose();
      } else { setFailure(deletionErrorMessage(error)); setUncertain(true); }
    }
  };
  return <Modal opened size="var(--studio-dialog-confirm)" title="永久删除会话" onClose={() => { if (!busy) onClose(); }} closeOnClickOutside={!busy} closeOnEscape={!busy} withCloseButton={!busy}>
    <Stack gap="md">
      <Text fw={600} style={{ overflowWrap: "anywhere" }}>{snapshot?.title ?? target.title}</Text>
      <Text size="sm">永久删除此会话的消息、附件副本、调用证据和成员绑定，无法撤销。项目源文件会保留。</Text>
      {loading && <Group gap="xs"><Loader size="xs" /><Text size="sm">正在读取最新状态…</Text></Group>}
      {snapshot && !missing && <Text size="sm" c="dimmed">{snapshot.participants.length} 位成员 · {snapshot.transport?.messageCount ?? snapshot.transport?.messages.length ?? 0} 条消息 · {snapshot.attachments?.length ?? 0} 个附件</Text>}
      {pending && !missing && <Alert color="blue" title="正在停止并删除">会话内的调用结束并核对后才会永久删除。可稍后刷新查看结果。</Alert>}
      {missing && <Alert color="blue">会话已不存在，列表已同步。</Alert>}
      {failure && <Alert color="red" role="alert">{failure}</Alert>}
      <Group justify="flex-end">
        <Button variant="default" disabled={busy} onClick={onClose}>{pending || missing ? "关闭" : "取消"}</Button>
        {(needsRefresh || pending) && !missing ? <Button variant="light" loading={loading} disabled={submitting} onClick={() => void load()}>刷新状态</Button>
          : !missing && <Button color="red" loading={submitting} disabled={busy || !snapshot} onClick={() => void submit()}>{uncertain ? "核对删除结果" : "永久删除"}</Button>}
      </Group>
    </Stack>
  </Modal>;
}
