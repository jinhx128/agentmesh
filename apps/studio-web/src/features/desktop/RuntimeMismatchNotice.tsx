import { Alert, Button, Modal, Stack, Text } from "@mantine/core";
import { useEffect, useState } from "react";

interface RuntimeMismatchStatus {
  state: "mismatch";
  reason?: string;
  owner?: { dataVersion?: number | null; build?: { version?: string; entrypoint?: string } };
}

/**
 * Shown when the resident background service was started by another build. The proxy serves this
 * page alone in that case; stopping the old service here lets the desktop shell start a fresh one.
 */
export function RuntimeMismatchNotice() {
  const [status, setStatus] = useState<RuntimeMismatchStatus>();
  const [busy, setBusy] = useState(false), [stopped, setStopped] = useState(false), [error, setError] = useState<string>();
  useEffect(() => {
    let active = true, timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const response = await fetch("/api/desktop/runtime-status", { headers: { accept: "application/json" } });
        const value = response.ok ? await response.json() as RuntimeMismatchStatus : undefined;
        // A plain web host has no such route, and a healthy proxy answers something else.
        if (active) setStatus(value?.state === "mismatch" ? value : undefined);
      } catch { /* keep the last state while the proxy restarts */ }
      finally { if (active) timer = setTimeout(read, 3000); }
    };
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, []);
  if (!status) return null;
  const stop = async () => {
    setBusy(true); setError(undefined);
    try {
      const response = await fetch("/api/desktop/runtime/stop-mismatch", { method: "POST" });
      const payload = await response.json().catch(() => undefined) as { stopped?: boolean } | undefined;
      if (!response.ok || payload?.stopped !== true) throw new Error("未能停止旧后台服务，请重试。");
      setStopped(true);
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  };
  const version = status.owner?.build?.version, entrypoint = status.owner?.build?.entrypoint;
  return <Modal opened onClose={() => {}} withCloseButton={false} closeOnClickOutside={false} title="后台服务版本不匹配" size="md">
    <Stack gap="sm">
      <Text size="sm">正在运行的后台服务由另一个版本的 AgentMesh 启动，当前应用无法与它安全通信。停止旧服务后，应用会自动启动新服务。</Text>
      <Text size="sm">停止会取消 CLI 的 call / run 和正在执行的会话。</Text>
      <Text size="sm" c="dimmed">{`旧服务：数据版本 ${status.owner?.dataVersion ?? "未知"}${version ? ` · 版本 ${version}` : ""}`}</Text>
      {entrypoint && <Text size="xs" c="dimmed" style={{ wordBreak: "break-all" }}>{`来源：${entrypoint}`}</Text>}
      {stopped && <Alert color="green">已停止旧后台服务，正在重新连接…</Alert>}
      {error && <Alert color="red">{error}</Alert>}
      <Button color="red" loading={busy} disabled={stopped} onClick={() => void stop()}>停止旧后台服务并重试</Button>
    </Stack>
  </Modal>;
}
