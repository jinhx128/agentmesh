import { randomUUID } from "node:crypto";
import type { Conversation, ConversationCommand } from "@agentmesh/core";
import { ConversationControlError } from "./control-error.js";
import { changeQueuedMessage } from "./message-queue.js";
import { freezeMessageRouting } from "./routing.js";
import { cancelMessageExecutionForRevision } from "./message-executions.js";
import { settleWorkControl } from "./work-controls.js";
import { manuallyClosedMessage, manuallyClosedTurn } from "./primary-idle.js";
import { createHistoryRecoveries } from "./history-recovery.js";
import { grantMessageDispatch, revokeMessageDispatch } from "./dispatch-grants.js";
import { pendingSessionDecisions } from "./session-decisions.js";
import { resolveResumePlan } from "./resume-scope.js";

type Message = NonNullable<Conversation["transport"]>["messages"][number];
const active = (state: string) => ["starting", "running", "unknown"].includes(state);
const terminal = (state: string) => ["completed", "failed", "cancelled"].includes(state);
const reject = (code: string): never => { throw new ConversationControlError(409, code); };
export const lastUserMessage = (value: Conversation) => latestPublicRoot(value);

/** Audit links are not history grants or context ancestry. Inspect the whole
 * replaced request, including children addressed to different members. */
function requestScope(value: Conversation, source: Message) {
  const executions = (value.executions ?? []).filter(e => e.rootMessageId === source.id || e.id === source.executionId);
  const workIds = new Set([source.workItemId, ...(value.work?.filter(w => w.authority.originMessageId === source.id).map(w => w.goal.id) ?? [])].filter(Boolean));
  const ids = new Set(executions.map(e => e.id));
  const messages = (value.transport?.messages ?? []).filter(m => m.id === source.id || m.executionId && ids.has(m.executionId) || m.workItemId && workIds.has(m.workItemId));
  const messageIds = new Set(messages.map(m => m.id));
  const turns = (value.turns ?? []).filter(t => messageIds.has(t.messageId) || t.executionId && ids.has(t.executionId) || t.workItemId && workIds.has(t.workItemId));
  return { executions, workIds, messages, turns };
}
export function expandRevisionScope(value: Conversation, initial: ReturnType<typeof requestScope>) {
  const messages = new Map((value.transport?.messages ?? []).map(message => [message.id, message]));
  const allTurns = value.turns ?? [], affectedMessages = new Set<string>(), affectedTurns = new Set<string>();
  const addMessage = (id: string) => {
    if (affectedMessages.has(id) || !messages.has(id)) return false;
    affectedMessages.add(id);
    const message = messages.get(id)!;
    for (const delivery of message.deliveries ?? []) if (delivery.outputMessageId) addMessage(delivery.outputMessageId);
    return true;
  };
  const addTurn = (turn: (typeof allTurns)[number]) => { if (affectedTurns.has(turn.id)) return false; affectedTurns.add(turn.id); addMessage(turn.messageId); return true; };
  for (const message of initial.messages) addMessage(message.id);
  for (const turn of initial.turns) addTurn(turn);
  for (let changed = true; changed;) {
    changed = false;
    // Forward only: a later consumer is contaminated, an earlier input ancestor remains valid.
    for (const message of messages.values()) if (!affectedMessages.has(message.id) && message.inputMessageIds?.some(id => affectedMessages.has(id)) && addMessage(message.id)) changed = true;
    for (const turn of allTurns) if (!affectedTurns.has(turn.id) && (affectedMessages.has(turn.messageId) || turn.inputMessageIds?.some(id => affectedMessages.has(id))) && addTurn(turn)) changed = true;
    const earliest = new Map<string, number>();
    allTurns.forEach((turn, index) => { if (!affectedTurns.has(turn.id)) return; const key = `${turn.participantId}:${turn.channel}:${turn.epoch}:${turn.executionEpoch ?? 0}`; earliest.set(key, Math.min(earliest.get(key) ?? Infinity, index)); });
    allTurns.forEach((turn, index) => { const key = `${turn.participantId}:${turn.channel}:${turn.epoch}:${turn.executionEpoch ?? 0}`; if ((earliest.get(key) ?? Infinity) < index && addTurn(turn)) changed = true; });
  }
  const scopedMessages = [...affectedMessages].map(id => messages.get(id)!).filter(Boolean);
  const executions = (value.executions ?? []).filter(execution => initial.executions.some(item => item.id === execution.id)
    || scopedMessages.some(message => message.executionId === execution.id) || allTurns.some(turn => affectedTurns.has(turn.id) && turn.executionId === execution.id));
  const workIds = new Set(initial.workIds);
  for (const message of scopedMessages) if (message.workItemId) workIds.add(message.workItemId);
  for (const work of value.work ?? []) if (work.authority.originMessageId && affectedMessages.has(work.authority.originMessageId)) workIds.add(work.goal.id);
  return { executions, workIds, messages: scopedMessages, turns: allTurns.filter(turn => affectedTurns.has(turn.id)) };
}

