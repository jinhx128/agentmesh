import { reactivateWorkTasks } from "./work-status.js";
import { randomUUID } from "node:crypto";
import { AUTO_PARTICIPATION_MAX_MEMBERS, ConversationExecutionSchema, DEFAULT_REQUEST_DURATION_MS, ConversationWorkActionSchema, type Conversation, type ConversationExecution, type ConversationWorkOutput } from "@agentmesh/core";
import { ConversationControlError } from "./control-error.js";
import { attachmentAccess } from "./attachments.js";
import { assertDelegationWaitGraph } from "./wait-graph.js";
import { messageRevisionReady } from "./message-revisions.js";
import { canDispatchMessage } from "./dispatch-grants.js";
import { executionResumable, executionResumeRootId, noteForegroundRootPaused, resolveResumePlan } from "./resume-scope.js";
import { completedUnstartedFailures, originalRequestMessage } from "./retry-chain.js";
import { visibleConversationMessages } from "./context.js";
import { cancelFailedMessageDelivery, cancelSessionDecisionDelivery, hasPendingSessionDecisionForExecution, pendingSessionDecisionForMessage, resolveSessionDecision, unresolvedSessionDecisions } from "./session-decisions.js";
import { coordinatorBucket, ensureExecutionCoordinatorBudget, executionBucketHasCapacity, executionCallBucket, executionGlobalLimit, expandExecutionCallBucket, memberBucket, newExecutionCallBudget, reserveExecutionCall, settleExecutionCall, type ExecutionCallBucket } from "./execution-budget.js";

type Turn = NonNullable<Conversation["turns"]>[number];
type Message = NonNullable<Conversation["transport"]>["messages"][number];
const terminal = (state: string) => ["completed", "failed", "cancelled"].includes(state);
function reject(code: string): never { throw new ConversationControlError(409, code); }
export const messageExecution = (value: Conversation, turn: Pick<Turn, "executionId">) => value.executions?.find(e => e.id === turn.executionId);
export const coordinatedExecutionRoot = (value: Conversation, execution: ConversationExecution) => value.transport?.messages.find(m => m.id === execution.rootMessageId && m.routing?.mode === "coordinated");
const edgeTerminal = (state: string) => ["done", "failed", "cancelled"].includes(state);
const DISPOSITION_RULES = "task.rework 只接受 kind、taskId、request、ownerParticipantId、expectedTaskRevision，不要带 writes 或 dependsOn";
function failedStepsEvidence(value: Conversation, failed: ConversationExecution["delegations"]): string {
  const names = new Map(value.participants.map(p => [p.id, p.name]));
  return failed.map(edge => {
    const dispatch = value.transport!.messages.find(m => m.id === edge.dispatchMessageId);
    const attempt = dispatch?.attempts?.find(a => (dispatch.deliveries ?? []).some(d => d.participantId === edge.ownerParticipantId && d.turnId === a.id)) ?? dispatch?.attempts?.at(-1);
    return `- ${edge.id}（第 ${edge.revision} 版，执行人 ${names.get(edge.ownerParticipantId) ?? edge.ownerParticipantId}）：${edge.failureCode ?? "失败"}；派发 ${edge.dispatchMessageId ?? "无"}；调用 ${attempt?.id ?? "无"}，${attempt?.startedAt ? "已启动" : "未启动"}${attempt?.code ? `，${attempt.code}` : ""}${edge.resultMessageId ? `；已提交结果 ${edge.resultMessageId}` : ""}`;
  }).join("\n");
}

/** The request's duration is wall-clock time: members running side by side spend it together. */
const DEFAULT_REQUEST_MS = DEFAULT_REQUEST_DURATION_MS, SUMMARY_MIN_MS = 45000, SUMMARY_MAX_MS = 120000;
/** Time the running calls of this request have used but not yet been charged for. */
function unchargedMs(value: Conversation, execution: ConversationExecution, now: number): number {
  const live = new Set((value.turns ?? []).filter(t => t.executionId === execution.id && ["starting", "running", "unknown"].includes(t.state)).map(t => t.id));
  if (!live.size) return 0;
  const charged = execution.budget.chargedThrough ? Date.parse(execution.budget.chargedThrough) : 0;
  const starts = (value.transport?.messages ?? []).flatMap(m => (m.attempts ?? []).filter(a => live.has(a.id))
    .map(a => a.claimedAt ?? a.startedAt).filter((value): value is string => !!value).map(value => Date.parse(value)));
  return starts.length ? Math.max(0, now - Math.max(charged, Math.min(...starts))) : 0;
}
/** A coordinated request keeps time for its summary; every member call may use the rest. */
export function requestRemainingMs(value: Conversation, execution: ConversationExecution, now = Date.now()): number {
  return Math.max(0, execution.budget.maxDurationMs - execution.budget.elapsedMs - unchargedMs(value, execution, now));
}
export function durationForTurn(value: Conversation, execution: ConversationExecution, message: Pick<Message, "delegationId">, now = Date.now()): number {
  const remaining = requestRemainingMs(value, execution, now);
  if (!coordinatedExecutionRoot(value, execution) || !message.delegationId) return remaining;
  const summary = Math.min(SUMMARY_MAX_MS, Math.max(SUMMARY_MIN_MS, Math.floor(remaining * 0.35)));
  return Math.max(0, remaining - summary);
}

/** Charges a finished call only for wall-clock time not already charged to a parallel call. */
function chargeDuration(execution: ConversationExecution, elapsedMs: number, startedAt?: string | null, endedAt?: string | null, pausedMs = 0) {
  const start = startedAt ? Date.parse(startedAt) : NaN, end = endedAt ? Date.parse(endedAt) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) { execution.budget.elapsedMs += Math.max(0, elapsedMs - pausedMs); return; }
  const charged = execution.budget.chargedThrough ? Date.parse(execution.budget.chargedThrough) : 0;
  // Waiting for the person's confirmation is not the request's time.
  execution.budget.elapsedMs += Math.max(0, end - Math.max(start, charged) - pausedMs);
  if (end > charged) execution.budget.chargedThrough = new Date(end).toISOString();
}

export function executionReservesClosing(execution: ConversationExecution): boolean {
  return execution.delegations.length > 0 || !!execution.closingMessageId;
}

/** A coordinated continuation that cannot run without spending the closing reserve. */
function coordinatorContinuationBlocked(value: Conversation, execution: ConversationExecution): boolean {
  return !!coordinatedExecutionRoot(value, execution) && executionReservesClosing(execution)
    && !executionBucketHasCapacity(execution, coordinatorBucket(), true)
    && (value.transport?.messages ?? []).some(message => message.executionId === execution.id
      && message.id !== execution.closingMessageId && !message.delegationId && !message.senderParticipantId
      && ["queued", "running"].includes(message.status));
}

export function prepareMessageExecution(value: Conversation, message: Message, participantId?: string): boolean {
  if (!messageRevisionReady(value, message)) return false;
  if (!message.executionId) return true;
  const execution = messageExecution(value, message);
  if (!execution || execution.state !== "active" || execution.pendingControl) return false;
  if (execution.budget.calls >= execution.budget.maxCalls || execution.budget.elapsedMs >= execution.budget.maxDurationMs) {
    return false;
  }
  if (!durationForTurn(value, execution, message)) return false;
  // Accepted queued retries/replacements already hold their call; ordinary dispatches and fresh
  // closings must defer until those reservations have run.
  const coordinated = !!coordinatedExecutionRoot(value, execution);
  const closing = execution.closingMessageId === message.id;
  const except = closing ? [message.id, ...(message.inputMessageIds ?? [])] : message.id;
  const queued = queuedExecutionRetryCount(value, execution, except);
  if (closing && queued > 0) return false;
  const reserveClosing = !closing && executionReservesClosing(execution) && (coordinated || execution.budget.coordinator !== undefined);
  const limit = executionGlobalLimit(execution, reserveClosing);
  if (execution.budget.calls + queued >= limit) return false;
  const recipients = participantId ? [participantId] : [...new Set(message.effectiveParticipantIds ?? message.addressedParticipantIds)];
  if (!recipients.some(recipient => {
    const bucket = executionCallBucket(value, execution, message, recipient);
    const bucketQueued = queuedExecutionRetryCount(value, execution, except, bucket);
    return executionBucketHasCapacity(execution, bucket, reserveClosing, bucketQueued);
  })) return false;
  return true;
}

/** Called only inside the durable turn claim. Queued messages do not allocate work objects. */
export function claimMessageExecution(value: Conversation, message: Message, participantId: string, turn: Turn, defaultRequestDurationMs?: number): void {
  if (turn.workItemId) return;
  let execution = message.executionId ? messageExecution(value, message)
    : value.executions?.find(e => !e.superseded && e.rootMessageId === message.id && e.ownerParticipantId === participantId);
  if (!execution) {
    if (message.internal || message.executionId) reject("EXECUTION_NOT_FOUND");
    execution = ConversationExecutionSchema.parse({ id: `x-${randomUUID()}`, rootMessageId: message.id, ownerParticipantId: participantId, revision: 0, state: "active",
      budget: newExecutionCallBudget(message, participantId, defaultRequestDurationMs ?? value.requestDurationMs ?? DEFAULT_REQUEST_MS), delegations: [], resultMessageId: null, closingMessageId: null });
    (value.executions ??= []).push(execution);
  }
  if (execution.state !== "active" || execution.pendingControl) reject("EXECUTION_NOT_ACTIVE");
  if (execution.files && execution.files.rootId !== value.executionRootId) reject("EXECUTION_ROOT_CHANGED");
  if (execution.budget.calls >= execution.budget.maxCalls || execution.budget.elapsedMs >= execution.budget.maxDurationMs) reject("EXECUTION_BUDGET_EXHAUSTED");
  const coordinated = !!coordinatedExecutionRoot(value, execution);
  const closing = execution.closingMessageId === message.id;
  const reserveClosing = !closing && executionReservesClosing(execution) && (coordinated || execution.budget.coordinator !== undefined);
  const bucket = executionCallBucket(value, execution, message, participantId);
  if (!executionBucketHasCapacity(execution, bucket, reserveClosing)) reject(message.delegationId ? "EXECUTION_DELEGATION_BUDGET" : "EXECUTION_BUDGET_EXHAUSTED");
  turn.budgetBucket = bucket.kind;
  const durationLimitMs = durationForTurn(value, execution, message);
  if (!durationLimitMs) reject("EXECUTION_BUDGET_EXHAUSTED");
  turn.durationLimitMs = durationLimitMs;
  assertDelegationWaitGraph(value);
  const edge = message.delegationId ? execution.delegations.find(d => d.id === message.delegationId) : undefined;
  const recipient = edge ? message.reviewTask ? edge.reviewerParticipantId : edge.ownerParticipantId : execution.ownerParticipantId;
  if (recipient !== participantId || message.delegationId && !edge) reject("EXECUTION_AUTHORITY_CONFLICT");
  if (edge) { turn.delegationId = edge.id; turn.delegationRevision = edge.revision; if (!message.reviewTask) edge.state = "running"; }
  turn.executionId = execution.id; turn.executionRevision = execution.revision; turn.reviewTask = message.reviewTask ?? false;
  reserveExecutionCall(execution, turn, executionCallBucket(value, execution, message, participantId));
}

