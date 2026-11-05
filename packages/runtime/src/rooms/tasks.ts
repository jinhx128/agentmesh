import { isRoomTaskTransitionAllowed, roomControlBlocksWork, roomExecutionIsUnresolved, roomValidArtifactReview, type RoomState, type RoomUserCommand } from "@agentmesh/core";
import { roomAcceptanceEvidenceIsStale } from "./context-sources.js";

type Task = RoomState["tasks"][number];
export class RoomCommandError extends Error {
  constructor(message: string, readonly entityId: string | null = null, readonly entityRevision: number | null = null, readonly status: "rejected" | "unsupported" = "rejected", readonly failureCode?: "stale_revision") { super(message); }
}
export const activeRoomTurn = (state: string) => ["starting", "running", "stopping"].includes(state);
export const closedRoomGoal = (state: string) => ["completed", "cancelled", "failed"].includes(state);
export const pendingRoomControl = (state: string) => !["applied", "cancelled"].includes(state);
export function roomTask(state: RoomState, id: string, expectedRevision?: number): Task {
  const task = state.tasks.find((item) => item.id === id);
  if (!task) throw new RoomCommandError("任务不存在", id);
  if (expectedRevision !== undefined && task.revision !== expectedRevision) throw new RoomCommandError("任务版本已变化，请刷新后重试", id, task.revision, "rejected", "stale_revision");
  return task;
}
export function enabledRoomMember(state: RoomState, id: string): RoomState["members"][number] {
  const member = state.members.find((item) => item.id === id && item.enabled);
  if (!member) throw new RoomCommandError("成员不存在或已停用", id);
  return member;
}
export function validateRoomAssignment(state: RoomState, ownerId: string, reviewerId: string | null): void {
  enabledRoomMember(state, ownerId);
  if (reviewerId) { enabledRoomMember(state, reviewerId); if (ownerId === reviewerId) throw new RoomCommandError("复核者必须独立于负责人"); }
}
export function updateRoomDependencies(state: RoomState, task: Task, dependsOn: string[]): void {
  for (const id of dependsOn) if (id === task.id || roomTask(state, id).goalId !== task.goalId) throw new RoomCommandError("依赖不能跨目标或指向自身", task.id, task.revision);
  const seen = new Set<string>();
  const walk = (id: string): void => {
    if (id === task.id) throw new RoomCommandError("任务依赖形成循环", task.id, task.revision);
    if (seen.has(id)) return; seen.add(id);
    for (const next of roomTask(state, id).dependsOn) walk(next);
  };
  dependsOn.forEach(walk); task.dependsOn = dependsOn;
}
export function roomTaskReadyState(state: RoomState, task: Task): Task["state"] {
  if (!task.ownerId) return "todo";
  if (task.waitingOn.length) return "waiting_user";
  return task.dependsOn.every((id) => { const dependency = roomTask(state, id); return !!dependency.waiver || (dependency.state === "done" && !dependency.stale); }) ? "ready" : "waiting_dependency";
}
export function canAutoAcceptRoomTask(state: RoomState, task: Task): boolean {
  if (state.artifactVersions.some(v => v.taskId === task.id && v.executionBinding)) return false;
  return state.room.state==="open"&&state.room.currentGoalId===task.goalId&&state.goals.some(g=>g.id===task.goalId&&g.state==="active")
    &&!task.suspended&&!task.waitingOn.length&&state.members.some(m=>m.id===task.ownerId&&m.enabled)
    &&task.dependsOn.every(id=>state.tasks.some(d=>d.id===id&&(!!d.waiver||(d.state==="done"&&!d.stale))))
    &&!state.executions.some(execution=>execution.taskId===task.id&&roomExecutionIsUnresolved(execution))
    &&!state.controlRequests.some(r=>roomControlBlocksWork(state,r,{goalId:task.goalId,taskId:task.id,memberId:task.ownerId!}));
}
export function acceptRoomTask(state: RoomState, task: Task, actorId: string, evidence: NonNullable<Task["acceptance"]>["evidence"], sequence: number): void {
  if (state.executions.some(execution => execution.taskId === task.id && roomExecutionIsUnresolved(execution))) throw new RoomCommandError("执行尚未结束或核对，不能验收任务", task.id, task.revision);
  if (["done", "cancelled"].includes(task.state)) throw new RoomCommandError("已结束任务不能重新验收", task.id, task.revision);
  if (actorId !== "user" && !task.completionCondition && !isRoomTaskTransitionAllowed(task.state, "done")) throw new RoomCommandError("任务尚未进入可验收状态", task.id, task.revision);
  if (state.turns.some((turn) => turn.taskId === task.id && activeRoomTurn(turn.state))) throw new RoomCommandError("回合尚未退出，不能验收任务", task.id, task.revision);
  if (state.turns.some((turn) => turn.taskId === task.id && turn.state === "interrupted" && !turn.reconciliation)) throw new RoomCommandError("先核对中断回合再验收任务", task.id, task.revision);
  if (evidence.some(ref => roomAcceptanceEvidenceIsStale(state, ref))) throw new RoomCommandError("验收证据的依据已变更，请重新复核", task.id, task.revision);
  if (!evidence.length || evidence.some((ref) => {
    const source = ref.kind === "message" ? state.messages.find((m) => m.id === ref.id && m.taskId === task.id && ["message", "reply"].includes(m.kind))
      : ref.kind === "artifact" ? state.artifactVersions.find((a) => a.id === ref.id && a.taskId === task.id && !a.stale && !a.branch && [...state.artifactVersions].reverse().find(v => v.artifactId === a.artifactId && !v.branch)?.id === a.id)
        : state.recordedDecisions.find((d) => d.id === ref.id) ?? state.decisions.find((d) => d.id === ref.id && d.state === "resolved" && d.blockedTaskIds.includes(task.id));
    return !source || source.goalId !== task.goalId;
  })) throw new RoomCommandError("任务验收缺少本任务的有效证据", task.id, task.revision);
  // Free-text criteria cannot be proved by a member citing its own conversation.
  // Until a structured coordination policy is supplied, the user accepts these
  // tasks explicitly; artifact automation requires a matching independent review.
  if (task.completionCondition) {
    const condition = task.completionCondition, goal = state.goals.find(g => g.id === task.goalId)!;
    const satisfies = condition.kind === "reply" ? evidence.some(ref => ref.kind === "message" && state.messages.some(m => m.id === ref.id && m.inReplyTo === condition.questionId && m.authorId === condition.responderId && m.goalId === task.goalId && m.taskId === task.id && m.goalGeneration === goal.generation && m.deliveryState !== "cancelled"))
      : evidence.some(ref => ref.kind === "decision" && ref.id === condition.decisionId && state.decisions.some(d => d.id === ref.id && d.goalId === task.goalId && d.blockedTaskIds.includes(task.id) && d.state === "resolved"));
    if (!satisfies) throw new RoomCommandError("证据不满足已声明的协调答复或决定条件", task.id, task.revision);
  }
  if (actorId !== "user" && !task.reviewerId && !task.completionCondition) throw new RoomCommandError("该任务需要用户按验收条件采纳证据", task.id, task.revision);
  if (task.reviewerId) {
    const reviewed = evidence.some((ref) => ref.kind === "artifact" && roomValidArtifactReview(state, ref.id)?.verdict === "pass");
    if (!reviewed) throw new RoomCommandError("任务需要对应版本的独立复核", task.id, task.revision);
  }
  task.state = "done"; task.waitingOn = []; task.nextStep = null;
  task.acceptance = { acceptedBy: actorId, criteria: [...task.criteria], evidence, sequence };
  task.revision++;
}
export function applyRoomTaskUpdate(state: RoomState, task: Task, command: Extract<RoomUserCommand, { type: "task.update" }>): void {
  if (state.turns.some((turn) => turn.taskId === task.id && turn.state === "interrupted" && !turn.reconciliation)) throw new RoomCommandError("先核对中断回合再更改任务状态", task.id, task.revision);
  if (command.state === "running" || activeRoomTurn(state.turns.find((turn) => turn.taskId === task.id && activeRoomTurn(turn.state))?.state ?? "")) throw new RoomCommandError("运行状态只能由可信回合开始或结束事务更新", task.id, task.revision);
  if (!isRoomTaskTransitionAllowed(task.state, command.state)) throw new RoomCommandError("不允许的任务状态转换", task.id, task.revision);
  if (command.state === "done") throw new RoomCommandError("完成任务需要验收证据", task.id, task.revision);
  task.state = command.state; task.nextStep = command.reason; task.revision++;
}
