import { roomControlBlocksWork, roomExecutionIsUnresolved, type RoomState } from '@agentmesh/core';
/** Read-side eligibility mirrors the write guard; the transaction rechecks it. */
export function unspawnedRetryIssue(state:RoomState,turn:RoomState['turns'][number]):string|null {
  if(turn.state!=='failed'||!turn.preflightFailure?.unspawned||turn.invocationStartedRef||turn.invocationResultRef)return '仅确认未启动的失败可直接重试，其他结果须先核对';
  let ancestor=turn,retries=0;const seen=new Set<string>();
  while(ancestor.retryOfTurnId){if(seen.has(ancestor.id))return '重试链无效';seen.add(ancestor.id);retries++;const next=state.turns.find(t=>t.id===ancestor.retryOfTurnId);if(!next)return '重试来源丢失';ancestor=next;}
  if(retries>=3)return '本次消息已重试3次，请先解决失败原因，再明确新交办';
  if(state.room.state!=='open')return '会话已关闭，请先恢复';
  if(!state.members.some(m=>m.id===turn.memberId&&m.enabled))return '成员已停用，请先处理成员状态';
  const goal=state.goals.find(g=>g.id===turn.goalId),snapshot=state.contextSnapshots.find(s=>s.id===turn.contextSnapshotId);
  if(turn.goalId&&(!goal||goal.state!=='active'||state.room.currentGoalId!==goal.id||snapshot?.goalGeneration!==goal.generation))return '原目标当前不能重试，请先继续目标或另行交办';
  if(state.turns.some(t=>t.id!==turn.id&&t.memberId===turn.memberId&&(['queued','starting','running','stopping'].includes(t.state)||t.state==='interrupted'&&!t.reconciliation)))return '成员还有活动或未核对的调用';
  if(state.executions.some(e=>(e.memberId===turn.memberId||turn.taskId&&e.taskId===turn.taskId)&&roomExecutionIsUnresolved(e)))return '成员还有待核对的文件或工作流执行';
  if(state.controlRequests.some(r=>roomControlBlocksWork(state,r,turn)))return '回合仍有待处理控制';
  const task=state.tasks.find(t=>t.id===turn.taskId);
  if(task&&(task.suspended||['done','cancelled'].includes(task.state)))return '任务已暂停或结束';
  if(task&&turn.purpose==='execute'&&task.ownerId!==turn.memberId)return '任务负责人已变化';
  if(goal&&(goal.budget.activeElapsedMs>=goal.budget.activeDurationMs||goal.budget.chargedCalls>=goal.budget.maxCalls-(turn.purpose==='summarize'?0:goal.budget.reservedClosingCalls)))return '调用预算不足，请先处理预算';
  return null;
}
