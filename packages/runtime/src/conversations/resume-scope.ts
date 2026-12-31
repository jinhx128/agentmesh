import type { Conversation, ConversationExecution } from "@agentmesh/core";
import { originalRequestMessage } from "./retry-chain.js";
import { pendingSessionDecisionsForExecution } from "./session-decisions.js";

type Message = NonNullable<Conversation["transport"]>["messages"][number];
type Work = NonNullable<Conversation["work"]>[number];

const startedStatus = (status: string) => ["running", "succeeded", "failed", "unknown"].includes(status);

/** A paused execution is resumable only when continuing it can actually create work or restore a wait. */
export function executionResumable(value: Conversation, execution: ConversationExecution): boolean {
  if (execution.state !== "paused" || !execution.suspendedState || execution.pendingControl || execution.manualClose) return false;
  if (execution.pauseCheckpoints?.length) return true;
  // Waiting for the user or budget, and work still owned by the scheduler (queued/reviewing steps,
  // or a round whose closing call has not been created yet) remain resumable without an existing message.
  if (execution.suspendedState === "waiting") return true;
  // A safe failure stopped this root to ask for a session decision. It still owns a real
  // blocked continuation even before any delegation/checkpoint/queued message exists.
  if (pendingSessionDecisionsForExecution(value, execution.id).length > 0) return true;
  if (execution.delegations.some(step => !["done", "failed", "cancelled"].includes(step.state))) return true;
  if (execution.delegations.length && !execution.closingMessageId) return true;
  return (value.transport?.messages ?? []).some(message => message.executionId === execution.id && message.status === "queued");
}

export function workResumable(work: Work): boolean {
  return !work.manualClose && work.goal.state === "paused" && !!work.conversationSuspendedState && !work.workSuspendedState;
}

/** A work supplement is not a new request root; only the work's origin message is. */
function isOwnRequestRoot(value: Conversation, message: Message): boolean {
  return !message.workItemId || value.work?.find(work => work.goal.id === message.workItemId)?.authority.originMessageId === message.id;
}

/** User roots that have not been replaced or withdrawn from normal history. */
export function publicRootMessages(value: Conversation): Message[] {
  const recoverySources = new Set((value.historyRecoveries ?? []).flatMap(recovery => recovery.sourceMessageIds));
  return (value.transport?.messages ?? []).filter(message => !message.senderParticipantId && !message.internal && !message.executionId
    && !message.supersededBy && !message.retryOfExecutionId && !recoverySources.has(message.id) && isOwnRequestRoot(value, message))
    .sort((left, right) => right.sequence - left.sequence);
}

/** A coordinated retry execution resumes and settles under the user request that started its chain. */
function resumeRootId(value: Conversation, execution: ConversationExecution, roots: { has(id: string): boolean }): string | undefined {
  const original = originalRequestMessage(value, execution.id);
  if (original && roots.has(original.id)) return original.id;
  return roots.has(execution.rootMessageId) ? execution.rootMessageId : undefined;
}

export function executionResumeRootId(value: Conversation, execution: ConversationExecution): string | undefined {
  return resumeRootId(value, execution, new Set(publicRootMessages(value).map(root => root.id)));
}

function rootStarted(value: Conversation, root: Message): boolean {
  if (startedStatus(root.status) || !!root.attempts?.length || !!root.deliveries?.length) return true;
  if ((value.executions ?? []).some(execution => execution.rootMessageId === root.id && !execution.superseded)) return true;
  return (value.work ?? []).some(work => work.authority.originMessageId === root.id
    && ((work.goal.budget?.chargedCalls ?? 0) > 0 || !!work.resultMessageId || !!work.closingMessageId
      || work.tasks.some(task => ["running", "in_review", "interrupted", "done", "failed", "cancelled"].includes(task.state))));
}

