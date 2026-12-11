import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { readdirSync } from "node:fs";
import { z } from "zod";
import { prepareRegisteredRoomInvocation } from "../adapters.js";
import { assessRoomCapabilities } from "../adapters/room-capabilities.js";
import { readStorageFile, replaceStorageFile, storageDirectory, processOwner, processOwnerIsLive, withStorageTransaction, writeStorageFile } from "../fs/transactions.js";
import { runRoomCapabilityProbe } from "./room-probe.js";
import { findRoomCapabilityEvidence } from "./room.js";
import { invocationProcessGroupGone } from "./process.js";
import { hostname } from "node:os";

const Owner = z.object({ pid: z.number().int().positive(), host: z.string(), start: z.string().nullable() });
const Operation = z.strictObject({
  id: z.string(), agentId: z.string(), status: z.enum(["running", "succeeded", "failed", "cancelled", "interrupted", "stop_unconfirmed"]), phase: z.enum(["preparing", "members", "cancellation", "finished"]),
  startedAt: z.iso.datetime(), endedAt: z.iso.datetime().nullable(), probeId: z.string().nullable(), error: z.string().nullable(),
  owner: Owner,
  lifecycleTracked: z.boolean().default(false),
  invocations: z.array(z.object({ memberId: z.string(), cwd: z.string(), owner: Owner.nullable(), processGroupGone: z.boolean() })).default([]),
});
type ProbeOperation = z.infer<typeof Operation>;
type ProbeRequest = { workspace: string; agentId: string; idempotencyKey: string; configPath?: string };
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** A short file transaction admits one operation per registered agent/workspace.
 * The expensive calls run outside the lock and remain owned by this manager. */
