import { randomUUID } from "node:crypto";
import { roomExecutionIsUnresolved, type RoomState } from "@agentmesh/core";
import { RoomCommandError, activeRoomTurn } from "./tasks.js";
import type { RoomEventDraft } from "./store.js";

export function roomGoalElapsedMs(goal:RoomState["goals"][number],now:number):number {
  return goal.budget.activeElapsedMs+(goal.state==="active"&&goal.budget.activeSince?Math.max(0,now-Date.parse(goal.budget.activeSince)):0);
}

/** Called before mutation and after state transitions with the same timestamp.
 * A backwards wall clock never charges twice when it catches up. */
export function accountRoomBudgets(state:RoomState,now:number):void {
  for(const goal of state.goals) {
    const budget=goal.budget;
    if(goal.state!=="active") {delete budget.activeSince;continue;}
    const since=budget.activeSince?Date.parse(budget.activeSince):now;
    budget.activeElapsedMs=roomGoalElapsedMs(goal,now);
    budget.activeSince=new Date(Math.max(now,since)).toISOString();
  }
}

export function settleRoomBudgets(before:RoomState,state:RoomState,events:RoomEventDraft[]):void {
  for(const goal of state.goals) {
    if(goal.state!=="active")continue;
    const budget=goal.budget,previous=before.goals.find(g=>g.id===goal.id)?.budget;
    const usage=(b:typeof budget)=>Math.max(b.chargedCalls/b.maxCalls,b.activeElapsedMs/b.activeDurationMs);
    if(usage(budget)>=0.8&&(!previous||usage(previous)<0.8))events.push({id:randomUUID(),type:"budget.changed",actorId:"user",entityId:goal.id,goalId:goal.id,message:"目标预算已用到 80%，将保留额度汇总已有结果"});
    const deadline=budget.activeElapsedMs>=budget.activeDurationMs;
    if(deadline)for(const turn of state.turns.filter(t=>t.goalId===goal.id&&t.state==="queued")) {
      turn.state="cancelled";
      events.push({id:randomUUID(),type:"turn.changed",actorId:"user",entityId:turn.id,goalId:goal.id,message:"活动时长到限，取消尚未启动的继续回合"});
    }
    const occupied=state.turns.filter(t=>t.goalId===goal.id&&(activeRoomTurn(t.state)||t.state==="queued"||(t.state==="interrupted"&&!t.reconciliation)));
    if(deadline)for(const turn of occupied)if(["starting","running"].includes(turn.state)) {
      turn.state="stopping";
      events.push({id:randomUUID(),type:"turn.changed",actorId:"user",entityId:turn.id,goalId:goal.id,message:"活动时长到限，等待确认进程停止"});
    }
    const closing=state.turns.find(t=>t.id===budget.closingTurnId);
    const finishedClosing=closing&&!activeRoomTurn(closing.state);
    const noCalls=budget.chargedCalls>=budget.maxCalls || (budget.chargedCalls>=budget.maxCalls-budget.reservedClosingCalls&&!state.room.coordinatorId);
    if(!occupied.length&&!state.executions.some(e=>e.goalId===goal.id&&roomExecutionIsUnresolved(e))&&(deadline||finishedClosing||noCalls)) {
      goal.state="waiting_user";goal.revision++;
      delete budget.activeSince;
      events.push({id:randomUUID(),type:"budget.changed",actorId:"user",entityId:goal.id,goalId:goal.id,message:deadline?"活动时长已到限，保留已有结果；等待用户扩充预算后继续":"目标调用额度已进入收尾或用尽，保留已有结果；等待用户扩充预算后继续"});
    }
  }
}

/** The caller commits the attempt and this charge in the same transaction.
 * A reserved attempt remains charged even if the process never spawns. */
export function reserveRoomCall(state: RoomState, goalId: string, memberId: string, closing = false, exceptExecutionId?: string): string {
  const goal = state.goals.find(g => g.id === goalId);
  if (!goal || goal.state !== "active" || state.room.currentGoalId !== goal.id || state.room.state !== "open") throw new RoomCommandError("目标当前不能启动调用");
  if (closing && memberId !== state.room.coordinatorId) throw new RoomCommandError("收尾额度仅主持可用");
  const budget = goal.budget, limit = budget.maxCalls - (closing ? 0 : budget.reservedClosingCalls);
  if (state.executions.some(e => e.id !== exceptExecutionId && e.memberId === memberId && roomExecutionIsUnresolved(e))) throw new RoomCommandError("成员仍有未结束或待核对的执行");
  if (budget.chargedCalls >= limit || budget.activeElapsedMs >= budget.activeDurationMs) throw new RoomCommandError("目标调用或活动时长预算已到限");
  if (state.turns.filter(t => t.goalId === goalId && (activeRoomTurn(t.state) || t.state === "queued" || (t.state === "interrupted" && !t.reconciliation))).length + state.executions.filter(e => e.id !== exceptExecutionId && e.goalId === goalId && roomExecutionIsUnresolved(e)).length >= budget.maxConcurrency) throw new RoomCommandError("目标并发额度已满");
  budget.chargedCalls++;
  return new Date().toISOString();
}
