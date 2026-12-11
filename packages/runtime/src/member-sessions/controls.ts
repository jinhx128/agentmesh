import { randomUUID } from "node:crypto";
import { roomControlBlocksWork, roomExecutionIsUnresolved, type RoomState } from "@agentmesh/core";
import type { RoomEventDraft } from "./store.js";
import { closeRoomGoalWork } from "./decisions.js";
import { RoomCommandError, activeRoomTurn, closedRoomGoal, enabledRoomMember, pendingRoomControl, roomTask, roomTaskReadyState, validateRoomAssignment } from "./tasks.js";

type Control = RoomState["controlRequests"][number];
export type RoomEmitter = (type: RoomEventDraft["type"], entityId: string, message: string, goalId?: string | null) => void;
const unfinished = (task: RoomState["tasks"][number]) => !["done", "cancelled"].includes(task.state);
function operationMembers(operation: Control["operation"]): string[] {
  switch (operation.type) {
    case "member.disable": return [operation.memberId, operation.reassignTo].filter((id): id is string => id !== null);
    case "coordinator.handoff": return [operation.fromMemberId, operation.toMemberId].filter((id): id is string => id !== null);
    case "task.assign": return [operation.ownerId, operation.reviewerId].filter((id): id is string => id !== null);
    default: return [];
  }
}
function sameControlTarget(a: Control["operation"], b: Control["operation"]): boolean {
  if (a.type === "task.assign" && b.type === "task.assign") return a.taskId === b.taskId;
  if (a.type === "member.disable" && b.type === "member.disable") return a.memberId === b.memberId;
  return a.type === "coordinator.handoff" && b.type === "coordinator.handoff";
}
function globalControl(state: RoomState, operation: Control["operation"]): boolean {
  return operation.type === "room.archive" || operation.type === "coordinator.handoff" || (operation.type === "member.disable" && operation.memberId === state.room.coordinatorId);
}
export function requestRoomControl(state: RoomState, operation: Control["operation"], actorId: string, emit: RoomEmitter): Control {
  return requestControl(state, operation, actorId, emit, false);
}
/** Configuration shutdown can overlap local controls: both retain their exact
 * waiting turns and still require confirmed exits / explicit reconciliation. */
