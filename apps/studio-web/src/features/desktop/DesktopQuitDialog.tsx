import { Alert, Button, Group, Modal, Stack, Text } from "@mantine/core";
import { useEffect, useMemo, useState } from "react";
import { createStudioApiClient } from "../../api/client.js";
import { stopInspectedDesktopRuntime, watchDesktopWork, type DesktopWorkImpact } from "../../api/desktop-session.js";

export function DesktopQuitDialog() {
  const client = useMemo(() => createStudioApiClient(), []);
  const [opened, setOpened] = useState(false);
  const [impact, setImpact] = useState<DesktopWorkImpact>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [runtimeStopped, setRuntimeStopped] = useState(false);
  const [inspectRetrying, setInspectRetrying] = useState(false);
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event").then(async ({ listen }) => {
      const release = await listen("agentmesh:quit-requested", () => {
        if (disposed) return;
        setImpact(undefined);
        setError(undefined);
        setInspectRetrying(false);
        setOpened(true);
      });
      if (disposed) release(); else unlisten = release;
    }).catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, []);
  useEffect(() => {
    if (!opened) return;
    void import("@tauri-apps/api/core").then(({ invoke }) => invoke("desktop_quit_presented")).catch(() => {});
    return watchDesktopWork(client, value => { setImpact(value); setInspectRetrying(false); }, () => setInspectRetrying(true));
  }, [opened, client]);
  const cancel = async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("desktop_quit_cancel"); setOpened(false);
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  };
  const quit = async () => {
    setBusy(true); setError(undefined);
    try {
      if (!runtimeStopped) {
        try { await stopInspectedDesktopRuntime(client, impact); }
        catch {
          setImpact(undefined);
          setError("未能确认后台服务停止。请取消后重新打开退出窗口，核对后台状态。");
          return;
        }
        setRuntimeStopped(true);
      }
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("desktop_quit_confirm");
    } catch {
      setError("后台服务已停止，尚未确认桌面代理退出。请重试。");
    } finally { setBusy(false); }
  };
  const canCancel = !busy && !runtimeStopped;
  return <Modal opened={opened} onClose={() => { if (canCancel) void cancel(); }} title="退出 AgentMesh" size="var(--studio-dialog-confirm)" closeOnClickOutside={canCancel} closeOnEscape={canCancel} withCloseButton={canCancel}>
    <Stack>
      <Text size="sm">退出将停止本机 AgentMesh 服务，包括其他窗口和 CLI 正在执行的工作。</Text>
      {runtimeStopped ? !error && <Text size="sm">正在等待桌面代理退出…</Text> : impact ? <>
        <Text size="sm">进行中 {impact.activeCalls} 项，待核对 {impact.unknownCalls} 项。</Text>
        {impact.workspaces.map(workspace => <Text key={workspace.path} size="xs">{workspace.path}：进行中 {workspace.activeCalls}，待核对 {workspace.unknownCalls}</Text>)}
      </> : !error && <Text size="sm">{inspectRetrying ? "暂时无法读取后台状态，本地服务恢复后会自动继续…" : "正在读取后台状态…"}</Text>}
      {error && <Alert color="red">{error}</Alert>}
      <Group justify="flex-end">
        <Button variant="default" disabled={!canCancel} onClick={() => void cancel()}>取消</Button>
        <Button color="red" disabled={busy || (!runtimeStopped && !impact)} loading={busy} onClick={() => void quit()}>{runtimeStopped && error ? "重试退出" : "停止并退出"}</Button>
      </Group>
    </Stack>
  </Modal>;
}
