import { Worker } from "node:worker_threads";
import type { StudioReadOptions, StudioRunIndex } from "./packet-browser.js";
import type { listStudioCalls, StudioCallIndex } from "./calls-browser.js";
import type { StudioCatalog, StudioCatalogOptions } from "./catalog.js";
import type { StudioAgentListPayload } from "./agent-lifecycle.js";
import type { StudioAdvancedSettingsPayload } from "./advanced-settings.js";
import type { StudioIntegrationsReport, StudioIntegrationOptions } from "./integrations.js";
import type { InvocationResourcePermits } from "@agentmesh/runtime/src/invocations/resource-permits.js";
import type { RoomMemberRecovery } from "@agentmesh/runtime/src/member-sessions/member-session.js";
import type { ConversationTool, ConversationToolModels } from "@agentmesh/runtime/src/conversations/tools.js";

export interface StudioDiscoveryInputs {
  conversationTools: Record<string, never>;
  conversationToolModels: { toolId: string };
  runs: StudioReadOptions;
  calls: NonNullable<Parameters<typeof listStudioCalls>[0]>;
  rooms: { workspace: string };
  roomsEnabled: { workspace: string; configPath?: string };
  catalog: StudioCatalogOptions;
  agents: StudioCatalogOptions;
  settings: StudioCatalogOptions;
  integrations: { cwd: string; entrypoint: string; integrations?: Omit<StudioIntegrationOptions, "registryFetch"> };
  permitRecovery: Record<string, never>;
  memberRecovery: { workspace: string; roomId: string; memberId: string };
}
interface StudioDiscoveryResults {
  conversationTools: { tools: ConversationTool[] }; conversationToolModels: ConversationToolModels;
  runs: StudioRunIndex; calls: StudioCallIndex; rooms: string[]; roomsEnabled: boolean;
  catalog: StudioCatalog; agents: StudioAgentListPayload; settings: StudioAdvancedSettingsPayload;
  integrations: StudioIntegrationsReport;
  permitRecovery: Awaited<ReturnType<InvocationResourcePermits["inspectRecovery"]>>;
  memberRecovery: ReturnType<RoomMemberRecovery["inspect"]>;
}
export class StudioDiscoveryError extends Error {
  constructor(message: string, readonly code = "io_failed") { super(message); }
}
type Pending = { worker: Worker; exited: Promise<void>; result: Promise<unknown>; reject: (error: Error) => void };

/** Directory access can wait indefinitely for an OS permission dialog or a
 * disconnected volume. Keep those synchronous readers off the HTTP thread.
 * A timed-out worker retains its slot until exit, even if terminate is pending. */
export class StudioDiscovery {
  private pending = new Map<string, Pending>();
  private closed = false;
  constructor(private readonly options: { timeoutMs?: number; kindTimeoutMs?: Partial<Record<keyof StudioDiscoveryInputs, number>>; maxWorkers?: number; workerUrl?: URL } = {}) {}

  read<K extends keyof StudioDiscoveryInputs>(kind: K, input: StudioDiscoveryInputs[K]): Promise<StudioDiscoveryResults[K]> {
    if (this.closed) return Promise.reject(new StudioDiscoveryError("Studio discovery is closed", "io_closed"));
    const key = JSON.stringify([kind, input]);
    const existing = this.pending.get(key);
    if (existing) return existing.result as Promise<StudioDiscoveryResults[K]>;
    if (this.pending.size >= (this.options.maxWorkers ?? 4)) return Promise.reject(new StudioDiscoveryError("目录读取仍在等待：后台扫描繁忙，请稍后刷新", "io_busy"));
    let worker: Worker;
    try { worker = new Worker(this.options.workerUrl ?? new URL("./discovery-worker.js", import.meta.url), { workerData: { kind, input } }); }
    catch (error) { return Promise.reject(error); }
    let reject!: (error: Error) => void;
    let settled = false;
    let reply: { ok: boolean; value?: StudioDiscoveryResults[K]; error?: string; code?: string } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exited = new Promise<void>(resolve => worker.once("exit", () => resolve()));
    const result = new Promise<StudioDiscoveryResults[K]>((resolve, fail) => {
      reject = error => { if (settled) return; settled = true; clearTimeout(timer); fail(error); };
      worker.once("message", (message: { ok: boolean; value?: StudioDiscoveryResults[K]; error?: string; code?: string }) => {
        if (settled) return;
        // Returning now lets a sequential scan occupy another slot while this
        // worker is still exiting. Publish only after its slot is released.
        reply = message;
      });
      worker.once("error", reject);
      worker.once("exit", code => {
        this.pending.delete(key);
        if (settled) return;
        if (code !== 0 || !reply) { reject(new StudioDiscoveryError(`目录读取进程提前退出 (${code})`)); return; }
        if (!reply.ok) { reject(new StudioDiscoveryError(reply.error ?? "目录读取失败", reply.code)); return; }
        settled = true; clearTimeout(timer); resolve(reply.value!);
      });
    });
    this.pending.set(key, { worker, result, reject, exited });
    timer = setTimeout(() => {
      reject(new StudioDiscoveryError("目录读取超时，请检查系统权限提示或工作区可访问性", "io_timeout"));
      worker.unref(); void worker.terminate().catch(() => {});
    // Integrations can probe six CLIs (5s each) and their login-shell paths
    // (3s each). Bound the whole read while allowing those existing budgets.
    }, this.options.kindTimeoutMs?.[kind] ?? this.options.timeoutMs ?? (kind === "integrations" ? 60000 : 10000));
    return result;
  }

  async close(): Promise<void> {
    this.closed = true;
    const pending = [...this.pending.values()];
    for (const { worker, reject } of pending) {
      reject(new StudioDiscoveryError("Studio discovery is closed", "io_closed"));
      worker.unref(); void worker.terminate().catch(() => {});
    }
    await Promise.all(pending.map(scan => scan.exited));
  }
}