function pendingState(value: Conversation, source: Message): "unknown" | "waiting" | undefined {
  const scope = requestScope(value, source);
  if (scope.turns.some(t => t.state === "unknown" && !manuallyClosedTurn(value, t))
    || scope.messages.some(m => !manuallyClosedMessage(value, m) && (m.status === "unknown" || m.deliveries?.some(d => d.state === "unknown") || m.attempts?.some(a => a.state === "unknown") || m.classificationAttempts?.some(a => a.state === "unknown")))) return "unknown";
  if (scope.turns.some(t => active(t.state) && !manuallyClosedTurn(value, t))
    || scope.messages.some(m => !manuallyClosedMessage(value, m) && (m.deliveries?.some(d => active(d.state)) || m.attempts?.some(a => active(a.state))))
    || scope.executions.some(e => !e.manualClose && (!terminal(e.state) || e.pendingControl))
    || value.work?.some(w => scope.workIds.has(w.goal.id) && !w.manualClose && (!terminal(w.goal.state) || w.pendingControl))) return "waiting";
  return undefined;
}

/** A durable turn claim owns a snapshot of the old prompt before the CLI is
 * called. Release that claim for editing only on confirmed failure to start. */
function revisionLocked(value: Conversation, source: Message): boolean {
  if (["running", "unknown"].includes(source.status) || value.state === "active" && ["queued", "needs_user_choice"].includes(source.status)) return true;
  const scope = requestScope(value, source);
  if (scope.turns.some(turn => active(turn.state) && !manuallyClosedTurn(value, turn))) return true;
  if (scope.messages.some(message => !manuallyClosedMessage(value, message) && (active(message.status) || message.deliveries?.some(delivery => active(delivery.state))
    || message.attempts?.some(attempt => active(attempt.state)) || message.classificationAttempts?.some(attempt => attempt.state === "running" || attempt.state === "unknown")))) return true;
  if (value.turns?.some(turn => !manuallyClosedTurn(value, turn) && turn.inputMessageIds?.includes(source.id) && active(turn.state))) return true;
  return !!source.intentClaim;
}

export function isRevisionRoot(value: Conversation, message: Message): boolean {
  if (message.executionId) return value.executions?.find(execution => execution.id === message.executionId)?.rootMessageId === message.id;
  if (message.workItemId) return value.work?.find(work => work.goal.id === message.workItemId)?.authority.originMessageId === message.id;
  return true;
}

type Attempt = NonNullable<Message["attempts"]>[number];
const neverStarted = (attempt?: Attempt) => !attempt || attempt.unspawned === true && attempt.startedAt === null && ["failed", "cancelled"].includes(attempt.state);

/** Whether the root reached a member, provider, work state or material effect. */
function revisionStarted(value: Conversation, source: Message): boolean {
  const scope = requestScope(value, source);
  if (scope.messages.some(message => message.attempts?.some(attempt => !neverStarted(attempt))
    || message.deliveries?.some(delivery => !!delivery.outputMessageId || !["failed", "cancelled"].includes(delivery.state)))) return true;
  if (scope.turns.some(turn => !["failed", "cancelled"].includes(turn.state)
    || !neverStarted(source.attempts?.find(attempt => attempt.id === turn.id) ?? scope.messages.flatMap(message => message.attempts ?? []).find(attempt => attempt.id === turn.id)))) return true;
  if (scope.executions.some(execution => execution.delegations.length > 0 || !!execution.resultMessageId
    || !!execution.closingMessageId || !!execution.files?.evidence?.length || !!execution.pauseCheckpoints?.some(checkpoint => checkpoint.toolResults?.length))) return true;
  return value.work?.some(work => scope.workIds.has(work.goal.id) && (work.goal.budget.chargedCalls > 0 || !!work.resultMessageId || !!work.closingMessageId
    || work.tasks.some(task => task.state !== "cancelled") || !!work.supplements?.some(supplement => supplement.state === "consumed"))) ?? false;
}

