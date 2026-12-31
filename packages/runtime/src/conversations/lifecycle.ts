import { createHash, randomUUID } from "node:crypto";
import { assertWorkAuthorityChange, withoutConversationProfileEnvironment, type Conversation, type ConversationCommand, type ConversationProfile } from "@agentmesh/core";
import { deliveryStatus, isMemberQueueHead, historySequence } from "./member-queue.js";
import { claimMessageExecution, suspendMessageExecutions } from "./message-executions.js";
import { ConversationControlError } from "./control-error.js";
import { assertPrimaryChangeIdle, manuallyClosedTurn, manuallyClosedMessage } from "./primary-idle.js";
import { effectivePermissionMode, isPlanOnlyRequest, stepCommandNetwork, effectiveConfirmChanges, readOnlyStep } from "./permission-settings.js";
import { messageRevisionReady } from "./message-revisions.js";
import { recordAppliedConfiguration, type ConfigurationSnapshot } from "./session-decisions.js";
import { pendingHistoryRecovery } from "./history-recovery.js";
import { canDispatchMessage, hasActiveDispatchGrantForRoot, revokeDispatchGrants } from "./dispatch-grants.js";
import { initializePauseResumeScope, noteUserRootClaim } from "./resume-scope.js";
export { ConversationControlError } from "./control-error.js";
function conflict(code: string): never { throw new ConversationControlError(409, code); }
export const profileHash = (profile: ConversationProfile): string => createHash("sha256").update(JSON.stringify(profile)).digest("hex");
const active = (state: string) => ["starting", "running", "unknown"].includes(state);
const terminal = (state: string) => ["completed", "cancelled", "failed"].includes(state);

export function assertParticipantIdle(value: Conversation, participantId: string, workItemId?: string): void {
  if ((value.turns ?? []).some(turn => turn.participantId === participantId && active(turn.state) && !manuallyClosedTurn(value, turn) && (!workItemId || turn.workItemId === workItemId))
    || value.transport?.messages.some(message => (!workItemId || message.workItemId === workItemId) && (message.effectiveParticipantIds ?? message.addressedParticipantIds).includes(participantId)
      && !manuallyClosedMessage(value, message) && (message.deliveries ? message.deliveries.some(delivery => delivery.participantId === participantId && active(delivery.state))
        : active(message.status) || message.attempts?.some(attempt => active(attempt.state))))) conflict("WAITING_RECONCILE");
}

/** A profile change reuses the same native session, so every current-epoch binding follows it. */
export function syncParticipantBindings(value: Conversation, participantId: string, hash: string): void {
  const participant = value.participants.find(p => p.id === participantId);
  if (!participant) return;
  for (const binding of value.providerSessionBindings) if (binding.participantId === participantId && binding.epoch === participant.sessionEpoch) binding.profileHash = hash;
}

/** Apply only when preparing the next turn, never to a frozen invocation. */
export function applyPendingConfiguration(value: Conversation, participantId: string): void {
  const participant = value.participants.find(p => p.id === participantId && p.enabled);
  if (!participant) conflict("PARTICIPANT_NOT_FOUND");
  const pending = participant.pendingConfig;
  if (!pending) return;
  assertParticipantIdle(value, participantId);
  if (pending.expectedEpoch !== participant.sessionEpoch) conflict("SESSION_EPOCH_CONFLICT");
  const previous = pending.hash !== participant.configHash && participant.profile && participant.configHash
    ? { profile: { ...participant.profile }, hash: participant.configHash, revision: participant.configRevision ?? 0 } : undefined;
  if (pending.replaceSession) {
    replaceParticipantEpoch(value, participantId, pending.expectedEpoch);
  }
  participant.profile = pending.profile; participant.configHash = pending.hash; participant.configRevision = pending.revision;
  syncParticipantBindings(value, participantId, pending.hash);
  recordAppliedConfiguration(value, participantId, participant.profile, pending.hash, pending.revision, previous);
  delete participant.pendingConfig;
}

