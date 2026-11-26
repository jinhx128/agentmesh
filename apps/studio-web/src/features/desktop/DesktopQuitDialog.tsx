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
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event").then(async ({ listen }) => {
      const release = await listen("agentmesh:quit-requested", () => {
        if (disposed) return;
        setImpact(undefined);
        setError(undefined);
        setOpened(true);
      });
      if (disposed) release(); else unlisten = release;
    }).catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, []);
  useEffect(() => {
    if (!opened) return;
    let active = true;
    void import("@tauri-apps/api/core").then(({ invoke }) => invoke("desktop_quit_presented")).catch(() => {});
    void inspectDesktopWork(client).then(value => { if (active) setImpact(value); }).catch(() => {
      if (active) setError("无法读取后台状态。请取消后重新打开退出窗口。");
    });
    return () => { active = false; };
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
      await finishDesktopQuit(client, impact, async () => {
        const { invoke } = await import("@tauri-apps/api/core"); await invoke("desktop_quit_confirm");
      });
    } catch {
      setImpact(undefined);
      setError("未能确认退出。请取消后重新打开退出窗口，核对后台状态。");
    } finally { setBusy(false); }
  };
  return <Modal opened={opened} onClose={() => { if (!busy) void cancel(); }} title="退出 AgentMesh" size="var(--studio-dialog-confirm)" closeOnClickOutside={!busy} closeOnEscape={!busy} withCloseButton={!busy}>
    <Stack>
      <Text size="sm">退出将停止本机 AgentMesh 服务，包括其他窗口和 CLI 正在执行的工作。</Text>
      {impact ? <>
        <Text size="sm">进行中 {impact.activeCalls} 项，待核对 {impact.unknownCalls} 项。</Text>
        {impact.workspaces.map(workspace => <Text key={workspace.path} size="xs">{workspace.path}：进行中 {workspace.activeCalls}，待核对 {workspace.unknownCalls}</Text>)}
      </> : !error && <Text size="sm">正在读取后台状态…</Text>}
      {error && <Alert color="red">{error}</Alert>}
      <Group justify="flex-end">
        <Button variant="default" disabled={busy} onClick={() => void cancel()}>取消</Button>
        <Button color="red" disabled={busy || !impact} loading={busy} onClick={() => void quit()}>停止并退出</Button>
      </Group>
    </Stack>
  </Modal>;
}
