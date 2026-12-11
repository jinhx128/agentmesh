import type { RoomState } from "@agentmesh/core";
import { RoomCommandError, closedRoomGoal } from "./tasks.js";

export function consumeRoomGrant(state: RoomState, input: { goalId: string; memberId: string; capability: RoomState["grants"][number]["capability"]; object: string }, now: number): void {
  const goal = state.goals.find((g) => g.id === input.goalId);
  if (!goal || closedRoomGoal(goal.state)) throw new RoomCommandError("目标已经关闭");
  const grant = state.grants.find((g) => g.goalId === input.goalId && g.capability === input.capability && g.object === input.object
    && (g.memberId === null || g.memberId === input.memberId) && g.state === "active" && g.used < g.maxUses && (g.expiresAt === null || Date.parse(g.expiresAt) > now));
  if (!grant) throw new RoomCommandError("缺少当前目标、对象及成员匹配的授权");
  grant.used++; grant.revision++; if (grant.used === grant.maxUses) grant.state = "exhausted";
}
export function closeRoomGoalWork(state: RoomState, goalId: string): void {
  for (const grant of state.grants.filter((g) => g.goalId === goalId && g.state === "active")) { grant.state = "revoked"; grant.revision++; }
  for (const item of state.outbox.filter((item) => item.goalId === goalId && ["queued", "claimed", "delivered"].includes(item.state))) item.state = "cancelled";
  for (const message of state.messages.filter((item) => item.goalId === goalId && ["queued", "claimed", "delivered"].includes(item.deliveryState))) message.deliveryState = "cancelled";
  for (const request of state.materialRequests.filter((item) => item.goalId === goalId && ["pending", "reading"].includes(item.state))) request.state = "cancelled";
  for (const request of state.actionRequests.filter((item) => item.goalId === goalId && item.state === "pending")) { request.state = "cancelled"; request.revision++; }
  for (const request of state.decisions.filter((item) => item.goalId === goalId && item.state === "pending")) { request.state = "cancelled"; request.revision++; }
  for (const turn of state.turns.filter((item) => item.goalId === goalId && item.state === "queued")) turn.state = "cancelled";
}
export function expireRoomActionRequests(state: RoomState): void {
  for (const request of state.actionRequests.filter((r) => r.state === "pending")) {
    const goal = state.goals.find((g) => g.id === request.goalId);
    if (!goal || closedRoomGoal(goal.state) || goal.generation !== request.goalGeneration) { request.state = "expired"; request.revision++; }
  }
}