/** Roll back a switch that the current native session cannot continue, keeping a new revision. */
export function applyPreviousConfiguration(value: Conversation, participantId: string, previous: ConfigurationSnapshot): boolean {
  const participant = value.participants.find(p => p.id === participantId && p.enabled);
  if (!participant || !participant.configHash || previous.profile.toolId !== participant.toolId) return false;
  const prior: ConfigurationSnapshot | undefined = participant.profile && participant.configHash
    ? { profile: { ...participant.profile }, hash: participant.configHash, revision: participant.configRevision ?? 0 } : undefined;
  participant.profile = { ...previous.profile }; participant.configHash = previous.hash;
  participant.configRevision = Math.max(participant.configRevision ?? 0, previous.revision) + 1;
  syncParticipantBindings(value, participantId, previous.hash);
  recordAppliedConfiguration(value, participantId, participant.profile, previous.hash, participant.configRevision, prior, true);
  return true;
}

export function replaceParticipantEpoch(value: Conversation, participantId: string, expectedEpoch: number): void {
  const participant = value.participants.find(p => p.id === participantId && p.enabled);
  if (!participant || participant.sessionEpoch !== expectedEpoch) conflict("SESSION_EPOCH_CONFLICT");
  assertParticipantIdle(value, participantId);
  const previousEpoch = participant.sessionEpoch++;
  value.historyGrants.push(...value.historyGrants.filter(grant => grant.recipientParticipantId === participantId && grant.epoch === previousEpoch)
    .map(grant => ({ ...grant, id: randomUUID(), epoch: participant.sessionEpoch })));
  for (const attachment of value.attachments ?? []) for (const permission of attachment.permissions) if (permission.participantId === participantId && permission.epoch === previousEpoch) permission.epoch = participant.sessionEpoch;
  if (participant.pendingConfig) { participant.pendingConfig.expectedEpoch = participant.sessionEpoch; participant.pendingConfig.replaceSession = false; }
}

/** Caller persists the entire conversation with CAS before spawning a provider. */
export function freezeConversationTurn(value: Conversation, messageId: string, participantId: string, workItemId?: string | null, defaultRequestDurationMs?: number) {
  const message = value.transport?.messages.find(m => m.id === messageId);
  if (!value.transport || !message || !canDispatchMessage(value, message)) conflict("QUEUE_FROZEN");
  if (message && !messageRevisionReady(value, message)) conflict("MESSAGE_REVISION_WAITING");
  if (!message || message.senderParticipantId || !["queued", "running"].includes(message.status) || (message.intentStatus && message.intentStatus !== "classified") || !(message.effectiveParticipantIds ?? message.addressedParticipantIds).includes(participantId)
    || message.deliveries?.some(delivery => delivery.participantId === participantId)) conflict("MESSAGE_NOT_DELIVERABLE");
  if (!isMemberQueueHead(value, message, participantId)) conflict("MEMBER_QUEUE_WAITING");
  assertParticipantIdle(value, participantId); applyPendingConfiguration(value, participantId);
  const participant = value.participants.find(p => p.id === participantId && p.enabled);
  if (!participant?.profile || !participant.configHash) conflict("PROFILE_UNAVAILABLE");
  const goalId = workItemId === undefined ? message.workItemId ?? null : workItemId;
  const work = value.work?.find(work => work.goal.id === goalId);
  const task = work?.tasks.find(task => task.id === message.taskId);
  if (task && !message.reviewTask) task.state = "running";
  const channel = work?.execution ? "execution" as const : "control" as const;
  const executionEpoch = work?.execution ? value.executionEpoch : undefined;
  const recovery = pendingHistoryRecovery(value, { participantId, channel, epoch: participant.sessionEpoch, ...(executionEpoch ? { executionEpoch } : {}) });
  const activeBinding = value.providerSessionBindings.find(binding => binding.participantId === participantId && binding.channel === channel
    && binding.epoch === participant.sessionEpoch && (channel !== "execution" || binding.executionEpoch === executionEpoch));
  const turn: NonNullable<Conversation["turns"]>[number] = { id: randomUUID(), messageId, participantId, workItemId: goalId, channel,
    permissionMode: effectivePermissionMode(value, participantId, isPlanOnlyRequest(value, message) || readOnlyStep(value, message)),
    ...(() => { const mode = effectivePermissionMode(value, participantId, isPlanOnlyRequest(value, message) || readOnlyStep(value, message));
      const network = stepCommandNetwork(value, participantId, mode);
      return { ...(network !== undefined ? { commandNetwork: network } : {}), ...(effectiveConfirmChanges(value, participantId, mode) ? { confirmChanges: true } : {}) }; })(),
    ...(work?.execution?{executionEpoch:value.executionEpoch}:{}),
    epoch: participant.sessionEpoch, configRevision: participant.configRevision ?? 0,
    ...(recovery ? { contextGeneration: recovery.toGeneration, historyRecoveryId: recovery.id }
      : activeBinding?.contextGeneration ? { contextGeneration: activeBinding.contextGeneration } : {}),
    profileHash: participant.configHash, profile: withoutConversationProfileEnvironment(participant.profile), state: "starting" as const,
    supplementIds: message.taskId ? [] : (work?.supplements ?? []).filter(item => item.state === "pending" && value.transport!.messages.some(source => source.id === item.messageId
      && (source.sequence <= historySequence(value, message) || (message.inputMessageIds ?? []).includes(item.messageId)))).map(item => item.id), ...(work ? { authorityRevision: work.authority.authorityRevision } : {}),
    ...(task ? { taskId: task.id, taskRevision: task.revision, reviewTask: message.reviewTask ?? false } : {}) };
  if (work) { work.goal.budget.chargedCalls++; if (turn.supplementIds?.length) delete work.pendingSupplementState; }
  else claimMessageExecution(value, message, participantId, turn, defaultRequestDurationMs);
  if (turn.executionId) {
    const execution = value.executions?.find(item => item.id === turn.executionId);
    if (execution?.pauseCheckpoints) execution.pauseCheckpoints = execution.pauseCheckpoints.filter(checkpoint => checkpoint.continuationMessageId !== messageId);
  }
  noteUserRootClaim(value, message);
  turn.contextBoundarySequence = value.transport.messages.length;
  (value.turns ??= []).push(turn); message.status = "running";
  (message.deliveries ??= []).push({ participantId, turnId: turn.id, state: "starting", outputMessageId: null });
  (message.attempts ??= []).push({ id: turn.id, epoch: turn.epoch, state: "starting", code: null, unspawned: true, startedAt: null, endedAt: null, claimedAt: new Date().toISOString() });
  return turn;
}