export function assertMessageExecutionTurn(value: Conversation, turn: Turn): ConversationExecution {
  const execution = messageExecution(value, turn);
  if (!execution || terminal(execution.state) || execution.revision !== turn.executionRevision) reject("EXECUTION_AUTHORITY_CONFLICT");
  const edge = turn.delegationId ? execution.delegations.find(d => d.id === turn.delegationId) : undefined;
  if (turn.delegationId && !edge) reject("EXECUTION_AUTHORITY_CONFLICT");
  if (edge ? edge.revision !== turn.delegationRevision || (turn.reviewTask ? edge.reviewerParticipantId : edge.ownerParticipantId) !== turn.participantId
    : execution.ownerParticipantId !== turn.participantId) reject("EXECUTION_AUTHORITY_CONFLICT");
  return execution;
}

function enqueue(value: Conversation, execution: ConversationExecution, text: string, participantId: string, inputs: string[], edge?: ConversationExecution["delegations"][number], review = false, userReply = false, runtime?: "read-result"): string {
  const id = randomUUID(), rootPriority = value.transport?.messages.find(message => message.id === execution.rootMessageId)?.dispatchOrder;
  value.transport!.messages.push({ id, sequence: value.transport!.messages.length + 1, text, addressedParticipantIds: [participantId], primaryRevision: value.primaryRevision,
    executionId: execution.id, ...(edge ? { delegationId: edge.id, reviewTask: review } : {}), ...(rootPriority !== undefined ? { dispatchOrder: rootPriority } : {}), internal: !userReply, ...(runtime ? { runtime } : {}), status: "queued", createdAt: new Date().toISOString(), inputMessageIds: [...new Set(inputs)] });
  return id;
}

/** The coordinator may choose a subset only for a multi-member primary-led round that froze the setting. */
function autoParticipation(root: Message | undefined): boolean {
  return !!root && root.routing?.mode === "coordinated" && root.routing.coordinatorAutoParticipation === true && root.addressedParticipantIds.length > 1;
}

type Attempt = NonNullable<Message["attempts"]>[number];
type ParticipationEntry = NonNullable<ConversationExecution["nonParticipation"]>[number];
const CAP_REASON = `超出单轮自主组队上限（最多 ${AUTO_PARTICIPATION_MAX_MEMBERS} 位），未参与本轮。`;

/** A call took part unless its receipt proves it never got past preflight. */
function attemptTookPart(attempt: Attempt | undefined): boolean {
  return !!attempt && !(attempt.unspawned && attempt.startedAt === null && (attempt.state === "failed" || attempt.state === "cancelled"));
}

function messageTookPart(message: Message | undefined, participantId: string): boolean {
  if (!message) return false;
  const turns = new Set((message.deliveries ?? []).filter(delivery => delivery.participantId === participantId).map(delivery => delivery.turnId));
  return (message.attempts ?? []).some(attempt => turns.has(attempt.id) && attemptTookPart(attempt));
}

/** Whether this member's own call for a step actually started; being scheduled or assigned is not enough. */
function stepTookPart(value: Conversation, edge: ConversationExecution["delegations"][number], review: boolean): boolean {
  if (review) { if (edge.reviewMessageId) return true; }
  else if (edge.resultMessageId || ["running", "waiting", "reviewing", "changes_requested", "done"].includes(edge.state)) return true;
  const message = value.transport?.messages.find(m => m.id === edge.dispatchMessageId);
  const participantId = review ? edge.reviewerParticipantId : edge.ownerParticipantId;
  return !!participantId && messageTookPart(message, participantId);
}

function memberTookPart(value: Conversation, execution: ConversationExecution, participantId: string): boolean {
  return execution.delegations.some(edge => (edge.ownerParticipantId === participantId && stepTookPart(value, edge, false))
    || (edge.reviewerParticipantId === participantId && stepTookPart(value, edge, true))
    // A step taken over or reworked after a failed call still keeps the earlier dispatch receipts.
    || (value.transport?.messages ?? []).some(message => message.executionId === execution.id && message.delegationId === edge.id && messageTookPart(message, participantId)));
}

function memberFailedBeforeStart(value: Conversation, execution: ConversationExecution, participantId: string): boolean {
  for (const message of value.transport?.messages ?? []) {
    if (message.executionId !== execution.id || !message.delegationId || !execution.delegations.some(edge => edge.id === message.delegationId)) continue;
    const turns = new Set((message.deliveries ?? []).filter(delivery => delivery.participantId === participantId).map(delivery => delivery.turnId));
    if (!turns.size) continue;
    if ((message.attempts ?? []).some(attempt => turns.has(attempt.id) && attempt.state === "failed" && !attemptTookPart(attempt))) return true;
  }
  return false;
}

/**
 * The round's participation record, derived from the same call receipts the members tab reads. Concrete
 * facts (cap, dependency dropped in planning, an assignment that never started) are recomputed every round,
 * so an earlier generic "the coordinator did not involve them" can never outlive what actually happened.
 */
function participationEntries(value: Conversation, execution: ConversationExecution, root: Message, sourceMessageId: string): ParticipationEntry[] {
  const earlier = new Map((execution.nonParticipation ?? []).map(entry => [entry.participantId, entry]));
  const final = terminal(execution.state), entries: ParticipationEntry[] = [];
  for (const participantId of root.addressedParticipantIds) {
    if (participantId === execution.ownerParticipantId) continue;
    if (memberTookPart(value, execution, participantId)) continue;
    if (execution.participationOmitted?.includes(participantId)) { entries.push({ participantId, sourceMessageId, kind: "cap", reason: CAP_REASON }); continue; }
    const owned = execution.delegations.filter(edge => edge.ownerParticipantId === participantId);
    const reviewed = execution.delegations.filter(edge => edge.reviewerParticipantId === participantId);
    if (reviewed.length) {
      if (final || reviewed.every(edge => edgeTerminal(edge.state))) entries.push({ participantId, sourceMessageId, kind: "review-not-started", reason: "复核未执行（前置步骤没有完成）；没有该成员的复核结果。" });
      continue;
    }
    if (owned.length) {
      if (!final && !owned.every(edge => edgeTerminal(edge.state))) continue;
      // Only a failed dependency is a dependency reason; a coordinator failure or manual close
      // cancelled the assignment for another reason and must not be blamed on a dependency.
      const dependency = owned.some(edge => edge.failureCode === "DELEGATION_DEPENDENCY_FAILED");
      const cancelled = owned.some(edge => edge.state === "cancelled");
      entries.push({ participantId, sourceMessageId, kind: dependency ? "dependency" : "not-started",
        reason: dependency ? "所依赖的委派未执行，本轮未参与。" : cancelled ? "分配已取消（本轮没有完成），未执行。" : "执行未启动（该步骤没有产出）；没有该成员的执行结果。" });
      continue;
    }
    if (memberFailedBeforeStart(value, execution, participantId)) {
      entries.push({ participantId, sourceMessageId, kind: "not-started", reason: "执行未启动（该步骤没有产出）；没有该成员的执行结果。" });
      continue;
    }
    // Recorded when the planning round dropped this member's assignment with its dependency.
    const previous = earlier.get(participantId);
    if (previous?.kind === "dependency") { entries.push({ ...previous, sourceMessageId }); continue; }
    // Mid-round the coordinator may still involve them; only a finished round can call them skipped.
    if (!final) continue;
    entries.push({ participantId, sourceMessageId, kind: "skipped",
      reason: autoParticipation(root) ? "协调者判断该成员无需参与；没有该成员的执行结果。" : "协调者未分派该成员；没有该成员的执行结果。" });
  }
  return entries;
}

/** Re-derive the round's participation record when an execution reaches a terminal state outside settle(). */
export function refreshParticipation(value: Conversation, execution: ConversationExecution, sourceMessageId?: string): void {
  const root = coordinatedExecutionRoot(value, execution);
  if (!root) return;
  execution.nonParticipation = participationEntries(value, execution, root, sourceMessageId ?? execution.resultMessageId ?? execution.rootMessageId);
}

/** A coordinated reply cannot silently finish on behalf of the other selected members. */
function missingContributors(value: Conversation, execution: ConversationExecution, turn: Turn, root: Message | undefined, output?: ConversationWorkOutput) {
  const previousRetry = root?.retryOfExecutionId ? value.executions?.find(item => item.id === root.retryOfExecutionId) : undefined;
  const retryAfterCoordinatorFailure = !!previousRetry && !previousRetry.delegations.length && previousRetry.resultMessageId === null;
  const retryAfterCompletedPartial = !!previousRetry && previousRetry.state === "completed" && previousRetry.delegations.length > 0
    && previousRetry.delegations.every(edge => edge.state === "done") && completedUnstartedFailures(value, previousRetry).length > 0;
  if (!root || (root.retryOfExecutionId && !retryAfterCoordinatorFailure && !retryAfterCompletedPartial) || turn.delegationId || turn.reviewTask || execution.closingMessageId) return [];
  if (autoParticipation(root)) return [];
  if (output && output.disposition !== "done" && !(output.disposition === "continue" && output.actions.length)) return [];
  const assigned = new Set([execution.ownerParticipantId]);
  for (const step of [...execution.delegations, ...(output?.actions ?? []).filter(a => a.kind === "task.delegate")]) {
    assigned.add(step.ownerParticipantId);
    if (step.reviewerParticipantId) assigned.add(step.reviewerParticipantId);
  }
  const required = retryAfterCompletedPartial ? new Set(completedUnstartedFailures(value, previousRetry!).map(item => item.participantId)) : undefined;
  const original = retryAfterCompletedPartial ? originalRequestMessage(value, execution.id) ?? root : root;
  return root.addressedParticipantIds.filter(id => !assigned.has(id) && value.participants.some(p => p.enabled && p.id === id) && (!required || required.has(id)))
    .map(ownerParticipantId => ({ kind: "task.delegate" as const, id: `selected-${randomUUID()}`, ownerParticipantId,
      title: retryAfterCompletedPartial ? "补齐未执行的分工" : "回应原消息", dependsOn: [],
      request: retryAfterCompletedPartial
        ? `请补做用户原请求（${original.id}）中此前未启动的成员任务，沿用已完成成员的结果，只提交你负责的部分。`
        : `请回应用户的原消息（${root.id}），给出你自己的答复。简单问候请简短回应。涉及操作时只提供意见，避免重复执行其他成员的操作。` }));
}

/** Inputs a delegated member can actually receive: visible, not cancelled, and at or before the request root. */
function delegationInputs(value: Conversation, participantId: string, ids: readonly string[], rootMessageId: string, keepLater = false, keepCancelledForExecution?: string): string[] {
  const messages = value.transport?.messages ?? [], byId = new Map(messages.map(message => [message.id, message]));
  const rootSequence = messages.find(message => message.id === rootMessageId)?.sequence ?? Infinity;
  const visible = new Set(visibleConversationMessages(value, participantId).map(message => message.id));
  return [...new Set(ids)].filter(id => { const message = byId.get(id);
    const ownChain = message?.status === "cancelled" && message.executionId === keepCancelledForExecution;
    return !!message && visible.has(id) && (message.status !== "cancelled" || ownChain) && (keepLater || message.sequence <= rootSequence); });
}

