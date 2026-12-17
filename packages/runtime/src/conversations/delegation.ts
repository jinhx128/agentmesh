import { randomUUID } from "node:crypto";
import { ConversationWorkActionSchema, type Conversation, type ConversationWorkAction, type ConversationWorkOutput } from "@agentmesh/core";
import { ConversationControlError } from "./lifecycle.js";
import { hasCancelledDecisionTask, reactivateWorkTasks, workTerminal } from "./work-status.js";
import { messageHadSessionDecisionReplace, pendingSessionDecisionForMessage, pendingSessionDecisions, unresolvedSessionDecisions } from "./session-decisions.js";
import { abandonSessionDecision, releaseQueuedWorkMessages } from "./session-decision-cleanup.js";
import { closingInputMessageIds } from "./work-controls.js";
import { settleExhaustedWorkBudget, workBudgetExhausted } from "./work-state.js";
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
  let reopenedTask = false;
  for (const raw of rawActions) {
    const action = ConversationWorkActionSchema.parse(raw);
    if (action.kind === "task.rework") {
      reopenedTask = true;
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
      metadata.request = action.request; metadata.dispatchMessageId = null; delete metadata.failure; delete metadata.cancelledDecision;
      if (!retryReview) metadata.resultMessageId = null;
      if (live?.status === "queued") cancelled.push(live);
      continue;
    }
    if (next.tasks.length >= 32 || next.tasks.some(task => task.id === action.id) || value.work?.some(other => other.goal.id !== work.goal.id && other.tasks.some(task => task.id === action.id))) reject("TASK_LIMIT_OR_DUPLICATE");
    if (!value.participants.some(member => member.id === action.ownerParticipantId && member.enabled)
      || action.reviewerParticipantId && !value.participants.some(member => member.id === action.reviewerParticipantId && member.enabled)) reject("TASK_PARTICIPANT_INVALID");
    const depth = bound ? (inputs[bound.id]?.depth ?? 0) + 1 : 1;
    if (depth > 3) reject("TASK_DELEGATION_DEPTH");
    reopenedTask = true;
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
  // Reopening a step invalidates any closing summary that started before its new result.
  if (reopenedTask && work.closingMessageId) {
    const closing = value.transport?.messages.find(message => message.id === work.closingMessageId);
    if (closing?.status === "queued") closing.status = "cancelled";
    work.closingMessageId = null;
  }
  // Rework replaces the assignment; choices tied to the old task revision or owner can no longer apply.
  for (const record of unresolvedSessionDecisions(value)) {
    if (record.workItemId !== work.goal.id || !record.taskId) continue;
    const task = work.tasks.find(item => item.id === record.taskId);
    if (!task || task.revision !== record.taskRevision || (record.reviewTask ? task.reviewerId : task.ownerId) !== record.participantId) {
      abandonSessionDecision(value, record, "superseded", "drop");
    }
  }
}

function reviewOutputMessageId(value: Conversation, work: Work, task: Work["tasks"][number]): string | undefined {
  const input = work.taskInputs?.[task.id];
  const dispatch = input?.dispatchMessageId ? value.transport?.messages.find(message => message.id === input.dispatchMessageId) : undefined;
  return dispatch?.deliveries?.filter(delivery => delivery.participantId === task.reviewerId && delivery.outputMessageId).at(-1)?.outputMessageId ?? undefined;
}

function queueReviewReworkNotice(value: Conversation, work: Work, task: Work["tasks"][number], reviewOutputId?: string): boolean {
  if (task.state !== "needs_revision") return false;
  const reviewId = reviewOutputId ?? reviewOutputMessageId(value, work, task);
  const text = `步骤 ${task.id} 的复核要求修改，请根据复核结果明确安排返工。`;
  const messages = value.transport!.messages;
  if (reviewId && messages.some(message => message.workItemId === work.goal.id && !message.senderParticipantId && message.text === text
    && message.status !== "cancelled" && message.inputMessageIds?.includes(reviewId))) return false;
  if (!reviewId && messages.some(message => message.workItemId === work.goal.id && !message.senderParticipantId && message.text === text && message.status !== "cancelled")) return false;
  messages.push({ id: randomUUID(), sequence: messages.length + 1, text, addressedParticipantIds: [work.authority.coordinatorParticipantId], primaryRevision: value.primaryRevision, status: "queued", internal: true, workItemId: work.goal.id, inputMessageIds: reviewId ? [reviewId] : [], createdAt: new Date().toISOString() });
  return true;
}

