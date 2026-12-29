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
  // A reloaded page lost the stop it had sent; its outcome is unknown, so the user may exit or cancel.
  const [outcomeUnknown, setOutcomeUnknown] = useState(false);
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void Promise.all([import("@tauri-apps/api/event"), import("@tauri-apps/api/core")]).then(async ([{ listen }, { invoke }]) => {
      const open = (unknown = false) => {
        if (disposed) return;
        setImpact(undefined);
        setError(undefined);
        setInspectRetrying(false);
        setOutcomeUnknown(unknown);
        setRuntimeStopped(false);
        setOpened(true);
      };
      const release = await listen("agentmesh:stop-requested", () => open());
      if (disposed) { release(); return; }
      unlisten = release;
      // A reloaded page reopens a stop dialog it lost. A stop it had already sent has an
      // unknown outcome, so that claim is given up and the user checks again.
      const stop = await invoke<{ pending: boolean; stopping: boolean; claim: number }>("desktop_stop_state").catch(() => undefined);
      if (!stop?.pending) return;
      if (stop.stopping) await invoke("desktop_stop_release", { claim: stop.claim }).catch(() => {});
      open(stop.stopping);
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
        const { invoke } = await import("@tauri-apps/api/core");
        // A plain quit may already be detaching; then the runtime keeps running.
        let claim: number;
        try { claim = await invoke<number>("desktop_stop_authorize"); }
        catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); return; }
        try { await stopInspectedDesktopRuntime(client, impact); }
        catch {
          // Give this claim back so Cmd+Q and system quits are not held by a failed stop.
          await invoke("desktop_stop_release", { claim }).catch(() => {});
          setImpact(undefined);
          setError("未能确认后台服务停止。请取消后重新打开退出窗口，核对后台状态。");
          return;
        }
        setRuntimeStopped(true);
        setOutcomeUnknown(false);
      }
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("desktop_quit_confirm");
    } catch {
      setError("后台服务已停止，尚未确认桌面代理退出。请重试。");
    } finally { setBusy(false); }
  };
  const exitAnyway = async () => {
    setBusy(true); setError(undefined);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("desktop_quit_confirm");
    } catch { setError("尚未确认桌面代理退出。请重试。"); }
    finally { setBusy(false); }
  };
  const canCancel = !busy && !runtimeStopped;
  return <Modal opened={opened} onClose={() => { if (canCancel) void cancel(); }} title="停止后台服务并退出" size="var(--studio-dialog-confirm)" closeOnClickOutside={canCancel} closeOnEscape={canCancel} withCloseButton={canCancel}>
    <Stack>
      <Text size="sm">将停止本机 AgentMesh 后台服务并退出应用，CLI 的 call / run 和正在执行的会话会被取消。</Text>
      {runtimeStopped ? !error && <Text size="sm">正在等待桌面代理退出…</Text> : impact ? <>
        <Text size="sm">进行中 {impact.activeCalls} 项，待核对 {impact.unknownCalls} 项。</Text>
        {impact.workspaces.map(workspace => <Text key={workspace.path} size="xs">{workspace.path}：进行中 {workspace.activeCalls}，待核对 {workspace.unknownCalls}</Text>)}
      </> : !error && <Text size="sm">{inspectRetrying ? "暂时无法读取后台状态，本地服务恢复后会自动继续…" : "正在读取后台状态…"}</Text>}
      {outcomeUnknown && !runtimeStopped && <Alert color="yellow">页面重新加载，上一次停止的结果未知。可以直接退出应用，或核对后台状态后重新停止。</Alert>}
      {error && <Alert color="red">{error}</Alert>}
      <Group justify="flex-end">
        <Button variant="default" disabled={!canCancel} onClick={() => void cancel()}>取消</Button>
        {outcomeUnknown && !runtimeStopped && <Button variant="default" disabled={busy} onClick={() => void exitAnyway()}>直接退出</Button>}
        <Button color="red" disabled={busy || (!runtimeStopped && !impact)} loading={busy} onClick={() => void quit()}>{runtimeStopped && error ? "重试退出" : "停止并退出"}</Button>
      </Group>
    </Stack>
  </Modal>;
}
