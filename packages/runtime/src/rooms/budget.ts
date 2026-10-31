import type { RoomState } from "@agentmesh/core";
import { RoomCommandError, activeRoomTurn } from "./tasks.js";

/** The caller commits the attempt and this charge in the same transaction.
 * A reserved attempt remains charged even if the process never spawns. */
export function reserveRoomCall(state: RoomState, goalId: string, memberId: string, closing = false): string {
  const goal = state.goals.find(g => g.id === goalId);
  if (!goal || goal.state !== "active" || state.room.currentGoalId !== goal.id || state.room.state !== "open") throw new RoomCommandError("目标当前不能启动调用");
  if (closing && memberId !== state.room.coordinatorId) throw new RoomCommandError("收尾额度仅主持可用");
  const budget = goal.budget, limit = budget.maxCalls - (closing ? 0 : budget.reservedClosingCalls);
  if (budget.chargedCalls >= limit || budget.activeElapsedMs >= budget.activeDurationMs) throw new RoomCommandError("目标调用或活动时长预算已到限");
  if (state.turns.filter(t => t.goalId === goalId && (activeRoomTurn(t.state) || (t.state === "interrupted" && !t.reconciliation))).length >= budget.maxConcurrency) throw new RoomCommandError("目标并发额度已满");
  budget.chargedCalls++;
  return new Date().toISOString();
}