export function scheduleConversationTasks(value: Conversation): boolean {
  if (value.state !== "active" || value.pendingControl || value.transport?.queue.frozen) return false;
  let changed = false;
  for (const work of value.work ?? []) {
    if (work.pendingControl) continue;
    if (work.goal.state === "waiting_user") {
      const messages = value.transport?.messages ?? [];
      const closing = work.closingMessageId ? messages.find(message => message.id === work.closingMessageId) : undefined;
      const closingChoice = !!closing && !!pendingSessionDecisionForMessage(value, closing.id);
      const closingLive = !!closing && ["queued", "running", "unknown"].includes(closing.status);
      // A live closing or its answerable choice may still spend the closing reserve.
      if ((closingChoice || closingLive) && !workBudgetExhausted(work, true)) continue;
      const pendingSupplement = (work.supplements ?? []).some(item => item.state === "pending");
      if (pendingSupplement && !workBudgetExhausted(work, true)) {
        // A step whose decision was explicitly cancelled keeps the waiting state until the user
        // resumes; a pending supplement must not silently retry it.
        if (hasCancelledDecisionTask(work)) continue;
        if (closing?.status === "queued") closing.status = "cancelled";
        work.closingMessageId = null; work.goal.state = "active"; work.goal.revision++; reactivateWorkTasks(value, work, { awaitingSupplement: true });
        changed = true;
      } else {
        const closingLimited = closingChoice || closingLive;
        if (!workBudgetExhausted(work, closingLimited)) continue;
        const needsCleanup = pendingSessionDecisions(value).some(record => record.workItemId === work.goal.id)
          || pendingSupplement
          || messages.some(message => message.workItemId === work.goal.id && message.status === "queued");
        if (needsCleanup && settleExhaustedWorkBudget(value, work.goal.id)) changed = true;
        continue;
      }
    }
    if (work.goal.state !== "active" || !work.taskInputs) continue;
    const pendingSupplements = () => (work.supplements ?? []).filter(item => item.state === "pending" && value.transport!.messages.some(message => message.id === item.messageId)).map(item => item.messageId);
    const hasPendingDecision = () => pendingSessionDecisions(value).some(record => record.workItemId === work.goal.id);
    for (const task of work.tasks) {
      const input = work.taskInputs[task.id]; if (!input || !["ready", "waiting_dependency", "in_review"].includes(task.state)) continue;
      // A step waiting for the coordinator's disposition is not dispatched again as it is.
      if (input.failure && input.failure.taskRevision === task.revision) continue;
      if (input.cancelledDecision) continue;
      const children = work.tasks.filter(child => work.taskInputs?.[child.id]?.parentTaskId === task.id);
      const dependencies = [...task.dependsOn, ...children.map(child => child.id)];
      if (dependencies.some(id => work.tasks.find(task => task.id === id)?.state !== "done")) {
        if (input.dispatchMessageId) {
          const previous = value.transport!.messages.find(message => message.id === input.dispatchMessageId);
          // Preserve a pending choice and an already-received tool continuation; both still
          // belong to this step and must resume once the reopened dependency finishes.
          const acceptedRetry = previous?.status === "queued" && messageHadSessionDecisionReplace(value, previous.id);
          if (!pendingSessionDecisionForMessage(value, input.dispatchMessageId) && previous?.runtime !== "read-result" && !acceptedRetry) {
            if (previous?.status === "queued") previous.status = "cancelled";
            if (!previous || ["queued", "cancelled", "failed", "succeeded"].includes(previous.status)) input.dispatchMessageId = null;
          }
        }
        continue;
      }
      if (input.dispatchMessageId) {
        if (pendingSessionDecisionForMessage(value, input.dispatchMessageId)) {
          if (work.goal.budget.chargedCalls >= work.goal.budget.maxCalls - work.goal.budget.reservedClosingCalls
            && settleExhaustedWorkBudget(value, work.goal.id)) changed = true;
          continue;
        }
        const previous = value.transport!.messages.find(message => message.id === input.dispatchMessageId);
        if (previous && ["queued", "running", "unknown"].includes(previous.status)) continue;
        if (!["waiting_dependency", "in_review"].includes(task.state)) continue;
        input.dispatchMessageId = null;
      }
      // A step recovered from waiting holds until the coordinator consumes the supplement and
      // forwards its answer. Other independent steps and already-submitted reviews may proceed.
      if (input.awaitingSupplement && pendingSupplements().length) continue;
      if (work.goal.budget.chargedCalls >= work.goal.budget.maxCalls - work.goal.budget.reservedClosingCalls) {
        if (settleExhaustedWorkBudget(value, work.goal.id)) changed = true;
        break;
      }
      const reviewing = task.state === "in_review";
      const sources = [...new Set([...input.inputMessageIds, ...(reviewing && input.resultMessageId ? [input.resultMessageId] : []), ...dependencies.flatMap(id => work.taskInputs?.[id]?.resultMessageId ? [work.taskInputs[id].resultMessageId!] : [])])];
      const id = randomUUID();
      const owner = reviewing ? task.reviewerId! : task.ownerId!;
      value.transport!.messages.push({ id, sequence: value.transport!.messages.length + 1, text: reviewing ? `复核已提交的步骤文本是否满足以下请求：${input.request}` : input.request, addressedParticipantIds: [owner], effectiveParticipantIds: [owner], primaryRevision: value.primaryRevision,
        status: "queued", internal: true, taskId: task.id, workItemId: work.goal.id, reviewTask: reviewing, createdAt: new Date().toISOString(), inputMessageIds: sources.filter(id => value.transport!.messages.some(message => message.id === id)) });
      input.dispatchMessageId = id; if (!reviewing) task.state = "ready"; changed = true;
    }
    if (work.goal.state === "active" && !hasPendingDecision()) {
      for (const task of work.tasks) if (task.state === "needs_revision" && queueReviewReworkNotice(value, work, task)) changed = true;
    }
    if (work.goal.state === "active" && work.tasks.every(task => task.state === "done") && !work.closingMessageId && !hasPendingDecision()) {
      const existing = value.transport!.messages.find(message => message.workItemId === work.goal.id && message.internal && !message.taskId && !message.senderParticipantId
        && message.runtime !== "read-result" && ["queued", "running", "unknown"].includes(message.status));
      if (existing) {
        // A coordinator continuation started before the last step finished now serves as closing,
        // but only when every closing input predates it; newer step results need a fresh tail message.
        const inputs = closingInputMessageIds(value, work).filter(id => value.transport!.messages.some(message => message.id === id));
        const validPromotion = existing.status !== "queued" || inputs.every(id => {
          const input = value.transport!.messages.find(message => message.id === id);
          return !!input && input.sequence < existing.sequence;
        });
        if (validPromotion) {
          if (existing.status === "queued") {
            existing.text = "根据本工作已提交的步骤结果汇总最终文本成果，并指出尚未验证的内容。";
            existing.inputMessageIds = inputs;
          }
          work.closingMessageId = existing.id; changed = true;
        } else {
          existing.status = "cancelled";
          const id = randomUUID(), sources = closingInputMessageIds(value, work);
          value.transport!.messages.push({ id, sequence: value.transport!.messages.length + 1, text: "根据本工作已提交的步骤结果汇总最终文本成果，并指出尚未验证的内容。", addressedParticipantIds: [work.authority.coordinatorParticipantId], primaryRevision: value.primaryRevision,
            status: "queued", internal: true, workItemId: work.goal.id, createdAt: new Date().toISOString(), inputMessageIds: sources.filter(id => value.transport!.messages.some(message => message.id === id)) });
          work.closingMessageId = id; changed = true;
        }
      } else {
        const id = randomUUID(), sources = closingInputMessageIds(value, work);
        value.transport!.messages.push({ id, sequence: value.transport!.messages.length + 1, text: "根据本工作已提交的步骤结果汇总最终文本成果，并指出尚未验证的内容。", addressedParticipantIds: [work.authority.coordinatorParticipantId], primaryRevision: value.primaryRevision,
          status: "queued", internal: true, workItemId: work.goal.id, createdAt: new Date().toISOString(), inputMessageIds: sources.filter(id => value.transport!.messages.some(message => message.id === id)) });
        work.closingMessageId = id; changed = true;
      }
    }
    // After a handoff cancels the supplement source, the coordinator still needs a continuation
    // carrying the pending supplement so waiting steps can receive the answer.
    const liveTaskMessage = value.transport!.messages.some(message => message.workItemId === work.goal.id && message.taskId
      && ["queued", "running", "unknown"].includes(message.status));
    const liveTaskTurn = value.turns?.some(turn => turn.workItemId === work.goal.id && turn.taskId && ["starting", "running", "unknown"].includes(turn.state)) ?? false;
    const dispatchableTask = work.tasks.some(task => {
      const input = work.taskInputs?.[task.id];
      if (!input || !["ready", "waiting_dependency", "in_review"].includes(task.state)) return false;
      if (input.failure && input.failure.taskRevision === task.revision) return false;
      if (input.awaitingSupplement && pendingSupplements().length) return false;
      const children = work.tasks.filter(child => work.taskInputs?.[child.id]?.parentTaskId === task.id);
      return ![...task.dependsOn, ...children.map(child => child.id)].some(id => work.tasks.find(item => item.id === id)?.state !== "done");
    });
    if (work.goal.state === "active" && !hasPendingDecision() && pendingSupplements().length
      && !liveTaskMessage && !liveTaskTurn && !dispatchableTask
      && !value.transport!.messages.some(message => message.workItemId === work.goal.id && !message.taskId && !message.senderParticipantId
        && ["queued", "running", "unknown"].includes(message.status))) {
      const id = randomUUID(), existing = (sourceId: string) => value.transport!.messages.some(message => message.id === sourceId);
      value.transport!.messages.push({ id, sequence: value.transport!.messages.length + 1,
        text: "用户提交了补充要求，请结合已有步骤结果处理补充；如果有步骤正在等待补充答复，请把答复传递给相关步骤。",
        addressedParticipantIds: [work.authority.coordinatorParticipantId], primaryRevision: value.primaryRevision, workItemId: work.goal.id, internal: true, status: "queued",
        createdAt: new Date().toISOString(), inputMessageIds: [...new Set([work.authority.originMessageId, work.resultMessageId, ...pendingSupplements(), ...(work.closingEvidenceIds ?? [])].filter((item): item is string => !!item))].filter(existing) });
      changed = true;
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
    if (work.goal.state === "active" && pending.length && !hasPendingDecision()) {
      const needNotice = pending.filter(item => !item.failure.noticeMessageId);
      const noticeInFlight = pending.some(item => {
        if (!item.failure.noticeMessageId) return false;
        const notice = messages.find(message => message.id === item.failure.noticeMessageId);
        return !!notice && (["queued", "running", "unknown"].includes(notice.status) || !!pendingSessionDecisionForMessage(value, notice.id));
      });
      const coordinatorBusy = messages.some(message => message.workItemId === work.goal.id && !message.taskId && !message.senderParticipantId && ["queued", "running", "unknown"].includes(message.status));
      const nonClosingLimit = work.goal.budget.maxCalls - work.goal.budget.reservedClosingCalls;
      if (needNotice.length && !noticeInFlight && !coordinatorBusy) {
        if (work.goal.budget.chargedCalls >= nonClosingLimit) {
          // Only the closing call is left: the failures cannot be worked again.
          if (settleExhaustedWorkBudget(value, work.goal.id)) changed = true;
          for (const item of pending) if (item.task.state !== "done") item.task.nextStep = "步骤失败，调用预算不足，需要用户处理";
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
            inputMessageIds: [...new Set([...pending.flatMap(({ input }) => [input.dispatchMessageId, input.resultMessageId].filter((value): value is string => !!value)), ...pendingSupplements()])].filter(id => messages.some(message => message.id === id)) });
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
    if (work.goal.state === "active" && !work.pendingControl) {
      const liveMessage = value.transport!.messages.some(message => message.workItemId === work.goal.id && ["queued", "running", "unknown"].includes(message.status));
      const liveTurn = value.turns?.some(turn => turn.workItemId === work.goal.id && ["starting", "running", "unknown"].includes(turn.state)) ?? false;
      const waitingTask = work.tasks.some(task => task.state === "waiting_user") || hasCancelledDecisionTask(work);
      const runnableTask = work.tasks.some(task => work.taskInputs?.[task.id] && ["ready", "in_review"].includes(task.state) && !work.taskInputs[task.id].awaitingSupplement && !work.taskInputs[task.id].cancelledDecision);
      if (waitingTask && !liveMessage && !liveTurn && !runnableTask && !hasPendingDecision() && !pendingSupplements().length) {
        work.goal.state = "waiting_user"; work.goal.revision++; changed = true;
      }
    }
    if (work.goal.state === "active" && !work.pendingControl) {
      const budget = work.goal.budget, nonClosingLimit = Math.max(0, budget.maxCalls - budget.reservedClosingCalls);
      const allCallsUsed = budget.chargedCalls >= budget.maxCalls, timedOut = budget.activeElapsedMs >= budget.activeDurationMs;
      const reserveOnly = !allCallsUsed && !timedOut && budget.chargedCalls >= nonClosingLimit;
      const tasksNotDone = work.tasks.some(task => task.state !== "done");
      if (timedOut || allCallsUsed || (reserveOnly && Object.keys(work.taskInputs).length > 0 && tasksNotDone && !work.closingMessageId)) {
        if (settleExhaustedWorkBudget(value, work.goal.id)) changed = true;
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
    // A cancelled step is the user's choice, not a failure to hand back. A cancelled review keeps
    // its review stage so resume re-dispatches only the review.
    if (state === "cancelled") {
      if (turn.reviewTask) { task.state = "in_review"; return; }
      task.state = "interrupted"; task.revision++; return;
    }
    markTaskFailure(work, task, !!turn.reviewTask, code ?? undefined);
    return;
  }
  if (turn.reviewTask) {
    if (!output?.review) reject("TASK_REVIEW_EVIDENCE_REQUIRED");
    task.revision++;
    if (output.review === "pass") { task.state = "done"; task.acceptance = { acceptedBy: turn.participantId, criteria: task.criteria, evidence: [{ kind: "message", id: outputMessageId }], sequence: value.transport!.events.length + 1 }; }
    else {
      task.state = "needs_revision"; task.nextStep = "复核提出修改，等待协调者返工指令";
      if (work.goal.state === "active" && !pendingSessionDecisions(value).some(record => record.workItemId === work.goal.id)) queueReviewReworkNotice(value, work, task, outputMessageId);
    }
    return;
  }
  input.resultMessageId = outputMessageId;
  const children = work.tasks.filter(child => work.taskInputs?.[child.id]?.parentTaskId === task.id);
  if (children.some(child => child.state !== "done")) { task.state = "waiting_dependency"; return; }
  if (output?.disposition === "wait") {
    // A step that asks for input at an exhausted budget still needs the common exhaustion cleanup:
    // other queued steps and pending choices cannot remain at the head of their member queues.
    if (workBudgetExhausted(work, false)) {
      if (settleExhaustedWorkBudget(value, work.goal.id)) return;
      // Another live call may still settle/refund; keep the goal active so the scheduler rechecks
      // exhaustion once the last running turn finishes.
      task.state = "waiting_user"; task.revision++; task.nextStep = output.text;
      return;
    }
    task.state = "waiting_user"; task.revision++;
    work.goal.state = "waiting_user";
    releaseQueuedWorkMessages(value, work);
    return;
  }
  task.state = task.reviewerId ? "in_review" : "done"; task.revision++;
  if (task.state === "done") task.acceptance = { acceptedBy: "runtime", criteria: task.criteria, evidence: [{ kind: "message", id: outputMessageId }], sequence: value.transport!.events.length + 1 };
}
