import { createHash, randomUUID } from "node:crypto";
import { roomControlBlocksWork, roomExecutionIsUnresolved, type RoomState } from "@agentmesh/core";
import { dispatchFlowStage } from "../flow/dispatch.js";
import { loadStatus } from "../packet/io.js";
import { reserveRoomCall, roomGoalElapsedMs } from "../member-sessions/budget.js";
import { RoomService } from "../member-sessions/service.js";
import { RoomCommandError, activeRoomTurn } from "../member-sessions/tasks.js";
import { storageDirectory } from "../fs/transactions.js";
import { settleRoomControls } from "../member-sessions/controls.js";
import type { RoomEventDraft } from "../member-sessions/store.js";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Input = { executionId: string; idempotencyKey: string; timeoutMs: number; configPath?: string };

/** Host admission for existing packets. Legacy providers run in the Room workspace
 * with their existing privileges; this is deliberately not a restricted executor. */
export class RoomWorkflowService {
  private jobs = new Map<string, { stop(): void; result: Promise<void> }>();
  private admissions = new Set<Promise<RoomState["executions"][number]>>();
  private closed = false;
  lastError: string | null = null;
  constructor(readonly service: RoomService, private readonly dependencies = { dispatch: dispatchFlowStage }) {}
  ownedIds() { return [...this.jobs.keys()]; }
  private scope(state: RoomState, id: string, dispatchId?: string, generation?: number) {
    const ref = state.executions.find(e => e.id === id), task = state.tasks.find(t => t.id === ref?.taskId), goal = state.goals.find(g => g.id === ref?.goalId);
    if (!ref || !["workflow", "run"].includes(ref.kind) || !ref.referenceId || !task || !goal || task.goalId !== goal.id || task.ownerId !== ref.memberId || !state.members.some(m => m.id === ref.memberId && m.enabled)) throw new RoomCommandError("需要已有工作流引用和当前任务负责人");
    if (this.closed || state.room.state !== "open" || state.room.currentGoalId !== goal.id || goal.state !== "active" || roomGoalElapsedMs(goal, Date.now()) >= goal.budget.activeDurationMs || generation !== undefined && goal.generation !== generation || task.suspended && !ref.dispatchId || ["done", "cancelled", "failed", "running"].includes(task.state) || state.controlRequests.some(r => roomControlBlocksWork(state, r, { goalId: goal.id, taskId: task.id, memberId: ref.memberId })) || state.turns.some(t => (t.taskId === task.id || t.memberId === ref.memberId) && (activeRoomTurn(t.state) || t.state === "queued" || t.state === "interrupted" && !t.reconciliation)) || state.executions.some(e => e.id !== id && (e.taskId === task.id || e.memberId === ref.memberId || e.referenceId === ref.referenceId) && roomExecutionIsUnresolved(e))) throw new RoomCommandError("工作流范围已变化或存在未结束工作");
    if (dispatchId && (ref.dispatchId !== dispatchId || !["reserved", "running"].includes(ref.state))) throw new RoomCommandError("调度归属已变化");
    return { ref, task, goal };
  }
  dispatch(roomId: string, input: Input) {
    const pending = this.admit(roomId, input); this.admissions.add(pending);
    void pending.finally(() => this.admissions.delete(pending)).catch(() => {}); return pending;
  }
  private async admit(roomId: string, input: Input) {
    if (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 3_600_000) throw new RoomCommandError("调度时限无效");
    const reserved = await this.service.store.transact(roomId, { idempotencyKey: `workflow.dispatch:${input.idempotencyKey}`, commandHash: hash(input) }, state => {
      const { ref, task, goal } = this.scope(state, input.executionId);
      if (!["running", "awaiting_current"].includes(ref.state) || ref.dispatchId && ref.state !== "awaiting_current") throw new RoomCommandError("调度不能重放未知或已结束执行");
      const raw = loadStatus(storageDirectory(this.service.store.workspace, [".agentmesh", "runs", ref.referenceId!]));
      if (["completed", "failed", "timed_out", "aborted"].includes(raw.run_status)) throw new RoomCommandError("原工作流已结束");
      // Grant must be specifically issued once for this member and packet.
      const grant = state.grants.find(g => g.goalId === goal.id && g.memberId === ref.memberId && g.capability === "workflow.dispatch" && g.object === ref.referenceId && g.maxUses === 1 && g.used === 0 && g.state === "active" && (g.expiresAt === null || Date.parse(g.expiresAt) > Date.now()));
      if (!grant) throw new RoomCommandError("缺少精确单次工作流调度授权");
      reserveRoomCall(state, goal.id, ref.memberId, false, ref.id);
      grant.used++; grant.revision++; grant.state = "exhausted";
      ref.dispatchId = randomUUID(); ref.state = "reserved"; ref.endedAt = null;
      task.suspended = true; task.revision++; task.nextStep = "工作流已调度，完成后仍需独立验收";
      return { events: [{ id: randomUUID(), type: "execution.changed", actorId: "user", entityId: ref.id, goalId: goal.id, message: task.nextStep }], receipt: { status: "accepted", entityId: ref.id, entityRevision: null, reason: "" } };
    });
    const ref = reserved.state.executions.find(e => e.id === reserved.receipt.entityId)!;
    if (reserved.replayed) return ref;
    const dispatchId = ref.dispatchId!, generation = reserved.state.goals.find(g => g.id === ref.goalId)!.generation, controller = new AbortController();
    const assertScope = (state: RoomState) => { controller.signal.throwIfAborted(); return this.scope(state, ref.id, dispatchId, generation); };
    const watch = setInterval(() => { try { assertScope(this.service.store.read(roomId)); } catch { controller.abort(); } }, 50); watch.unref();
    const deadline = setTimeout(() => controller.abort(), input.timeoutMs); deadline.unref();
    let attempts = 0;
    const job = (async () => {
      let outcome: RoomState["executions"][number]["state"] = "interrupted";
      try {
        assertScope(this.service.store.read(roomId));
        const result = await this.dependencies.dispatch(ref.referenceId!, "all", { signal: controller.signal, configPath: input.configPath, timeoutSecs: Math.max(1, Math.ceil(input.timeoutMs / 1000)), beforeInvocation: async () => {
          try {
            const attempt = ++attempts;
            await this.service.store.transact(roomId, { idempotencyKey: `workflow.attempt:${dispatchId}:${attempt}`, commandHash: hash({ dispatchId, attempt }) }, state => {
              const { ref: current, goal } = assertScope(state);
              if (attempt > 1) reserveRoomCall(state, goal.id, current.memberId, false, current.id);
              current.state = "running";
              // A pre-invocation hook proves admission only, never process spawn.
              return { events: [], receipt: { status: "accepted", entityId: ref.id, entityRevision: null, reason: "已预留调用额度" } };
            });
          } catch (error) { controller.abort(); throw error; }
        } }, this.service.store.workspace);
        assertScope(this.service.store.read(roomId));
        const status = loadStatus(result.runDir);
        outcome = result.awaitingCurrent ? "awaiting_current" : status.run_status === "completed" ? "succeeded" : status.run_status === "failed" || status.run_status === "timed_out" ? "failed" : "interrupted";
      } catch { controller.abort(); }
      finally {
        clearInterval(watch); clearTimeout(deadline);
        await this.service.store.transact(roomId, { idempotencyKey: `workflow.finish:${dispatchId}`, commandHash: hash(outcome) }, state => {
          const current = state.executions.find(e => e.id === ref.id)!;
          if (current.dispatchId !== dispatchId) throw new RoomCommandError("调度归属已变化");
          if (!["reserved", "running"].includes(current.state)) return { events: [], receipt: { status: "accepted", entityId: ref.id, entityRevision: null, reason: "保留已核对终态" } };
          current.state = outcome; current.endedAt = outcome === "awaiting_current" ? null : new Date().toISOString();
          const task = state.tasks.find(t => t.id === ref.taskId)!;
          task.revision++; task.nextStep = outcome === "awaiting_current" ? "等待原宿主处理current阶段；继续需新的单次授权" : outcome === "interrupted" ? "工作流中断，保留占用并等待核对；不会自动重试" : "工作流已退出，任务仍需显式复核验收";
          const events: RoomEventDraft[] = [{ id: randomUUID(), type: "execution.changed", actorId: "user", entityId: ref.id, goalId: ref.goalId, message: task.nextStep }];
          settleRoomControls(state, (type, entityId, message, goalId = null) => events.push({ id: randomUUID(), type, entityId, message, goalId, actorId: "user" }));
          return { events, receipt: { status: "accepted", entityId: ref.id, entityRevision: null, reason: "" } };
        });
        this.jobs.delete(ref.id);
      }
    })();
    this.jobs.set(ref.id, { stop: () => controller.abort(), result: job });
    void job.catch(() => { this.lastError = "工作流状态持久化失败，保留占用待核对"; });
    return ref;
  }
  async stop(id: string) { const job = this.jobs.get(id); if (!job) throw new RoomCommandError("工作流不属于当前服务，不能停止无关执行"); job.stop(); await job.result; }
  async close() { this.closed = true; for (const job of this.jobs.values()) job.stop(); await Promise.allSettled([...this.admissions]); const jobs = [...this.jobs.values()]; for (const job of jobs) job.stop(); await Promise.allSettled(jobs.map(j => j.result)); }
}