export class RoomCapabilityProbeManager {
  private jobs = new Map<string, { controller: AbortController; completion: Promise<void>; flush?: () => void }>();
  private admissions = new Set<Promise<ProbeOperation>>();
  private closed = false;
  constructor(private readonly dependencies: { run: typeof runRoomCapabilityProbe; replace?: typeof replaceStorageFile } = { run: runRoomCapabilityProbe }, private readonly options: { persistentMemberSessions?: boolean } = {}) {}
  private directory(workspace: string, agentId: string) { return storageDirectory(workspace, [".agentmesh", "room-capability-operations", digest(agentId)], true); }
  private read(directory: string): ProbeOperation[] {
    return readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => {
      const operation = Operation.parse(JSON.parse(readStorageFile(path.join(directory, name)).toString("utf8")));
      if (operation.status === "stop_unconfirmed" || operation.status === "running" && !processOwnerIsLive(operation.owner)) {
        const gone = operation.lifecycleTracked && (operation.invocations.length > 0 || operation.phase === "preparing") && operation.invocations.every(call => call.processGroupGone || call.owner?.host === hostname() && invocationProcessGroupGone(call.owner.pid));
        return { ...operation, status: gone ? "interrupted" as const : "stop_unconfirmed" as const, error: gone ? "旧验证已停止，需要重新验证" : "验证子进程退出尚未确认，保留占用；请核对退出状态后再试" };
      }
      return operation;
    }).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }
  latest(workspace: string, agentId: string) {
    const directory = this.directory(workspace, agentId);
    for (const [key, job] of this.jobs) if (key.startsWith(directory + ":")) try { job.flush?.(); } catch { /* Keep ownership until the final write succeeds. */ }
    return this.read(directory)[0] ?? null;
  }
  async inspect(workspace: string, agentId: string, configPath?: string) {
    const operation = this.latest(workspace, agentId);
    if (operation?.status === "running" || operation?.status === "stop_unconfirmed") return { operation, report: { eligible: false, reason: operation.error ?? "能力验证正在进行" }, probedAt: null, actualModel: null };
    try {
      const { identity } = await prepareRegisteredRoomInvocation({ workspace, executionCwd: workspace, agentId, prompt: "validate profile", configPath, persistentMemberSession: this.options.persistentMemberSessions });
      const evidence = findRoomCapabilityEvidence(workspace, identity);
      return { operation, report: assessRoomCapabilities(identity, evidence), probedAt: evidence.probedAt, actualModel: evidence.observations.models[0] ?? null };
    } catch (error) {
      return { operation, report: { eligible: false, reason: error instanceof Error ? error.message : "能力尚未验证" }, probedAt: null, actualModel: null };
    }
  }
  start(input: ProbeRequest): Promise<ProbeOperation> {
    const admission = this.admit(input); this.admissions.add(admission);
    void admission.finally(() => this.admissions.delete(admission)).catch(() => {});
    return admission;
  }
  private async admit(input: ProbeRequest): Promise<ProbeOperation> {
    if (this.closed) throw new Error("验证服务正在关闭");
    const directory = this.directory(input.workspace, input.agentId), id = digest(input.idempotencyKey), file = path.join(directory, id + ".json");
    const admitted = await withStorageTransaction(directory, () => {
      const operations = this.read(directory), repeated = operations.find(o => o.id === id);
      if (repeated) return { operation: repeated, created: false };
      if (operations.some(o => o.status === "running")) throw new Error("此 Agent 已有能力验证正在进行");
      if (operations.some(o => o.status === "stop_unconfirmed")) throw new Error("旧验证子进程退出尚未确认，请先核对退出状态");
      if (this.closed) throw new Error("验证服务正在关闭");
      const operation: ProbeOperation = { id, agentId: input.agentId, status: "running", phase: "preparing", startedAt: new Date().toISOString(), endedAt: null, probeId: null, error: null, owner: processOwner(), lifecycleTracked: true, invocations: [] };
      writeStorageFile(file, JSON.stringify(operation)); return { operation, created: true };
    });
    if (!admitted.created) return admitted.operation;
    const operation = admitted.operation, controller = new AbortController(), key = directory + ":" + id;
    if (this.closed) controller.abort();
    const persist = () => {
      const temporary = path.join(directory, ".update-" + randomUUID());
      writeStorageFile(temporary, JSON.stringify(operation)); (this.dependencies.replace ?? replaceStorageFile)(temporary, file);
    };
    const completion = Promise.resolve().then(async () => {
      try {
        if (controller.signal.aborted) { operation.status = "cancelled"; return; }
        const result = await this.dependencies.run({ ...input, persistentMemberSessions: this.options.persistentMemberSessions, signal: controller.signal, onProgress: phase => { operation.phase = phase; persist(); }, onInvocation: call => {
          const index = operation.invocations.findIndex(prior => prior.memberId === call.memberId);
          if (index < 0) operation.invocations.push(call); else operation.invocations[index] = call;
          persist();
        } });
        operation.probeId = result.evidence.probeId;
        operation.status = !result.evidence.observations.processGroupGone ? "stop_unconfirmed" : controller.signal.aborted ? "cancelled" : result.report.eligible ? "succeeded" : "failed";
        if (operation.status === "stop_unconfirmed" && operation.invocations.length === 0) operation.lifecycleTracked = false;
        operation.error = result.report.eligible ? null : result.report.reason;
      } catch (error) { operation.status = operation.invocations.some(call => !call.processGroupGone) ? "stop_unconfirmed" : controller.signal.aborted ? "cancelled" : "failed"; operation.error = error instanceof Error ? error.message : "能力验证失败"; }
      finally {
        operation.phase = "finished"; operation.endedAt = new Date().toISOString();
        const job = this.jobs.get(key)!;
        job.flush = () => { persist(); this.jobs.delete(key); };
        try { job.flush(); } catch { /* inspect/cancel/close retry the immutable final record. */ }
      }
    });
    this.jobs.set(key, { controller, completion });
    // Preserve admission even if persisting the outcome fails. The promise is
    // joined on close, while a later reader will conservatively report unknown.
    void completion.catch(() => {});
    return { ...operation };
  }
  async cancel(workspace: string, agentId: string, id: string): Promise<void> {
    const job = this.jobs.get(this.directory(workspace, agentId) + ":" + id);
    if (!job) throw new Error("只能取消由当前 Studio 启动的活动验证");
    job.controller.abort(); await job.completion; job.flush?.();
  }
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.admissions]);
    const jobs = [...this.jobs.values()]; jobs.forEach(job => job.controller.abort());
    await Promise.allSettled(jobs.map(job => job.completion));
    for (const job of jobs) try { job.flush?.(); } catch { /* Durable running record remains occupied across restart. */ }
  }
}