function revisionResumable(value: Conversation, source: Message): boolean {
  const scope = requestScope(value, source);
  return scope.executions.some(execution => execution.state === "paused" && (!!execution.pauseCheckpoints?.length || !!execution.suspendedState
    || scope.messages.some(message => message.id !== source.id && message.executionId === execution.id && ["queued", "running"].includes(message.status))))
    || (value.work?.some(work => scope.workIds.has(work.goal.id) && work.goal.state === "paused") ?? false);
}

function effectivePublicRoots(value: Conversation): Message[] {
  const recoverySources = new Set((value.historyRecoveries ?? []).flatMap(recovery => recovery.sourceMessageIds));
  return (value.transport?.messages ?? []).filter(message => !message.senderParticipantId && !message.internal && !message.supersededBy
    && !recoverySources.has(message.id) && !message.retryOfExecutionId && isRevisionRoot(value, message)
    && !(message.status === "cancelled" && !revisionStarted(value, message) && !revisionResumable(value, message)))
    .sort((left, right) => right.sequence - left.sequence);
}

function latestPublicRoot(value: Conversation): Message | undefined {
  return effectivePublicRoots(value)[0];
}

/** Reconcile gates are errors, not permission to fall back to an earlier root. */
function revisionWaiting(value: Conversation): boolean {
  if (value.historyRecoveries?.some(recovery => recovery.state === "blocked") || pendingSessionDecisions(value).length > 0) return true;
  if (value.turns?.some(turn => !manuallyClosedTurn(value, turn) && (turn.state === "unknown" || turn.failureCode === "RESULT_UNCONFIRMED"
    || value.transport?.messages.find(message => message.id === turn.messageId)?.attempts?.some(attempt => attempt.id === turn.id
      && (attempt.state === "unknown" || attempt.code === "RESULT_UNCONFIRMED"))))) return true;
  return (value.transport?.messages ?? []).some(message => !manuallyClosedMessage(value, message) && (message.status === "unknown"
    || message.classificationAttempts?.some(attempt => attempt.state === "unknown")
    || message.deliveries?.some(delivery => delivery.state === "unknown") || message.attempts?.some(attempt => attempt.state === "unknown" || attempt.code === "RESULT_UNCONFIRMED")));
}

function revisionsSafe(value: Conversation): boolean {
  if (value.state === "deleted" || value.pendingControl || value.executionPending || revisionWaiting(value)) return false;
  if (value.transport?.messages.some(message => !manuallyClosedMessage(value, message) && (!!message.intentClaim
    || message.classificationAttempts?.some(attempt => ["running", "unknown"].includes(attempt.state))))) return false;
  if (value.turns?.some(turn => active(turn.state) && !manuallyClosedTurn(value, turn))) return false;
  if (value.executions?.some(execution => !execution.manualClose && execution.state === "active")) return false;
  if (value.work?.some(work => !work.manualClose && work.goal.state === "active")) return false;
  return !(value.state === "active" && value.transport?.messages.some(message => !message.supersededBy && !manuallyClosedMessage(value, message)
    && message.status !== "cancelled" && (["queued", "running", "needs_user_choice"].includes(message.status) || ["pending", "classifying"].includes(message.intentStatus ?? ""))));
}

export function editableMessageId(value: Conversation): string | null {
  const candidate = latestPublicRoot(value);
  if (!candidate || candidate.status === "needs_user_choice" || candidate.intentStatus === "needs_user_choice" || !revisionsSafe(value)) return null;
  if (revisionLocked(value, candidate) || pendingState(value, candidate) === "unknown" || !messageRevisionReady(value, candidate)) return null;
  return candidate.id;
}
export function messageRevisionReady(value: Conversation, message: Message): boolean {
  if (message.supersededBy) return false;
  const visited = new Set<string>(); let id = message.revisionOf;
  while (id) {
    if (visited.has(id)) return false; visited.add(id);
    const source = value.transport?.messages.find(m => m.id === id);
    if (!source || pendingState(value, source)) return false;
    id = source.revisionOf;
  }
  return true;
}
/** Whole-conversation UI projection: reply folding and stop feedback must not
 * depend on the replaced source being present in the current timeline page. */
