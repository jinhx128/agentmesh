import { randomUUID } from "node:crypto";
import { runRestrictedCapabilityProbe, type RestrictedProbeOptions } from "./restricted-probe.js";
export interface RestrictedProbeOperation { id: string; status: "running" | "succeeded" | "failed" | "cancelled"; eligible: boolean | null; error: string | null }
/** UI owns bounded async diagnostics; closing the host drains every owned child. */
export class RestrictedProbeManager {
  #jobs = new Map<string, { scope: string; key: string; settingsPath: string; operation: RestrictedProbeOperation; controller: AbortController; done: Promise<void> }>();
  #closed = false;
  constructor(private readonly run: typeof runRestrictedCapabilityProbe = runRestrictedCapabilityProbe) {}
  start(input: RestrictedProbeOptions & { idempotencyKey: string }) {
    if (this.#closed) throw new Error("restricted probe host closed");
    const scope = `${input.workspace}:${input.agentId}`;
    const prior = [...this.#jobs.values()].find(j => j.scope === scope && j.key === input.idempotencyKey);
    if (prior) { if (prior.settingsPath !== input.settingsPath) throw new Error("probe idempotency key belongs to another configuration"); return { ...prior.operation }; }
    if ([...this.#jobs.values()].some(j => j.scope === scope && j.operation.status === "running")) throw new Error("此成员已有受限能力验证正在运行");
    if (this.#jobs.size >= 128) { for (const [id, job] of this.#jobs) if (job.operation.status !== "running") this.#jobs.delete(id); }
    if (this.#jobs.size >= 128) throw new Error("restricted probe host is busy");
    const operation: RestrictedProbeOperation = { id: randomUUID(), status: "running", eligible: null, error: null }, controller = new AbortController();
    const done = Promise.resolve().then(async () => {
      try { const result = await this.run({ ...input, signal: controller.signal }); operation.eligible = result.report.eligible; operation.status = result.report.eligible ? "succeeded" : "failed"; operation.error = result.report.eligible ? null : "受限文件能力验证未通过，请核对提供方配置和诊断证据"; }
      catch { operation.status = controller.signal.aborted ? "cancelled" : "failed"; operation.eligible = false; operation.error = controller.signal.aborted ? "验证已取消" : "能力验证失败；原生执行未开放"; }
    });
    this.#jobs.set(operation.id, { scope, key: input.idempotencyKey, settingsPath: input.settingsPath, operation, controller, done });
    return { ...operation };
  }
  get(workspace: string, id: string) {
    const job = this.#jobs.get(id); if (!job || !job.scope.startsWith(`${workspace}:`)) throw new Error("受限能力验证不存在或服务已重启");
    return { ...job.operation };
  }
  async cancel(workspace: string, id: string) { this.get(workspace, id); const job = this.#jobs.get(id)!; job.controller.abort(); await job.done; return { ...job.operation }; }
  async close() { this.#closed = true; for (const job of this.#jobs.values()) job.controller.abort(); await Promise.allSettled([...this.#jobs.values()].map(j => j.done)); }
}
