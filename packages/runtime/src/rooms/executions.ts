import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import { RoomExecutionRefSchema, roomExecutionIsUnresolved, type RoomExecutionRef, type RoomState } from "@agentmesh/core";
import { readCallRecord } from "../calls/history.js";
import { loadStatus } from "../packet/io.js";
import { withRunMutationLockAsync } from "../packet/lock.js";
import { startRestrictedExecution, type RestrictedExecutionOptions } from "../invocations/restricted-execution.js";
import { consumeRoomGrant } from "../member-sessions/decisions.js";
import { reserveRoomCall, roomGoalElapsedMs } from "../member-sessions/budget.js";
import { RoomService } from "../member-sessions/service.js";
import { storageDirectory } from "../fs/transactions.js";
import { RoomCommandError, activeRoomTurn } from "../member-sessions/tasks.js";
import { InvocationResourcePermits } from "../invocations/resource-permits.js";
import { settleRoomControls } from "../member-sessions/controls.js";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/;
const terminal = (state: RoomExecutionRef["state"]) => ["succeeded", "failed", "cancelled", "interrupted"].includes(state);

/** Room references preserve legacy packet/call formats. Linking a success is
 * evidence of execution only: it never accepts a task or a software delivery. */
export class RoomExecutionService {
  private jobs = new Map<string, { stop(): void; result: Promise<unknown> }>();
  private admissions = new Set<Promise<RoomExecutionRef>>();
  private closed = false;
  lastError: string | null = null;
  constructor(readonly service: RoomService, private readonly dependencies = { start: startRestrictedExecution }) {}
  list(roomId: string) { return this.service.store.read(roomId).executions; }
  private task(state: RoomState, taskId: string) {
    const task = state.tasks.find(t => t.id === taskId), goal = state.goals.find(g => g.id === task?.goalId);
    if (!task || !goal || !task.ownerId || !state.members.some(m => m.id === task.ownerId)) throw new RoomCommandError("任务或负责人不存在");
    return { task, goal };
  }
  private stored(workspace: string, kind: "workflow" | "run" | "call", referenceId: string): RoomExecutionRef["state"] {
    if (!idPattern.test(referenceId)) throw new RoomCommandError("执行引用无效");
    if (kind === "call") {
      const call = readCallRecord(storageDirectory(workspace, [".agentmesh", "calls", referenceId]));
      return call.status === "success" ? "succeeded" : call.status === "running" ? "running" : call.status === "aborted" ? "cancelled" : call.status === "stale" ? "interrupted" : "failed";
    }
    const status = loadStatus(storageDirectory(workspace, [".agentmesh", "runs", referenceId]));
    return status.run_status === "completed" ? "succeeded" : ["failed", "timed_out"].includes(status.run_status) ? "failed" : status.run_status === "aborted" ? "cancelled" : status.run_status === "awaiting_current" ? "awaiting_current" : "running";
  }
  async link(roomId: string, input: { taskId: string; kind: "workflow" | "run" | "call"; referenceId: string; idempotencyKey: string }) {
    const state = this.service.store.read(roomId); this.task(state, input.taskId);
    const observed = this.stored(this.service.store.workspace, input.kind, input.referenceId);
    const applied = await this.service.store.transact(roomId, { idempotencyKey: `execution.link:${input.idempotencyKey}`, commandHash: hash(input) }, s => {
      const { task, goal } = this.task(s, input.taskId);
      if (s.room.state !== "open" || ["completed", "cancelled", "failed"].includes(goal.state)) throw new RoomCommandError("目标已结束");
      const execution = RoomExecutionRefSchema.parse({ id: randomUUID(), goalId: goal.id, taskId: task.id, memberId: task.ownerId, kind: input.kind, referenceId: input.referenceId, targetPath: null, state: observed, beforeCheckpointId: null, afterCheckpointId: null, resultRef: null, createdAt: new Date().toISOString(), endedAt: terminal(observed) ? new Date().toISOString() : null });
      s.executions.push(execution);
      return { events: [{ id: randomUUID(), type: "execution.changed" as const, actorId: "user", entityId: execution.id, goalId: goal.id, message: "已关联现有执行，完成状态不等于任务验收" }], receipt: { status: "accepted" as const, entityId: execution.id, entityRevision: null, reason: "" } };
    });
    return applied.state.executions.find(e => e.id === applied.receipt.entityId)!;
  }
  async refresh(roomId: string, executionId: string, runLocked = false): Promise<RoomExecutionRef> {
    const prior = this.list(roomId).find(e => e.id === executionId); if (!prior) throw new RoomCommandError("执行记录不存在");
    const reconciled = (ref: RoomExecutionRef) => ref.state === "cancelled" && ref.resultRef !== null && JSON.parse(this.service.store.readBlob(roomId, ref.resultRef).toString("utf8")).kind === "user_reconciled";
    if (reconciled(prior)) return prior;
    if (prior.dispatchId) {
      if (prior.state !== "awaiting_current") return prior;
      if (!runLocked) return withRunMutationLockAsync(storageDirectory(this.service.store.workspace, [".agentmesh", "runs", prior.referenceId!]), "room.workflow.refresh-current", () => this.refresh(roomId, executionId, true));
      // Only a host-completed current packet may release managed occupancy.
      // Pending/active/unknown packets remain managed until fresh admission.
      if (!["succeeded", "failed", "cancelled"].includes(this.stored(this.service.store.workspace, prior.kind as "workflow" | "run", prior.referenceId!))) return prior;
    }
    if (prior.kind === "restricted" || prior.kind === "check") return prior;
    const observed = this.stored(this.service.store.workspace, prior.kind, prior.referenceId!);
    if (observed === prior.state) return prior;
    const updated = await this.service.store.transact(roomId, { idempotencyKey: `execution.refresh:${randomUUID()}`, commandHash: hash({ executionId, observed }) }, state => {
      const execution = state.executions.find(e => e.id === executionId)!;
      if (execution.dispatchId && (!runLocked || execution.state !== "awaiting_current" || execution.dispatchId !== prior.dispatchId) || reconciled(execution)) return { events: [], receipt: { status: "accepted", entityId: execution.id, entityRevision: null, reason: "保留已核对终态" } };
      execution.state = observed; execution.endedAt = terminal(observed) ? new Date().toISOString() : null;
      const events: import("../member-sessions/store.js").RoomEventDraft[] = [{ id: randomUUID(), type: "execution.changed", actorId: "user", entityId: execution.id, goalId: execution.goalId, message: observed === "awaiting_current" ? "子执行等待宿主处理current阶段" : "已从原执行记录刷新状态" }];
      settleRoomControls(state, (type, entityId, message, goalId = null) => events.push({ id: randomUUID(), type, actorId: "user", entityId, goalId, message }));
      return { events, receipt: { status: "accepted" as const, entityId: execution.id, entityRevision: null, reason: "" } };
    });
    return updated.state.executions.find(e => e.id === executionId)!;
  }
  start(roomId: string, input: { taskId: string; target: string; settingsPath: string; prompt: string; timeoutMs: number; idempotencyKey: string; configPath?: string; requestId?: string }, runtimeOptions: Pick<RestrictedExecutionOptions, "permits"> = {}) {
    const pending = this.admit(roomId, input, runtimeOptions);
    this.admissions.add(pending); void pending.finally(() => this.admissions.delete(pending)).catch(() => {});
    return pending;
  }
  private async admit(roomId: string, input: { taskId: string; target: string; settingsPath: string; prompt: string; timeoutMs: number; idempotencyKey: string; configPath?: string; requestId?: string }, runtimeOptions: Pick<RestrictedExecutionOptions, "permits">) {
    if (this.closed) throw new Error("room execution manager closed");
    const target = realpathSync(input.target);
    const reserved = await this.service.store.transact(roomId, { idempotencyKey: `execution.start:${input.idempotencyKey}`, commandHash: hash({ ...input, target }) }, state => {
      const { task, goal } = this.task(state, input.taskId);
      if (input.requestId && (task.executionRequest?.id !== input.requestId || task.executionRequest.memberId !== task.ownerId || task.executionRequest.goalGeneration !== goal.generation || !task.nativeExecution || task.executionRequest.configurationHash !== hash(task.nativeExecution) || task.nativeExecution.target !== target || task.nativeExecution.settingsPath !== input.settingsPath)) throw new RoomCommandError("成员执行请求或用户配置已变化");
      if (state.room.state !== "open" || goal.state !== "active" || state.room.currentGoalId !== goal.id || ["done", "cancelled", "failed", "running"].includes(task.state) || task.suspended || state.turns.some(t => (t.taskId === task.id || t.memberId === task.ownerId) && (activeRoomTurn(t.state) || t.state === "queued" || t.state === "interrupted" && !t.reconciliation)) || state.executions.some(e => (e.taskId === task.id || e.memberId === task.ownerId) && roomExecutionIsUnresolved(e))) throw new RoomCommandError("任务当前不能启动独立执行");
      reserveRoomCall(state, goal.id, task.ownerId!);
      const execution = RoomExecutionRefSchema.parse({ id: randomUUID(), goalId: goal.id, taskId: task.id, memberId: task.ownerId, kind: "restricted", referenceId: null, targetPath: target, state: "reserved", beforeCheckpointId: null, afterCheckpointId: null, resultRef: null, createdAt: new Date().toISOString(), endedAt: null });
      state.executions.push(execution); task.suspended = true; task.revision++; task.nextStep = "受管目录执行中，等待退出证据与复核";
      return { events: [{ id: randomUUID(), type: "execution.changed" as const, actorId: "user", entityId: execution.id, goalId: goal.id, message: "目录执行已预留预算，等待权限与能力验证" }], receipt: { status: "accepted" as const, entityId: execution.id, entityRevision: null, reason: "" } };
    });
    const reference = reserved.state.executions.find(e => e.id === reserved.receipt.entityId)!;
    if (reserved.replayed) return reference;
    const controller = new AbortController();
    if (this.closed) {
      await this.finish(roomId, reference.id, "interrupted", null, null, null);
      return this.list(roomId).find(e => e.id === reference.id)!;
    }
    const watch = setInterval(() => { try { const s = this.service.store.read(roomId), task = s.tasks.find(t => t.id === reference.taskId), goal = s.goals.find(g => g.id === reference.goalId); if (this.closed || s.room.state !== "open" || !goal || goal.state !== "active" || roomGoalElapsedMs(goal, Date.now()) >= goal.budget.activeDurationMs || s.room.currentGoalId !== goal.id || !task || task.ownerId !== reference.memberId || !s.members.some(m => m.id === reference.memberId && m.enabled) || s.controlRequests.some(r => ["waiting_stop", "waiting_reconcile", "waiting_assignment"].includes(r.state) && r.affectedTaskIds.includes(reference.taskId)) || ["done", "cancelled"].includes(task.state)) controller.abort(); } catch { controller.abort(); } }, 100);
    watch.unref();
    const assertScope = (state: RoomState) => {
      const { task, goal } = this.task(state, input.taskId);
      const current = state.executions.find(e => e.id === reference.id);
      if (!current || !["reserved", "running"].includes(current.state) || this.closed || controller.signal.aborted || state.room.state !== "open" || state.room.currentGoalId !== goal.id || goal.id !== reference.goalId || goal.generation !== reserved.state.goals.find(g => g.id === reference.goalId)!.generation || goal.state !== "active" || task.ownerId !== reference.memberId || ["done", "cancelled", "failed"].includes(task.state) || !state.members.some(m => m.id === reference.memberId && m.enabled) || state.controlRequests.some(r => ["waiting_stop", "waiting_reconcile", "waiting_assignment"].includes(r.state) && r.affectedTaskIds.includes(reference.taskId))) throw new RoomCommandError("执行授权范围已变化");
      return { task, goal };
    };
    const job = (async () => {
      let active: Awaited<ReturnType<typeof startRestrictedExecution>> | undefined;
      try {
        const member = reserved.state.members.find(m => m.id === reference.memberId)!;
        const handle = active = await this.dependencies.start({ workspace: this.service.store.workspace, target, settingsPath: input.settingsPath, agentId: member.agentId, configPath: input.configPath, prompt: input.prompt, timeoutMs: input.timeoutMs, signal: controller.signal, ...runtimeOptions,
          authorize: async () => {
            await this.service.store.transact(roomId, { idempotencyKey: `execution.authorize:${reference.id}`, commandHash: hash({ id: reference.id, target }) }, state => {
              const { goal } = assertScope(state);
              consumeRoomGrant(state, { goalId: goal.id, memberId: reference.memberId, capability: "workspace.write", object: target }, Date.now());
              return { events: [], receipt: { status: "accepted", entityId: reference.id, entityRevision: null, reason: "精确目录写入授权已消费" } };
            });
          },
          assertAuthorized: () => { assertScope(this.service.store.read(roomId)); },
        });
        if (!handle.started) { await handle.result; throw new Error("restricted provider did not start"); }
        await this.service.store.transact(roomId, { idempotencyKey: `execution.running:${reference.id}`, commandHash: hash(handle.id) }, state => {
          assertScope(state);
          const e = state.executions.find(e => e.id === reference.id)!; e.referenceId = handle.id; e.state = "running";
          const goal = state.goals.find(g => g.id === e.goalId)!; goal.budget.startedCalls++;
          return { events: [{ id: randomUUID(), type: "execution.changed", actorId: "user", entityId: e.id, goalId: e.goalId, message: "受管目录调用已启动" }], receipt: { status: "accepted", entityId: e.id, entityRevision: null, reason: "" } };
        });
        const result = await handle.result;
        const { finalText: unused, ...evidence } = result;
        const resultRef = this.service.store.putBlob(roomId, JSON.stringify(evidence));
        let outcome = result.status;
        try { assertScope(this.service.store.read(roomId)); } catch { outcome = "interrupted"; }
        await this.finish(roomId, reference.id, outcome, resultRef, result.beforeCheckpoint?.id ?? null, result.afterCheckpoint?.id ?? null);
      } catch {
        if (active) { active.stop(); try { await active.result; } catch { /* Unknown lifecycle remains interrupted. */ } }
        await this.finish(roomId, reference.id, "interrupted", null, null, null);
      }
      finally { clearInterval(watch); this.jobs.delete(reference.id); }
    })();
    this.jobs.set(reference.id, { stop: () => controller.abort(), result: job });
    void job.catch(() => { this.lastError = "执行证据落盘失败；保留记录占用，需核对后处理"; });
    return reference;
  }
  private async finish(roomId: string, executionId: string, state: "succeeded" | "interrupted", resultRef: string | null, beforeCheckpointId: string | null, afterCheckpointId: string | null) {
    await this.service.store.transact(roomId, { idempotencyKey: `execution.finish:${executionId}`, commandHash: hash({ state, resultRef, beforeCheckpointId, afterCheckpointId }) }, s => {
      const e = s.executions.find(e => e.id === executionId)!;
      if (e.state === "cancelled" || e.state === "failed") return { events: [], receipt: { status: "accepted", entityId: e.id, entityRevision: null, reason: "保留已核对终态" } };
      Object.assign(e, { state, resultRef, beforeCheckpointId, afterCheckpointId, endedAt: new Date().toISOString() });
      const task = s.tasks.find(t => t.id === e.taskId)!; task.nextStep = state === "succeeded" ? "目录执行已退出，需检查指定版本后显式验收" : "执行结果待核对，不自动重试"; task.revision++;
      const events: import("../member-sessions/store.js").RoomEventDraft[] = [{ id: randomUUID(), type: "execution.changed", actorId: "user", entityId: e.id, goalId: e.goalId, message: task.nextStep }];
      settleRoomControls(s, (type, entityId, message, goalId = null) => events.push({ id: randomUUID(), type, actorId: "user", entityId, goalId, message }));
      return { events, receipt: { status: "accepted", entityId: e.id, entityRevision: null, reason: "" } };
    });
  }
  async stop(executionId: string) { const job = this.jobs.get(executionId); if (!job) throw new RoomCommandError("执行不属于当前服务，请核对原进程退出后处理"); job.stop(); await job.result; }
  /** Explicit user reconciliation proves no registered writer remains before
   * resolving unknown work. It cannot clear a live/unknown resource claim. */
  async reconcile(roomId: string, input: { executionId: string; evidence: string; idempotencyKey: string }, permits = new InvocationResourcePermits(), runLocked = false): Promise<RoomExecutionRef> {
    if (!input.evidence.trim() || input.evidence.length > 8192) throw new RoomCommandError("需要明确的核对说明");
    const reference = this.list(roomId).find(e => e.id === input.executionId);
    if (!reference || !roomExecutionIsUnresolved(reference) || this.jobs.has(reference.id)) throw new RoomCommandError("执行当前不能人工核对");
    if (reference.dispatchId && !runLocked) return withRunMutationLockAsync(storageDirectory(this.service.store.workspace, [".agentmesh", "runs", reference.referenceId!]), "room.workflow.reconcile", () => this.reconcile(roomId, input, permits, true));
    let resources = [reference.targetPath!];
    if (reference.kind !== "restricted" && reference.kind !== "check") {
      const observed = this.stored(this.service.store.workspace, reference.kind, reference.referenceId!);
      if (!reference.dispatchId && ["reserved", "running", "awaiting_current"].includes(observed)) throw new RoomCommandError("原执行仍在运行或等待宿主，不能通过关联记录取消它");
      resources = [this.service.store.workspace];
      if (reference.kind === "call") resources.push(realpathSync(readCallRecord(storageDirectory(this.service.store.workspace, [".agentmesh", "calls", reference.referenceId!])).cwd));
    }
    const permit = await permits.acquire(resources, { timeoutMs: 0 });
    try {
      const receipt = await this.service.store.transact(roomId, { idempotencyKey: `execution.reconcile:${input.idempotencyKey}`, commandHash: hash(input) }, state => {
        permit.assertCurrent();
        const e = state.executions.find(e => e.id === input.executionId)!;
        if (!e.dispatchId && e.kind !== "restricted" && e.kind !== "check" && ["running", "awaiting_current"].includes(this.stored(this.service.store.workspace, e.kind, e.referenceId!))) throw new RoomCommandError("原执行状态已变化");
        e.state = "cancelled"; e.endedAt = new Date().toISOString();
        const resultRef = this.service.store.putBlob(roomId, JSON.stringify({ kind: "user_reconciled", priorResultRef: e.resultRef, evidence: input.evidence, processWriterAbsent: true })); e.resultRef = resultRef;
        const events: import("../member-sessions/store.js").RoomEventDraft[] = [{ id: randomUUID(), type: "execution.changed", actorId: "user", entityId: e.id, goalId: e.goalId, message: "用户核对后结束未知执行，任务仍需显式恢复和验收" }];
        settleRoomControls(state, (type, entityId, message, goalId = null) => events.push({ id: randomUUID(), type, actorId: "user", entityId, goalId, message }));
        return { events, receipt: { status: "accepted", entityId: e.id, entityRevision: null, reason: "" } };
      });
      return receipt.state.executions.find(e => e.id === input.executionId)!;
    } finally { await permit.releaseUnspawned(); }
  }
  async close() { this.closed = true; for (const job of this.jobs.values()) job.stop(); await Promise.allSettled([...this.admissions]); const jobs = [...this.jobs.values()]; for (const job of jobs) job.stop(); await Promise.allSettled(jobs.map(j => j.result)); }
}