export function messageRevisionStatus(value: Conversation) {
  const superseded = new Set<string>();
  for (const source of value.transport?.messages ?? []) if (source.supersededBy) {
    for (const message of requestScope(value, source).messages) {
      superseded.add(message.id);
      for (const delivery of message.deliveries ?? []) if (delivery.outputMessageId) superseded.add(delivery.outputMessageId);
    }
  }
  for (const recovery of value.historyRecoveries ?? []) for (const id of recovery.sourceMessageIds) {
    superseded.add(id);
    const message = value.transport?.messages.find(item => item.id === id);
    for (const delivery of message?.deliveries ?? []) if (delivery.outputMessageId) superseded.add(delivery.outputMessageId);
  }
  const safe = revisionsSafe(value);
  const plan = resolveResumePlan(value);
  // Resume controls describe recoverable paused work, not whether a message may be edited.
  // An active conversation with one paused execution and a queued continuation must still offer resume.
  const resumeVisible = value.state !== "deleted" && !value.pendingControl
    && !(value.state === "active" && value.transport?.queue.frozen === true);
  const defaultRootIds = resumeVisible ? plan.defaultRootIds : [];
  const continueMessageId = defaultRootIds[0] ?? null;
  const queueMessageIds = resumeVisible && value.state === "paused" ? plan.queueMessageIds : [];
  const editableId = editableMessageId(value);
  return { supersededMessageIds: [...superseded], waitingMessageIds: (value.transport?.messages ?? [])
    .filter(message => message.status === "queued" && message.revisionOf && !message.supersededBy && !messageRevisionReady(value, message)).map(message => message.id),
  editable: editableId ? { messageId: editableId, impact: revisionImpact(value, editableId)! } : null, continueMessageId,
  resumeTargets: resumeVisible ? plan.targets.map(target => ({ ...target, isDefault: defaultRootIds.includes(target.rootMessageId) })) : [],
  resumeQueue: { count: queueMessageIds.length, messageIds: queueMessageIds } };
}
/** Invalidate business state derived from a replaced request without deleting execution evidence. */
export function invalidateRevisedRequestState(value: Conversation, scope: ReturnType<typeof requestScope>): void {
  for (const approval of value.approvals ?? []) if (scope.messages.some(message => message.id === approval.messageId) && approval.state === "pending") {
    approval.state = "cancelled"; approval.decidedAt = new Date().toISOString();
  }
  for (const question of value.questions ?? []) if (scope.messages.some(message => message.id === question.messageId) && question.state === "pending") {
    question.state = "expired"; question.decidedAt = new Date().toISOString();
  }
  for (const work of value.work ?? []) if (scope.workIds.has(work.goal.id)) {
    work.goal.state = "cancelled"; work.goal.revision++; work.goal.completion = null;
    for (const delivery of work.goal.deliveries) if (["accepted", "ready_for_user", "in_review", "needs_revision"].includes(delivery.state)) {
      delivery.state = "superseded"; delivery.acceptedVersionId = null;
    }
    for (const task of work.tasks) {
      task.stale = true; task.acceptance = null;
      if (!["cancelled", "failed"].includes(task.state)) { task.state = "cancelled"; task.revision++; }
    }
    delete work.pendingControl; delete work.conversationSuspendedState; delete work.workSuspendedState; delete work.pendingSupplementState;
    work.resultMessageId = null; work.closingMessageId = null;
  }
}

