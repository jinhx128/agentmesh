import { fileURLToPath } from "node:url";
import { existsSync, realpathSync } from "node:fs";
import {
  ensureRuntimeService,
  registerRuntimeServiceClient,
  requestRuntimeService,
  runtimeServiceHeaders,
  stopRuntimeServiceInstance,
  type RuntimeServiceEndpoint,
  type RuntimeServiceImpact,
  type RuntimeServiceLocation,
  type RuntimeServiceScope,
} from "@agentmesh/runtime/src/service/index.js";

export type DesktopRuntimeImpact = RuntimeServiceImpact;
export interface DesktopRuntimeIdentity { instanceId: string; epoch: number }
export interface DesktopRuntimeStopResult extends DesktopRuntimeIdentity { stopped: true }

/** Built sibling of this module; source runs (tsx) have none, so fall back to the dist-node build. */
function built(relative: string, distNodePath: string): string {
  const beside = fileURLToPath(new URL(relative, import.meta.url));
  return realpathSync(existsSync(beside) ? beside : fileURLToPath(new URL(distNodePath, import.meta.url)));
}

export function ensureAppRuntime(options: RuntimeServiceLocation & { scope?: RuntimeServiceScope } = {}) {
  return ensureRuntimeService({
    ...options,
    entrypoint: built("./runtime-entry.js", "../../../dist-node/packages/app-server/src/runtime-entry.js"),
    workerEntrypoint: built("../../cli/src/cli.js", "../../../dist-node/packages/cli/src/cli.js"),
  });
}

/** Native client attachment; credentials never cross into the webview. */
export async function attachDesktopRuntime(options: { directory?: string }) {
  const directory = options.directory ?? process.env.AGENTMESH_RUNTIME_DIRECTORY;
  let endpoint = await ensureAppRuntime({ directory });
  let lease: Awaited<ReturnType<typeof registerRuntimeServiceClient>> | undefined;
  let visible = true, detached = false;
  let inspected: RuntimeServiceEndpoint | undefined;
  let draining = false;
  // Set from the first stop request on: a late impact read must not reconnect, because
  // reconnecting can launch a fresh runtime while the inspected one is stopping.
  let stopping = false;
  let pending = Promise.resolve();
  let reconnecting: Promise<void> | undefined;
  const sequence = (operation: () => Promise<void>): Promise<void> => {
    const next = pending.then(operation);
    pending = next.catch(() => {});
    return next;
  };
  const releaseLease = async () => {
    const previous = lease; lease = undefined;
    await previous?.close().catch(() => {});
  };
  const refresh = async () => {
    const next = await ensureAppRuntime({ directory });
    if (next.instanceId !== endpoint.instanceId || next.epoch !== endpoint.epoch) {
      await releaseLease(); inspected = undefined; draining = false;
    }
    endpoint = next;
    if (visible && !detached && !lease) lease = await registerRuntimeServiceClient(endpoint);
  };
  await refresh();
  const heartbeat = setInterval(() => {
    if (!visible || detached) return;
    void sequence(async () => {
      if (!visible || detached) return;
      try { await lease?.heartbeat(); }
      catch { lease = undefined; }
      // Retry only attachment/registration. Execution requests are never replayed.
      if (!lease) await refresh();
    }).catch(() => {});
  }, 20_000);
  heartbeat.unref();
  return {
    identity: () => ({ instanceId: endpoint.instanceId, epoch: endpoint.epoch }),
    connection: () => ({ url: endpoint.url, headers: runtimeServiceHeaders(endpoint), ...endpointIdentity(endpoint) }),
    reconnect(): Promise<void> {
      if (!reconnecting) {
        reconnecting = sequence(async () => {
          if (!visible || detached) throw new Error("Desktop runtime client is detached.");
          await refresh();
        }).finally(() => { reconnecting = undefined; });
      }
      return reconnecting;
    },
    async setVisible(next: boolean): Promise<void> {
      visible = next;
      await sequence(async () => {
        if (detached) return;
        if (!visible) await releaseLease(); else await refresh();
      });
    },
    async inspectImpact(): Promise<DesktopRuntimeImpact> {
      if (detached) throw new Error("Desktop runtime client is detached.");
      let impact: RuntimeServiceImpact;
      try { impact = await requestRuntimeService<RuntimeServiceImpact>(endpoint, { path: "/api/v1/service/impact" }); }
      catch (error) {
        if (stopping || detached) throw error;
        await sequence(refresh);
        impact = await requestRuntimeService<RuntimeServiceImpact>(endpoint, { path: "/api/v1/service/impact" });
      }
      if (impact.instanceId !== endpoint.instanceId || impact.epoch !== endpoint.epoch) throw new Error("Runtime impact identity mismatch.");
      // A failed drain retains the existing owner and remains inspectable even
      // though it correctly refuses new client registrations/capabilities.
      draining = impact.stopping;
      if (draining) return impact;
      if (stopping || detached) throw new Error("Desktop runtime is stopping.");
      const control = await ensureAppRuntime({ directory, scope: "control" });
      if (impact.instanceId !== control.instanceId || impact.epoch !== control.epoch) throw new Error("Runtime instance changed during impact inspection.");
      inspected = control;
      return impact;
    },
    async stopRuntime(expected: DesktopRuntimeIdentity): Promise<DesktopRuntimeStopResult> {
      if (draining && !inspected && expected.instanceId === endpoint.instanceId && expected.epoch === endpoint.epoch) {
        throw new Error("Runtime drain remains unconfirmed; its owner was retained.");
      }
      if (!inspected || expected.instanceId !== inspected.instanceId || expected.epoch !== inspected.epoch
          || expected.instanceId !== endpoint.instanceId || expected.epoch !== endpoint.epoch) {
        throw new Error("Runtime stop requires the same inspected instance identity; inspect again.");
      }
      const control = inspected;
      const wasVisible = visible;
      visible = false; stopping = true;
      await sequence(releaseLease);
      try { await stopRuntimeServiceInstance(control, { directory }); }
      catch (error) { visible = wasVisible; stopping = false; throw error; }
      clearInterval(heartbeat);
      detached = true; inspected = undefined;
      return { ...expected, stopped: true };
    },
    async detach(): Promise<void> {
      detached = true; visible = false;
      clearInterval(heartbeat);
      await sequence(releaseLease);
    },
  };
}
function endpointIdentity(endpoint: RuntimeServiceEndpoint): DesktopRuntimeIdentity {
  return { instanceId: endpoint.instanceId, epoch: endpoint.epoch };
}