/** Inputs a resumed call actually needs: this execution's root and step inputs plus the cancelled call
 * itself, never the member session's whole inherited history, which can cite cancelled records from
 * earlier executions that are outside the resumed request's scope. Repeated cancellations keep the
 * prior calls in this execution's own chain so later resumes still see the original assignment. */
function continuationInputs(value: Conversation, execution: ConversationExecution, turn: Turn, resultId: string | null): string[] {
  const source = value.transport?.messages.find(message => message.id === turn.messageId);
  const edge = turn.delegationId ? execution.delegations.find(d => d.id === turn.delegationId) : undefined;
  const inputs = delegationInputs(value, turn.participantId, [execution.rootMessageId, ...(edge?.inputMessageIds ?? []), ...(source?.inputMessageIds ?? []), ...(resultId ? [resultId] : [])], execution.rootMessageId, true, execution.id);
  if (source) inputs.push(source.id);
  return [...new Set(inputs)];
}

function applyActions(value: Conversation, execution: ConversationExecution, turn: Turn, output: ConversationWorkOutput | undefined, outputMessageId: string): number {
  const root = coordinatedExecutionRoot(value, execution);
  const missing = missingContributors(value, execution, turn, root, output);
  const actions = [...(output?.actions ?? []), ...missing];
  if (!actions.length) return 0;
  if (turn.reviewTask || execution.pendingControl) reject("EXECUTION_AUTHORITY_CONFLICT");
  const previousClosingId = execution.closingMessageId;
  let applied = 0;
  const next = structuredClone(execution);
  const autoRoot = root?.routing?.mode === "coordinated" && root.routing.coordinatorAutoParticipation === true;
  const involved = new Set<string>();
  for (const edge of next.delegations) for (const id of [edge.ownerParticipantId, ...(edge.reviewerParticipantId ? [edge.reviewerParticipantId] : [])]) if (id !== execution.ownerParticipantId) involved.add(id);
  // Count members whose delegated calls actually started, even after a step is reworked away
  // from them; the round's participation record keeps their receipts too.
  for (const message of value.transport?.messages ?? []) {
    if (message.executionId !== execution.id || !message.delegationId) continue;
    for (const delivery of message.deliveries ?? []) if (delivery.participantId !== execution.ownerParticipantId && messageTookPart(message, delivery.participantId)) involved.add(delivery.participantId);
  }
  const omitted = new Set<string>(next.participationOmitted ?? []), dropped = new Set<string>();
  // Members whose assignment died with a dropped dependency need their own reason later; "coordinator
  // chose not to involve them" would be false.
  const blocked = new Map<string, string>();
  const source = value.transport?.messages.find(m => m.id === execution.rootMessageId);
  if (source?.retryOfExecutionId && source.routing?.mode === "direct") reject("DELEGATION_PARTICIPANT_SCOPE");
  if (root && (turn.delegationId || turn.participantId !== execution.ownerParticipantId)) reject("EXECUTION_AUTHORITY_CONFLICT");
  for (const raw of actions) {
    const action = ConversationWorkActionSchema.parse(raw);
    if (action.kind === "task.rework") {
      if (turn.participantId !== execution.ownerParticipantId || turn.delegationId) reject("EXECUTION_AUTHORITY_CONFLICT");
      const edge = next.delegations.find(d => d.id === action.taskId);
      if (!edge || !["done", "changes_requested", "failed"].includes(edge.state)) reject("DELEGATION_REWORK_UNSAFE");
      if (action.expectedTaskRevision !== undefined && action.expectedTaskRevision !== edge.revision) reject("DELEGATION_REWORK_UNSAFE");
      // An unconfirmed call may already have side effects; reworking it would silently replay it.
      const dispatch = edge.dispatchMessageId ? value.transport?.messages.find(message => message.id === edge.dispatchMessageId) : undefined;
      const unconfirmedEdge = edge.failureCode === "RESULT_UNCONFIRMED"
        || !!dispatch && (dispatch.status === "unknown" || dispatch.attempts?.some(attempt => attempt.state === "unknown" || attempt.code === "RESULT_UNCONFIRMED")
          || dispatch.deliveries?.some(delivery => delivery.state === "unknown"))
        || (value.turns ?? []).some(item => item.executionId === execution.id && item.delegationId === edge.id
          && (item.state === "unknown" || item.failureCode === "RESULT_UNCONFIRMED"));
      if (unconfirmedEdge) reject("DELEGATION_REWORK_UNSAFE");
      const replacement = action.ownerParticipantId;
      // Only a failed step may change hands; taking one over yourself is the narrow exception.
      if (replacement && edge.state !== "failed") reject("DELEGATION_REWORK_UNSAFE");
      if (replacement && !value.participants.some(p => p.id === replacement && p.enabled)) reject("DELEGATION_PARTICIPANT_INVALID");
      if (replacement && root && replacement !== execution.ownerParticipantId && !root.addressedParticipantIds.includes(replacement)) reject("DELEGATION_PARTICIPANT_SCOPE");
      if (replacement && autoRoot && replacement !== execution.ownerParticipantId && !involved.has(replacement) && involved.size + 1 > AUTO_PARTICIPATION_MAX_MEMBERS) reject("DELEGATION_PARTICIPANT_SCOPE");
      const invalidated = new Set([edge.id]);
      for (let i = 0; i < next.delegations.length; i++) for (const candidate of next.delegations) {
        if (candidate.dependsOn.some(id => invalidated.has(id))) invalidated.add(candidate.id);
      }
      for (const candidate of next.delegations) if (invalidated.has(candidate.id) && candidate.id !== edge.id) {
        const dependencyCancelled = candidate.state === "cancelled" && candidate.failureCode === "DELEGATION_DEPENDENCY_FAILED";
        if (!dependencyCancelled && ["running", "reviewing", "waiting"].includes(candidate.state)
          || value.transport?.messages.some(m => m.id === candidate.dispatchMessageId && ["queued", "running", "unknown"].includes(m.status))) reject("DELEGATION_REWORK_UNSAFE");
        candidate.state = "queued"; candidate.revision++; candidate.resultMessageId = null; candidate.reviewMessageId = null; candidate.dispatchMessageId = null;
        delete candidate.failureCode; delete candidate.dispositioned;
      }
      edge.request = action.request; edge.state = "queued"; edge.revision++; edge.resultMessageId = null; edge.dispatchMessageId = null;
      if (replacement) {
        edge.ownerParticipantId = replacement;
        if (replacement === execution.ownerParticipantId) edge.takenOverBy = replacement; else {
          delete edge.takenOverBy;
          if (autoRoot) {
            involved.add(replacement); omitted.delete(replacement);
            if (next.nonParticipation) next.nonParticipation = next.nonParticipation.filter(entry => entry.participantId !== replacement);
          }
        }
      }
      edge.inputMessageIds = delegationInputs(value, edge.ownerParticipantId, [...edge.inputMessageIds, outputMessageId], execution.rootMessageId);
      edge.reviewMessageId = null; delete edge.failureCode; delete edge.dispositioned; next.closingMessageId = null; applied++; continue;
    }
    if (next.delegations.length >= 32 || next.delegations.some(e => e.id === action.id)) reject("DELEGATION_LIMIT_OR_DUPLICATE");
    if (action.dependsOn.some(id => dropped.has(id))) {
      dropped.add(action.id);
      for (const id of [action.ownerParticipantId, ...(action.reviewerParticipantId ? [action.reviewerParticipantId] : [])]) {
        if (id !== execution.ownerParticipantId) blocked.set(id, "所依赖的委派未执行，本轮未参与。");
      }
      continue;
    }
    if (root && (action.ownerParticipantId === execution.ownerParticipantId || !root.addressedParticipantIds.includes(action.ownerParticipantId)
      || action.reviewerParticipantId && action.reviewerParticipantId !== execution.ownerParticipantId && !root.addressedParticipantIds.includes(action.reviewerParticipantId))) reject("DELEGATION_PARTICIPANT_SCOPE");
    if (![action.ownerParticipantId, ...(action.reviewerParticipantId ? [action.reviewerParticipantId] : [])].every(id => value.participants.some(p => p.id === id && p.enabled))) reject("DELEGATION_PARTICIPANT_INVALID");
    if (autoRoot) {
      // The cap counts distinct members across every delegation layer, not delegation calls.
      const members = [...new Set([action.ownerParticipantId, ...(action.reviewerParticipantId ? [action.reviewerParticipantId] : [])].filter(id => id !== execution.ownerParticipantId))];
      const fresh = members.filter(id => !involved.has(id));
      if (involved.size + fresh.length > AUTO_PARTICIPATION_MAX_MEMBERS) {
        dropped.add(action.id); for (const id of fresh) omitted.add(id); continue;
      }
      for (const id of members) { involved.add(id); omitted.delete(id); }
    }
    const parent = turn.delegationId ? next.delegations.find(e => e.id === turn.delegationId) : undefined, depth = (parent?.depth ?? 0) + 1;
    if (depth > 3) reject("DELEGATION_DEPTH");
    // A delegated step reasons from the request root plus its own assignment; inheriting the
    // coordinator's whole reading list would drag in other members' private messages and blow up
    // the child's context. Its visible history still comes from the ordinary context builder.
    next.delegations.push({ ...(action.writes === false ? { writes: false } : {}), id: action.id, parentId: parent?.id ?? null, ownerParticipantId: action.ownerParticipantId, reviewerParticipantId: action.reviewerParticipantId ?? null,
      request: action.request, dependsOn: action.dependsOn, depth, revision: 0, state: "queued", inputMessageIds: delegationInputs(value, action.ownerParticipantId, [execution.rootMessageId], execution.rootMessageId),
      dispatchMessageId: null, resultMessageId: null });
    // A new step changes the closing basis; an older closing summary cannot stand for it.
    next.closingMessageId = null; applied++;
  }
  // Parent waits and explicit dependencies form one graph. Reject cycles before any edge is committed.
  next.participationOmitted = omitted.size ? [...omitted] : undefined;
  if (next.delegations.length) ensureExecutionCoordinatorBudget(next);
  if (blocked.size) {
    const reasons = new Map((next.nonParticipation ?? []).map(entry => [entry.participantId, entry]));
    for (const [participantId, reason] of blocked) if (!reasons.get(participantId)?.kind) reasons.set(participantId, { participantId, reason, sourceMessageId: outputMessageId, kind: "dependency" });
    next.nonParticipation = [...reasons.values()];
  }
  try { ConversationExecutionSchema.parse(next); } catch { reject("DELEGATION_INVALID"); }
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) reject("DELEGATION_CYCLE");
    if (visited.has(id)) return;
    const edge = next.delegations.find(e => e.id === id); if (!edge) reject("DELEGATION_SCOPE");
    visiting.add(id); for (const id of [...edge.dependsOn, ...next.delegations.filter(e => e.parentId === edge.id).map(e => e.id)]) visit(id);
    visiting.delete(id); visited.add(id);
  };
  for (const edge of next.delegations) visit(edge.id);
  const preview = { ...value, executions: value.executions!.map(e => e.id === execution.id ? next : e) };
  assertDelegationWaitGraph(preview);
  execution.budget = next.budget; execution.delegations = next.delegations; execution.closingMessageId = next.closingMessageId; execution.participationOmitted = next.participationOmitted;
  if (previousClosingId && previousClosingId !== execution.closingMessageId) {
    const closingMessage = value.transport?.messages.find(message => message.id === previousClosingId);
    if (closingMessage?.status === "queued") closingMessage.status = "cancelled";
  }
  if (next.nonParticipation) execution.nonParticipation = next.nonParticipation;
  return applied;
}
export function validateMessageExecutionActions(value: Conversation, turn: Turn, output: ConversationWorkOutput): void {
  const preview = structuredClone(value), execution = assertMessageExecutionTurn(preview, turn);
  applyActions(preview, execution, turn, output, "validation-output");
}