export function revisionImpact(value: Conversation, messageId: string) {
  const source = value.transport?.messages.find(message => message.id === messageId);
  if (!source) return undefined;
  const scope = expandRevisionScope(value, requestScope(value, source));
  const memberIds = new Set<string>();
  for (const turn of scope.turns) memberIds.add(turn.participantId);
  for (const message of scope.messages) for (const delivery of message.deliveries ?? []) memberIds.add(delivery.participantId);
  for (const execution of scope.executions) {
    memberIds.add(execution.ownerParticipantId);
    for (const delegation of execution.delegations) { memberIds.add(delegation.ownerParticipantId); if (delegation.reviewerParticipantId) memberIds.add(delegation.reviewerParticipantId); }
  }
  for (const work of value.work ?? []) if (scope.workIds.has(work.goal.id)) {
    memberIds.add(work.authority.coordinatorParticipantId);
    for (const task of work.tasks) if (task.ownerId) memberIds.add(task.ownerId);
  }
  const scopeTurnMessages = new Set(scope.turns.filter(turn => {
    const source = value.transport?.messages.find(message => message.id === turn.messageId);
    return !neverStarted(source?.attempts?.find(attempt => attempt.id === turn.id));
  }).map(turn => turn.messageId));
  const consumedMessage = (message: Message, scopeIds: ReadonlySet<string>) => ["succeeded", "running", "unknown"].includes(message.status) || scopeIds.has(message.id)
    || !!message.intentClaim || message.intentStatus === "classifying" || !!message.classificationAttempts?.some(attempt => attempt.state === "running" || attempt.state === "succeeded")
    || !!message.deliveries?.some(delivery => !!delivery.outputMessageId || !["failed", "cancelled"].includes(delivery.state))
    || !!message.attempts?.some(attempt => !neverStarted(attempt));
  const directScope = requestScope(value, source);
  const laterUserInputIds = directScope.messages.filter(message => message.id !== source.id && message.sequence > source.sequence && !message.senderParticipantId && !message.internal
    && !message.retryOfExecutionId && consumedMessage(message, scopeTurnMessages)).map(message => message.id);
  const started = scope.turns.flatMap(turn => turn.toolStarts ?? []);
  const completedByAttempt = new Map<string, Array<{ kind: string; title: string }>>();
  const completed = scope.messages.flatMap(message => (message.attempts ?? []).flatMap(attempt => {
    const tools = attempt.tools ?? []; if (tools.length) completedByAttempt.set(attempt.id, tools); return tools;
  }));
  let unconfirmedStarts = 0;
  for (const turn of scope.turns) {
    const counts = new Map<string, number>();
    for (const item of turn.toolStarts ?? []) { const key = `${item.kind}\0${item.title}`; counts.set(key, (counts.get(key) ?? 0) + 1); }
    for (const item of completedByAttempt.get(turn.id) ?? []) { const key = `${item.kind}\0${item.title}`; const left = counts.get(key) ?? 0; if (left > 0) counts.set(key, left - 1); }
    for (const left of counts.values()) unconfirmedStarts += left;
  }
  return { consumed: revisionStarted(value, source),
    memberIds: [...memberIds], laterUserInputIds, startedToolCount: started.length,
    confirmedEditCount: completed.filter(tool => tool.kind === "edit" && tool.status === "succeeded").length,
    externalToolCount: completed.filter(tool => ["command", "web", "other"].includes(tool.kind)).length, unconfirmedStarts };
}

function cancelPreparedRetries(value: Conversation, scope: ReturnType<typeof requestScope>): void {
  const executionIds = new Set(scope.executions.map(execution => execution.id));
  for (const execution of scope.executions) delete execution.retryMessageId;
  for (const message of value.transport?.messages ?? []) if (message.retryOfExecutionId && executionIds.has(message.retryOfExecutionId)
    && ["queued", "needs_user_choice"].includes(message.status)) { message.status = "cancelled"; message.disposition = "cancelled"; revokeMessageDispatch(value, message.id); }
}

function cancelRequest(value: Conversation, source: Message, resolvedScope?: ReturnType<typeof requestScope>): void {
  const scope = resolvedScope ?? requestScope(value, source);
  cancelPreparedRetries(value, scope);
  for (const execution of scope.executions) cancelMessageExecutionForRevision(value, execution);
  for (const work of value.work ?? []) if (scope.workIds.has(work.goal.id) && (!terminal(work.goal.state) || work.pendingControl)) {
    delete work.conversationSuspendedState;
    work.pendingControl = { kind: "cancel", requestedAt: new Date().toISOString() };
    settleWorkControl(value, work.goal.id);
  }
  for (const m of scope.messages) if (!m.senderParticipantId && ["queued", "needs_user_choice"].includes(m.status)) { m.status = "cancelled"; m.disposition = "cancelled"; delete m.intentClaim; }
}

export function assertRevisionTarget(value: Conversation, command: Extract<ConversationCommand, { kind: "message.revise" }>): Message {
  const message = value.transport?.messages.find(item => item.id === command.messageId);
  if (!message) throw new ConversationControlError(404, "MESSAGE_NOT_FOUND");
  if (message.senderParticipantId || message.internal || message.supersededBy || message.status === "needs_user_choice" || message.intentStatus === "needs_user_choice"
    || (message.status === "cancelled" && !revisionStarted(value, message) && !revisionResumable(value, message))) reject("MESSAGE_NOT_EDITABLE");
  if (!isRevisionRoot(value, message)) reject("MESSAGE_NOT_ROOT");
  if (latestPublicRoot(value)?.id !== message.id) reject("MESSAGE_NOT_LATEST");
  if (value.pendingControl) reject("CONTROL_PENDING");
  if (value.executionPending) reject("EXECUTION_CHANGE_PENDING");
  if (revisionWaiting(value) || pendingState(value, message) === "unknown" || !messageRevisionReady(value, message)) reject("WAITING_RECONCILE");
  if (!revisionsSafe(value) || revisionLocked(value, message)) reject("MESSAGE_REVISION_LOCKED");
  if ((message.messageRevision ?? 0) !== command.expectedMessageRevision) reject("MESSAGE_REVISION_CONFLICT");
  return message;
}