export function pauseRoomForDisabledConfig(state: RoomState, goalId: string, emit: RoomEmitter): Control {
  return requestControl(state, { type: "goal.pause", goalId }, "user", emit, true);
}
function requestControl(state: RoomState, operation: Control["operation"], actorId: string, emit: RoomEmitter, systemPause: boolean): Control {
  const replaced = state.controlRequests.filter((r) => r.state === "waiting_assignment" && sameControlTarget(r.operation, operation));
  const pending = state.controlRequests.filter((r) => pendingRoomControl(r.state) && !replaced.includes(r));
  if (pending.some((r) => (operation.type === "member.disable" && operationMembers(r.operation).includes(operation.memberId))
    || (r.operation.type === "member.disable" && operationMembers(operation).includes(r.operation.memberId)))) throw new RoomCommandError("成员仍被待处理的改派或交接引用");
  const allTasks = state.tasks.filter(unfinished);
  let affected = allTasks, turnMatches = (_turn: RoomState["turns"][number]) => true;
  if (operation.type === "member.disable") {
    enabledRoomMember(state, operation.memberId);
    if (operation.reassignTo) { enabledRoomMember(state, operation.reassignTo); if (operation.reassignTo === operation.memberId) throw new RoomCommandError("不能改派给即将停用的成员"); }
    affected = allTasks.filter((t) => t.ownerId === operation.memberId || t.reviewerId === operation.memberId);
    turnMatches = (turn) => turn.memberId === operation.memberId || affected.some((t) => t.id === turn.taskId);
    // Removing the coordinator freezes the whole current goal until exit is confirmed.
    if (state.room.coordinatorId === operation.memberId) { affected = allTasks; turnMatches = () => true; }
  } else if (operation.type === "coordinator.handoff") {
    enabledRoomMember(state, operation.toMemberId);
    if (operation.fromMemberId === operation.toMemberId) throw new RoomCommandError("该成员已是主持");
  } else if (operation.type === "task.assign" || operation.type === "task.pause") {
    const task = roomTask(state, operation.taskId);
    if (!unfinished(task)) throw new RoomCommandError("已结束任务不能修改", task.id, task.revision);
    if (operation.type === "task.assign") validateRoomAssignment(state, operation.ownerId, operation.reviewerId);
    affected = [task]; turnMatches = (turn) => turn.taskId === task.id;
  } else if (operation.type === "goal.pause" || operation.type === "goal.cancel") {
    affected = allTasks.filter((t) => t.goalId === operation.goalId); turnMatches = (turn) => turn.goalId === operation.goalId;
  }
  const turns = state.turns.filter((turn) => turnMatches(turn) && (activeRoomTurn(turn.state) || (turn.state === "interrupted" && !turn.reconciliation)));
  if (!systemPause && pending.some((request) => request.state !== "waiting_assignment" && (
    globalControl(state, operation) || globalControl(state, request.operation)
    || ("goalId" in operation && "goalId" in request.operation && operation.goalId === request.operation.goalId)
    || request.affectedTaskIds.some((id) => affected.some((task) => task.id === id))
    || request.waitingTurns.some((wait) => turns.some((turn) => turn.id === wait.turnId))
  ))) throw new RoomCommandError("已有停止或交接请求等待处理");
  for (const request of replaced) { request.state = "cancelled"; request.revision++; emit("control.changed", request.id, "已被新的安置请求取代", request.goalId); }
  for (const turn of turns) if (activeRoomTurn(turn.state)) turn.state = "stopping";
  for (const turn of state.turns.filter((turn) => turnMatches(turn) && turn.state === "queued")) turn.state = "cancelled";
  const goal = state.goals.find((g) => g.id === state.room.currentGoalId);
  const request: Control = { id: randomUUID(), revision: 0, requestedBy: actorId, reason: operation.type, goalId: goal?.id ?? null, goalGeneration: goal?.generation ?? null, operation, affectedTaskIds: affected.map((task) => task.id), waitingTurns: turns.map((turn) => ({ turnId: turn.id, epoch: turn.epoch })), state: "waiting_stop" };
  state.controlRequests.push(request); emit("control.requested", request.id, operation.type, request.goalId);
  settleRoomControls(state, emit); return request;
}
export function settleRoomControls(state: RoomState, emit: RoomEmitter): void {
  for (const request of state.controlRequests.filter((r) => pendingRoomControl(r.state))) {
    if (!pendingRoomControl(request.state)) continue;
    const waiting = (next: Control["state"]) => { if (request.state !== next) { request.state = next; request.revision++; emit("control.changed", request.id, next, request.goalId); } };
    const turns = request.waitingTurns.map((wait) => state.turns.find((turn) => turn.id === wait.turnId)!);
    const executions = state.executions.filter(e => request.affectedTaskIds.includes(e.taskId) && roomExecutionIsUnresolved(e));
    if (executions.some(e => e.state !== "interrupted")) { waiting("waiting_stop"); continue; }
    if (executions.length) { waiting("waiting_reconcile"); continue; }
    // A continuation may be created while the stop request is waiting for
    // reconciliation. It inherits the same control scope and must be
    // cancelled before the control is applied.
    for (const turn of state.turns.filter(turn => turn.state === "queued" && roomControlBlocksWork(state, request, turn))) turn.state = "cancelled";
    if (turns.some((turn) => activeRoomTurn(turn.state))) { waiting("waiting_stop"); continue; }
    if (turns.some((turn) => turn.state === "interrupted" && !turn.reconciliation)) { waiting("waiting_reconcile"); continue; }
    const op = request.operation;
    if (op.type === "task.assign") {
      // A damaged or externally changed target cannot roll back trusted exit
      // evidence. Keep the control visible for placement instead.
      if (![op.ownerId, op.reviewerId].filter(Boolean).every((id) => state.members.some((m) => m.id === id && m.enabled)) || op.ownerId === op.reviewerId) { waiting("waiting_assignment"); continue; }
      const task = roomTask(state, op.taskId);
      if (task.ownerId !== op.ownerId) delete task.executionRequest;
      if (task.ownerId !== op.ownerId || task.reviewerId !== op.reviewerId) task.reviewBaselineRevision = task.revision + 1;
      task.ownerId = op.ownerId; task.reviewerId = op.reviewerId; task.revision++;
      if (!["done", "cancelled"].includes(task.state)) task.state = roomTaskReadyState(state, task);
      emit("task.changed", task.id, "负责人改派已生效", task.goalId);
    } else if (op.type === "task.pause") {
      const task = roomTask(state, op.taskId); task.suspended = true; task.userPaused = true; task.revision++;
      emit("task.changed", task.id, "任务已暂停", task.goalId);
    } else if (op.type === "member.disable") {
      const remaining = state.tasks.filter((t) => unfinished(t) && (t.ownerId === op.memberId || t.reviewerId === op.memberId));
      if (remaining.length && (!op.reassignTo || !state.members.some((m) => m.id === op.reassignTo && m.enabled))) { waiting("waiting_assignment"); continue; }
      for (const task of remaining) {
        if (task.ownerId === op.memberId) delete task.executionRequest;
        if (task.ownerId === op.memberId) { task.ownerId = op.reassignTo; if (task.reviewerId === op.reassignTo) task.reviewerId = null; }
        if (task.reviewerId === op.memberId) task.reviewerId = null;
        task.revision++; task.reviewBaselineRevision = task.revision; emit("task.changed", task.id, "停用成员任务已安置", task.goalId);
      }
      const member = state.members.find((m) => m.id === op.memberId)!; member.enabled = false; member.revision++;
      if (state.room.coordinatorId === member.id) {
        state.room.coordinatorId = null; member.role = "specialist";
        const current = state.goals.find((g) => g.id === state.room.currentGoalId);
        if (current && !closedRoomGoal(current.state)) { current.state = "paused"; current.revision++; emit("goal.changed", current.id, "主持空缺，目标已暂停", current.id); }
      }
      emit("member.changed", member.id, "成员已停用", request.goalId);
    } else if (op.type === "coordinator.handoff") {
      const next = state.members.find((m) => m.id === op.toMemberId && m.enabled);
      if (!next) { waiting("waiting_assignment"); continue; }
      for (const member of state.members.filter((m) => m.role === "coordinator")) { member.role = "specialist"; member.revision++; }
      next.role = "coordinator"; next.revision++; state.room.coordinatorId = next.id;
      emit("member.changed", next.id, "主持交接已生效", request.goalId);
    } else if (op.type === "goal.pause" || op.type === "goal.cancel") {
      const goal = state.goals.find((g) => g.id === op.goalId)!;
      if (closedRoomGoal(goal.state)) { waiting("cancelled"); continue; }
      goal.state = op.type === "goal.pause" ? "paused" : "cancelled"; goal.revision++;
      if (op.type === "goal.cancel") {
        goal.generation++; closeRoomGoalWork(state, goal.id); if (state.room.currentGoalId === goal.id) state.room.currentGoalId = null;
        for (const task of state.tasks.filter((t) => t.goalId === goal.id && unfinished(t))) { task.state = "cancelled"; task.revision++; }
      }
      emit("goal.changed", goal.id, op.type, goal.id);
    } else {
      for (const goal of state.goals.filter((g) => !closedRoomGoal(g.state))) { goal.state = "cancelled"; goal.generation++; goal.revision++; closeRoomGoalWork(state, goal.id); }
      state.room.currentGoalId = null; state.room.state = "archived";
      for (const task of state.tasks.filter(unfinished)) { task.state = "cancelled"; task.revision++; }
      emit("room.archived", state.room.id, "协作群已归档", null);
    }
    request.state = "applied"; request.revision++; emit("control.changed", request.id, "控制请求已生效", request.goalId);
  }
}