/** One bounded correction for a coordinator disposition reply that failed validation; never replays the original request. */
function retryInvalidDisposition(value: Conversation, execution: ConversationExecution, turn: Turn): boolean {
  if (turn.failureCode !== "PROVIDER_RESPONSE_INVALID" || execution.dispositionMessageId !== turn.messageId || execution.dispositionCorrectionUsed
      || execution.state !== "active" || execution.pendingControl || turn.delegationId || turn.reviewTask
      || turn.participantId !== execution.ownerParticipantId || !coordinatedExecutionRoot(value, execution)) return false;
  const failed = execution.delegations.filter(edge => edge.state === "failed");
  if (!failed.length || !executionBucketHasCapacity(execution, coordinatorBucket(), true)) return false;
  if (execution.budget.calls >= execution.budget.maxCalls || execution.budget.elapsedMs >= execution.budget.maxDurationMs || !durationForTurn(value, execution, {})) return false;
  execution.dispositionCorrectionUsed = true;
  execution.dispositionMessageId = enqueue(value, execution,
    `上一条处置回复未通过格式校验（actions 格式不符合要求）。请重新提交这一轮的处置回复：只返回合法的 JSON 信封；${DISPOSITION_RULES}；沿用已完成的成员结果，不要重跑已完成的步骤。再次无效本轮将结束。`,
    execution.ownerParticipantId,
    [...new Set([execution.rootMessageId, turn.messageId, ...failed.flatMap(edge => [edge.dispatchMessageId, edge.resultMessageId].filter((id): id is string => !!id))])]);
  return true;
}

/** Manual in-place retry of a failed disposition turn; keeps the original execution, authorization and finished results. */
export function queueDispositionRetry(value: Conversation, execution: ConversationExecution): string {
  const failed = execution.delegations.filter(edge => edge.state === "failed");
  if (!failed.length || !coordinatedExecutionRoot(value, execution)) throw new ConversationControlError(409, "EXECUTION_RETRY_UNSAFE");
  if (!executionBucketHasCapacity(execution, coordinatorBucket(), true) || execution.budget.calls >= execution.budget.maxCalls
      || execution.budget.elapsedMs >= execution.budget.maxDurationMs || !durationForTurn(value, execution, {})) throw new ConversationControlError(409, "EXECUTION_BUDGET_EXHAUSTED");
  const previous = execution.dispositionMessageId;
  const id = enqueue(value, execution,
    `请重试处置以下失败步骤：\n${failedStepsEvidence(value, failed)}\n用 task.rework 处理失败步骤（${DISPOSITION_RULES}；expectedTaskRevision 取上面的版本号；ownerParticipantId 可指定接手人，包括你自己），或说明无法完成的原因。沿用已完成的成员结果，不要重跑已完成的步骤。`,
    execution.ownerParticipantId,
    [...new Set([execution.rootMessageId, ...(previous ? [previous] : []), ...failed.flatMap(edge => [edge.dispatchMessageId, edge.resultMessageId].filter((id): id is string => !!id))])]);
  execution.state = "active";
  delete execution.waitingReason;
  execution.dispositionCorrectionUsed = false;
  execution.dispositionMessageId = id;
  execution.revision++;
  return id;
}

export function failMessageExecutionStep(value: Conversation, turn: Turn, code: string): void {
  const execution = messageExecution(value, turn); if (!execution || terminal(execution.state)) return;
  const edge = execution.delegations.find(d => d.id === turn.delegationId);
  if (coordinatedExecutionRoot(value, execution) && edge) { edge.state = "failed"; edge.failureCode = code; edge.revision++; return; }
  execution.state = "failed";
  const liveEdge = (id: string) => value.turns?.some(item => item.executionId === execution.id && item.delegationId === id && ["starting", "running", "unknown"].includes(item.state)) ?? false;
  // Stop all sibling calls before declaring the failed root settled. Receipts
  // remain authoritative until every process has confirmed its exit.
  if (value.turns?.some(t => t.executionId === execution.id && ["starting", "running", "unknown"].includes(t.state))) execution.pendingControl = "cancel";
  for (const child of execution.delegations) {
    if (["done", "failed", "cancelled"].includes(child.state)) continue;
    if (liveEdge(child.id)) continue;
    if (child === edge) { child.state = "failed"; child.failureCode = code; child.revision++; }
    else { child.state = "cancelled"; child.failureCode = "COORDINATOR_FAILED"; child.revision++; }
  }
  for (const m of value.transport?.messages ?? []) if (m.executionId === execution.id && m.status === "queued") m.status = "cancelled";
  settleExecutionDecisions(value, execution);
  // A failed round still ends with an accurate list: a member who did take part must not stay in an
  // older skip list just because the summary never arrived.
  refreshParticipation(value, execution);
}

function settleExecutionDecisions(value: Conversation, execution: ConversationExecution): void {
  for (const record of unresolvedSessionDecisions(value).filter(item => item.executionId === execution.id)) {
    cancelSessionDecisionDelivery(value, record);
    resolveSessionDecision(value, record.id, "cancelled", "cancel");
  }
}

export function rejectMessageExecutionActions(value: Conversation, turn: Turn, code: string, resultId: string | null): void {
  const execution = messageExecution(value, turn); if (!execution || terminal(execution.state)) return;
  if (["DELEGATION_WAIT_CYCLE", "DELEGATION_WAIT_GRAPH_LIMIT"].includes(code) && !turn.delegationId) {
    const prefix = `Runtime拒绝本次分工：${code}`;
    const rejectedBefore = (value.transport?.messages ?? []).filter(message => message.executionId === execution.id
      && message.internal && message.text.startsWith(prefix)).length;
    const rejectedReply = resultId ? value.transport?.messages.find(message => message.id === resultId) : undefined;
    // A rejected first plan is progress noise, not a final reply. Give the coordinator one direct-answer retry.
    if (!rejectedBefore) {
      if (rejectedReply) rejectedReply.internal = true;
      enqueue(value, execution, `${prefix}。没有提交本次委派。下一次调用只能直接回答，或明确说明仍需用户处理；不得再提交 task.delegate。再次被拒绝后本轮会结束。`, turn.participantId, [execution.rootMessageId, ...(resultId ? [resultId] : [])]);
      return;
    }
    // Never let an invalid delegation loop spend the remaining budget. Keep the last rejected
    // reply as the best available answer, but terminate the round after one recovery attempt.
    turn.failureCode = code;
    failMessageExecutionStep(value, turn, code);
    return;
  }
  failMessageExecutionStep(value, turn, code);
}

