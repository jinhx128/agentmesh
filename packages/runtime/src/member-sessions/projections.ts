import { RoomOverviewSchema, roomControlBlocksWork, type RoomOverview, type RoomState } from "@agentmesh/core";
import { activeRoomTurn, pendingRoomControl } from "./tasks.js";

export function projectRoomOverview(state: RoomState): RoomOverview {
  const goal = state.goals.find((g) => g.id === state.room.currentGoalId);
  const tasks = state.tasks.filter((t) => t.goalId === goal?.id);
  const turns = state.turns.filter((t) => t.goalId === (goal?.id ?? null));
  const controls = state.controlRequests.filter((r) => pendingRoomControl(r.state));
  const placement = (task: RoomState["tasks"][number]) => controls.some((r) => r.state === "waiting_assignment" && roomControlBlocksWork(state, r, { goalId: task.goalId, taskId: task.id, memberId: task.ownerId ?? "user" }));
  const blocked = tasks.filter((t) => !["done", "cancelled"].includes(t.state) && (placement(t) || (!t.suspended && (["waiting_reply", "waiting_dependency", "waiting_user"].includes(t.state) || t.waitingOn.length > 0))));
  const status: RoomOverview["state"] = state.room.state === "archived" ? "archived" : controls.some((r) => r.state === "waiting_stop") ? "stopping" : controls.some((r) => ["waiting_assignment", "waiting_reconcile"].includes(r.state)) ? "waiting_user" : goal?.state === "paused" ? "paused" : goal?.state === "waiting_user" ? "waiting_user" : goal?.state === "ready_for_user" ? "ready_for_user" : goal ? "active" : "idle";
  return RoomOverviewSchema.parse({
    schemaVersion: 1, roomId: state.room.id, title: state.room.title, revision: state.room.revision, cursor: state.room.sequence, currentGoalId: goal?.id ?? null, state: status,
    members: state.members.map((member) => {
      const owned = tasks.filter((task) => task.ownerId === member.id);
      const pending = owned.filter((task) => !["done", "cancelled"].includes(task.state));
      const needsPlacement = pending.some(placement);
      const turn = turns.find((turn) => turn.memberId === member.id && activeRoomTurn(turn.state));
      const queued = state.outbox.filter((item) => item.memberId === member.id && item.goalId === goal?.id && item.state === "queued").length;
      const waitingOn = pending.flatMap((task) => task.waitingOn);
      let status: RoomOverview["members"][number]["status"] = "idle";
      if (!member.enabled) status = "disabled";
      else if (turn) status = turn.state === "stopping" ? "stopping" : "running";
      else if (turns.some((t) => t.memberId === member.id && t.state === "interrupted" && !t.reconciliation)) status = "interrupted";
      else if (needsPlacement) status = "waiting_user";
      else if (pending.some((t) => t.state === "failed")) status = "failed";
      else if (goal?.state === "paused" || pending.some((t) => t.suspended)) status = "paused";
      else if (waitingOn.some((w) => ["grant", "action_request"].includes(w.kind))) status = "waiting_grant";
      else if (waitingOn.some((w) => ["resource", "material"].includes(w.kind))) status = "waiting_resource";
      else if (owned.some((t) => t.state === "waiting_user")) status = "waiting_user";
      else if (owned.some((t) => t.state === "waiting_dependency")) status = "waiting_dependency";
      else if (owned.some((t) => t.state === "waiting_reply")) status = "waiting_reply";
      else if (queued || turns.some((t) => t.memberId === member.id && t.state === "queued")) status = "queued";
      return { id: member.id, name: member.name, agentId: member.agentId, responsibility: member.responsibility, enabled: member.enabled, status,
        taskIds: owned.map((t) => t.id), activeTurnId: turn?.id ?? null, queued, waitingOn, nextStep: needsPlacement ? "等待用户安置任务" : pending.find((t) => t.nextStep)?.nextStep ?? null, lastActivityAt: null };
    }),
    taskCounts: { total: tasks.length, done: tasks.filter((t) => t.state === "done").length, running: tasks.filter((t) => t.state === "running").length, blocked: blocked.length },
    attention: {
      decisions: state.decisions.filter((d) => d.goalId === goal?.id && d.state === "pending").length,
      grants: state.actionRequests.filter((r) => r.goalId === goal?.id && r.state === "pending").length,
      blockedTasks: blocked.length,
      failures: tasks.filter((t) => t.state === "failed").length + state.outbox.filter((o) => o.goalId === goal?.id && o.state === "failed").length + state.materialRequests.filter((r) => r.goalId === goal?.id && r.state === "failed").length,
      interrupted: turns.filter((t) => t.state === "interrupted" && !t.reconciliation).length,
      budget: goal && (goal.budget.chargedCalls >= goal.budget.maxCalls || goal.budget.activeElapsedMs >= goal.budget.activeDurationMs) ? 1 : 0,
    },
    deliveryIds: goal?.deliveries.map((d) => d.id) ?? [], unreadChanges: state.room.sequence - state.room.viewSequence,
  });
}
