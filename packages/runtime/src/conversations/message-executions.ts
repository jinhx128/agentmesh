import { randomUUID } from "node:crypto";
import { AUTO_PARTICIPATION_MAX_MEMBERS, ConversationExecutionSchema, DEFAULT_REQUEST_DURATION_MS, ConversationWorkActionSchema, type Conversation, type ConversationExecution, type ConversationWorkOutput } from "@agentmesh/core";
import { ConversationControlError } from "./control-error.js";
import { attachmentAccess } from "./attachments.js";
import { assertDelegationWaitGraph } from "./wait-graph.js";
import { messageRevisionReady } from "./message-revisions.js";
import { visibleConversationMessages } from "./context.js";

type Turn = NonNullable<Conversation["turns"]>[number];
type Message = NonNullable<Conversation["transport"]>["messages"][number];
const terminal = (state: string) => ["completed", "failed", "cancelled"].includes(state);
function reject(code: string): never { throw new ConversationControlError(409, code); }
export const messageExecution = (value: Conversation, turn: Pick<Turn, "executionId">) => value.executions?.find(e => e.id === turn.executionId);
export const coordinatedExecutionRoot = (value: Conversation, execution: ConversationExecution) => value.transport?.messages.find(m => m.id === execution.rootMessageId && m.routing?.mode === "coordinated");
const edgeTerminal = (state: string) => ["done", "failed", "cancelled"].includes(state);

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

export function prepareMessageExecution(value: Conversation, message: Message): boolean {
  if (!messageRevisionReady(value, message)) return false;
  if (!message.executionId) return true;
  const execution = messageExecution(value, message);
  if (!execution || execution.state !== "active" || execution.pendingControl) return false;
  if (execution.budget.calls >= execution.budget.maxCalls || execution.budget.elapsedMs >= execution.budget.maxDurationMs) {
    return false;
  }
  if (!durationForTurn(value, execution, message)) return false;
  if (message.delegationId && coordinatedExecutionRoot(value, execution) && execution.budget.calls >= execution.budget.maxCalls - 1) return false;
  return true;
}

