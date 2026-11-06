import { Alert, Button, Group, Modal, Stack, Text } from "@mantine/core";
import { useEffect, useMemo, useState } from "react";
import { createStudioApiClient } from "../../api/client.js";
import { finishDesktopQuit, inspectDesktopWork, type DesktopWorkImpact } from "../../api/desktop-session.js";

export function DesktopQuitDialog() {
  const client = useMemo(() => createStudioApiClient(), []);
  const [opened, setOpened] = useState(false);
  const [impact, setImpact] = useState<DesktopWorkImpact>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    setImpact(undefined); setError(undefined);
    try { setImpact(await inspectDesktopWork(client)); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "无法读取后台状态"); }
  };
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event").then(async ({ listen }) => {
      const release = await listen("agentmesh:quit-requested", () => { setOpened(true); void refresh(); });
      if (disposed) release(); else unlisten = release;
    }).catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, [client]);
  useEffect(() => {
    if (opened) void import("@tauri-apps/api/core").then(({ invoke }) => invoke("desktop_quit_presented")).catch(() => {});
  }, [opened]);
  const cancel = async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("desktop_quit_cancel"); setOpened(false);
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  };
  const quit = async (choice: "background" | "stop") => {
    setBusy(true); setError(undefined);
    try {
      await finishDesktopQuit(choice, client, impact, async () => {
        const { invoke } = await import("@tauri-apps/api/core"); await invoke("desktop_quit_confirm");
      });
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  };
  return <Modal opened={opened} onClose={() => { if (!busy) void cancel(); }} title="退出 AgentMesh" closeOnClickOutside={!busy} closeOnEscape={!busy}>
    <Stack>
      <Text size="sm">可以退出界面并让后台继续，也可以安全停止后台工作后退出。停止服务会影响此电脑上其他窗口和 CLI 发起的工作。</Text>
      {impact ? <>
        <Text size="sm">进行中 {impact.activeCalls} 项，待核对 {impact.unknownCalls} 项。</Text>
        {impact.workspaces.map(workspace => <Text key={workspace.path} size="xs">{workspace.path}：进行中 {workspace.activeCalls}，待核对 {workspace.unknownCalls}</Text>)}
      </> : <Text size="sm">尚未确认后台状态。</Text>}
      {error && <Alert color="red">{error}</Alert>}
      <Group justify="flex-end">
        <Button variant="subtle" disabled={busy} onClick={() => void refresh()}>刷新</Button>
        <Button variant="default" disabled={busy} onClick={() => void cancel()}>取消</Button>
        <Button disabled={busy} onClick={() => void quit("background")}>后台继续并退出</Button>
        <Button color="red" disabled={busy || !impact} loading={busy} onClick={() => void quit("stop")}>停止后退出</Button>
      </Group>
    </Stack>
  </Modal>;
}