/** A coordinator's first-request title is display text only: one line, no quotes, bounded length. */
export const AUTO_TITLE_MAX_CHARS = 24;
function applyAutoTitle(value: Conversation, turn: Turn, execution: ConversationExecution, output?: ConversationWorkOutput): void {
  if (!value.titleAuto || !output?.title || turn.delegationId || turn.reviewTask || execution.closingMessageId === turn.messageId) return;
  const requests = (value.transport?.messages ?? []).filter(message => !message.senderParticipantId && !message.internal);
  if (requests.length !== 1 || requests[0].id !== execution.rootMessageId) return;
  const title = Array.from(output.title.replace(/\s+/g, " ").trim().replace(/^["'“”‘’《【「『]+|["'“”‘’》。.!！?？】」』]+$/g, "").trim()).slice(0, AUTO_TITLE_MAX_CHARS).join("").trim();
  if (!title) return;
  value.title = title; value.titleAuto = false;
}

export function settleMessageExecution(value: Conversation, turn: Turn, state: Turn["state"], resultId: string | null, output?: ConversationWorkOutput, toolResults?: unknown[], elapsedMs = 0,
  interval?: { startedAt?: string | null; endedAt?: string | null; pausedMs?: number; started?: boolean }): void {
  const execution = messageExecution(value, turn); if (!execution) return;
  const rootCoordinated = coordinatedExecutionRoot(value, execution);
  chargeDuration(execution, elapsedMs, interval?.startedAt, interval?.endedAt, interval?.pausedMs);
  // A reservation becomes a charge only when the provider actually started. Unknown started calls stay charged;
  // a preflight result that explicitly reports it never started releases the reservation.
  settleExecutionCall(execution, turn, interval?.started ?? (state !== "failed" && state !== "cancelled"));
  if (state === "unknown") return;
  // A sibling may already have failed. Persist this call's receipt without accepting late actions.
  if (terminal(execution.state)) { if (execution.pendingControl) settleExecutionControl(value, execution); return; }
  assertMessageExecutionTurn(value, turn);
  if (execution.pendingControl) {
    if (execution.pendingControl === "pause") {
      // Persist the exact participant/step and any confirmed tool receipt before stopping.
      const edge = execution.delegations.find(d => d.id === turn.delegationId);
      const closing = execution.closingMessageId === turn.messageId;
      const disposition = execution.dispositionMessageId === turn.messageId;
      // A pause is a durable stop point, not a hidden user instruction. Keep only the
      // checkpoint; an explicit conversation resume creates the single continuation.
      const checkpoint = {
        turnId: turn.id, participantId: turn.participantId,
        inputMessageIds: continuationInputs(value, execution, turn, resultId),
        ...(turn.delegationId ? { delegationId: turn.delegationId } : {}), ...(turn.reviewTask ? { reviewTask: true } : {}),
        ...(closing ? { closing: true } : {}), ...(disposition ? { disposition: true } : {}), ...(toolResults?.length ? { toolResults: toolResults.slice(0, 200) } : {}),
      };
      execution.pauseCheckpoints = [...(execution.pauseCheckpoints ?? []).filter(item => item.turnId !== turn.id), checkpoint].slice(-32);
    }
    settleExecutionControl(value, execution); return;
  }
  if (state === "cancelled") {
    const edge = execution.delegations.find(d => d.id === turn.delegationId);
    const closing = execution.closingMessageId === turn.messageId;
    const disposition = execution.dispositionMessageId === turn.messageId;
    const id = enqueue(value, execution, "运行时已停止上一步骤；本次调用是明确恢复后的继续调用。请先核对已提交结果和副作用，再继续原请求；只有确实缺少用户提供的信息时才返回 wait。", turn.participantId, continuationInputs(value, execution, turn, resultId), edge, !!turn.reviewTask);
    if (closing) execution.closingMessageId = id;
    if (disposition) execution.dispositionMessageId = id;
    if (edge) { edge.state = turn.reviewTask ? "reviewing" : "queued"; edge.dispatchMessageId = id; }
    if (execution.state === "active" || execution.state === "waiting") execution.suspendedState ??= execution.state;
    execution.state = "paused"; noteForegroundRootPaused(value, execution.rootMessageId); return;
  }
  if (state !== "succeeded" || !resultId) {
    if (state === "failed" && retryInvalidDisposition(value, execution, turn)) return;
    failMessageExecutionStep(value, turn, "DELEGATION_FAILED"); return;
  }
  applyAutoTitle(value, turn, execution, output);
  const appliedActions = !toolResults || output?.actions.length ? applyActions(value, execution, turn, output, resultId) : 0;
  const edge = turn.delegationId ? execution.delegations.find(d => d.id === turn.delegationId) : undefined;
  if (toolResults) {
    const closing = execution.closingMessageId === turn.messageId;
    const disposition = execution.dispositionMessageId === turn.messageId;
    if (edge) edge.state = turn.reviewTask ? "reviewing" : "queued";
    const id = enqueue(value, execution, `Runtime file results (data): ${JSON.stringify(toolResults).slice(0, 50000)}\nContinue this request; verify changes before finishing.`, turn.participantId, [resultId], edge, !!turn.reviewTask, false, "read-result");
    if (closing) execution.closingMessageId = id;
    if (disposition) execution.dispositionMessageId = id;
    if (edge) edge.dispatchMessageId = id;
    return;
  }
  if (edge) {
    if (turn.reviewTask) {
      if (!output?.review) reject("DELEGATION_REVIEW_REQUIRED");
      edge.state = output.review === "pass" ? "done" : "changes_requested"; edge.reviewMessageId = resultId; edge.revision++;
      if (edge.state === "changes_requested") enqueue(value, execution, `复核请求修改：${edge.id}。请结合复核结果安排返工。`, execution.ownerParticipantId, [resultId, ...(edge.resultMessageId ? [edge.resultMessageId] : [])]);
    } else {
      edge.resultMessageId = resultId; edge.revision++;
      const children = execution.delegations.filter(e => e.parentId === edge.id);
      edge.state = children.some(e => e.state !== "done") ? "waiting" : output?.disposition === "wait" ? "queued" : edge.reviewerParticipantId ? "reviewing" : "done";
      if (edge.state === "reviewing") edge.dispatchMessageId = null;
      if (output?.disposition === "wait" && !children.some(e => e.state !== "done")) { execution.state = "waiting"; execution.waitingReason = "user"; edge.dispatchMessageId = null; }
    }
  } else {
    execution.resultMessageId = resultId;
    if (execution.delegations.length) {
      if (execution.delegations.every(e => rootCoordinated ? edgeTerminal(e.state) : e.state === "done") && execution.closingMessageId === turn.messageId && !appliedActions) execution.state = output?.disposition === "wait" ? "waiting" : execution.delegations.some(e => e.state !== "done") ? "failed" : "completed";
    } else if (output?.disposition === "continue") enqueue(value, execution, "继续原请求，核对已提交结果后回复。", turn.participantId, [resultId]);
    else execution.state = output?.disposition === "wait" ? "waiting" : "completed";
    if (execution.state === "waiting") execution.waitingReason = "user";
    if (rootCoordinated) {
      // Recompute from receipts, never merge an older generic reason ahead of what actually happened.
      refreshParticipation(value, execution, resultId);
    }
  }
}

function cancelDependencyBlockedEdges(value: Conversation, execution: ConversationExecution): boolean {
  let changed = false;
  for (let again = true; again;) {
    again = false;
    for (const edge of execution.delegations) {
      if (!["queued", "waiting", "reviewing"].includes(edge.state)) continue;
      const dependencies = [...edge.dependsOn, ...execution.delegations.filter(item => item.parentId === edge.id).map(item => item.id)];
      if (!dependencies.some(id => ["failed", "cancelled"].includes(execution.delegations.find(item => item.id === id)?.state ?? ""))) continue;
      edge.state = "cancelled"; edge.failureCode = "DELEGATION_DEPENDENCY_FAILED"; edge.revision++;
      const queued = value.transport!.messages.find(message => message.id === edge.dispatchMessageId);
      if (queued?.status === "queued") queued.status = "cancelled";
      again = true; changed = true;
    }
  }
  return changed;
}

export function scheduleMessageExecutions(value: Conversation): boolean {
  if (value.pendingControl) return false;
  let changed = false;
  for (const execution of value.executions ?? []) {
    let budgetBlocked = false;
    const rootMessage = value.transport?.messages.find(message => message.id === execution.rootMessageId);
    if (!rootMessage || !canDispatchMessage(value, rootMessage)) continue;
    if (execution.state !== "active" || execution.pendingControl) {
      // A waiting round whose blocking choice was cancelled can still close within the remaining reserve.
      if (execution.state === "waiting" && execution.waitingReason === "budget" && !execution.pendingControl && coordinatedExecutionRoot(value, execution)
        && execution.delegations.length > 0) {
        if (cancelDependencyBlockedEdges(value, execution)) changed = true;
        if (execution.delegations.every(edge => edgeTerminal(edge.state))
          && !coordinatorContinuationBlocked(value, execution)
          && !hasPendingSessionDecisionForExecution(value, execution.id)
          && !value.turns?.some(turn => turn.executionId === execution.id && ["starting", "running", "unknown"].includes(turn.state))
          && execution.budget.calls < execution.budget.maxCalls && execution.budget.elapsedMs < execution.budget.maxDurationMs
          && durationForTurn(value, execution, {}) > 0) {
          execution.state = "active"; delete execution.waitingReason; execution.revision++; changed = true;
        }
      }
      continue;
    }
    const pendingRootDecision = hasPendingSessionDecisionForExecution(value, execution.id);
    const unfinished = execution.delegations.filter(d => !edgeTerminal(d.state));
    const coordinated = !!coordinatedExecutionRoot(value, execution);
    const closingBucket = coordinated || execution.budget.coordinator ? coordinatorBucket() : memberBucket(execution.ownerParticipantId);
    // Same reserve rule the claim uses: a coordinated non-closing message that cannot spend the
    // closing call waits for budget instead of leaving the execution active with a stuck queue.
    const blockedContinuation = !unfinished.length && coordinatorContinuationBlocked(value, execution);
    // Same test the claim uses: a member step that cannot get any time after the summary's share waits for more.
    if (coordinated && (unfinished.length || blockedContinuation) && (execution.budget.calls >= execution.budget.maxCalls - 1
      || unfinished.length && !durationForTurn(value, execution, { delegationId: unfinished[0].id }))) {
      if (!value.turns?.some(t => t.executionId === execution.id && ["starting", "running", "unknown"].includes(t.state))) {
        execution.state = "waiting"; execution.waitingReason = "budget"; changed = true;
      }
      continue;
    }
    if (execution.budget.calls >= execution.budget.maxCalls || execution.budget.elapsedMs >= execution.budget.maxDurationMs) {
      if (!value.turns?.some(t => t.executionId === execution.id && ["starting", "running", "unknown"].includes(t.state))) {
        execution.state = "waiting"; execution.waitingReason = "budget"; changed = true;
      }
      continue;
    }
    if (coordinatedExecutionRoot(value, execution) && !value.turns?.some(t => t.executionId === execution.id && ["starting", "running", "unknown"].includes(t.state))) {
      for (const edge of execution.delegations) {
        if (edge.state !== "failed" || edge.dispositioned || edge.autoRetryUsed) continue;
        const dispatch = value.transport?.messages.find(m => m.id === edge.dispatchMessageId);
        const delivery = dispatch?.deliveries?.find(d => d.participantId === edge.ownerParticipantId);
        const attempt = dispatch?.attempts?.find(a => a.id === delivery?.turnId) ?? dispatch?.attempts?.at(-1);
        if (attempt?.retryable !== true || attempt.state !== "failed" || !attempt.unspawned || attempt.startedAt !== null) continue;
        if (!value.participants.some(p => p.id === edge.ownerParticipantId && p.enabled)) continue;
        if (pendingSessionDecisionForMessage(value, dispatch?.id)?.executionId === execution.id) continue;
        const reserveClosing = executionReservesClosing(execution) && (coordinated || execution.budget.coordinator !== undefined);
        if (!executionBucketHasCapacity(execution, memberBucket(edge.ownerParticipantId), reserveClosing)) { budgetBlocked = true; continue; }
        edge.state = "queued"; edge.revision++; edge.dispatchMessageId = null; edge.resultMessageId = null; edge.autoRetryUsed = true;
        delete edge.failureCode; delete edge.dispositioned; changed = true;
      }
    }
    if (coordinatedExecutionRoot(value, execution) && cancelDependencyBlockedEdges(value, execution)) changed = true;
    for (const edge of execution.delegations) {
      if (!["queued", "waiting", "reviewing"].includes(edge.state)) continue;
      if (pendingSessionDecisionForMessage(value, edge.dispatchMessageId)?.executionId === execution.id) continue;
      const dependencies = [...edge.dependsOn, ...execution.delegations.filter(e => e.parentId === edge.id).map(e => e.id)];
      if (dependencies.some(id => execution.delegations.find(e => e.id === id)?.state !== "done")) continue;
      const previous = value.transport!.messages.find(m => m.id === edge.dispatchMessageId);
      if (previous && ["queued", "running", "unknown"].includes(previous.status)) continue;
      if (edge.state === "queued" && previous) continue;
      const review = edge.state === "reviewing";
      const recipient = review ? edge.reviewerParticipantId! : edge.ownerParticipantId;
      const reserveClosing = executionReservesClosing(execution) && (coordinated || execution.budget.coordinator !== undefined);
      if (!executionBucketHasCapacity(execution, memberBucket(recipient), reserveClosing)) { budgetBlocked = true; continue; }
      const inputs = delegationInputs(value, recipient, [...edge.inputMessageIds, ...(edge.resultMessageId ? [edge.resultMessageId] : []), ...dependencies.flatMap(id => {
        const dependency = execution.delegations.find(e => e.id === id)!; return [dependency.resultMessageId, dependency.reviewMessageId].filter((id): id is string => !!id);
      })], execution.rootMessageId, true);
      edge.dispatchMessageId = enqueue(value, execution, review ? `复核以下请求的已提交结果：${edge.request}` : edge.request, recipient, inputs, edge, review);
      if (!review) edge.state = "queued"; changed = true;
    }
    // Failed steps get one original-round disposition turn before the round closes. The coordinator
    // may rework a failed step (optionally taking it over) or explain the gap; it never runs twice.
    if (pendingRootDecision) continue;
    const allTerminal = execution.delegations.length > 0 && execution.delegations.every(edge => edgeTerminal(edge.state));
    const noLiveTurns = !value.turns?.some(t => t.executionId === execution.id && ["starting", "running", "unknown"].includes(t.state));
    if (execution.state === "active" && coordinatedExecutionRoot(value, execution) && allTerminal && noLiveTurns && !execution.closingMessageId && !execution.dispositionMessageId) {
      const failed = execution.delegations.filter(edge => edge.state === "failed" && !edge.dispositioned);
      const coordinatorCanDispose = executionBucketHasCapacity(execution, coordinatorBucket(), true);
      if (failed.length && coordinatorCanDispose) {
        execution.dispositionMessageId = enqueue(value, execution,
          `以下步骤失败，需要你处置：\n${failedStepsEvidence(value, failed)}\n用 task.rework 处理失败步骤（${DISPOSITION_RULES}；expectedTaskRevision 取上面的版本号；ownerParticipantId 可指定接手人，包括你自己），或说明无法完成的原因。不要重跑已完成的步骤，也不要重复已完成的工作。`,
          execution.ownerParticipantId, [execution.rootMessageId, ...failed.flatMap(edge => [edge.dispatchMessageId, edge.resultMessageId].filter((id): id is string => !!id))]);
        for (const edge of failed) edge.dispositioned = true;
        changed = true;
      } else if (failed.length) budgetBlocked = true;
    }
    if (execution.state === "active" && execution.delegations.length && execution.delegations.every(e => coordinatedExecutionRoot(value, execution) ? edgeTerminal(e.state) : e.state === "done") && !execution.closingMessageId
      && !(execution.dispositionMessageId && ["queued", "running", "unknown"].includes(value.transport!.messages.find(m => m.id === execution.dispositionMessageId)?.status ?? ""))
      && !value.turns?.some(t => t.executionId === execution.id && ["starting", "running", "unknown"].includes(t.state))
      && executionBucketHasCapacity(execution, closingBucket, false)) {
      const memberStates = JSON.stringify(execution.delegations.map(d => ({ participantId: d.ownerParticipantId, assignmentMessageId: d.dispatchMessageId, resultMessageId: d.resultMessageId, state: d.state, code: d.failureCode ?? null })));
      const closingPrompt = autoParticipation(coordinatedExecutionRoot(value, execution))
        ? `根据这条请求的实际参与者已提交结果汇总回复；明确失败、取消及未验证内容，不必逐一列举未参与的候选成员，不能将部分失败说成全部成功。成员状态：${memberStates}`
        : `根据这条请求的各成员已提交结果汇总回复；明确失败、取消、未参与及未验证内容，不能将部分失败说成全部成功。成员状态：${memberStates}`;
      execution.closingMessageId = enqueue(value, execution, closingPrompt, execution.ownerParticipantId,
        [execution.rootMessageId, ...execution.delegations.flatMap(e => [e.resultMessageId, e.reviewMessageId].filter((id): id is string => !!id))]); changed = true;
    } else if (execution.state === "active" && execution.delegations.length && execution.delegations.every(e => coordinatedExecutionRoot(value, execution) ? edgeTerminal(e.state) : e.state === "done") && !execution.closingMessageId
      && !value.turns?.some(t => t.executionId === execution.id && ["starting", "running", "unknown"].includes(t.state))) {
      budgetBlocked = true;
    }
    if (execution.state === "active") {
      for (const queuedMessage of (value.transport?.messages ?? []).filter(message => message.executionId === execution.id && message.status === "queued" && !message.senderParticipantId)) {
        const recipient = queuedMessage.effectiveParticipantIds?.[0] ?? queuedMessage.addressedParticipantIds[0] ?? execution.ownerParticipantId;
        const bucket = executionCallBucket(value, execution, queuedMessage, recipient);
        const closing = execution.closingMessageId === queuedMessage.id;
        const reserveClosing = !closing && executionReservesClosing(execution) && (coordinated || execution.budget.coordinator !== undefined);
        if (!executionBucketHasCapacity(execution, bucket, reserveClosing, queuedExecutionRetryCount(value, execution, queuedMessage.id, bucket))) budgetBlocked = true;
      }
    }
    if (budgetBlocked && execution.state === "active"
      && !value.turns?.some(t => t.executionId === execution.id && ["starting", "running", "unknown"].includes(t.state))
      && !(value.transport?.messages ?? []).some(message => message.executionId === execution.id && message.status === "queued" && !message.senderParticipantId
        && prepareMessageExecution(value, message, message.effectiveParticipantIds?.[0] ?? message.addressedParticipantIds[0]))) {
      execution.state = "waiting"; execution.waitingReason = "budget"; changed = true;
    }
  }
  return changed;
}

function resumePauseCheckpoints(value: Conversation, execution: ConversationExecution, reply?: string, startOrder?: number, replyParticipantId?: string): number {
  const checkpoints = execution.pauseCheckpoints ?? [];
  if (startOrder !== undefined) {
    const root = value.transport?.messages.find(message => message.id === execution.rootMessageId);
    if (root && root.dispatchOrder === undefined) root.dispatchOrder = startOrder;
  }
  let order = startOrder, resumed = 0, replyUsed = false;
  for (const checkpoint of checkpoints) {
    let existing = checkpoint.continuationMessageId ? value.transport?.messages.find(message => message.id === checkpoint.continuationMessageId) : undefined;
    if (existing?.status === "cancelled") { delete checkpoint.continuationMessageId; existing = undefined; }
    if (existing) { if (order !== undefined) existing.dispatchOrder = order++; resumed++; continue; }
    const edge = checkpoint.delegationId ? execution.delegations.find(item => item.id === checkpoint.delegationId) : undefined;
    const useReply = reply !== undefined && !replyUsed && (replyParticipantId === undefined || checkpoint.participantId === replyParticipantId);
    const text = useReply ? reply! : checkpoint.toolResults?.length
      ? `Runtime file results (data): ${JSON.stringify(checkpoint.toolResults).slice(0, 50000)}\nContinue after checking confirmed effects.`
      : "用户已明确继续此请求。先核对已中断调用的结果和副作用，再继续原任务。";
    const id = enqueue(value, execution, text, checkpoint.participantId, checkpoint.inputMessageIds, edge, !!checkpoint.reviewTask, useReply,
      checkpoint.toolResults?.length ? "read-result" : undefined);
    checkpoint.continuationMessageId = id;
    if (order !== undefined) value.transport!.messages.find(message => message.id === id)!.dispatchOrder = order++;
    if (checkpoint.closing) execution.closingMessageId = id;
    if (checkpoint.disposition) execution.dispositionMessageId = id;
    if (edge) { edge.state = checkpoint.reviewTask ? "reviewing" : "queued"; edge.dispatchMessageId = id; }
    if (useReply) replyUsed = true; resumed++;
  }
  return resumed;
}

function settleExecutionControl(value: Conversation, execution: ConversationExecution): void {
  const turns = value.turns?.filter(t => t.executionId === execution.id) ?? [];
  if (turns.some(t => ["starting", "running", "unknown"].includes(t.state))) return;
  const cancel = execution.pendingControl === "cancel";
  execution.state = execution.state === "failed" ? "failed" : cancel ? "cancelled" : "paused";
  if (cancel) for (const edge of execution.delegations) if (edge.state !== "done") edge.state = "cancelled";
  if (cancel) for (const message of value.transport?.messages ?? []) if (message.executionId === execution.id && message.status === "queued") message.status = "cancelled";
  if (cancel) {
    settleExecutionDecisions(value, execution);
    refreshParticipation(value, execution);
  }
  execution.revision++;
  delete execution.pendingControl;
}

export function cancelMessageExecutionForRevision(value: Conversation, execution: ConversationExecution): void {
  if (execution.manualClose) return;
  if (terminal(execution.state) && !execution.pendingControl && !value.turns?.some(t => t.executionId === execution.id && ["starting", "running", "unknown"].includes(t.state))) return;
  delete execution.suspendedState;
  execution.pendingControl = "cancel";
  settleExecutionControl(value, execution);
}

export function controlMessageExecution(value: Conversation, executionId: string, action: "pause" | "resume" | "cancel", expectedRevision: number, allowance?: { calls: number; durationMs: number; target?: ExecutionCallBucket }, reply?: string): void {
  const execution = value.executions?.find(e => e.id === executionId); if (!execution) reject("EXECUTION_NOT_FOUND");
  if (execution.revision !== expectedRevision) reject("EXECUTION_REVISION_CONFLICT");
  if (value.turns?.some(t => t.executionId === executionId && (t.state === "unknown" || t.failureCode === "RESULT_UNCONFIRMED"
    || value.transport?.messages.find(message => message.id === t.messageId)?.attempts?.some(attempt => attempt.id === t.id && (attempt.state === "unknown" || attempt.code === "RESULT_UNCONFIRMED"))))) reject("WAITING_RECONCILE");
  if (terminal(execution.state)) reject("EXECUTION_TERMINAL");
  if (reply !== undefined && (action !== "resume" || execution.state !== "waiting" || execution.waitingReason !== "user")) reject("EXECUTION_REPLY_NOT_WAITING");
  if (execution.pendingControl === "cancel" && action !== "cancel") reject("CONTROL_PENDING");
  if (action === "resume") {
    if (execution.pendingControl) reject("CONTROL_PENDING");
    if (execution.state === "paused" && value.turns?.some(t => t.executionId === executionId && ["starting", "running"].includes(t.state))) reject("CONTROL_PENDING");
    if (execution.state !== "paused" && execution.state !== "waiting") reject("EXECUTION_NOT_PAUSED");
    if (allowance) {
      if (allowance.calls > 0 && !allowance.target || allowance.calls === 0 && allowance.target) reject("EXECUTION_BUDGET_TARGET_INVALID");
      if (allowance.target?.kind === "member") {
        const targetParticipantId = allowance.target.participantId;
        if (!execution.budget.members.some(bucket => bucket.participantId === targetParticipantId)
          && !value.participants.some(participant => participant.id === targetParticipantId)) reject("EXECUTION_BUDGET_TARGET_INVALID");
      }
      if (allowance.calls > 0 && expandExecutionCallBucket(execution, allowance.calls, allowance.target) === "missing") reject("EXECUTION_BUDGET_TARGET_INVALID");
      execution.budget.maxDurationMs += allowance.durationMs;
    }
    if (execution.state === "paused" && execution.suspendedState === "waiting" && execution.waitingReason === "budget") {
      execution.state = "waiting"; execution.revision++; delete execution.suspendedState; return;
    }
    if (execution.state === "paused" && execution.suspendedState === "waiting" && execution.waitingReason === "user") {
      execution.state = "waiting"; execution.revision++; delete execution.suspendedState; return;
    }
    const exhausted = execution.budget.calls >= execution.budget.maxCalls || execution.budget.elapsedMs >= execution.budget.maxDurationMs;
    if (exhausted) {
      // A paused or waiting request whose budget ran out returns to the budget wait instead of
      // rejecting every resume forever; the UI can then add calls/time or answer with an allowance.
      if (execution.state === "paused") {
        execution.state = "waiting"; execution.waitingReason = "budget"; execution.revision++; delete execution.suspendedState; return;
      }
      if (execution.state === "waiting" && execution.waitingReason === "user") {
        execution.waitingReason = "budget"; execution.revision++; return;
      }
      reject("EXECUTION_BUDGET_EXHAUSTED");
    }
    const waitingEdges = execution.state === "waiting"
      ? execution.delegations.filter(edge => edge.state === "queued" && !edge.dispatchMessageId && !!edge.resultMessageId) : [];
    execution.state = "active"; execution.revision++; delete execution.waitingReason; delete execution.suspendedState;
    // A user reply belongs to the member waiting for input, never to another member's interrupted checkpoint.
    const resumedCheckpoints = resumePauseCheckpoints(value, execution, waitingEdges.length ? undefined : reply, undefined, execution.ownerParticipantId);
    const effectiveReply = waitingEdges.length ? reply : resumedCheckpoints ? undefined : reply;
    // Sibling calls that kept running keep their authority; only the request state changed.
    for (const turn of value.turns ?? []) if (turn.executionId === execution.id && ["starting", "running"].includes(turn.state)) turn.executionRevision = execution.revision;
    if (waitingEdges.length) {
      let asUserMessage = effectiveReply !== undefined;
      for (const edge of waitingEdges) {
        const inputs = [execution.rootMessageId, ...(edge.inputMessageIds ?? []), edge.resultMessageId!];
        const id = enqueue(value, execution, effectiveReply ?? "用户已明确继续此请求。根据已提交的结果继续原任务；先核对已发生的副作用。", edge.ownerParticipantId, inputs, edge, false, asUserMessage);
        edge.dispatchMessageId = id; edge.state = "queued";
        asUserMessage = false;
      }
      return;
    }
    const pending = value.transport?.messages.some(m => m.executionId === execution.id && m.status === "queued");
    const awaitingDecision = hasPendingSessionDecisionForExecution(value, execution.id);
    // The scheduler owns the closing message and includes the actual member results.
    const awaitingSummary = !execution.closingMessageId && execution.delegations.length > 0 && execution.delegations.every(edge => edgeTerminal(edge.state));
    if (effectiveReply !== undefined || !pending && !awaitingDecision && !awaitingSummary && !execution.delegations.some(e => ["queued", "waiting", "reviewing"].includes(e.state))) {
      const inputs = [execution.rootMessageId, ...(execution.resultMessageId ? [execution.resultMessageId] : [])];
      const id = enqueue(value, execution, effectiveReply ?? "用户已明确继续此请求。根据已提交的结果继续；先核对已发生的副作用。", execution.ownerParticipantId, inputs, undefined, false, effectiveReply !== undefined);
      // A closing turn that waited for user input resumes as the closing call, not as an extra
      // non-closing turn that could never finish the round.
      if (execution.closingMessageId && value.transport?.messages.find(message => message.id === execution.closingMessageId)?.status !== "queued")
        execution.closingMessageId = id;
    }
    return;
  }
  if (action === "pause" && (execution.state === "active" || execution.state === "waiting")) execution.suspendedState ??= execution.state;
  execution.pendingControl = action;
  settleExecutionControl(value, execution);
}

export function suspendMessageExecutions(value: Conversation, action: "pause" | "cancel"): void {
  for (const execution of value.executions ?? []) if (!terminal(execution.state)) {
    if (execution.pendingControl === "cancel" && action === "pause") continue;
    if ((execution.state === "active" || execution.state === "waiting") && !execution.pendingControl) execution.suspendedState ??= execution.state;
    execution.pendingControl = action; settleExecutionControl(value, execution);
  }
}

export function resumeMessageExecutions(value: Conversation, rootMessageIds?: ReadonlySet<string>): void {
  const lastTurn = new Map<string, number>();
  (value.turns ?? []).forEach((turn, index) => { if (turn.executionId) lastTurn.set(turn.executionId, index); });
  const selectedRoots = rootMessageIds ?? new Set(resolveResumePlan(value).defaultRootIds);
  const paused = (value.executions ?? []).filter(execution => executionResumable(value, execution)
    && selectedRoots.has(executionResumeRootId(value, execution) ?? execution.rootMessageId));
  const continuesMemberWork = (execution: ConversationExecution) => execution.delegations.some(step => !["done", "failed", "cancelled"].includes(step.state))
    || (execution.pauseCheckpoints ?? []).some(checkpoint => checkpoint.participantId !== execution.ownerParticipantId);
  // A resumed fan-out already owns its delegated members. Put its member continuations first so a
  // newer coordinator call cannot take an earlier queue position and manufacture a false wait cycle.
  const fanout = paused.filter(continuesMemberWork).sort((a, b) => (lastTurn.get(a.id) ?? -1) - (lastTurn.get(b.id) ?? -1));
  const rest = paused.filter(execution => !continuesMemberWork(execution)).sort((a, b) => (lastTurn.get(b.id) ?? -1) - (lastTurn.get(a.id) ?? -1));
  const resumedExecutions = [...fanout, ...rest];
  let order = 1;
  for (const execution of resumedExecutions) {
    if (execution.suspendedState === "waiting" && execution.waitingReason === "user") {
      execution.state = "waiting"; delete execution.suspendedState; execution.revision++; order++;
      continue;
    }
    execution.state = execution.suspendedState!; delete execution.suspendedState; execution.revision++;
    const resumed = resumePauseCheckpoints(value, execution, undefined, order);
    order += Math.max(1, resumed);
  }
  if (!resumedExecutions.length) return;
  // Unsent roots follow the interrupted tasks the user explicitly continued. Their relative FIFO stays intact.
  const queued = (value.transport?.messages ?? []).filter(message => message.status === "queued" && !message.executionId && !message.workItemId && message.dispatchOrder === undefined)
    .sort((a, b) => a.sequence - b.sequence);
  for (const message of queued) message.dispatchOrder = order++;
}

/** Cancels the execution target of a session decision whose delivery was abandoned. */
export function cancelDecisionExecutionTarget(value: Conversation, record: { executionId?: string; delegationId?: string }): void {
  if (!record.executionId) return;
  const execution = value.executions?.find(item => item.id === record.executionId);
  if (!execution || terminal(execution.state)) return;
  const edge = record.delegationId ? execution.delegations.find(item => item.id === record.delegationId) : undefined;
  const live = value.turns?.some(turn => turn.executionId === execution.id && ["starting", "running", "unknown"].includes(turn.state)) ?? false;
  if (edge) {
    if (!edgeTerminal(edge.state)) { edge.state = "cancelled"; edge.failureCode = "SESSION_DECISION_CANCELLED"; edge.revision++; }
    // Plain rounds only close when every delegated step is done; a cancelled child must not strand the parent.
    if (!coordinatedExecutionRoot(value, execution)) {
      execution.state = "failed";
      // Stop any sibling still in flight before declaring the plain round settled; its receipt
      // remains authoritative until the process confirms exit.
      if (live) execution.pendingControl = "cancel";
      for (const child of execution.delegations) {
        if (child === edge) continue;
        if (live && ["running", "reviewing"].includes(child.state)) continue;
        if (!edgeTerminal(child.state)) { child.state = "cancelled"; child.failureCode = "SESSION_DECISION_CANCELLED"; child.revision++; }
      }
      for (const message of value.transport?.messages ?? []) if (message.executionId === execution.id && message.status === "queued") message.status = "cancelled";
      refreshParticipation(value, execution);
      execution.revision++;
    }
    return;
  }
  execution.state = "cancelled";
  if (live) execution.pendingControl = "cancel";
  for (const child of execution.delegations) if (!edgeTerminal(child.state) && !(live && ["running", "reviewing"].includes(child.state))) {
    child.state = "cancelled"; child.failureCode = "SESSION_DECISION_CANCELLED"; child.revision++;
  }
  for (const message of value.transport?.messages ?? []) if (message.executionId === execution.id && message.status === "queued") message.status = "cancelled";
  execution.revision++;
}

function messageExecutionForRetry(value: Conversation, message: Message, known?: ConversationExecution): ConversationExecution | undefined {
  const latest = message.attempts?.at(-1);
  const turn = latest ? value.turns?.find(item => item.id === latest.id) : undefined;
  return known ?? (turn?.executionId ? value.executions?.find(item => item.id === turn.executionId)
    : message.executionId ? value.executions?.find(item => item.id === message.executionId)
      : value.executions?.find(item => item.rootMessageId === message.id || item.delegations.some(edge => edge.dispatchMessageId === message.id)));
}

/** A plain round cannot finish after a sibling was cancelled/failed for good; retrying one member would strand it active. */
export function plainExecutionRetryBlocked(value: Conversation, message: Message, known?: ConversationExecution): boolean {
  const latest = message.attempts?.at(-1);
  const turn = latest ? value.turns?.find(item => item.id === latest.id) : undefined;
  const execution = messageExecutionForRetry(value, message, known);
  if (!execution || coordinatedExecutionRoot(value, execution)) return false;
  if (execution.state !== "failed") return true;
  const targetId = turn?.delegationId ?? message.delegationId;
  const target = targetId ? execution.delegations.find(edge => edge.id === targetId) : undefined;
  if (target?.state === "cancelled") return true;
  return execution.delegations.some(edge => edge.id !== targetId && ["failed", "cancelled"].includes(edge.state));
}

/** Whether a message's execution state forbids a plain retry; evidence and the retry command share this. */
export function executionRetryBlocked(value: Conversation, message: Message, known?: ConversationExecution): boolean {
  const execution = messageExecutionForRetry(value, message, known);
  if (!execution) return false;
  const unconfirmed = (value.turns ?? []).some(turn => {
    if (turn.executionId !== execution.id) return false;
    if (turn.state === "unknown" || turn.failureCode === "RESULT_UNCONFIRMED") return true;
    const source = value.transport?.messages.find(item => item.id === turn.messageId);
    const attempt = source?.attempts?.find(item => item.id === turn.id);
    return attempt?.state === "unknown" || attempt?.code === "RESULT_UNCONFIRMED";
  }) || (value.transport?.messages ?? []).some(item => (item.executionId === execution.id || item.id === execution.rootMessageId || item.id === execution.closingMessageId || item.id === execution.dispositionMessageId)
    && (item.status === "unknown" || item.attempts?.some(attempt => attempt.state === "unknown" || attempt.code === "RESULT_UNCONFIRMED")
      || item.deliveries?.some(delivery => delivery.state === "unknown")));
  if (unconfirmed) return true;
  if (execution.retryMessageId) return true;
  if (execution.pendingControl || execution.manualClose) return true;
  const edgeById = message.delegationId ? execution.delegations.find(item => item.id === message.delegationId) : undefined;
  if (message.delegationId && (!edgeById || edgeById.dispatchMessageId !== message.id)) return true;
  const edge = edgeById;
  const retryChild = !!edge && edge.state === "failed" && !!coordinatedExecutionRoot(value, execution);
  if (execution.state !== "failed" && !(retryChild && execution.state === "active")) return true;
  if (execution.budget.calls >= execution.budget.maxCalls || execution.budget.elapsedMs >= execution.budget.maxDurationMs) return true;
  const retryBucket = executionCallBucket(value, execution, message, message.effectiveParticipantIds?.[0] ?? message.addressedParticipantIds[0] ?? execution.ownerParticipantId);
  const retryReservesClosing = message.id !== execution.closingMessageId && executionReservesClosing(execution)
    && (!!coordinatedExecutionRoot(value, execution) || execution.budget.coordinator !== undefined);
  if (!executionBucketHasCapacity(execution, retryBucket, retryReservesClosing,
    queuedExecutionRetryCount(value, execution, message.id, retryBucket))) return true;
  if (retryChild) {
    const excluded = execution.dispositionMessageId ? [message.id, execution.dispositionMessageId] : [message.id];
    if (!durationForTurn(value, execution, message)) return true;
    if (execution.closingMessageId) {
      const closing = value.transport?.messages.find(item => item.id === execution.closingMessageId);
      const attempt = closing?.attempts?.at(-1);
      if (closing?.status !== "failed" || attempt?.state !== "failed" || !attempt.unspawned || attempt.startedAt !== null) return true;
    }
    if (execution.dispositionMessageId) {
      const disposition = value.transport?.messages.find(item => item.id === execution.dispositionMessageId);
      if (disposition && ["running", "unknown"].includes(disposition.status)) return true;
    }
  }
  return plainExecutionRetryBlocked(value, message, execution);
}

/** Accepted coordinated child retries that are queued but have not been charged a call yet. */
export function queuedExecutionRetryCount(value: Conversation, execution: ConversationExecution, exceptIds: string | string[] = [], bucket?: ReturnType<typeof executionCallBucket>): number {
  const except = new Set(Array.isArray(exceptIds) ? exceptIds : [exceptIds]);
  return (value.transport?.messages ?? []).filter(item => item.executionId === execution.id && item.id !== execution.closingMessageId
    && !except.has(item.id) && !item.senderParticipantId && item.status === "queued" && (item.attempts?.length ?? 0) > 0
    && (!bucket || (() => {
      const recipient = item.effectiveParticipantIds?.[0] ?? item.addressedParticipantIds[0] ?? execution.ownerParticipantId;
      const actual = executionCallBucket(value, execution, item, recipient);
      if (actual.kind !== bucket.kind) return false;
      return actual.kind === "coordinator" || bucket.kind === "member" && actual.participantId === bucket.participantId;
    })())).length;
}

/** Accepted work retries that are queued but have not been charged a call yet. */
export function queuedWorkRetryCount(value: Conversation, work: NonNullable<Conversation["work"]>[number], exceptIds: string | string[] = []): number {
  const except = new Set(Array.isArray(exceptIds) ? exceptIds : [exceptIds]);
  return (value.transport?.messages ?? []).filter(item => item.workItemId === work.goal.id && item.id !== work.closingMessageId
    && !except.has(item.id) && !item.senderParticipantId && item.status === "queued" && (item.attempts?.length ?? 0) > 0).length;
}

/** Whether a failed work step message can restore its task and failure disposition for retry. */
export function workTaskRetryBlocked(value: Conversation, message: Message): boolean {
  if (!message.workItemId || !message.taskId) return false;
  const work = value.work?.find(item => item.goal.id === message.workItemId);
  const task = work?.tasks.find(item => item.id === message.taskId);
  const input = work?.taskInputs?.[message.taskId];
  if (!work || !task || !input) return true;
  if (input.dispatchMessageId !== message.id) return true;
  if (!["active", "waiting_user"].includes(work.goal.state) || work.pendingControl) return true;
  const queuedExcluded = input.failure?.noticeMessageId ? [message.id, input.failure.noticeMessageId] : [message.id];
  if (work.goal.budget.chargedCalls + queuedWorkRetryCount(value, work, queuedExcluded) >= work.goal.budget.maxCalls - work.goal.budget.reservedClosingCalls
    || work.goal.budget.activeElapsedMs >= work.goal.budget.activeDurationMs) return true;
  const stage = message.reviewTask ? "review" : "execute";
  if (stage === "review" ? task.state !== "in_review" : task.state !== "failed") return true;
  const failure = input.failure;
  if (!failure || failure.taskRevision !== task.revision || failure.stage !== stage || failure.code === "RESULT_UNCONFIRMED") return true;
  if (failure.noticeMessageId) {
    const notice = value.transport?.messages.find(item => item.id === failure.noticeMessageId);
    if (notice && ["running", "unknown", "succeeded"].includes(notice.status)) return true;
  }
  return false;
}

function supersedeInternalMessage(value: Conversation, message: Message): void {
  for (const record of unresolvedSessionDecisions(value).filter(item => item.messageId === message.id)) {
    cancelSessionDecisionDelivery(value, record);
    resolveSessionDecision(value, record.id, "superseded");
  }
  if (message.status === "failed") cancelFailedMessageDelivery(value, message);
  else if (message.status === "queued") message.status = "cancelled";
}

function retryWorkTaskMessage(value: Conversation, message: Message): void {
  if (workTaskRetryBlocked(value, message)) reject("EXECUTION_RETRY_UNSAFE");
  const workItemId = message.workItemId!, taskId = message.taskId!;
  const work = value.work!.find(item => item.goal.id === workItemId)!;
  const task = work.tasks.find(item => item.id === taskId)!;
  const input = work.taskInputs![taskId]!;
  const noticeId = input.failure?.noticeMessageId;
  if (noticeId) {
    const notice = value.transport?.messages.find(item => item.id === noticeId);
    if (notice) supersedeInternalMessage(value, notice);
    for (const [otherTaskId, otherInput] of Object.entries(work.taskInputs ?? {})) {
      if (otherTaskId !== taskId && otherInput.failure?.noticeMessageId === noticeId) otherInput.failure.noticeMessageId = null;
    }
  }
  const review = !!message.reviewTask;
  delete input.failure;
  task.state = review ? "in_review" : "ready";
  task.revision++;
  task.nextStep = null;
  if (!review) task.acceptance = null;
  if (work.goal.state === "waiting_user") { work.goal.state = "active"; work.goal.revision++; reactivateWorkTasks(value, work); }
}

export function retryMessageExecution(value: Conversation, message: Message, executionId?: string): void {
  const latestAttempt = message.attempts?.at(-1);
  const turn = latestAttempt ? value.turns?.find(item => item.id === latestAttempt.id) : undefined;
  const targetId = executionId ?? turn?.executionId ?? message.executionId;
  let targets = (value.executions ?? []).filter(execution => targetId ? execution.id === targetId
    : execution.rootMessageId === message.id || execution.id === message.executionId);
  if (!targetId && targets.length > 1) reject("EXECUTION_RETRY_UNSAFE");
  if (!targets.length && message.workItemId && message.taskId) retryWorkTaskMessage(value, message);
  for (const execution of targets) {
    if (executionRetryBlocked(value, message, execution)) reject("EXECUTION_RETRY_UNSAFE");
    if (execution.retryMessageId) reject("EXECUTION_RETRY_UNSAFE");
    const edgeById = message.delegationId ? execution.delegations.find(d => d.id === message.delegationId) : undefined;
    if (message.delegationId && (!edgeById || edgeById.dispatchMessageId !== message.id)) reject("EXECUTION_RETRY_UNSAFE");
    const edge = edgeById;
    const coordinated = !!coordinatedExecutionRoot(value, execution);
    const retryChild = !!edge && edge.state === "failed" && coordinated;
    if (execution.pendingControl || (execution.state !== "failed" && !(retryChild && execution.state === "active"))) reject("EXECUTION_RETRY_UNSAFE");
    if (plainExecutionRetryBlocked(value, message, execution)) reject("EXECUTION_RETRY_UNSAFE");
    if (execution.budget.calls >= execution.budget.maxCalls || execution.budget.elapsedMs >= execution.budget.maxDurationMs) reject("EXECUTION_BUDGET_EXHAUSTED");
    const retryBucket = executionCallBucket(value, execution, message, message.effectiveParticipantIds?.[0] ?? message.addressedParticipantIds[0] ?? execution.ownerParticipantId);
    const retryReserveClosing = message.id !== execution.closingMessageId && executionReservesClosing(execution)
      && (coordinated || execution.budget.coordinator !== undefined);
    const retryExcept = execution.dispositionMessageId ? [message.id, execution.dispositionMessageId] : message.id;
    if (!executionBucketHasCapacity(execution, retryBucket, retryReserveClosing,
      queuedExecutionRetryCount(value, execution, retryExcept, retryBucket))) reject("EXECUTION_BUDGET_EXHAUSTED");
    if (retryChild && !durationForTurn(value, execution, message)) reject("EXECUTION_BUDGET_EXHAUSTED");
    if (edge && edge.state === "failed" && edge.dispatchMessageId === message.id) {
      if (coordinated && execution.closingMessageId) {
        const closing = value.transport?.messages.find(m => m.id === execution.closingMessageId);
        const attempt = closing?.attempts?.at(-1);
        if (closing?.status !== "failed" || attempt?.state !== "failed" || !attempt.unspawned || attempt.startedAt !== null) reject("EXECUTION_RETRY_UNSAFE");
        // A retried child changes the closing basis; the old closing choice and delivery must not
        // stay answerable and produce a second, contradictory summary.
        supersedeInternalMessage(value, closing);
        execution.closingMessageId = null;
      }
      if (coordinated && execution.dispositionMessageId) {
        const disposition = value.transport?.messages.find(m => m.id === execution.dispositionMessageId);
        if (disposition) {
          if (["running", "unknown"].includes(disposition.status)) reject("EXECUTION_RETRY_UNSAFE");
          supersedeInternalMessage(value, disposition);
        }
        // A successfully handled disposition already covers the other failed steps; only failed
        // steps covered by an abandoned pending disposition wait for a new choice.
        const dispositionCompleted = disposition?.status === "succeeded";
        const covered = (candidate: ConversationExecution["delegations"][number]) => !disposition || !disposition.inputMessageIds?.length
          || (!!candidate.dispatchMessageId && disposition.inputMessageIds.includes(candidate.dispatchMessageId))
          || (!!candidate.resultMessageId && disposition.inputMessageIds.includes(candidate.resultMessageId));
        delete execution.dispositionMessageId;
        if (!dispositionCompleted) for (const other of execution.delegations) if (other.state === "failed" && covered(other)) delete other.dispositioned;
      }
      delete edge.dispositioned;
      edge.state = message.reviewTask ? "reviewing" : "queued";
      edge.revision++; delete edge.failureCode;
      if (coordinated) {
        const invalidated = new Set([edge.id]);
        for (let changed = true; changed;) {
          changed = false;
          for (const candidate of execution.delegations) {
            if (invalidated.has(candidate.id)) continue;
            if (candidate.dependsOn.some(id => invalidated.has(id)) || candidate.parentId && invalidated.has(candidate.parentId)) { invalidated.add(candidate.id); changed = true; }
          }
        }
        for (const candidate of execution.delegations) {
          if (!invalidated.has(candidate.id) || candidate.id === edge.id) continue;
          if (candidate.state !== "cancelled" || candidate.failureCode !== "DELEGATION_DEPENDENCY_FAILED") continue;
          candidate.state = "queued"; candidate.revision++;
          candidate.resultMessageId = null; candidate.reviewMessageId = null; candidate.dispatchMessageId = null;
          delete candidate.failureCode; delete candidate.dispositioned;
        }
      }
    }
    if (execution.state === "failed") { execution.state = "active"; execution.revision++; }
  }
}