/** Called only inside the durable turn claim. Queued messages do not allocate work objects. */
export function claimMessageExecution(value: Conversation, message: Message, participantId: string, turn: Turn): void {
  if (turn.workItemId) return;
  let execution = message.executionId ? messageExecution(value, message)
    : value.executions?.find(e => e.rootMessageId === message.id && e.ownerParticipantId === participantId);
  if (!execution) {
    if (message.internal || message.executionId) reject("EXECUTION_NOT_FOUND");
    execution = ConversationExecutionSchema.parse({ id: `x-${randomUUID()}`, rootMessageId: message.id, ownerParticipantId: participantId, revision: 0, state: "active",
      budget: { calls: 0, maxCalls: 8, elapsedMs: 0, maxDurationMs: value.requestDurationMs ?? DEFAULT_REQUEST_MS }, delegations: [], resultMessageId: null, closingMessageId: null });
    (value.executions ??= []).push(execution);
  }
  if (execution.state !== "active" || execution.pendingControl) reject("EXECUTION_NOT_ACTIVE");
  if (execution.files && execution.files.rootId !== value.executionRootId) reject("EXECUTION_ROOT_CHANGED");
  if (execution.budget.calls >= execution.budget.maxCalls || execution.budget.elapsedMs >= execution.budget.maxDurationMs) reject("EXECUTION_BUDGET_EXHAUSTED");
  if (message.delegationId && coordinatedExecutionRoot(value, execution) && execution.budget.calls >= execution.budget.maxCalls - 1) reject("EXECUTION_DELEGATION_BUDGET");
  const durationLimitMs = durationForTurn(value, execution, message);
  if (!durationLimitMs) reject("EXECUTION_BUDGET_EXHAUSTED");
  turn.durationLimitMs = durationLimitMs;
  assertDelegationWaitGraph(value);
  const edge = message.delegationId ? execution.delegations.find(d => d.id === message.delegationId) : undefined;
  const recipient = edge ? message.reviewTask ? edge.reviewerParticipantId : edge.ownerParticipantId : execution.ownerParticipantId;
  if (recipient !== participantId || message.delegationId && !edge) reject("EXECUTION_AUTHORITY_CONFLICT");
  if (edge) { turn.delegationId = edge.id; turn.delegationRevision = edge.revision; if (!message.reviewTask) edge.state = "running"; }
  turn.executionId = execution.id; turn.executionRevision = execution.revision; turn.reviewTask = message.reviewTask ?? false;
  execution.budget.calls++;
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
  const id = randomUUID();
  value.transport!.messages.push({ id, sequence: value.transport!.messages.length + 1, text, addressedParticipantIds: [participantId], primaryRevision: value.primaryRevision,
    executionId: execution.id, ...(edge ? { delegationId: edge.id, reviewTask: review } : {}), internal: !userReply, ...(runtime ? { runtime } : {}), status: "queued", createdAt: new Date().toISOString(), inputMessageIds: [...new Set(inputs)] });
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

/** Whether this member's own call for a step actually started; being scheduled or assigned is not enough. */
function stepTookPart(value: Conversation, edge: ConversationExecution["delegations"][number], review: boolean): boolean {
  if (review) { if (edge.reviewMessageId) return true; }
  else if (edge.resultMessageId || ["running", "waiting", "reviewing", "changes_requested", "done"].includes(edge.state)) return true;
  const message = value.transport?.messages.find(m => m.id === edge.dispatchMessageId);
  if (!message) return false;
  const participantId = review ? edge.reviewerParticipantId : edge.ownerParticipantId;
  const turns = new Set((message.deliveries ?? []).filter(delivery => delivery.participantId === participantId).map(delivery => delivery.turnId));
  return (message.attempts ?? []).some(attempt => turns.has(attempt.id) && attemptTookPart(attempt));
}

function memberTookPart(value: Conversation, execution: ConversationExecution, participantId: string): boolean {
  return execution.delegations.some(edge => (edge.ownerParticipantId === participantId && stepTookPart(value, edge, false))
    || (edge.reviewerParticipantId === participantId && stepTookPart(value, edge, true)));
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
  if (!root || root.retryOfExecutionId || turn.delegationId || turn.reviewTask || execution.closingMessageId) return [];
  if (autoParticipation(root)) return [];
  if (output && output.disposition !== "done" && !(output.disposition === "continue" && output.actions.length)) return [];
  const assigned = new Set([execution.ownerParticipantId]);
  for (const step of [...execution.delegations, ...(output?.actions ?? []).filter(a => a.kind === "task.delegate")]) {
    assigned.add(step.ownerParticipantId);
    if (step.reviewerParticipantId) assigned.add(step.reviewerParticipantId);
  }
  return root.addressedParticipantIds.filter(id => !assigned.has(id) && value.participants.some(p => p.enabled && p.id === id))
    .map(ownerParticipantId => ({ kind: "task.delegate" as const, id: `selected-${randomUUID()}`, ownerParticipantId,
      title: "回应原消息", dependsOn: [], request: `请回应用户的原消息（${root.id}），给出你自己的答复。简单问候请简短回应。涉及操作时只提供意见，避免重复执行其他成员的操作。` }));
}

/** Inputs a delegated member can actually receive: visible, not cancelled, and at or before the request root. */
function delegationInputs(value: Conversation, participantId: string, ids: readonly string[], rootMessageId: string, keepLater = false): string[] {
  const messages = value.transport?.messages ?? [], byId = new Map(messages.map(message => [message.id, message]));
  const rootSequence = messages.find(message => message.id === rootMessageId)?.sequence ?? Infinity;
  const visible = new Set(visibleConversationMessages(value, participantId).map(message => message.id));
  return [...new Set(ids)].filter(id => { const message = byId.get(id);
    return !!message && visible.has(id) && message.status !== "cancelled" && (keepLater || message.sequence <= rootSequence); });
}

function applyActions(value: Conversation, execution: ConversationExecution, turn: Turn, output: ConversationWorkOutput | undefined, outputMessageId: string): void {
  const root = coordinatedExecutionRoot(value, execution);
  const missing = missingContributors(value, execution, turn, root, output);
  const actions = [...(output?.actions ?? []), ...missing];
  if (!actions.length) return;
  if (turn.reviewTask || execution.pendingControl) reject("EXECUTION_AUTHORITY_CONFLICT");
  if (execution.budget.calls >= execution.budget.maxCalls - 1) reject("EXECUTION_DELEGATION_BUDGET");
  const next = structuredClone(execution);
  const autoRoot = root?.routing?.mode === "coordinated" && root.routing.coordinatorAutoParticipation === true;
  const involved = new Set<string>();
  for (const edge of next.delegations) for (const id of [edge.ownerParticipantId, ...(edge.reviewerParticipantId ? [edge.reviewerParticipantId] : [])]) if (id !== execution.ownerParticipantId) involved.add(id);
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
      const replacement = action.ownerParticipantId;
      // Only a failed step may change hands; taking one over yourself is the narrow exception.
      if (replacement && edge.state !== "failed") reject("DELEGATION_REWORK_UNSAFE");
      if (replacement && !value.participants.some(p => p.id === replacement && p.enabled)) reject("DELEGATION_PARTICIPANT_INVALID");
      if (replacement && root && replacement !== execution.ownerParticipantId && !root.addressedParticipantIds.includes(replacement)) reject("DELEGATION_PARTICIPANT_SCOPE");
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
        if (replacement === execution.ownerParticipantId) edge.takenOverBy = replacement; else delete edge.takenOverBy;
      }
      edge.inputMessageIds = delegationInputs(value, edge.ownerParticipantId, [...edge.inputMessageIds, outputMessageId], execution.rootMessageId);
      edge.reviewMessageId = null; delete edge.failureCode; delete edge.dispositioned; next.closingMessageId = null; continue;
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
  }
  // Parent waits and explicit dependencies form one graph. Reject cycles before any edge is committed.
  next.participationOmitted = omitted.size ? [...omitted] : undefined;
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
  execution.delegations = next.delegations; execution.closingMessageId = next.closingMessageId; execution.participationOmitted = next.participationOmitted;
  if (next.nonParticipation) execution.nonParticipation = next.nonParticipation;
}
export function validateMessageExecutionActions(value: Conversation, turn: Turn, output: ConversationWorkOutput): void {
  const preview = structuredClone(value), execution = assertMessageExecutionTurn(preview, turn);
  applyActions(preview, execution, turn, output, "validation-output");
}

