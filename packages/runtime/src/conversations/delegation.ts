import { randomUUID } from "node:crypto";
import { ConversationWorkActionSchema, type Conversation, type ConversationWorkAction, type ConversationWorkOutput } from "@agentmesh/core";
import { ConversationControlError } from "./lifecycle.js";
import { workTerminal } from "./work-status.js";
type Work = NonNullable<Conversation["work"]>[number];
type Turn = NonNullable<Conversation["turns"]>[number];
type Message = NonNullable<Conversation["transport"]>["messages"][number];
function reject(code: string): never { throw new ConversationControlError(409, code); }

/** Records a failed execution or review on its step. A failed review keeps the submitted result:
 * the step stays in_review so only the review is repeated, never a side-effecting execution. */
function markTaskFailure(work: Work, task: Work["tasks"][number], review: boolean, code?: string | null): void {
  if (review) { if (task.state !== "in_review") task.state = "in_review"; }
  else { task.state = "failed"; task.revision++; }
  const input = work.taskInputs?.[task.id];
  if (input) input.failure = { taskRevision: task.revision, stage: review ? "review" : "execute", noticeMessageId: null, ...(code ? { code } : {}) };
}

/** A failure the executor learned outside settleConversationTask: rejected actions, a settled unknown, preflight. */
export function recordTaskFailure(value: Conversation, turn: Turn, code?: string | null): void {
  const work = value.work?.find(work => work.goal.id === turn.workItemId);
  const task = work && turn.taskId ? work.tasks.find(task => task.id === turn.taskId) : undefined;
  if (!work || !task || (turn.reviewTask ? task.reviewerId : task.ownerId) !== turn.participantId) return;
  markTaskFailure(work, task, !!turn.reviewTask, code);
}

/** A dispatched step whose call never started; the dispatch message identifies the step it failed. */
export function recordTaskFailureByMessage(value: Conversation, message: Message, code?: string | null): void {
  const work = value.work?.find(work => work.goal.id === message.workItemId);
  const task = work && message.taskId ? work.tasks.find(task => task.id === message.taskId) : undefined;
  const input = work && message.taskId ? work.taskInputs?.[message.taskId] : undefined;
  const recipient = (message.effectiveParticipantIds ?? message.addressedParticipantIds)[0];
  if (!work || !task || !input || input.dispatchMessageId !== message.id || (message.reviewTask ? task.reviewerId : task.ownerId) !== recipient) return;
  markTaskFailure(work, task, !!message.reviewTask, code);
}