/** Called inside the HTTP receipt/CAS transaction before any routing, attachment or message mutation. */
export function reviseMessage(value: Conversation, command: Extract<ConversationCommand, { kind: "message.revise" }>): string {
  const message = assertRevisionTarget(value, command);
  const routing = freezeMessageRouting(value, { ...command, kind: "send" });
  const scope = expandRevisionScope(value, requestScope(value, message));
  const recipientsCanSeeSequence = [...new Set([...routing.addressedParticipantIds, ...(routing.effectiveParticipantIds ?? routing.addressedParticipantIds)])].every(id => {
    const p = value.participants.find(p => p.id === id)!;
    return message.sequence > p.joinedSequence || value.historyGrants.some(g => g.recipientParticipantId === id && g.epoch === p.sessionEpoch && g.selectedMessageIds.includes(message.id));
  });
  const attempts = scope.messages.flatMap(item => item.attempts ?? []);
  const deliveries = scope.messages.flatMap(item => item.deliveries ?? []);
  const preparedOnly = !message.workItemId && scope.executions.every(execution => !execution.delegations.length && !execution.resultMessageId
    && !execution.closingMessageId && !execution.files?.evidence?.length && !value.turns?.some(turn => turn.executionId === execution.id && !neverStarted(attempts.find(attempt => attempt.id === turn.id))));
  const unconsumed = !message.workItemId && (!message.executionId && !scope.executions.length || preparedOnly)
    && !attempts.some(attempt => !neverStarted(attempt)) && !deliveries.some(delivery => !!delivery.outputMessageId || !["failed", "cancelled"].includes(delivery.state))
    && !message.intentClaim
    && !message.classificationAttempts?.some(attempt => attempt.state === "running" || attempt.state === "succeeded" || attempt.state === "unknown")
    && !value.turns?.some(t => (t.messageId === message.id || t.inputMessageIds?.includes(message.id)) && !neverStarted(attempts.find(attempt => attempt.id === t.id)));
  if (unconsumed && recipientsCanSeeSequence && ["queued", "needs_user_choice", "failed"].includes(message.status)
    && (message.status !== "failed" || message.intentStatus === "failed" || preparedOnly)) {
    message.planOnly = command.planOnly ?? message.planOnly;
    if (preparedOnly) {
      // Keep the failed execution/turn as audit. Only remove its active delivery fences so the
      // corrected in-place message can be scheduled again; its diagnostic code stays on the turn.
      for (const execution of scope.executions) { execution.superseded = true; if (!["completed", "failed", "cancelled"].includes(execution.state)) execution.state = "failed"; }
      for (const turn of scope.turns) if (turn.state === "failed") turn.failureCode = message.attempts?.find(attempt => attempt.id === turn.id)?.code ?? turn.failureCode ?? "UNSTARTED_FAILURE";
      delete message.executionId; delete message.attempts; delete message.deliveries; message.status = "queued";
    }
    cancelPreparedRetries(value, scope);
    changeQueuedMessage(value, { kind: "message.edit", messageId: message.id, text: command.text }, { preparedReset: preparedOnly });
    Object.assign(message, routing, { attachmentIds: command.attachmentIds });
    // A full replacement carries only its newly submitted text/recipients/files.
    // Match the new-ID path: never inherit hidden ancestry from the old request.
    delete message.inputMessageIds;
    delete message.intentStatus; delete message.intentSource;
    if (value.state === "paused" || manuallyClosedMessage(value, message)) grantMessageDispatch(value, message.id);
    return message.id;
  }
  const id = randomUUID();
  createHistoryRecoveries(value, scope.turns, scope.messages.map(item => item.id), id);
  invalidateRevisedRequestState(value, scope);
  cancelRequest(value, message, scope);
  message.supersededBy = id;
  value.transport!.messages.push({ id, sequence: value.transport!.messages.length + 1, text: command.text, planOnly: command.planOnly ?? message.planOnly, ...routing, attachmentIds: command.attachmentIds, status: "queued", createdAt: new Date().toISOString(), revisionOf: message.id, messageRevision: 0 });
  if (value.state === "paused" || manuallyClosedMessage(value, message)) grantMessageDispatch(value, id);
  return id;
}
