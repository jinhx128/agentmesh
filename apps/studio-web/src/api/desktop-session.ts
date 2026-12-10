import type { StudioApiClient } from "./client.js";
export interface DesktopWorkImpact {
  instanceId: string;
  epoch: number;
  activeCalls: number;
  unknownCalls: number;
  workspaces: Array<{ path: string; activeCalls: number; unknownCalls: number }>;
  dataVersion?: number;
  build?: { version: string; entrypoint: string };
}
export async function inspectDesktopWork(client: StudioApiClient): Promise<DesktopWorkImpact> {
  const impact = await client.getJson<DesktopWorkImpact>("/api/desktop/runtime");
  if (typeof impact.instanceId !== "string" || !Number.isSafeInteger(impact.epoch) || impact.epoch < 1
      || !Number.isSafeInteger(impact.activeCalls) || impact.activeCalls < 0
      || !Number.isSafeInteger(impact.unknownCalls) || impact.unknownCalls < 0
      || !Array.isArray(impact.workspaces) || impact.workspaces.some(w => typeof w.path !== "string"
        || !Number.isSafeInteger(w.activeCalls) || w.activeCalls < 0 || !Number.isSafeInteger(w.unknownCalls) || w.unknownCalls < 0)) {
    throw new Error("无法确认后台工作的状态，请重新打开退出窗口。");
  }
  return impact;
}
/** Keeps reading until the local service answers, so a quit dialog opened while the proxy restarts recovers by itself. */
export function watchDesktopWork(client: StudioApiClient, onImpact: (impact: DesktopWorkImpact) => void, onRetry: () => void, intervalMs = 2000): () => void {
  let active = true, timer: ReturnType<typeof setTimeout> | undefined;
  const read = () => {
    void inspectDesktopWork(client).then(impact => { if (active) onImpact(impact); }).catch(() => {
      if (!active) return;
      onRetry();
      timer = setTimeout(read, intervalMs);
    });
  };
  read();
  return () => { active = false; clearTimeout(timer); };
}
export async function stopInspectedDesktopRuntime(
  client: StudioApiClient,
  impact: DesktopWorkImpact | undefined,
): Promise<void> {
  if (!impact) throw new Error("请先查看受影响的后台工作。");
  const result = await client.postJson<{ stopped: boolean; instanceId: string; epoch: number }>("/api/desktop/runtime/stop", {
    instanceId: impact.instanceId, epoch: impact.epoch,
  });
  if (result.stopped !== true || result.instanceId !== impact.instanceId || result.epoch !== impact.epoch) {
    throw new Error("后台服务尚未确认停止，请核对后重试。");
  }
}