export function applyConversationWorkActions(value: Conversation, turn: Turn, rawActions: ConversationWorkAction[], outputMessageId: string): void {
  const work = value.work?.find(work => work.goal.id === turn.workItemId);
  if (!work || workTerminal(work.goal.state)) reject("WORK_TERMINAL");
  if (!rawActions.length) return;
  if (work.pendingControl) reject("WORK_WAITING_STOP");
  const bound = turn.taskId ? work.tasks.find(task => task.id === turn.taskId) : undefined;
  const coordinator = work.authority.coordinatorParticipantId === turn.participantId && work.authority.authorityRevision === turn.authorityRevision;
  if (!coordinator && (!bound || bound.ownerId !== turn.participantId || bound.revision !== turn.taskRevision)) reject("WORK_AUTHORITY_CONFLICT");
  if (work.goal.budget.chargedCalls >= work.goal.budget.maxCalls - work.goal.budget.reservedClosingCalls) reject("WORK_DELEGATION_BUDGET");
  const next = structuredClone(work), inputs = next.taskInputs ??= {}, cancelled: Message[] = [];
  for (const raw of rawActions) {
    const action = ConversationWorkActionSchema.parse(raw);
    if (action.kind === "task.rework") {
      if (!coordinator) reject("WORK_AUTHORITY_CONFLICT");
      const task = next.tasks.find(task => task.id === action.taskId), metadata = inputs[action.taskId];
      if (!task || !metadata || ["running", "waiting_reply"].includes(task.state)
        || action.expectedTaskRevision !== undefined && action.expectedTaskRevision !== task.revision) reject("TASK_REWORK_UNSAFE");
      // A call that is actually running owns the step; a merely queued dispatch is replaced.
      const live = metadata.dispatchMessageId ? value.transport?.messages.find(message => message.id === metadata.dispatchMessageId) : undefined;
      if (live?.status === "running" || live?.status === "unknown"
        || value.turns?.some(turn => turn.taskId === task.id && ["starting", "running", "unknown"].includes(turn.state))) reject("TASK_REWORK_UNSAFE");
      if (action.ownerParticipantId && !value.participants.some(participant => participant.id === action.ownerParticipantId && participant.enabled)) reject("TASK_PARTICIPANT_INVALID");
      // A failed review keeps the submitted result: repeat the review unless the owner is replaced.
      const retryReview = !action.ownerParticipantId && !!metadata.failure && metadata.failure.taskRevision === task.revision && metadata.failure.stage === "review" && !!task.reviewerId;
      if (action.ownerParticipantId) task.ownerId = action.ownerParticipantId;
      task.state = retryReview ? "in_review" : "ready"; task.revision++; task.acceptance = null; task.nextStep = action.request;
      metadata.request = action.request; metadata.dispatchMessageId = null; delete metadata.failure;
      if (!retryReview) metadata.resultMessageId = null;
      if (live?.status === "queued") cancelled.push(live);
      continue;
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
  for (const message of cancelled) message.status = "cancelled";
}

export function scheduleConversationTasks(value: Conversation): boolean {
  if (value.state !== "active" || value.pendingControl || value.transport?.queue.frozen) return false;
  let changed = false;
  for (const work of value.work ?? []) {
    if (work.goal.state !== "active" || work.pendingControl || !work.taskInputs) continue;
    for (const task of work.tasks) {
      const input = work.taskInputs[task.id]; if (!input || !["ready", "waiting_dependency", "in_review"].includes(task.state)) continue;
      // A step waiting for the coordinator's disposition is not dispatched again as it is.
      if (input.failure && input.failure.taskRevision === task.revision) continue;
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
    // A failed step returns once to the coordinator with its evidence; without a disposition the
    // work stops and waits for the user instead of dying or retrying silently.
    const messages = value.transport!.messages;
    const pending = work.tasks.flatMap(task => {
      const input = work.taskInputs?.[task.id], failure = input?.failure;
      if (!input || !failure) return [];
      if (failure.taskRevision !== task.revision) { delete input.failure; changed = true; return []; }
      return [{ task, input, failure }];
    });
    if (pending.length) {
      const needNotice = pending.filter(item => !item.failure.noticeMessageId);
      const noticeInFlight = pending.some(item => {
        if (!item.failure.noticeMessageId) return false;
        const notice = messages.find(message => message.id === item.failure.noticeMessageId);
        return !!notice && ["queued", "running", "unknown"].includes(notice.status);
      });
      const coordinatorBusy = messages.some(message => message.workItemId === work.goal.id && !message.taskId && !message.senderParticipantId && ["queued", "running", "unknown"].includes(message.status));
      const nonClosingLimit = work.goal.budget.maxCalls - work.goal.budget.reservedClosingCalls;
      if (needNotice.length && !noticeInFlight && !coordinatorBusy) {
        if (work.goal.budget.chargedCalls >= nonClosingLimit) {
          // Only the closing call is left: the failures cannot be worked again.
          work.goal.state = "waiting_user"; work.goal.revision++;
          for (const item of pending) if (item.task.state !== "done") item.task.nextStep = "步骤失败，调用预算不足，需要用户处理";
          changed = true;
        } else {
          const names = new Map(value.participants.map(participant => [participant.id, participant.name]));
          const id = randomUUID();
          const evidence = pending.map(({ task, input, failure }) => {
            const who = names.get(task.ownerId ?? "") ?? task.ownerId ?? "未知成员";
            return `- ${task.id}（${task.title}，第 ${task.revision} 版）${failure.stage === "review" ? "复核失败" : "执行失败"}${failure.code ? `：${failure.code}` : ""}；执行人 ${who}${failure.stage === "review" && input.resultMessageId ? `；已提交结果 ${input.resultMessageId}` : ""}`;
          });
          messages.push({ id, sequence: messages.length + 1, addressedParticipantIds: [work.authority.coordinatorParticipantId], primaryRevision: value.primaryRevision,
            text: `以下步骤失败，需要你处置：\n${evidence.join("\n")}\n用 task.rework 处理失败步骤（expectedTaskRevision 取上面的版本号；ownerParticipantId 可指定接手人，包括你自己），或说明无法完成的原因。不要重跑已完成的步骤。`,
            status: "queued", internal: true, workItemId: work.goal.id, createdAt: new Date().toISOString(),
            inputMessageIds: [...new Set(pending.flatMap(({ input }) => [input.dispatchMessageId, input.resultMessageId].filter((value): value is string => !!value)))].filter(id => messages.some(message => message.id === id)) });
          for (const item of pending) item.failure.noticeMessageId = id;
          changed = true;
        }
      } else if (!needNotice.length && !noticeInFlight && !coordinatorBusy) {
        // The coordinator answered without resolving the failure: leave it to the user.
        work.goal.state = "waiting_user"; work.goal.revision++;
        for (const item of pending) if (item.task.state !== "done") item.task.nextStep = "步骤失败，等待用户处理";
        changed = true;
      }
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

export function settleConversationTask(value: Conversation, turn: Turn, state: string, outputMessageId: string | null, output?: ConversationWorkOutput, code?: string | null): void {
  const work = value.work?.find(work => work.goal.id === turn.workItemId);
  if (!work || !turn.taskId) return;
  const { task, input } = assertConversationTaskTurn(value, turn);
  if (state === "unknown") return;
  if (state !== "succeeded" || !outputMessageId) {
    // A cancelled step is the user's choice, not a failure to hand back.
    if (state === "cancelled") { task.state = "interrupted"; task.revision++; return; }
    markTaskFailure(work, task, !!turn.reviewTask, code ?? undefined);
    return;
  }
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