export function assertWorkCoordinator(value: Conversation, workItemId: string, participantId: string, authorityRevision: number): void {
  const work = value.work?.find(item => item.goal.id === workItemId);
  if (!work || work.authority.coordinatorParticipantId !== participantId || work.authority.authorityRevision !== authorityRevision) conflict("WORK_AUTHORITY_CONFLICT");
  if (terminal(work.goal.state)) conflict("WORK_TERMINAL");
}

/** Authenticated user controls share the same transaction as messages and receipts. */
export function applyMemberControl(value: Conversation, command: Extract<ConversationCommand, { kind: "primary.set" | "member.remove" | "work.handoff" }>, requestId: string): void {
  if (command.kind === "primary.set") {
    if (command.expectedPrimaryRevision !== undefined && command.expectedPrimaryRevision !== value.primaryRevision) conflict("PRIMARY_REVISION_CONFLICT");
    const target = value.participants.find(p => p.id === command.targetParticipantId && p.enabled);
    if (!target) throw new ConversationControlError(400, "PRIMARY_TARGET_INVALID");
    if (value.primaryParticipantId === target.id) return;
    assertPrimaryChangeIdle(value);
    value.primaryParticipantId = target.id; value.primaryRevision++; return;
  }
  if (command.kind === "work.handoff") {
    const work = value.work?.find(item => item.goal.id === command.workItemId);
    if (!work) throw new ConversationControlError(404, "WORK_NOT_FOUND");
    if (terminal(work.goal.state)) conflict("WORK_TERMINAL");
    assertWorkCoordinator(value, work.goal.id, work.authority.coordinatorParticipantId, command.expectedAuthorityRevision);
    assertParticipantIdle(value, work.authority.coordinatorParticipantId, work.goal.id);
    const change = { workItemId: work.goal.id, fromCoordinatorParticipantId: work.authority.coordinatorParticipantId,
      toCoordinatorParticipantId: command.targetParticipantId, expectedAuthorityRevision: command.expectedAuthorityRevision, reason: command.reason, requestId };
    try { assertWorkAuthorityChange(change, work.authority, value); } catch { conflict("WORK_AUTHORITY_CONFLICT"); }
    const previousCoordinator = work.authority.coordinatorParticipantId;
    work.authority.ownerParticipantId = command.targetParticipantId; work.authority.coordinatorParticipantId = command.targetParticipantId;
    work.authority.authorityRevision++;
    // The lightweight root task belongs to the coordinator; unstarted root work follows a handoff.
    for (const task of work.tasks) if (task.ownerId === previousCoordinator && !work.taskInputs?.[task.id] && !["done", "failed", "cancelled"].includes(task.state)) task.ownerId = command.targetParticipantId;
    // Pending user supplements travel with the work to its new coordinator.
    for (const supplement of work.supplements ?? []) if (supplement.state === "pending") supplement.authorityRevision = work.authority.authorityRevision;
    return;
  }
  const target = value.participants.find(p => p.id === command.participantId && p.enabled);
  if (!target) throw new ConversationControlError(404, "PARTICIPANT_NOT_FOUND");
  const remaining = value.participants.filter(p => p.enabled && p.id !== target.id);
  if (!remaining.length) conflict("LAST_PARTICIPANT");
  if (value.primaryParticipantId === target.id) assertPrimaryChangeIdle(value);
  assertParticipantIdle(value, target.id);
  const impact = memberRemovalImpact(value, target.id);
  if (impact.executionIds.length || impact.coordinationMessageIds.length) conflict("MEMBER_EXECUTION_ACTIVE");
  if ((value.work ?? []).some(work => !terminal(work.goal.state) && (work.authority.coordinatorParticipantId === target.id
    || work.authority.ownerParticipantId === target.id || work.tasks.some(task => !["done", "failed", "cancelled"].includes(task.state) && (task.ownerId === target.id || task.reviewerId === target.id))))) conflict("MEMBER_WORK_HANDOFF_REQUIRED");
  const pending = value.transport?.messages.filter(message => {
    const recipients = message.effectiveParticipantIds ?? message.addressedParticipantIds;
    return ["queued", "running", "needs_user_choice"].includes(message.status) && recipients.includes(target.id) && !message.deliveries?.some(delivery => delivery.participantId === target.id && ["succeeded", "failed", "cancelled", "unknown"].includes(delivery.state));
  }) ?? [];
  if (pending.length && !command.pendingMessages) conflict("PENDING_MESSAGE_DECISION_REQUIRED");
  const disposition = command.pendingMessages;
  if (disposition?.kind === "redirect" && !remaining.some(p => p.id === disposition.participantId)) conflict("REDIRECT_TARGET_INVALID");
  let replacement: string | undefined;
  if (value.primaryParticipantId === target.id) {
    replacement = command.replacementParticipantId ?? (remaining.length === 1 ? remaining[0].id : undefined);
    if (!remaining.some(p => p.id === replacement)) conflict("PRIMARY_REPLACEMENT_REQUIRED");
  }
  for (const message of pending) {
    if (message.routing) {
      if (disposition?.kind === "redirect") conflict("FROZEN_ROUTING_IMMUTABLE");
      if (message.routing.mode === "direct" && message.addressedParticipantIds.length > 1) {
        (message.deliveries ??= []).push({ participantId: target.id, turnId: randomUUID(), state: "cancelled", outputMessageId: null });
        message.status = deliveryStatus(message, value);
      } else {
        message.status = "cancelled"; message.disposition = "cancelled";
      }
      continue;
    }
    if (disposition?.kind === "cancel") {
      const remainingRecipients = (message.effectiveParticipantIds ?? message.addressedParticipantIds).filter(id => id !== target.id);
      if (remainingRecipients.length) message.effectiveParticipantIds = remainingRecipients;
      message.disposition = "cancelled";
      if (!remainingRecipients.length) message.status = "cancelled";
    }
    else if (disposition?.kind === "redirect") {
      message.effectiveParticipantIds = [...new Set((message.effectiveParticipantIds ?? message.addressedParticipantIds).map(id => id === target.id ? disposition.participantId : id))];
      message.disposition = "redirected";
    }
  }
  target.enabled = false; target.leftSequence = value.transport?.messages.length ?? 0;
  if (replacement) { value.primaryParticipantId = replacement; value.primaryRevision++; }
}

