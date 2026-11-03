import { Worker } from "node:worker_threads";
import type { StudioReadOptions, StudioRunIndex } from "./packet-browser.js";
import type { listStudioCalls, StudioCallIndex } from "./calls-browser.js";

export interface StudioDiscoveryInputs {
  runs: StudioReadOptions;
  calls: NonNullable<Parameters<typeof listStudioCalls>[0]>;
  rooms: { workspace: string };
}
interface StudioDiscoveryResults { runs: StudioRunIndex; calls: StudioCallIndex; rooms: string[] }
export class StudioDiscoveryError extends Error {}
type Pending = { worker: Worker; result: Promise<unknown>; reject: (error: Error) => void };

/** Directory access can wait indefinitely for an OS permission dialog or a
 * disconnected volume. Keep those synchronous readers off the HTTP thread.
 * A timed-out worker retains its slot until exit, even if terminate is pending. */
export class StudioDiscovery {
  private pending = new Map<string, Pending>();
  private closed = false;
  constructor(private readonly options: { timeoutMs?: number; maxWorkers?: number; workerUrl?: URL } = {}) {}

  read<K extends keyof StudioDiscoveryInputs>(kind: K, input: StudioDiscoveryInputs[K]): Promise<StudioDiscoveryResults[K]> {
    if (this.closed) return Promise.reject(new StudioDiscoveryError("Studio discovery is closed"));
    const key = JSON.stringify([kind, input]);
    const existing = this.pending.get(key);
    if (existing) return existing.result as Promise<StudioDiscoveryResults[K]>;
    if (this.pending.size >= (this.options.maxWorkers ?? 4)) return Promise.reject(new StudioDiscoveryError("目录读取仍在等待，请处理系统权限提示或稍后刷新"));
    let worker: Worker;
    try { worker = new Worker(this.options.workerUrl ?? new URL("./discovery-worker.js", import.meta.url), { workerData: { kind, input } }); }
    catch (error) { return Promise.reject(error); }
    let reject!: (error: Error) => void;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = new Promise<StudioDiscoveryResults[K]>((resolve, fail) => {
      reject = error => { if (settled) return; settled = true; clearTimeout(timer); fail(error); };
      worker.once("message", (message: { ok: boolean; value?: StudioDiscoveryResults[K]; error?: string }) => {
        if (settled) return;
        if (!message.ok) { reject(new StudioDiscoveryError(message.error ?? "目录读取失败")); return; }
        settled = true; clearTimeout(timer); resolve(message.value!);
      });
      worker.once("error", reject);
      worker.once("exit", code => {
        this.pending.delete(key);
        reject(new StudioDiscoveryError(`目录读取进程提前退出 (${code})`));
      });
    });
    this.pending.set(key, { worker, result, reject });
    timer = setTimeout(() => {
      reject(new StudioDiscoveryError("目录读取超时，请检查系统权限提示或工作区可访问性"));
      worker.unref(); void worker.terminate().catch(() => {});
    }, this.options.timeoutMs ?? 10000);
    return result;
  }

  close(): void {
    this.closed = true;
    for (const { worker, reject } of this.pending.values()) {
      reject(new StudioDiscoveryError("Studio discovery is closed"));
      worker.unref(); void worker.terminate().catch(() => {});
    }
  }
}
