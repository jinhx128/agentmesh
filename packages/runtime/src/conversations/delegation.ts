import { randomUUID } from "node:crypto";
import { ConversationWorkActionSchema, type Conversation, type ConversationWorkAction, type ConversationWorkOutput } from "@agentmesh/core";
import { ConversationControlError } from "./lifecycle.js";
import { workTerminal } from "./work-status.js";
type Work = NonNullable<Conversation["work"]>[number];
type Turn = NonNullable<Conversation["turns"]>[number];
function reject(code: string): never { throw new ConversationControlError(409, code); }

export function applyConversationWorkActions(value: Conversation, turn: Turn, rawActions: ConversationWorkAction[], outputMessageId: string): void {
  const work = value.work?.find(work => work.goal.id === turn.workItemId);
  if (!work || workTerminal(work.goal.state)) reject("WORK_TERMINAL");
  if (!rawActions.length) return;
  if (work.pendingControl) reject("WORK_WAITING_STOP");
  const bound = turn.taskId ? work.tasks.find(task => task.id === turn.taskId) : undefined;
  const coordinator = work.authority.coordinatorParticipantId === turn.participantId && work.authority.authorityRevision === turn.authorityRevision;
  if (!coordinator && (!bound || bound.ownerId !== turn.participantId || bound.revision !== turn.taskRevision)) reject("WORK_AUTHORITY_CONFLICT");
  if (work.goal.budget.chargedCalls >= work.goal.budget.maxCalls - work.goal.budget.reservedClosingCalls) reject("WORK_DELEGATION_BUDGET");
  const next = structuredClone(work), inputs = next.taskInputs ??= {};
  for (const raw of rawActions) {
    const action = ConversationWorkActionSchema.parse(raw);
    if (action.kind === "task.rework") {
      if (!coordinator) reject("WORK_AUTHORITY_CONFLICT");
      const task = next.tasks.find(task => task.id === action.taskId), metadata = inputs[action.taskId];
      if (!task || !metadata || ["running", "waiting_reply"].includes(task.state)) reject("TASK_REWORK_UNSAFE");
      task.state = "ready"; task.revision++; task.acceptance = null; task.nextStep = action.request;
      metadata.request = action.request; metadata.resultMessageId = null; metadata.dispatchMessageId = null; continue;
    }
    if (next.tasks.length >= 32 || next.tasks.some(task => task.id === action.id) || value.work?.some(other => other.goal.id !== work.goal.id && other.tasks.some(task => task.id === action.id))) reject("TASK_LIMIT_OR_DUPLICATE");
    if (!value.participants.some(member => member.id === action.ownerParticipantId && member.enabled)
      || action.reviewerParticipantId && !value.participants.some(member => member.id === action.reviewerParticipantId && member.enabled)) reject("TASK_PARTICIPANT_INVALID");
    const depth = bound ? (inputs[bound.id]?.depth ?? 0) + 1 : 1;
    if (depth > 3) reject("TASK_DELEGATION_DEPTH");
    next.tasks.push({ id: action.id, goalId: work.goal.id, revision: 0, title: action.title, ownerId: action.ownerParticipantId, reviewerId: action.reviewerParticipantId ?? null,
      reviewBaselineRevision: 0, stale: false, criteria: ["在会话中提交该步骤的文本结果"], required: true, waiver: null, acceptance: null,
      state: action.dependsOn.length ? "waiting_dependency" : "ready", suspended: false, dependsOn: action.dependsOn, waitingOn: [], priority: next.tasks.length, nextStep: action.request });
    inputs[action.id] = { request: action.request, parentTaskId: bound?.id ?? null, inputMessageIds: [...new Set([...(turn.inputMessageIds ?? []), outputMessageId])], resultMessageId: null, depth, dispatchMessageId: null };
  }
  const byId = new Map(next.tasks.map(task => [task.id, task])), visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) reject("TASK_DEPENDENCY_CYCLE");
    const task = byId.get(id); if (!task) reject("TASK_DEPENDENCY_SCOPE");
    visiting.add(id); for (const dependency of task.dependsOn) visit(dependency); visiting.delete(id); visited.add(id);
  };
  for (const task of next.tasks) visit(task.id);
  // Mutate only after every action and the complete graph have passed validation.
  work.tasks = next.tasks; work.taskInputs = inputs;
}