export function assertConversationQuiescent(value: Conversation): void {
  for (const participant of value.participants) assertParticipantIdle(value, participant.id);
  if (value.transport?.messages.some(message => message.intentClaim || message.classificationAttempts?.some(attempt => attempt.state === "running"))) conflict("MEMBERS_RUNNING");
  if (value.transport?.messages.some(message => message.classificationAttempts?.some(attempt => attempt.state === "unknown"))) conflict("WAITING_RECONCILE");
  if (value.work?.some(work => work.tasks.some(task => task.state === "running"))) conflict("WAITING_RECONCILE");
}

function hasUnknownExecution(value: Conversation): boolean {
  return !!value.turns?.some(turn => !manuallyClosedTurn(value, turn) && (turn.state === "unknown" || turn.failureCode === "RESULT_UNCONFIRMED"
    || value.transport?.messages.find(message => message.id === turn.messageId)?.attempts?.some(attempt => attempt.id === turn.id && (attempt.state === "unknown" || attempt.code === "RESULT_UNCONFIRMED"))))
    || !!value.transport?.messages.some(message => !manuallyClosedMessage(value, message) && (message.status === "unknown" || message.attempts?.some(attempt => attempt.state === "unknown" || attempt.code === "RESULT_UNCONFIRMED") || message.classificationAttempts?.some(attempt => attempt.state === "unknown")));
}
/** Once a stale unknown result has been settled or manually closed, an active conversation's queue must not stay frozen. */
export function unfreezeResolvedUnknownQueue(value: Conversation): void {
  if (value.state !== "active" || value.pendingControl || !value.transport?.queue.frozen || value.transport.queue.reason !== "user") return;
  if (hasUnknownExecution(value)
    || value.transport?.messages.some(message => !manuallyClosedMessage(value, message) && message.deliveries?.some(delivery => delivery.state === "unknown"))) return;
  value.transport.queue = { frozen: false, reason: "none", ownerInstanceId: value.transport.queue.ownerInstanceId };
}
function hasActiveExecution(value: Conversation): boolean {
  return !!value.turns?.some(turn => ["starting", "running"].includes(turn.state) && !manuallyClosedTurn(value, turn))
    || !!value.transport?.messages.some(message => !manuallyClosedMessage(value, message) && (message.status === "running"
      || !!message.intentClaim || message.status !== "cancelled" && message.intentStatus === "classifying"
      || message.classificationAttempts?.some(attempt => attempt.state === "running")))
    || !!value.transport?.messages.some(message => !manuallyClosedMessage(value, message) && message.status === "running" && (!message.deliveries || message.deliveries.some(delivery => ["starting", "running"].includes(delivery.state))));
}
/** A conversation that would keep running or start member calls on its own: what quitting the Desktop app stops. */
export function conversationBusy(value: Conversation): boolean {
  if (hasActiveExecution(value)) return true;
  if (value.state !== "active") {
    // A paused conversation can run one explicitly granted follow-up while the user pause
    // remains in force. Restart-frozen queues and stale grants for terminal messages cannot
    // dispatch anything, so they must not keep the Desktop quit prompt alive.
    if (value.state !== "paused" || !value.transport?.queue.frozen || value.transport.queue.reason !== "user") return false;
    return value.transport.messages.some(message => !message.supersededBy && !manuallyClosedMessage(value, message)
      && ["queued", "running"].includes(message.status) && canDispatchMessage(value, message))
      // An admitted execution can still generate its next queued step without an existing message.
      || !!value.executions?.some(execution => execution.state === "active" && !execution.manualClose && !execution.pendingControl
        && hasActiveDispatchGrantForRoot(value, execution.rootMessageId));
  }
  if (value.pendingControl || value.transport?.queue.frozen) return false;
  return !!value.executions?.some(execution => execution.state === "active" && !execution.manualClose)
    || !!value.transport?.messages.some(message => !message.supersededBy && !manuallyClosedMessage(value, message)
      && (message.status === "queued" || message.status === "running" || message.intentStatus === "classifying"))
    || !!value.work?.some(work => work.goal.state === "active");
}
function cancelQueuedMessages(value: Conversation): void {
  for (const message of value.transport?.messages ?? []) if (message.status === "queued") {
    message.status = "cancelled"; message.disposition = "cancelled";
    for (const attempt of message.attempts ?? []) if (attempt.state === "queued") { attempt.state = "cancelled"; attempt.endedAt = new Date().toISOString(); }
  }
}
export function settleConversationControl(value: Conversation): boolean {
  const pending = value.pendingControl;
  if (!pending) return false;
  if (hasUnknownExecution(value)) { pending.state = "waiting_reconcile"; return false; }
  if (hasActiveExecution(value)) return false;
  try { assertConversationQuiescent(value); } catch { pending.state = "waiting_reconcile"; return false; }
  const deleted = pending.kind === "delete", preserveRestart = !deleted && value.transport?.queue.reason === "service_restart";
  value.state = deleted ? "deleted" : "paused";
  value.transport!.queue.frozen = true; value.transport!.queue.reason = deleted ? "deleted" : preserveRestart ? "service_restart" : "user";
  if (deleted) cancelQueuedMessages(value);
  suspendMessageExecutions(value, deleted ? "cancel" : "pause");
  for (const work of value.work ?? []) if (!terminal(work.goal.state)) {
    work.goal.state = deleted ? "cancelled" : "paused";
    work.goal.revision++;
    if (deleted) delete work.conversationSuspendedState;
    if (deleted) for (const task of work.tasks) if (!["done", "failed", "cancelled"].includes(task.state)) task.state = "cancelled";
  }
  initializePauseResumeScope(value, pending.requestId, deleted);
  delete value.pendingControl; return true;
}
export function requestConversationControl(value: Conversation, kind: "pause" | "delete", requestId: string): "stopping" | "paused" | "deleted" {
  if (hasUnknownExecution(value)) conflict("WAITING_RECONCILE");
  if (value.pendingControl?.kind === "delete" && kind === "pause") conflict("CONVERSATION_DELETING");
  if (!hasActiveExecution(value)) assertConversationQuiescent(value);
  for (const work of value.work ?? []) {
    const state = work.goal.state;
    if (state === "active" || state === "queued" || state === "waiting_user" || state === "ready_for_user") work.conversationSuspendedState ??= state;
  }
  // Pausing or deleting the conversation cancels all pending dispatch grants, including
  // the Desktop quit path that enters through pause-busy.
  revokeDispatchGrants(value);
  const preserveRestart = kind === "pause" && value.transport!.queue.reason === "service_restart";
  value.transport!.queue.frozen = true; value.transport!.queue.reason = preserveRestart ? "service_restart" : "user";
  value.pendingControl = { kind, requestId, requestedAt: new Date().toISOString(), state: "stopping" };
  suspendMessageExecutions(value, kind === "delete" ? "cancel" : "pause");
  if (kind === "delete") cancelQueuedMessages(value);
  return settleConversationControl(value) ? kind === "delete" ? "deleted" : "paused" : "stopping";
}

