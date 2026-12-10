import { randomUUID } from "node:crypto";
import { roomControlBlocksWork, roomExecutionIsUnresolved, roomTaskIsRunnable, type RoomState } from "@agentmesh/core";
import { RoomService } from "../member-sessions/service.js";
import { activeRoomTurn } from "../member-sessions/tasks.js";
import { reserveRoomCall, roomGoalElapsedMs } from "../member-sessions/budget.js";
import { roomWorkIsCurrent } from "../member-sessions/wakeups.js";
import type { RoomTurnActor } from "../invocations/protocol.js";

type Selection = {
  memberId: string; goalId: string | null; taskId: string | null;
  purpose: RoomState["turns"][number]["purpose"]; workIds: string[]; messageIds: string[];
  reviewTargetId: string | null; priority: number; closing?: boolean;
};
class NoRoomWork extends Error {}
const occupied = (t: RoomState["turns"][number]) => activeRoomTurn(t.state) || t.state === "queued" || (t.state === "interrupted" && !t.reconciliation);
const canExecute = (s: RoomState, id: string) => roomTaskIsRunnable({ ...s, tasks: s.tasks.map(t => t.id === id && t.state === "needs_revision" ? { ...t, state: "ready" } : t) }, id);

function selectRoomWork(s: RoomState, memberAvailable: (memberId: string) => boolean): Selection | null {
  if (s.room.state !== "open") return null;
  const available = (memberId: string, goalId: string | null, taskId: string | null) => memberAvailable(memberId) && s.members.some(m => m.id === memberId && m.enabled)
    && !s.turns.some(t => t.memberId === memberId && occupied(t))
    && !s.executions.some(e => (e.memberId === memberId || e.taskId === taskId) && roomExecutionIsUnresolved(e))
    && !s.controlRequests.some(r => roomControlBlocksWork(s, r, { memberId, goalId, taskId }))
    && !s.tasks.some(t => t.id === taskId && t.suspended);
  const candidates: Selection[] = [];
  // Direct chat never creates an implicit goal. It still has a bounded pool.
  if (s.turns.filter(t => t.goalId === null && occupied(t)).length < 4) {
    for (const m of s.messages) if (m.goalId === null && m.authorId === "user" && m.to !== "user" && m.kind !== "notification" && m.deliveryState === "queued" && available(m.to, null, null)) {
      candidates.push({ memberId: m.to, goalId: null, taskId: null, purpose: "direct_reply", workIds: [], messageIds: [m.id], reviewTargetId: null, priority: 0 });
    }
  }
  const goal = s.goals.find(g => g.id === s.room.currentGoalId && g.state === "active");
  if (!goal || !s.room.coordinatorId) return candidates[0] ?? null;
  const budget = goal.budget, running = s.turns.filter(t => t.goalId === goal.id && occupied(t));
  const activeExecutions = s.executions.filter(e => e.goalId === goal.id && roomExecutionIsUnresolved(e));
  if (budget.activeElapsedMs >= budget.activeDurationMs || running.length + activeExecutions.length >= budget.maxConcurrency) return candidates[0] ?? null;
  if (budget.chargedCalls >= budget.maxCalls - budget.reservedClosingCalls) {
    // Wait for current work to settle before the one read-only summary. A hard
    // wall-time deadline has no grace period and never starts this call.
    if (!running.length && !activeExecutions.length && !budget.closingTurnId && budget.chargedCalls < budget.maxCalls && available(s.room.coordinatorId, goal.id, null)) {
      return candidates[0] ?? { memberId: s.room.coordinatorId, goalId: goal.id, taskId: null, purpose: "summarize", workIds: [], messageIds: [], reviewTargetId: null, priority: 3, closing: true };
    }
    return candidates[0] ?? null;
  }
  for (const item of s.outbox) {
    if (item.state !== "queued" || item.goalId !== goal.id || !roomWorkIsCurrent(s, item) || !available(item.memberId, item.goalId, item.taskId)) continue;
    const task = s.tasks.find(t => t.id === item.taskId);
    let purpose: Selection["purpose"] = "coordinate", reviewTargetId: string | null = null, messageIds: string[] = [], priority = 3;
    if (item.cause === "task.ready" || item.cause === "review.revise") {
      if (!task || !canExecute(s, task.id)) continue;
      purpose = "execute"; priority = 2;
    } else if (item.cause === "artifact.in_review" && task?.reviewerId === item.memberId) {
      purpose = "review"; reviewTargetId = item.objectId; priority = 2;
    } else if (item.cause === "message.received") {
      const message = s.messages.find(m => m.id === item.objectId)!;
      const userResume = message.authorId === "user" && task?.ownerId === item.memberId && task.state === "waiting_user" && !task.waitingOn.length
        && canExecute({ ...s, tasks: s.tasks.map(t => t.id === task.id ? { ...t, state: "ready" } : t) }, task.id);
      if (task?.ownerId === item.memberId && ["waiting_reply", "waiting_dependency", "waiting_user"].includes(task.state) && !userResume) continue;
      purpose = task?.ownerId === item.memberId && (canExecute(s, task.id) || userResume) ? "execute" : "consult";
      messageIds = [message.id]; priority = message.authorId === "user" ? 0 : 1;
    } else if (item.cause === "turn.continue") {
      const prior = s.turns.find(t => t.id === item.objectId)!;
      purpose = prior.purpose;
      reviewTargetId = s.contextSnapshots.find(v => v.id === prior.contextSnapshotId)?.reviewTargetId ?? null;
    }
    if (purpose === "review" && (!task || task.state !== "in_review" || task.reviewerId !== item.memberId || !reviewTargetId || s.turns.some(t => t.taskId === task.id && occupied(t)))) continue;
    candidates.push({ memberId: item.memberId, goalId: item.goalId, taskId: purpose === "coordinate" ? null : item.taskId, purpose, workIds: [item.id], messageIds, reviewTargetId, priority });
  }
  const first = candidates.sort((a, b) => a.priority - b.priority || (s.tasks.find(t => t.id === b.taskId)?.priority ?? 0) - (s.tasks.find(t => t.id === a.taskId)?.priority ?? 0))[0];
  if (!first || !first.goalId) return first ?? null;
  // Collapse compatible work without mixing task/review scopes. One directed
  // member question stays a separate trigger so its exact reply is preserved.
  const merged = candidates.filter(c => c.memberId === first.memberId && c.goalId === first.goalId && c.taskId === first.taskId && c.purpose === first.purpose && c.reviewTargetId === first.reviewTargetId
    && (c === first || !c.messageIds.length || (first.messageIds.every(id => s.messages.find(m => m.id === id)?.authorId === "user") && c.messageIds.every(id => s.messages.find(m => m.id === id)?.authorId === "user")))).slice(0, 16);
  return { ...first, workIds: [...new Set(merged.flatMap(c => c.workIds))], messageIds: [...new Set(merged.flatMap(c => c.messageIds))] };
}