/** The latest user request that actually began executing. Internal retry turns never change this. */
export function effectiveForegroundRoot(value: Conversation, roots = publicRootMessages(value)): Message | null {
  if (value.resumeScope) return roots.find(root => root.id === value.resumeScope!.foregroundRootMessageId) ?? null;
  return roots.find(root => rootStarted(value, root)) ?? null;
}

function resumableRootData(value: Conversation, roots: Message[]) {
  const byId = new Map(roots.map(root => [root.id, root]));
  const lastTurn = new Map<string, number>();
  (value.turns ?? []).forEach((turn, index) => { if (turn.executionId) lastTurn.set(turn.executionId, index); });
  const executionIdsByRoot = new Map<string, string[]>();
  const executionRank = new Map<string, number>();
  (value.executions ?? []).forEach((execution, index) => {
    if (!executionResumable(value, execution)) return;
    const rootId = resumeRootId(value, execution, byId);
    if (!rootId) return;
    const list = executionIdsByRoot.get(rootId) ?? [];
    list.push(execution.id); executionIdsByRoot.set(rootId, list);
    executionRank.set(execution.id, lastTurn.get(execution.id) ?? -1 - index / 10000);
  });
  for (const list of executionIdsByRoot.values()) list.sort((left, right) => (executionRank.get(right) ?? -1) - (executionRank.get(left) ?? -1));
  const workItemIdsByRoot = new Map<string, string[]>();
  for (const work of value.work ?? []) {
    const rootId = work.authority.originMessageId;
    if (!rootId || !byId.has(rootId) || !workResumable(work)) continue;
    workItemIdsByRoot.set(rootId, [...(workItemIdsByRoot.get(rootId) ?? []), work.goal.id]);
  }
  const resumableRootIds = [...new Set([...executionIdsByRoot.keys(), ...workItemIdsByRoot.keys()])]
    .sort((left, right) => (byId.get(right)?.sequence ?? 0) - (byId.get(left)?.sequence ?? 0));
  return { byId, executionIdsByRoot, workItemIdsByRoot, resumableRootIds };
}

export interface ResumeTargetProjection {
  rootMessageId: string; sequence: number; preview: string;
  executionIds: string[]; workItemIds: string[]; isDefault: boolean;
}

export function resolveResumePlan(value: Conversation) {
  const roots = publicRootMessages(value);
  const data = resumableRootData(value, roots);
  const foreground = effectiveForegroundRoot(value, roots);
  const resumable = new Set(data.resumableRootIds);
  let defaultRootIds: string[];
  if (value.resumeScope) {
    defaultRootIds = value.resumeScope.rootMessageIds.filter(rootId => resumable.has(rootId));
  } else if (foreground && resumable.has(foreground.id)) {
    defaultRootIds = [foreground.id];
  } else if (!foreground && resumable.size === 1) {
    defaultRootIds = [...resumable];
  } else {
    defaultRootIds = [];
  }
  const defaultSet = new Set(defaultRootIds);
  const queuedRoots = roots.filter(root => root.status === "queued");
  // A coordinated retry submitted while paused has no execution yet and is not a public root.
  // Keep it visible to queue restore so pausing immediately cannot strand the retry message.
  const queuedRetries = (value.transport?.messages ?? []).filter(message => message.retryOfExecutionId && !message.senderParticipantId && !message.internal
    && !message.supersededBy && message.status === "queued" && !!originalRequestMessage(value, message.retryOfExecutionId));
  const queueMessageIds = value.state === "paused" ? [...queuedRoots, ...queuedRetries].sort((a, b) => a.sequence - b.sequence).map(root => root.id) : [];
  const targets: ResumeTargetProjection[] = data.resumableRootIds.map(rootId => {
    const root = data.byId.get(rootId)!;
    return { rootMessageId: rootId, sequence: root.sequence, preview: (root.text ?? "").replace(/\s+/g, " ").trim().slice(0, 120),
      executionIds: data.executionIdsByRoot.get(rootId) ?? [], workItemIds: data.workItemIdsByRoot.get(rootId) ?? [], isDefault: defaultSet.has(rootId) };
  });
  return { foregroundRootMessageId: foreground?.id ?? null, defaultRootIds, resumableRootIds: data.resumableRootIds,
    executionIdsByRoot: data.executionIdsByRoot, workItemIdsByRoot: data.workItemIdsByRoot, queueMessageIds, targets };
}

