import { roomBrowserStorage } from "./storage.js";
import { Alert, Badge, Button, Group, Stack, Text } from "@mantine/core";
import { useEffect, useState } from "react";
import type { RoomCapabilityStatus } from "../../api/rooms.js";
import type { RoomWorkspaceController } from "./hooks.js";

export function CapabilityPanel({ controller, memberId, storageKey, supported }: { controller: RoomWorkspaceController; memberId: string; storageKey: string; supported: boolean }) {
  const [status, setStatus] = useState<RoomCapabilityStatus | null>(null), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false), [version, setVersion] = useState(0);
  const key = `agentmesh:room:probe:${storageKey}`;
  useEffect(() => {
    let active = true, timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const next = await controller.api.capability(memberId); if (!active) return; setStatus(next);
        if (["running", "stop_unconfirmed"].includes(next.operation?.status ?? "")) timer = setTimeout(() => void load(), 2000);
      } catch (failure) { if (active) setError(failure instanceof Error ? failure.message : "读取验证结果失败"); }
    };
    void load(); return () => { active = false; clearTimeout(timer); };
  }, [controller.api, memberId, version]);
  const start = async () => {
    setBusy(true); setError(null);
    try {
      // Keep the key until the admission is acknowledged. Reloading the dialog
      // after a lost HTTP response will join the same operation.
      const id = roomBrowserStorage.getItem(key) ?? crypto.randomUUID(); roomBrowserStorage.setItem(key, id);
      const operation = await controller.api.probe(memberId, id); roomBrowserStorage.removeItem(key);
      setStatus({ operation, report: { eligible: false, reason: "正在验证" }, actualModel: null, probedAt: null }); setVersion(v => v + 1);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "结果未确认，请重试"); }
    finally { setBusy(false); }
  };
  const running = status?.operation?.status === "running", unconfirmed = status?.operation?.status === "stop_unconfirmed";
  return <Stack gap="xs"><Text size="sm" fw={600}>自主协作能力</Text>
    <Badge color={status?.report.eligible ? "teal" : "orange"}>{status?.report.eligible ? "当前配置已验证" : running ? "验证进行中" : "尚无有效验证"}</Badge>
    <Text size="xs">{status?.report.reason ?? "正在读取能力证据…"}</Text>
    {status?.probedAt && <Text size="xs" c="dimmed">实际模型 {status.actualModel ?? "未知"} · 验证于 {new Date(status.probedAt).toLocaleString()}（24 小时内有效）</Text>}
    {running && <Text size="xs">{status.operation?.phase === "cancellation" ? "正在验证活动调用能否停止" : "正在验证三个独立成员"}</Text>}
    {unconfirmed && <Alert color="orange">旧验证的进程组退出尚未确认，暂不能再次启动。系统会继续检查已记录的进程；无法识别的进程需要人工核对。</Alert>}
    {status?.operation?.error && <Text size="xs" c="orange">上次验证：{status.operation.error}</Text>}
    {!supported && <Alert color="gray">此适配器尚无已验证的协作模式。请在设置中注册支持的 Claude Code Agent。</Alert>}
    <Text size="xs" c="dimmed">验证最多调用 5 次模型，只使用合成内容，检查会话续接、独立成员、禁用工具和取消能力。同一工作区内使用该 Agent 的成员共享验证结果。</Text>
    {error && <Alert color="red">{error}</Alert>}
    <Group><Button size="xs" variant="light" loading={busy} disabled={!supported || running || unconfirmed} onClick={() => void start()}>验证协作能力</Button>{running && <Button size="xs" variant="subtle" color="orange" disabled={busy} onClick={() => void controller.api.cancelProbe(memberId, status.operation!.id).then(() => setVersion(v => v + 1)).catch(failure => setError(String(failure)))}>取消验证</Button>}</Group>
  </Stack>;
}
