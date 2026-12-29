import { Alert, Button, Group, Paper, Stack, Text, Title } from "@mantine/core";
import { useEffect, useState } from "react";
import type { StudioApiClient } from "../../api/client.js";
import { inspectDesktopWork, type DesktopWorkImpact } from "../../api/desktop-session.js";

const REFRESH_MS = 5000;

/** Desktop-only entry for stopping the shared runtime; a plain quit only detaches this window. */
export function BackgroundServicePanel({ client }: { client: StudioApiClient }) {
  const desktop = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  const [impact, setImpact] = useState<DesktopWorkImpact>();
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!desktop) return;
    // Keeps the counts current while the card is open; CLI work starts and ends on its own.
    let active = true, timer: ReturnType<typeof setTimeout> | undefined;
    // While a stop is open the dialog reads the impact itself; the card stays quiet.
    const stopOpen = async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      return (await invoke<{ pending: boolean }>("desktop_stop_state").catch(() => ({ pending: false }))).pending;
    };
    const read = () => {
      void stopOpen()
        .then(open => open ? undefined : inspectDesktopWork(client)
          .then(value => { if (active) { setImpact(value); setRetrying(false); } }))
        .catch(() => { if (active) setRetrying(true); })
        .finally(() => { if (active) timer = setTimeout(read, REFRESH_MS); });
    };
    read();
    return () => { active = false; clearTimeout(timer); };
  }, [client, desktop]);
  if (!desktop) return null;
  const requestStop = async () => {
    setError(undefined);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("desktop_stop_request");
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  };
  return <Paper withBorder p="md">
    <Stack gap="xs">
      <Group justify="space-between">
        <Title order={4}>后台服务</Title>
        <Button color="red" variant="light" onClick={() => void requestStop()}>停止后台服务并退出…</Button>
      </Group>
      <Text size="sm">退出应用后，没有进行中的工作和待核对结果时，后台服务会在约 3 秒空闲确认后自动停止；有 CLI 的 call / run 等工作时继续执行，完成后无工作且空闲 5 分钟自动退出。</Text>
      <Text size="sm" c="dimmed">{impact ? `当前进行中 ${impact.activeCalls} 项，待核对 ${impact.unknownCalls} 项。` : retrying ? "暂时无法读取后台状态，本地服务恢复后会自动继续…" : "正在读取后台状态…"}</Text>
      {impact?.build && <Text size="xs" c="dimmed" data-testid="background-service-build" title={impact.build.entrypoint}>
        {`服务版本 ${impact.build.version} · 数据版本 ${impact.dataVersion ?? "未知"} · 来源 ${impact.build.entrypoint.split("/").slice(-2).join("/")}`}
      </Text>}
      {error && <Alert color="red">{error}</Alert>}
    </Stack>
  </Paper>;
}