export function memberRemovalImpact(value: Conversation, participantId: string) {
  const selectedRoots = (value.transport?.messages ?? []).filter(message => message.routing?.mode === "coordinated" && message.addressedParticipantIds.includes(participantId));
  const coordinationMessageIds = selectedRoots.filter(message => !value.executions?.some(e => e.rootMessageId === message.id) && ["queued", "running", "unknown", "needs_user_choice"].includes(message.status)).map(message => message.id);
  const pendingMessageIds = (value.transport?.messages ?? []).filter(message => ["queued", "running", "needs_user_choice"].includes(message.status) && (message.effectiveParticipantIds ?? message.addressedParticipantIds).includes(participantId)
    && !message.deliveries?.some(delivery => delivery.participantId === participantId && ["succeeded", "failed", "cancelled", "unknown"].includes(delivery.state))).map(message => message.id);
  const workItemIds = (value.work ?? []).filter(work => !terminal(work.goal.state) && (work.authority.ownerParticipantId === participantId || work.authority.coordinatorParticipantId === participantId
    || work.tasks.some(t => !["done", "failed", "cancelled"].includes(t.state) && (t.ownerId === participantId || t.reviewerId === participantId)))).map(work => work.goal.id);
  let activeOrUnknown = false; try { assertParticipantIdle(value, participantId); } catch { activeOrUnknown = true; }
  const executionIds = (value.executions ?? []).filter(execution => !terminal(execution.state) && (execution.ownerParticipantId === participantId
    || selectedRoots.some(message => message.id === execution.rootMessageId)
    || execution.delegations.some(edge => !["done", "failed", "cancelled"].includes(edge.state) && (edge.ownerParticipantId === participantId || edge.reviewerParticipantId === participantId)))).map(execution => execution.id);
  return { revision: value.revision, participantId, pendingMessageIds, workItemIds, executionIds, coordinationMessageIds, activeOrUnknown };
}