export function failMessageExecutionStep(value: Conversation, turn: Turn, code: string): void {
  const execution = messageExecution(value, turn); if (!execution || terminal(execution.state)) return;
  const edge = execution.delegations.find(d => d.id === turn.delegationId);
  if (coordinatedExecutionRoot(value, execution) && edge) { edge.state = "failed"; edge.failureCode = code; edge.revision++; return; }
  execution.state = "failed";
  // Stop all sibling calls before declaring the failed root settled. Receipts
  // remain authoritative until every process has confirmed its exit.
  if (value.turns?.some(t => t.executionId === execution.id && ["starting", "running", "unknown"].includes(t.state))) execution.pendingControl = "cancel";
  for (const child of execution.delegations) if (!["running", "reviewing", "done", "failed", "cancelled"].includes(child.state)) { child.state = "cancelled"; child.failureCode = "COORDINATOR_FAILED"; }
  for (const m of value.transport?.messages ?? []) if (m.executionId === execution.id && m.status === "queued") m.status = "cancelled";
  // A failed round still ends with an accurate list: a member who did take part must not stay in an
  // older skip list just because the summary never arrived.
  refreshParticipation(value, execution);
}

export function rejectMessageExecutionActions(value: Conversation, turn: Turn, code: string, resultId: string | null): void {
  const execution = messageExecution(value, turn); if (!execution || terminal(execution.state)) return;
  if (["DELEGATION_WAIT_CYCLE", "DELEGATION_WAIT_GRAPH_LIMIT"].includes(code) && !turn.delegationId) {
    enqueue(value, execution, `Runtime拒绝本次分工：${code}。没有提交本次委派。请在原预算内改分工，或等待用户取消相关请求；不要重试相同等待环。`, turn.participantId, [execution.rootMessageId, ...(resultId ? [resultId] : [])]);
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
  interval?: { startedAt?: string | null; endedAt?: string | null; pausedMs?: number }): void {
  const execution = messageExecution(value, turn); if (!execution) return;
  const rootCoordinated = coordinatedExecutionRoot(value, execution);
  chargeDuration(execution, elapsedMs, interval?.startedAt, interval?.endedAt, interval?.pausedMs);
  if (state === "unknown") return;
  // A sibling may already have failed. Persist this call's receipt without accepting late actions.
  if (terminal(execution.state)) { if (execution.pendingControl) settleExecutionControl(value, execution); return; }
  assertMessageExecutionTurn(value, turn);
  if (execution.pendingControl) {
    if (execution.pendingControl === "pause") {
      // Persist the exact participant/step and any confirmed tool receipt before stopping.
      const edge = execution.delegations.find(d => d.id === turn.delegationId);
      const text = toolResults ? `Runtime file results (data): ${JSON.stringify(toolResults).slice(0, 50000)}\nContinue after checking confirmed effects.`
        : "用户暂停后明确恢复了本步骤。先核对已提交结果和副作用，再继续原请求。";
      const id = enqueue(value, execution, text, turn.participantId, [...(turn.inputMessageIds ?? []), ...(resultId ? [resultId] : [])], edge, !!turn.reviewTask, false, toolResults ? "read-result" : undefined);
      if (edge) { edge.state = turn.reviewTask ? "reviewing" : "queued"; edge.dispatchMessageId = id; }
    }
    settleExecutionControl(value, execution); return;
  }
  if (state === "cancelled") {
    const edge = execution.delegations.find(d => d.id === turn.delegationId);
    const id = enqueue(value, execution, "运行时已停止本步骤。明确恢复后先核对已提交结果和副作用，再继续原请求。", turn.participantId, [...(turn.inputMessageIds ?? []), ...(resultId ? [resultId] : [])], edge, !!turn.reviewTask);
    if (edge) { edge.state = turn.reviewTask ? "reviewing" : "queued"; edge.dispatchMessageId = id; }
    if (execution.state === "active" || execution.state === "waiting") execution.suspendedState ??= execution.state;
    execution.state = "paused"; return;
  }
  if (state !== "succeeded" || !resultId) { failMessageExecutionStep(value, turn, "DELEGATION_FAILED"); return; }
  applyAutoTitle(value, turn, execution, output);
  if (!toolResults || output?.actions.length) applyActions(value, execution, turn, output, resultId);
  const edge = turn.delegationId ? execution.delegations.find(d => d.id === turn.delegationId) : undefined;
  if (toolResults) {
    if (edge) edge.state = turn.reviewTask ? "reviewing" : "queued";
    const id = enqueue(value, execution, `Runtime file results (data): ${JSON.stringify(toolResults).slice(0, 50000)}\nContinue this request; verify changes before finishing.`, turn.participantId, [resultId], edge, !!turn.reviewTask, false, "read-result");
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
      if (execution.delegations.every(e => rootCoordinated ? edgeTerminal(e.state) : e.state === "done") && execution.closingMessageId === turn.messageId && !output?.actions.length) execution.state = output?.disposition === "wait" ? "waiting" : execution.delegations.some(e => e.state !== "done") ? "failed" : "completed";
    } else if (output?.disposition === "continue") enqueue(value, execution, "继续原请求，核对已提交结果后回复。", turn.participantId, [resultId]);
    else execution.state = output?.disposition === "wait" ? "waiting" : "completed";
    if (execution.state === "waiting") execution.waitingReason = "user";
    if (rootCoordinated) {
      // Recompute from receipts, never merge an older generic reason ahead of what actually happened.
      refreshParticipation(value, execution, resultId);
    }
  }
}