/** A newer user root first claimed by a member becomes the current request and retires old default pauses. */
export function noteUserRootClaim(value: Conversation, message: Message): void {
  if (message.senderParticipantId || message.internal || message.executionId || message.supersededBy || !isOwnRequestRoot(value, message)) return;
  const roots = publicRootMessages(value);
  if (message.retryOfExecutionId) {
    const original = originalRequestMessage(value, message.retryOfExecutionId);
    const canonical = original ? roots.find(root => root.id === original.id) : undefined;
    if (!canonical) return;
    const existing = effectiveForegroundRoot(value, roots);
    if (value.resumeScope) {
      if (value.resumeScope.foregroundRootMessageId === canonical.id && value.resumeScope.rootMessageIds.length === 0) return;
      if (existing && canonical.sequence < existing.sequence) return;
      value.resumeScope = { foregroundRootMessageId: canonical.id, rootMessageIds: [] };
      return;
    }
    if (existing && canonical.sequence < existing.sequence) return;
    value.resumeScope = { foregroundRootMessageId: canonical.id, rootMessageIds: [] };
    return;
  }
  const existing = effectiveForegroundRoot(value, roots);
  if (value.resumeScope) {
    if (value.resumeScope.foregroundRootMessageId === message.id) return;
    if (existing && message.sequence < existing.sequence) return;
    value.resumeScope = { foregroundRootMessageId: message.id, rootMessageIds: [] };
    return;
  }
  if (existing && message.sequence < existing.sequence) return;
  value.resumeScope = { foregroundRootMessageId: message.id, rootMessageIds: [] };
}

/** A runtime stop pauses the current root without a conversation pause; it stays the default resume target. */
export function noteForegroundRootPaused(value: Conversation, rootMessageId: string): void {
  if (!value.resumeScope) return;
  const roots = publicRootMessages(value);
  let targetId = roots.some(root => root.id === rootMessageId) ? rootMessageId : undefined;
  if (!targetId) {
    const execution = value.executions?.find(item => item.rootMessageId === rootMessageId);
    if (execution) targetId = resumeRootId(value, execution, new Map(roots.map(root => [root.id, root])));
  }
  if (!targetId) return;
  const foreground = effectiveForegroundRoot(value, roots);
  if (foreground && foreground.id !== targetId) return;
  value.resumeScope = { ...value.resumeScope, foregroundRootMessageId: targetId, rootMessageIds: [targetId] };
}

export function initializePauseResumeScope(value: Conversation, requestId: string | undefined, deleted = false): void {
  const roots = publicRootMessages(value);
  const foreground = effectiveForegroundRoot(value, roots);
  const data = resumableRootData(value, roots);
  const resumable = !!foreground && data.resumableRootIds.includes(foreground.id);
  value.resumeScope = { ...(requestId ? { pauseRequestId: requestId } : {}), foregroundRootMessageId: foreground?.id ?? null,
    rootMessageIds: !deleted && resumable ? [foreground!.id] : [] };
}

export function settleResumeScopeAfterResume(value: Conversation, selectedRootIds: string[], target: "default" | "queue" | "roots"): void {
  const roots = publicRootMessages(value);
  let foreground = effectiveForegroundRoot(value, roots)?.id ?? null;
  if (target === "roots" && selectedRootIds.length) {
    const selected = selectedRootIds.map(id => roots.find(root => root.id === id)).filter((root): root is Message => !!root)
      .sort((left, right) => right.sequence - left.sequence);
    if (selected[0]) foreground = selected[0].id;
  }
  value.resumeScope = { foregroundRootMessageId: foreground, rootMessageIds: [] };
}