export function scheduleConversationTasks(value: Conversation): boolean {
  if (value.state !== "active" || value.pendingControl || value.transport?.queue.frozen) return false;
  let changed = false;
  for (const work of value.work ?? []) {
    if (work.goal.state !== "active" || work.pendingControl || !work.taskInputs) continue;
    for (const task of work.tasks) {
      const input = work.taskInputs[task.id]; if (!input || !["ready", "waiting_dependency", "in_review"].includes(task.state)) continue;
      const children = work.tasks.filter(child => work.taskInputs?.[child.id]?.parentTaskId === task.id);
      const dependencies = [...task.dependsOn, ...children.map(child => child.id)];
      if (dependencies.some(id => work.tasks.find(task => task.id === id)?.state !== "done")) continue;
      if (input.dispatchMessageId) {
        const previous = value.transport!.messages.find(message => message.id === input.dispatchMessageId);
        if (previous && ["queued", "running", "unknown"].includes(previous.status)) continue;
        if (!["waiting_dependency", "in_review"].includes(task.state)) continue;
        input.dispatchMessageId = null;
      }
      if (work.goal.budget.chargedCalls >= work.goal.budget.maxCalls - work.goal.budget.reservedClosingCalls) {
        work.goal.state = "waiting_user"; task.nextStep = "委派预算已用尽，需要用户处理"; changed = true; break;
      }
      const reviewing = task.state === "in_review";
      const sources = [...new Set([...input.inputMessageIds, ...(reviewing && input.resultMessageId ? [input.resultMessageId] : []), ...dependencies.flatMap(id => work.taskInputs?.[id]?.resultMessageId ? [work.taskInputs[id].resultMessageId!] : [])])];
      const id = randomUUID();
      const owner = reviewing ? task.reviewerId! : task.ownerId!;
      value.transport!.messages.push({ id, sequence: value.transport!.messages.length + 1, text: reviewing ? `复核已提交的步骤文本是否满足以下请求：${input.request}` : input.request, addressedParticipantIds: [owner], effectiveParticipantIds: [owner], primaryRevision: value.primaryRevision,
        status: "queued", internal: true, taskId: task.id, workItemId: work.goal.id, reviewTask: reviewing, createdAt: new Date().toISOString(), inputMessageIds: sources.filter(id => value.transport!.messages.some(message => message.id === id)) });
      input.dispatchMessageId = id; if (!reviewing) task.state = "ready"; changed = true;
    }
    if (work.goal.state === "active" && work.tasks.every(task => task.state === "done") && !work.closingMessageId) {
      const id = randomUUID(), sources = Object.values(work.taskInputs).flatMap(input => input.resultMessageId ? [input.resultMessageId] : []);
      value.transport!.messages.push({ id, sequence: value.transport!.messages.length + 1, text: "根据本工作已提交的步骤结果汇总最终文本成果，并指出尚未验证的内容。", addressedParticipantIds: [work.authority.coordinatorParticipantId], primaryRevision: value.primaryRevision,
        status: "queued", internal: true, workItemId: work.goal.id, createdAt: new Date().toISOString(), inputMessageIds: sources.filter(id => value.transport!.messages.some(message => message.id === id)) });
      work.closingMessageId = id; changed = true;
    }
  }
  return changed;
}

export function assertConversationTaskTurn(value: Conversation, turn: Turn) {
  const work = value.work?.find(work => work.goal.id === turn.workItemId);
  const task = work?.tasks.find(task => task.id === turn.taskId), input = turn.taskId ? work?.taskInputs?.[turn.taskId] : undefined;
  if (!task || !input || (turn.reviewTask ? task.reviewerId : task.ownerId) !== turn.participantId || task.revision !== turn.taskRevision) reject('TASK_OWNERSHIP_CONFLICT');
  return { task, input };
}

export function settleConversationTask(value: Conversation, turn: Turn, state: string, outputMessageId: string | null, output?: ConversationWorkOutput): void {
  const work = value.work?.find(work => work.goal.id === turn.workItemId);
  if (!work || !turn.taskId) return;
  const { task, input } = assertConversationTaskTurn(value, turn);
  if (state === "unknown") return;
  if (state !== "succeeded" || !outputMessageId) { task.state = state === "cancelled" ? "interrupted" : "failed"; task.revision++; return; }
  if (turn.reviewTask) {
    if (!output?.review) reject("TASK_REVIEW_EVIDENCE_REQUIRED");
    task.revision++;
    if (output.review === "pass") { task.state = "done"; task.acceptance = { acceptedBy: turn.participantId, criteria: task.criteria, evidence: [{ kind: "message", id: outputMessageId }], sequence: value.transport!.events.length + 1 }; }
    else {
      task.state = "needs_revision"; task.nextStep = "复核提出修改，等待协调者返工指令";
      value.transport!.messages.push({ id: randomUUID(), sequence: value.transport!.messages.length + 1, text: `步骤 ${task.id} 的复核要求修改，请根据复核结果明确安排返工。`, addressedParticipantIds: [work.authority.coordinatorParticipantId], primaryRevision: value.primaryRevision, status: "queued", internal: true, workItemId: work.goal.id, inputMessageIds: [outputMessageId], createdAt: new Date().toISOString() });
    }
    return;
  }
  input.resultMessageId = outputMessageId;
  const children = work.tasks.filter(child => work.taskInputs?.[child.id]?.parentTaskId === task.id);
  if (children.some(child => child.state !== "done")) { task.state = "waiting_dependency"; return; }
  task.state = output?.disposition === "wait" ? "waiting_user" : task.reviewerId ? "in_review" : "done"; task.revision++;
  if (task.state === "waiting_user") work.goal.state = "waiting_user";
  if (task.state === "done") task.acceptance = { acceptedBy: "runtime", criteria: task.criteria, evidence: [{ kind: "message", id: outputMessageId }], sequence: value.transport!.events.length + 1 };
}