export function scheduleMessageExecutions(value: Conversation): boolean {
  if (value.state !== "active" || value.pendingControl || value.transport?.queue.frozen) return false;
  let changed = false;
  for (const execution of value.executions ?? []) {
    if (execution.state !== "active" || execution.pendingControl) continue;
    const unfinished = execution.delegations.filter(d => !edgeTerminal(d.state));
    // Same test the claim uses: a member step that cannot get any time after the summary's share waits for more.
    if (coordinatedExecutionRoot(value, execution) && unfinished.length && (execution.budget.calls >= execution.budget.maxCalls - 1
      || !durationForTurn(value, execution, { delegationId: unfinished[0].id }))) {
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
    for (const edge of execution.delegations) {
      if (!["queued", "waiting", "reviewing"].includes(edge.state)) continue;
      const dependencies = [...edge.dependsOn, ...execution.delegations.filter(e => e.parentId === edge.id).map(e => e.id)];
      if (coordinatedExecutionRoot(value, execution) && dependencies.some(id => ["failed", "cancelled"].includes(execution.delegations.find(e => e.id === id)?.state ?? ""))) {
        edge.state = "cancelled"; edge.failureCode = "DELEGATION_DEPENDENCY_FAILED"; edge.revision++; changed = true;
        const queued = value.transport!.messages.find(m => m.id === edge.dispatchMessageId); if (queued?.status === "queued") queued.status = "cancelled";
        continue;
      }
      if (dependencies.some(id => execution.delegations.find(e => e.id === id)?.state !== "done")) continue;
      const previous = value.transport!.messages.find(m => m.id === edge.dispatchMessageId);
      if (previous && ["queued", "running", "unknown"].includes(previous.status)) continue;
      if (edge.state === "queued" && previous) continue;
      if (execution.budget.calls >= execution.budget.maxCalls - 1) { execution.state = "waiting"; execution.waitingReason = "budget"; changed = true; break; }
      const review = edge.state === "reviewing";
      const recipient = review ? edge.reviewerParticipantId! : edge.ownerParticipantId;
      const inputs = delegationInputs(value, recipient, [...edge.inputMessageIds, ...(edge.resultMessageId ? [edge.resultMessageId] : []), ...dependencies.flatMap(id => {
        const dependency = execution.delegations.find(e => e.id === id)!; return [dependency.resultMessageId, dependency.reviewMessageId].filter((id): id is string => !!id);
      })], execution.rootMessageId, true);
      edge.dispatchMessageId = enqueue(value, execution, review ? `复核以下请求的已提交结果：${edge.request}` : edge.request, recipient, inputs, edge, review);
      if (!review) edge.state = "queued"; changed = true;
    }
    // Failed steps get one original-round disposition turn before the round closes. The coordinator
    // may rework a failed step (optionally taking it over) or explain the gap; it never runs twice.
    const allTerminal = execution.delegations.length > 0 && execution.delegations.every(edge => edgeTerminal(edge.state));
    const noLiveTurns = !value.turns?.some(t => t.executionId === execution.id && ["starting", "running", "unknown"].includes(t.state));
    if (execution.state === "active" && coordinatedExecutionRoot(value, execution) && allTerminal && noLiveTurns && !execution.closingMessageId && !execution.dispositionMessageId) {
      const failed = execution.delegations.filter(edge => edge.state === "failed" && !edge.dispositioned);
      if (failed.length && execution.budget.calls < execution.budget.maxCalls - 1) {
        const names = new Map(value.participants.map(p => [p.id, p.name]));
        const evidence = failed.map(edge => {
          const dispatch = value.transport!.messages.find(m => m.id === edge.dispatchMessageId);
          const attempt = dispatch?.attempts?.find(a => (dispatch.deliveries ?? []).some(d => d.participantId === edge.ownerParticipantId && d.turnId === a.id)) ?? dispatch?.attempts?.at(-1);
          return `- ${edge.id}（第 ${edge.revision} 版，执行人 ${names.get(edge.ownerParticipantId) ?? edge.ownerParticipantId}）：${edge.failureCode ?? "失败"}；派发 ${edge.dispatchMessageId ?? "无"}；调用 ${attempt?.id ?? "无"}，${attempt?.startedAt ? "已启动" : "未启动"}${attempt?.code ? `，${attempt.code}` : ""}${edge.resultMessageId ? `；已提交结果 ${edge.resultMessageId}` : ""}`;
        });
        execution.dispositionMessageId = enqueue(value, execution,
          `以下步骤失败，需要你处置：\n${evidence.join("\n")}\n用 task.rework 处理失败步骤（expectedTaskRevision 取上面的版本号；ownerParticipantId 可指定接手人，包括你自己），或说明无法完成的原因。不要重跑已完成的步骤，也不要重复已完成的工作。`,
          execution.ownerParticipantId, [execution.rootMessageId, ...failed.flatMap(edge => [edge.dispatchMessageId, edge.resultMessageId].filter((id): id is string => !!id))]);
        for (const edge of failed) edge.dispositioned = true;
        changed = true;
      }
    }
    if (execution.state === "active" && execution.delegations.length && execution.delegations.every(e => coordinatedExecutionRoot(value, execution) ? edgeTerminal(e.state) : e.state === "done") && !execution.closingMessageId
      && !(execution.dispositionMessageId && ["queued", "running", "unknown"].includes(value.transport!.messages.find(m => m.id === execution.dispositionMessageId)?.status ?? ""))
      && !value.turns?.some(t => t.executionId === execution.id && ["starting", "running", "unknown"].includes(t.state))) {
      const memberStates = JSON.stringify(execution.delegations.map(d => ({ participantId: d.ownerParticipantId, assignmentMessageId: d.dispatchMessageId, resultMessageId: d.resultMessageId, state: d.state, code: d.failureCode ?? null })));
      const closingPrompt = autoParticipation(coordinatedExecutionRoot(value, execution))
        ? `根据这条请求的实际参与者已提交结果汇总回复；明确失败、取消及未验证内容，不必逐一列举未参与的候选成员，不能将部分失败说成全部成功。成员状态：${memberStates}`
        : `根据这条请求的各成员已提交结果汇总回复；明确失败、取消、未参与及未验证内容，不能将部分失败说成全部成功。成员状态：${memberStates}`;
      execution.closingMessageId = enqueue(value, execution, closingPrompt, execution.ownerParticipantId,
        [execution.rootMessageId, ...execution.delegations.flatMap(e => [e.resultMessageId, e.reviewMessageId].filter((id): id is string => !!id))]); changed = true;
    }
  }
  return changed;
}

function settleExecutionControl(value: Conversation, execution: ConversationExecution): void {
  const turns = value.turns?.filter(t => t.executionId === execution.id) ?? [];
  if (turns.some(t => ["starting", "running", "unknown"].includes(t.state))) return;
  const cancel = execution.pendingControl === "cancel";
  execution.state = execution.state === "failed" ? "failed" : cancel ? "cancelled" : "paused";
  if (cancel) for (const edge of execution.delegations) if (edge.state !== "done") edge.state = "cancelled";
  if (cancel) for (const message of value.transport?.messages ?? []) if (message.executionId === execution.id && message.status === "queued") message.status = "cancelled";
  if (cancel) {
    refreshParticipation(value, execution);
  }
  execution.revision++;
  delete execution.pendingControl;
}

export function cancelMessageExecutionForRevision(value: Conversation, execution: ConversationExecution): void {
  if (terminal(execution.state) && !execution.pendingControl && !value.turns?.some(t => t.executionId === execution.id && ["starting", "running", "unknown"].includes(t.state))) return;
  delete execution.suspendedState;
  execution.pendingControl = "cancel";
  settleExecutionControl(value, execution);
}

export function controlMessageExecution(value: Conversation, executionId: string, action: "pause" | "resume" | "cancel", expectedRevision: number, allowance?: { calls: number; durationMs: number }, reply?: string): void {
  const execution = value.executions?.find(e => e.id === executionId); if (!execution) reject("EXECUTION_NOT_FOUND");
  if (execution.revision !== expectedRevision) reject("EXECUTION_REVISION_CONFLICT");
  if (value.turns?.some(t => t.executionId === executionId && t.state === "unknown")) reject("WAITING_RECONCILE");
  if (terminal(execution.state)) reject("EXECUTION_TERMINAL");
  if (reply !== undefined && (action !== "resume" || execution.state !== "waiting" || execution.waitingReason !== "user")) reject("EXECUTION_REPLY_NOT_WAITING");
  if (execution.pendingControl === "cancel" && action !== "cancel") reject("CONTROL_PENDING");
  if (action === "resume") {
    if (execution.pendingControl) reject("CONTROL_PENDING");
    if (value.turns?.some(t => t.executionId === executionId && ["starting", "running"].includes(t.state))) reject("CONTROL_PENDING");
    if (execution.state !== "paused" && execution.state !== "waiting") reject("EXECUTION_NOT_PAUSED");
    if (allowance) { execution.budget.maxCalls += allowance.calls; execution.budget.maxDurationMs += allowance.durationMs; }
    if (execution.budget.calls >= execution.budget.maxCalls || execution.budget.elapsedMs >= execution.budget.maxDurationMs) reject("EXECUTION_BUDGET_EXHAUSTED");
    if (execution.state === "paused" && execution.suspendedState === "waiting" && execution.waitingReason === "user") {
      execution.state = "waiting"; execution.revision++; delete execution.suspendedState; return;
    }
    execution.state = "active"; execution.revision++; delete execution.waitingReason; delete execution.suspendedState;
    const pending = value.transport?.messages.some(m => m.executionId === execution.id && m.status === "queued");
    // The scheduler owns the closing message and includes the actual member results.
    const awaitingSummary = !execution.closingMessageId && execution.delegations.length > 0 && execution.delegations.every(edge => edgeTerminal(edge.state));
    if (reply !== undefined || !pending && !awaitingSummary && !execution.delegations.some(e => ["queued", "waiting", "reviewing"].includes(e.state))) {
      const inputs = [execution.rootMessageId, ...(execution.resultMessageId ? [execution.resultMessageId] : [])];
      enqueue(value, execution, reply ?? "用户已明确继续此请求。根据已提交的结果继续；先核对已发生的副作用。", execution.ownerParticipantId, inputs, undefined, false, reply !== undefined);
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

export function resumeMessageExecutions(value: Conversation): void {
  for (const execution of value.executions ?? []) if (execution.state === "paused" && execution.suspendedState) {
    execution.state = execution.suspendedState; delete execution.suspendedState; execution.revision++;
  }
}

export function retryMessageExecution(value: Conversation, message: Message): void {
  for (const execution of value.executions ?? []) if (execution.rootMessageId === message.id || execution.id === message.executionId) {
    const edge = message.delegationId && execution.delegations.find(d => d.id === message.delegationId && d.dispatchMessageId === message.id);
    const retryChild = !!edge && edge.state === "failed" && !!coordinatedExecutionRoot(value, execution);
    if (execution.pendingControl || (execution.state !== "failed" && !(retryChild && execution.state === "active"))) reject("EXECUTION_RETRY_UNSAFE");
    if (execution.budget.calls >= execution.budget.maxCalls || execution.budget.elapsedMs >= execution.budget.maxDurationMs) reject("EXECUTION_BUDGET_EXHAUSTED");
    if (retryChild && edge) {
      if (execution.closingMessageId) {
        const closing = value.transport?.messages.find(m => m.id === execution.closingMessageId);
        const attempt = closing?.attempts?.at(-1);
        if (closing?.status !== "failed" || attempt?.state !== "failed" || !attempt.unspawned || attempt.startedAt !== null) reject("EXECUTION_RETRY_UNSAFE");
        execution.closingMessageId = null; // Generate a summary from the new child receipts.
      }
      edge.state = message.reviewTask ? "reviewing" : "queued";
      edge.revision++; delete edge.failureCode;
    }
    if (execution.state === "failed") { execution.state = "active"; execution.revision++; }
  }
}