/** Pure selection and atomic reservation; provider processes belong to the
 * single room supervisor. Independent claims cannot double-charge an item. */
export class RoomScheduler {
  constructor(readonly service: RoomService, private readonly memberAvailable: (memberId: string) => boolean = () => true) {}
  /** Recheck a user-authorized continuation at the actual dispatch boundary. */
  async promoteQueued(roomId: string, turnId: string, epoch: number): Promise<RoomTurnActor | null> {
    try {
      const result = await this.service.store.transact(roomId, { idempotencyKey: `sys.recovery.promote:${turnId}:${epoch}`, commandHash: "2".repeat(64) }, state => {
        const turn = state.turns.find(t => t.id === turnId && t.epoch === epoch && t.state === "queued");
        if (!turn || !this.memberAvailable(turn.memberId)) throw new NoRoomWork();
        const snapshot = state.contextSnapshots.find(s => s.id === turn.contextSnapshotId)!;
        const task = state.tasks.find(t => t.id === turn.taskId), goal = state.goals.find(g => g.id === turn.goalId);
        const target = snapshot.reviewTargetId ? state.artifactVersions.find(v => v.id === snapshot.reviewTargetId) : null;
        const obsolete = state.room.state !== "open" || !state.members.some(m => m.id === turn.memberId && m.enabled)
          || (turn.goalId !== null && (!goal || state.room.currentGoalId !== goal.id || goal.generation !== snapshot.goalGeneration))
          || state.controlRequests.some(r => roomControlBlocksWork(state, r, turn))
          || (task && ["done", "cancelled"].includes(task.state))
          || (turn.purpose === "execute" && task?.ownerId !== turn.memberId)
          || (turn.purpose === "execute" && task && (task.suspended || !["ready", "needs_revision"].includes(task.state) || task.waitingOn.length > 0 || !task.dependsOn.every(id => state.tasks.some(d => d.id === id && ((d.state === "done" && !d.stale) || d.waiver !== null)))))
          || (turn.purpose === "coordinate" && state.room.coordinatorId !== turn.memberId)
          || (turn.purpose === "review" && (!task || task.reviewerId !== turn.memberId || task.state !== "in_review" || !target || target.stale || target.branch || [...state.artifactVersions].reverse().find(v => v.artifactId === target.artifactId && !v.branch)?.id !== target.id));
        if (obsolete) {
          turn.state = "cancelled";
          return { events: [{ id: randomUUID(), type: "turn.changed", actorId: "user", entityId: turn.id, goalId: turn.goalId, message: "继续回合的工作范围已失效，取消启动" }], receipt: { status: "accepted", entityId: null, entityRevision: null, reason: "继续范围已变化" } };
        }
        if (state.executions.some(e => (e.memberId === turn.memberId || e.taskId === turn.taskId) && roomExecutionIsUnresolved(e)) || task?.suspended || (goal && (goal.state !== "active" || goal.budget.activeElapsedMs >= goal.budget.activeDurationMs))
          || state.turns.some(t => t.id !== turn.id && t.memberId === turn.memberId && occupied(t))) throw new NoRoomWork();
        if (turn.purpose === "execute") {
          if (!task || !canExecute({ ...state, turns: state.turns.filter(t => t.id !== turn.id) }, task.id)) throw new NoRoomWork();
          task.state = "running"; task.revision++;
        }
        turn.state = "starting";
        if(turn.retryOfTurnId)for(const message of state.messages.filter(m=>snapshot.triggerMessageIds.includes(m.id)&&m.deliveryState==="failed"))message.deliveryState="claimed";
        const freshSnapshot = this.service.freezeTurnContext(state, { memberId: turn.memberId, goalId: turn.goalId, taskId: turn.taskId, triggerMessageIds: snapshot.triggerMessageIds, reviewTargetId: snapshot.reviewTargetId ?? null });
        turn.contextSnapshotId = freshSnapshot.id;
        return { events: [{ id: randomUUID(), type: "turn.changed", actorId: turn.memberId, entityId: turn.id, goalId: turn.goalId, message: "已重新核对继续条件并冻结最新输入，等待启动" }], receipt: { status: "accepted", entityId: turn.id, entityRevision: null, reason: "" } };
      });
      if (result.replayed || !result.receipt.entityId) return null;
      const turn = result.state.turns.find(t => t.id === result.receipt.entityId && t.state === "starting")!;
      return { kind: "member", memberId: turn.memberId, turnId: turn.id, attemptId: turn.attemptId, epoch: turn.epoch };
    } catch (error) { if (error instanceof NoRoomWork) return null; throw error; }
  }
  async maintain(roomId: string): Promise<void> {
    const state = this.service.store.read(roomId), goal = state.goals.find(g => g.id === state.room.currentGoalId && g.state === "active");
    if (!goal) return;
    const elapsed = roomGoalElapsedMs(goal, this.service.store.now());
    if (elapsed - goal.budget.activeElapsedMs < 1000 && elapsed < goal.budget.activeDurationMs) return;
    await this.service.store.transact(roomId, { idempotencyKey: `sys.schedule.clock.${randomUUID()}`, commandHash: "0".repeat(64) }, () => ({ events: [], receipt: { status: "accepted", entityId: goal.id, entityRevision: null, reason: "活动时长已结算" } }));
  }
  async claimNext(roomId: string): Promise<RoomTurnActor | null> {
    await this.maintain(roomId);
    if (!selectRoomWork(this.service.store.read(roomId), this.memberAvailable)) return null;
    const attemptId = randomUUID();
    try {
      const result = await this.service.store.transact(roomId, { idempotencyKey: "sys.schedule.claim", attemptId, commandHash: "0".repeat(64) }, state => {
        const work = selectRoomWork(state, this.memberAvailable); if (!work) throw new NoRoomWork();
        const budgetChargedAt = work.goalId ? reserveRoomCall(state, work.goalId, work.memberId, work.closing === true) : undefined;
        const id = randomUUID(), snapshotId = randomUUID(), task = state.tasks.find(t => t.id === work.taskId);
        if (work.purpose === "execute") { task!.state = "running"; task!.revision++; }
        state.turns.push({ id, attemptId, memberId: work.memberId, goalId: work.goalId, taskId: work.taskId, purpose: work.purpose, epoch: 1, state: "starting", contextSnapshotId: snapshotId, reconciliation: null, ...(budgetChargedAt ? { budgetChargedAt } : {}) });
        if (work.closing && work.goalId) state.goals.find(g => g.id === work.goalId)!.budget.closingTurnId = id;
        for (const item of state.outbox.filter(o => work.workIds.includes(o.id))) { item.state = "claimed"; item.turnId = id; }
        for (const message of state.messages.filter(m => work.messageIds.includes(m.id))) message.deliveryState = "claimed";
        this.service.freezeTurnContext(state, { memberId: work.memberId, goalId: work.goalId, taskId: work.taskId, triggerMessageIds: work.messageIds, reviewTargetId: work.reviewTargetId }, snapshotId);
        return { events: [{ id: randomUUID(), type: "turn.changed" as const, actorId: work.memberId, entityId: id, goalId: work.goalId, message: work.closing ? "收尾额度已预留，仅汇总已有结果" : "待办已领取，输入与额度已冻结" }], receipt: { status: "accepted", entityId: id, entityRevision: null, reason: "" } };
      });
      const turn = result.state.turns.find(t => t.id === result.receipt.entityId)!;
      return { kind: "member", memberId: turn.memberId, turnId: turn.id, attemptId: turn.attemptId, epoch: turn.epoch };
    } catch (error) { if (error instanceof NoRoomWork) return null; throw error; }
  }
}
