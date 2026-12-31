import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { CommandEnvelopeSchema, CreateConversationInputSchema, assertConversationCreation, ConversationAttachmentSchema,
  type Conversation, type ConversationEvent, type ConversationTransport, type ConversationProfile, HistoryGrantSchema, DEFAULT_REQUEST_DURATION_MS } from "@agentmesh/core";
import type { RuntimeServiceContext } from "../service/types.js";
import { ConversationStorage, type ConversationStorageOptions } from "./storage.js";
import { prepareBindingRetry } from "./binding-retry.js";
import { defaultConversationPermission, generalSettingsPathForRoot, readGeneralSettings, updateGeneralSettings } from "../general-settings.js";
import { conversationMessageEvidence } from "./evidence.js";
import { ConversationControlError as ApiError, applyMemberControl, assertConversationQuiescent, profileHash, memberRemovalImpact, replaceParticipantEpoch, requestConversationControl, conversationBusy, applyPreviousConfiguration, settleConversationControl, unfreezeResolvedUnknownQueue } from "./lifecycle.js";
import { cancelSessionDecisionDelivery, pendingSessionDecisionForAttempt, pendingSessionDecisions, resolvePendingSessionDecisions, resolveSessionDecision, sessionDecisionViews, unresolvedSessionDecisions } from "./session-decisions.js";
import { deliveryStatus } from "./member-queue.js";
import { visibleConversationMessages } from "./context.js";
import { attachmentAccess } from "./attachments.js";
import { queueCoordinatedRetry } from "./coordinated-retry.js";
import { freezeMessageRouting } from "./routing.js";
import { assertDelegationWaitGraph } from "./wait-graph.js";
import { executionStateSnapshot, executionStateChanges } from "./context-state.js";
import { manuallyClosedMessage, manuallyClosedTurn, primaryChangeStatus } from "./primary-idle.js";
import { closeConversationRequest, requestCloseStatus } from "./request-close.js";
import { expandHistoryGrant, validateHistorySelection } from "./grants.js";
import { approvalWaiting, deliverApproval, deliverQuestion, questionWaiting, type ApprovalDecision, type QuestionDecision } from "./approvals.js";
import { commitConversationIntent } from "./intent-routing.js";
import { applyWorkControl, queueWorkContinuation, acceptWorkResult } from "./work-controls.js";
import { controlMessageExecution, coordinatedExecutionRoot, durationForTurn, executionReservesClosing, queuedExecutionRetryCount, queuedWorkRetryCount, resumeMessageExecutions, retryMessageExecution } from "./message-executions.js";
import { executionBucketHasCapacity, executionCallBucket } from "./execution-budget.js";
import { pendingWorkCalls, workBudgetLimit } from "./work-state.js";
import { hasCancelledDecisionTask, pendingReviewCalls, reactivateWorkTasks } from "./work-status.js";
import { abandonSessionDecision, abandonWorkSessionDecisions, settleOrphanedExecutionDecisions } from "./session-decision-cleanup.js";
import { ConversationAttachmentStore } from "./attachment-store.js";
import {handleWorkspaceFiles,validateWorkspaceReference,workspaceFileService}from"../workspaces/file-api.js";
import {handleExecutionApi}from"../workspaces/execution-api.js";
import {handleWorkspaceGit}from"../workspaces/git-api.js";
import { purgeConversationData } from "./purge.js";
import { changeQueuedMessage } from "./message-queue.js";
import { assertRevisionTarget, lastUserMessage, messageRevisionStatus, reviseMessage } from "./message-revisions.js";
import { conversationProfileFailure } from "./profile-validation.js";
import { assertDirectoryIdentity } from '../workspaces/identity.js';
import { pinPermissionRoot, requireFullAccessConfirmation, resetPermissionModesForRoot, setPermissionMode } from "./permission-settings.js";
import { activityActor, activityNotice, activitySnapshot, conversationTimeline, recentConversationActivity } from "./activity.js";
import { canUsePausedDispatchGrant, grantMessageDispatch, hasUnresolvedDispatchUnknown, revokeDispatchGrants, revokeMessageDispatch } from "./dispatch-grants.js";
import { resolveResumePlan, settleResumeScopeAfterResume } from "./resume-scope.js";
import { completedUnstartedFailures } from "./retry-chain.js";

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); response.end(JSON.stringify(value));
}
async function body(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    size += Buffer.byteLength(chunk);
    if (size > 256 * 1024) throw new ApiError(413, "REQUEST_TOO_LARGE");
    chunks.push(Buffer.from(chunk));
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new ApiError(400, "INVALID_JSON"); }
}
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const withDefaultContextLevel = (profile: ConversationProfile): ConversationProfile => ({
  toolId: profile.toolId,
  model: profile.model,
  reasoningEffort: profile.reasoningEffort,
  contextLevel: profile.contextLevel ?? "full",
  ...(profile.command === undefined ? {} : { command: profile.command }),
  ...(profile.args === undefined ? {} : { args: [...profile.args] }),
  ...(profile.env === undefined ? {} : { env: [...profile.env] }),
});
const id = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(value);
function append(transport: ConversationTransport, kind: string, requestId: string | null, payload: Record<string, unknown>, notice?: ConversationEvent["notice"]): ConversationEvent {
  const event = { sequence: transport.events.length + 1, kind, requestId, payload,
    createdAt: new Date().toISOString(), messageSequence: transport.messages.length, ...(notice ? { notice } : {}) };
  transport.events.push(event); return event;
}

/** The HTTP transport owns no provider execution. P3/P4 consume the durable queue. */
export function createConversationApi(options: ConversationStorageOptions & { maxConversationBytes?: number; classifyMessages?: boolean; validateProfile?: (profile: ConversationProfile) => Promise<ConversationProfile>;
} = {}) {
  const store = new ConversationStorage(options);
  const generalSettingsFile = generalSettingsPathForRoot(store.root);
  const generalSettings = () => readGeneralSettings(generalSettingsFile);
  const validateParticipantProfile = async (profile: ConversationProfile | undefined, participantIndex?: number): Promise<ConversationProfile | undefined> => {
    if (!profile) return undefined;
    if (!options.validateProfile) throw new ApiError(503, "PROFILE_UNAVAILABLE");
    try {
      return withDefaultContextLevel(await options.validateProfile(profile));
    } catch (error) {
      const failure = conversationProfileFailure(error);
      throw new ApiError(failure.status, failure.code, participantIndex === undefined ? undefined : { participantIndex });
    }
  };
  /** A confirmation a member is waiting on, as the desktop shell and sidebar show it. */
  type PendingApproval = { id: string; member: string; kind: string; title: string };
  const inbox = new Map<string, { workspaceId: string; conversationId: string; title: string; state: Conversation['state']; lastChatAt: string | null; sequence: number; incoming: number[]; approvals: PendingApproval[]; running: number }>();
  /** One notification per request: a coordinated round's progress notes and member replies are
   * parts of its result. Nothing notifies while it is still running: its resultMessageId moves with
   * every coordinator turn, and a notified sequence must never be withdrawn. It notifies once it
   * completes, or once it stops and needs the user. */
  const notifiesReply = (value: Conversation, message: NonNullable<Conversation["transport"]>["messages"][number]) => {
    const execution = message.executionId ? value.executions?.find(e => e.id === message.executionId) : undefined;
    if (!execution) return true;
    if (!["completed", "waiting", "failed", "cancelled", "paused"].includes(execution.state)) return false;
    const last = (value.transport?.messages ?? []).filter(m => m.senderParticipantId && !m.internal && m.executionId === execution.id).at(-1);
    return ((execution.state === "completed" && execution.resultMessageId) || last?.id) === message.id;
  };
  const indexConversation = (value: Conversation) => {
    const key = JSON.stringify([value.workspaceId, value.id]);
    if (value.state === "deleted") { inbox.delete(key); return; }
    const messages = value.transport?.messages ?? [], events = value.transport?.events ?? [];
    const external = new Set(events.map(e => e.payload.incomingMessageSequence).filter((n): n is number => typeof n === "number"));
    const incoming = messages.filter(m => !m.internal && (m.senderParticipantId ? notifiesReply(value, m) : external.has(m.sequence))).map(m => m.sequence);
    let lastChatAt = events.find(event => event.kind === 'conversation.created')?.createdAt ?? null;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (!message.internal && message.createdAt) { lastChatAt = message.createdAt; break; }
    }
    const member = (id: string) => value.participants.find(p => p.id === id)?.name ?? "成员";
    const approvals = [...(value.approvals ?? []).filter(a => a.state === "pending").map(a => ({ id: a.id, member: member(a.participantId), kind: a.kind, title: a.title.slice(0, 200) })),
      ...(value.questions ?? []).filter(q => q.state === "pending").map(q => ({ id: q.id, member: member(q.participantId), kind: "question", title: q.questions[0].question.slice(0, 200) }))].slice(-20);
    const running = (value.turns ?? []).filter(turn => turn.state === "starting" || turn.state === "running").length;
    inbox.set(key, { workspaceId: value.workspaceId, conversationId: value.id, title: value.title, state: value.state, lastChatAt, sequence: incoming.at(-1) ?? 0, incoming, approvals, running });
  };
  const save = async (value: Conversation, revision?: number) => {
    await store.save(value, revision);
    indexConversation(value);
  };
  const uploads = new ConversationAttachmentStore(store.root);
  const maxBytes = options.maxConversationBytes ?? 32 * 1024 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 32 * 1024 * 1024) throw new Error("Invalid conversation size limit.");
  const recoveryBytes = 1024 * 1024;
  const assertBound = (conversation: Conversation, reserveControlSpace = false, extraBytes = 0) => {
    const limit = maxBytes + extraBytes - (reserveControlSpace ? Math.min(64 * 1024, Math.floor(maxBytes / 4)) : 0);
    if (Buffer.byteLength(JSON.stringify(conversation)) > limit) throw new ApiError(413, "CONVERSATION_LIMIT_REACHED");
  };
  const redactProfile = (profile: ConversationProfile) => {
    const { env: _env, ...redacted } = profile;
    return redacted;
  };
  const redactParticipant = (participant: Conversation["participants"][number]): Conversation["participants"][number] => ({
    ...participant,
    ...(participant.profile ? { profile: redactProfile(participant.profile) } : {}),
    ...(participant.pendingConfig ? { pendingConfig: { ...participant.pendingConfig, profile: redactProfile(participant.pendingConfig.profile) } } : {}),
  });
  const scopedConversation = (conversation: Conversation, participantId: string): Conversation => ({
    ...conversation,
    historyGrants: conversation.historyGrants.filter(grant => grant.recipientParticipantId === participantId),
    providerSessionBindings: conversation.providerSessionBindings.filter(binding => binding.participantId === participantId),
    attachments: conversation.attachments?.filter(attachment => attachmentAccess(conversation, attachment.id, participantId)),
    work: undefined, turns: undefined, executions: undefined,
    transport: conversation.transport ? { ...conversation.transport, messages: visibleConversationMessages(conversation, participantId) } : undefined,
  });
  const executionRecoveryStatus = (conversation: Conversation) => {
    const allMessages = conversation.transport?.messages ?? [], turns = conversation.turns ?? [], executions = conversation.executions ?? [];
    const unconfirmedExecutionIds = new Set<string>(), unconfirmedRootMessageIds = new Set<string>(), unconfirmedWorkItemIds = new Set<string>();
    const unconfirmedAttempt = (attempt: { state?: string | null; code?: string | null } | undefined) => attempt?.state === "unknown" || attempt?.code === "RESULT_UNCONFIRMED";
    const addExecution = (id?: string) => { if (id && !executions.find(execution => execution.id === id)?.manualClose) unconfirmedExecutionIds.add(id); };
    const addWorkItem = (id?: string) => { if (id && !conversation.work?.find(work => work.goal.id === id)?.manualClose) unconfirmedWorkItemIds.add(id); };
    for (const message of allMessages) {
      if (!(message.status === "unknown" || message.attempts?.some(unconfirmedAttempt) || message.deliveries?.some(delivery => delivery.state === "unknown")
        || message.classificationAttempts?.some(attempt => attempt.state === "unknown"))) continue;
      if (message.executionId) addExecution(message.executionId);
      if (message.workItemId) addWorkItem(message.workItemId);
      if (!message.senderParticipantId && !message.internal && !manuallyClosedMessage(conversation, message)) unconfirmedRootMessageIds.add(message.id);
      const mapped = new Set<string>();
      for (const delivery of message.deliveries ?? []) if (delivery.state === "unknown") {
        const turn = turns.find(item => item.id === delivery.turnId);
        if (turn?.executionId) mapped.add(turn.executionId);
        if (turn?.workItemId) addWorkItem(turn.workItemId);
      }
      for (const attempt of message.attempts ?? []) if (unconfirmedAttempt(attempt)) {
        const turn = turns.find(item => item.id === attempt.id);
        if (turn?.executionId) mapped.add(turn.executionId);
        if (turn?.workItemId) addWorkItem(turn.workItemId);
      }
      for (const execution of executions) {
        if (execution.closingMessageId === message.id || execution.dispositionMessageId === message.id) mapped.add(execution.id);
      }
      if (message.status === "unknown") for (const turn of turns) if (turn.messageId === message.id && !manuallyClosedTurn(conversation, turn)
        && (turn.state === "unknown" || turn.failureCode === "RESULT_UNCONFIRMED" || unconfirmedAttempt(message.attempts?.find(attempt => attempt.id === turn.id)))) {
        if (turn.executionId) mapped.add(turn.executionId);
        if (turn.workItemId) addWorkItem(turn.workItemId);
      }
      for (const id of mapped) addExecution(id);
      // Legacy shared roots without turn links still tie to their executions.
      if (!mapped.size && !message.executionId && !turns.some(turn => turn.messageId === message.id && turn.executionId)) {
        for (const execution of executions) if (execution.rootMessageId === message.id) addExecution(execution.id);
      }
    }
    for (const turn of turns) {
      const message = allMessages.find(item => item.id === turn.messageId);
      const attempt = message?.attempts?.find(item => item.id === turn.id);
      if (turn.state !== "unknown" && turn.failureCode !== "RESULT_UNCONFIRMED" && !unconfirmedAttempt(attempt)) continue;
      if (manuallyClosedTurn(conversation, turn)) continue;
      if (turn.executionId) addExecution(turn.executionId);
      if (turn.workItemId) addWorkItem(turn.workItemId);
      if (message && !manuallyClosedMessage(conversation, message) && !message.senderParticipantId && !message.internal) unconfirmedRootMessageIds.add(message.id);
    }
    const partialFailures: Record<string, Array<{ participantId: string; messageId: string }>> = {};
    for (const execution of executions) {
      const failures = completedUnstartedFailures(conversation, execution);
      if (failures.length) partialFailures[execution.id] = failures.map(({ participantId, messageIds }) => ({ participantId, messageId: messageIds[0]! }));
    }
    return { unconfirmedExecutionIds: [...unconfirmedExecutionIds], unconfirmedRootMessageIds: [...unconfirmedRootMessageIds], unconfirmedWorkItemIds: [...unconfirmedWorkItemIds], partialFailures,
      unknownBlocked: hasUnresolvedDispatchUnknown(conversation) };
  };
  const view = (conversation: Conversation, messages = 20, participantScoped = false, scopedParticipantId?: string) => {
    const revisionStatus = participantScoped ? { supersededMessageIds: [], waitingMessageIds: [], editable: null, continueMessageId: null, resumeTargets: [], resumeQueue: { count: 0, messageIds: [] } } : messageRevisionStatus(conversation);
    const executionRecovery = participantScoped ? { unconfirmedExecutionIds: [], unconfirmedRootMessageIds: [], unconfirmedWorkItemIds: [], partialFailures: {}, unknownBlocked: false } : executionRecoveryStatus(conversation);
    const decisions = sessionDecisionViews(conversation)
      .filter(decision => !participantScoped || decision.participantId === scopedParticipantId)
      .map(decision => decision.previousConfig
        ? { ...decision, previousConfig: { ...decision.previousConfig, profile: redactProfile(decision.previousConfig.profile) } }
        : decision);
    const allMessages = conversation.transport?.messages ?? [];
    let selectedMessages = allMessages.slice(-messages);
    if (!participantScoped && revisionStatus.editable && !selectedMessages.some(message => message.id === revisionStatus.editable!.messageId)) {
      const target = allMessages.find(message => message.id === revisionStatus.editable!.messageId);
      if (target) selectedMessages = [target, ...allMessages.slice(-Math.max(0, messages - 1)).filter(message => message.id !== target.id)];
    }
    return { ...conversation, ...(participantScoped ? { participants: conversation.participants.map(redactParticipant) } : {}), primaryCoordination: conversation.primaryCoordination ?? false, coordinatorAutoParticipation: conversation.coordinatorAutoParticipation ?? false, rebindOnRouteChange: generalSettings().rebindOnRouteChange,
      lastUserMessageId: participantScoped ? null : lastUserMessage(conversation)?.id ?? null, messageRevisionStatus: revisionStatus, capabilities: { routingVersions: [1, 2], messageRevisions: true },
      sessionDecisions: decisions, primaryChange: primaryChangeStatus(conversation), executionRecovery,
      requestClosures: [...(conversation.executions ?? []).filter(e => !e.manualClose && (!["completed", "cancelled"].includes(e.state) || executionRecovery.unconfirmedExecutionIds.includes(e.id))).map(e => ({ executionId: e.id, expectedRequestRevision: e.revision, messageId: e.rootMessageId, ...requestCloseStatus(conversation, { executionId: e.id }, store.root) })),
        ...(conversation.work ?? []).filter(w => !w.manualClose && !["completed", "cancelled"].includes(w.goal.state)).map(w => ({ workItemId: w.goal.id, expectedRequestRevision: w.goal.revision, messageId: w.authority.originMessageId, ...requestCloseStatus(conversation, { workItemId: w.goal.id }, store.root) }))].map(({ turnProofs: _proofs, ...safe }) => safe),
      ...(conversation.transport ? { transport: { queue: conversation.transport.queue, messages: selectedMessages, events: [], messageCount: allMessages.length, eventCount: conversation.transport.events.length } } : {}) };
  };
  let tail: Promise<unknown> = Promise.resolve();
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = tail.then(operation); tail = next.catch(() => {}); return next;
  };
  const streams = new Set<ServerResponse>();
  let stopping = false;
  const initialize = () => store.initialize();
  const read = (workspaceId: string, conversationId: string): Conversation => {
    try { return store.read(workspaceId, conversationId); }
    catch (error) { if ((error as Error).message === "conversation not found") throw new ApiError(404, "NOT_FOUND"); throw error; }
  };
  const recover = async (value: Conversation, instanceId: string): Promise<Conversation> => {
    const transport = value.transport;
    if (!transport || transport.queue.ownerInstanceId === instanceId) return value;
    const revision = value.revision;
    const before = activitySnapshot(value);
    const wasFrozen = transport.queue.frozen;
    const preserveUserPause = value.state === "paused" && transport.queue.reason === "user";
    transport.queue = { frozen: true, reason: preserveUserPause ? "user" : "service_restart", ownerInstanceId: instanceId };
    // A restart always invalidates dispatch grants from the old runtime instance, even when the
    // user pause state itself is preserved for the resume targets.
    revokeDispatchGrants(value);
    // No call survives a restart, so nothing is waiting for these answers any more.
    for (const item of [...(value.approvals ?? []), ...(value.questions ?? [])]) if (item.state === "pending") { item.state = "cancelled"; item.decidedAt = new Date().toISOString(); }
    for (const message of transport.messages) {
      if (message.status === "running") message.status = "unknown";
      for (const attempt of message.attempts ?? []) if (["starting", "running"].includes(attempt.state)) { attempt.state = "unknown"; attempt.code = "SERVICE_RESTART"; }
      for (const delivery of message.deliveries ?? []) if (["starting", "running"].includes(delivery.state)) delivery.state = "unknown";
      if (message.intentStatus === "classifying") {
        message.intentStatus = "failed"; if (message.status !== "cancelled") message.status = "failed"; delete message.intentClaim;
      }
      for (const attempt of message.classificationAttempts ?? []) if (attempt.state === "running") { attempt.state = "failed"; attempt.code = "INTENT_CLASSIFIER_INTERRUPTED"; attempt.endedAt = new Date().toISOString(); }
    }
    for (const turn of value.turns ?? []) if (["starting", "running"].includes(turn.state)) turn.state = "unknown";
    if (value.pendingControl) value.pendingControl.state = "waiting_reconcile";
    if (!wasFrozen) append(transport, "queue.frozen", null, { reason: "service_restart" }, activityNotice(value, before, "queue.frozen", "runtime"));
    // Recovery metadata has an independent bounded allowance. Already frozen
    // queues do not accumulate another event on every restart.
    value.revision++; assertBound(value, false, recoveryBytes); await save(value, revision); return value;
  };
  const events = (conversation: Conversation, cursor: number, limit: number) => {
    const all = conversation.transport?.events ?? [];
    if (cursor > all.length) throw new ApiError(409, "INVALID_CURSOR");
    const page = all.slice(cursor, cursor + limit);
    return { events: page, nextCursor: page.at(-1)?.sequence ?? cursor, hasMore: cursor + page.length < all.length };
  };
  const update = <T>(workspaceId: string, conversationId: string, operation: (value: Conversation) => T, kind: string | ((value: Conversation) => string), payload: Record<string, unknown> = {}): Promise<T> => serialize(async () => {
    const value = read(workspaceId, conversationId), revision = value.revision, before = activitySnapshot(value), states = executionStateSnapshot(value);
    const previousRoot = value.executionRoot;
    const result = operation(value);
    if (previousRoot !== value.executionRoot) resetPermissionModesForRoot(value, previousRoot);
    const cause = typeof payload.messageId === "string" ? payload.messageId : typeof payload.turnId === "string" ? value.turns?.find(t => t.id === payload.turnId)?.messageId : undefined;
    const resolvedKind = typeof kind === "function" ? kind(value) : kind;
    if (value.transport) append(value.transport, resolvedKind, null, { ...payload, conversationState: value.state, controlState: value.pendingControl?.state ?? null, executionStates: executionStateChanges(value, states, cause) }, activityNotice(value, before, resolvedKind, "runtime"));
    value.revision++; assertBound(value, false, recoveryBytes); await save(value, revision);
    return result;
  });
  return {
    store,
    generalSettings,
    inboxHeads: () => Array.from(inbox.values(), ({ workspaceId, conversationId, sequence, title, approvals }) => ({ workspaceId, conversationId, sequence, title, approvals })),
    /** Tests only: the notification sequences an indexed conversation would report. */
    __incomingForTest: (value: Conversation) => { indexConversation(value); return inbox.get(JSON.stringify([value.workspaceId, value.id]))?.incoming ?? []; },
    inboxRange: (workspaceId: string, conversationId: string, after: number, through: number) =>
      inbox.get(JSON.stringify([workspaceId, conversationId]))?.incoming.filter(n => n > after && n <= through),
    snapshot: () => serialize(async () => store.list()),
    update<T>(workspaceId: string, conversationId: string, operation: (value: Conversation) => T, kind: string | ((value: Conversation) => string), payload: Record<string, unknown> = {}): Promise<T> {
      return update(workspaceId, conversationId, operation, kind, payload);
    },
    completeAttachmentUpload(workspaceId: string, conversationId: string, uploadId: string, permissions: Array<{ participantId: string; access: "read" | "edit" }>, expectedRevision?: number):
      Promise<{ attachment: NonNullable<Conversation["attachments"]>[number]; revision: number }> {
      return serialize(async () => {
        const value = read(workspaceId, conversationId), revision = value.revision, before = activitySnapshot(value);
        if (value.state === "deleted" || value.pendingControl?.kind === "delete") throw new ApiError(409, "CONVERSATION_DELETED");
        if (permissions.some(permission => !value.participants.some(member => member.id === permission.participantId && member.enabled))) throw new ApiError(409, "ATTACHMENT_PERMISSION_SCOPE");
        const prior = value.attachments?.find(attachment => attachment.id === uploadId);
        if (prior && (prior.permissions.map(({ participantId, access }) => ({ participantId, access })).some((permission, index) => permissions[index]?.participantId !== permission.participantId || permissions[index]?.access !== permission.access) || permissions.length !== prior.permissions.length)) throw new ApiError(409, "ATTACHMENT_COMMIT_CONFLICT");
        if (prior) return { attachment: prior, revision: value.revision };
        if (expectedRevision !== undefined && value.revision !== expectedRevision) throw new ApiError(409, "REVISION_CONFLICT");
        const completed = await uploads.complete(workspaceId, conversationId, uploadId);
        const attachment = ConversationAttachmentSchema.parse({ ...completed, conversationId, uploaderParticipantId: "user", source: { kind: "upload", attachmentId: uploadId, contentHash: completed.contentHash }, permissionRevision: 0,
          permissions: permissions.map(permission => ({ ...permission, revision: 0, epoch: value.participants.find(member => member.id === permission.participantId)!.sessionEpoch })), createdAt: new Date().toISOString() });
        (value.attachments ??= []).push(attachment);
        append(value.transport!, "attachment.uploaded", null, { attachmentId: uploadId }, activityNotice(value, before, "attachment.uploaded", "runtime"));
        value.revision++; assertBound(value, false, recoveryBytes); await save(value, revision);
        return { attachment, revision: value.revision };
      });
    },
    purgeConversation(workspaceId: string, conversationId: string): Promise<void> {
      return serialize(() => purgeConversationData(store, workspaceId, conversationId));
    },
    discardUnreferencedUpload(workspaceId: string, conversationId: string, attachmentId: string): Promise<void> {
      return serialize(async () => { if (!read(workspaceId, conversationId).attachments?.some(attachment => attachment.id === attachmentId)) await uploads.remove(workspaceId, conversationId, attachmentId); });
    },
    async start(context: { instanceId: string }) {
      await serialize(async () => { await initialize(); for (const value of store.list()) indexConversation(await recover(value, context.instanceId)); });
    },
    async stop() {
      stopping = true;
      for (const response of streams) response.end(); streams.clear();
      await tail;
    },
    async handle(request: IncomingMessage, response: ServerResponse, context: RuntimeServiceContext): Promise<boolean> {
      if(await handleWorkspaceGit(request,response,store))return true;
      if(await handleExecutionApi(request,response,store,update))return true;
      if(await handleWorkspaceFiles(request,response,store,update))return true;
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (!/^\/api\/v1\/(workspaces|conversations)(\/|$)/.test(url.pathname)) return false;
      // Conversations that would keep calling members after the Desktop app quits. Pausing them is
      // what quitting the app does; CLI calls, runs and flows are separate work and are not listed.
      const busyList = url.pathname === "/api/v1/conversations" && request.method === "GET" && url.searchParams.get("view") === "busy";
      if (busyList || url.pathname === "/api/v1/conversations/pause-busy") {
        try {
          if (stopping) throw new ApiError(503, "SERVICE_DRAINING");
          if (!busyList && request.method !== "POST") throw new ApiError(405, "METHOD_NOT_ALLOWED");
          const values = (await serialize(async () => { await initialize(); return store.list(); })).filter(conversationBusy);
          const rows = values.map(value => ({ workspaceId: value.workspaceId, id: value.id, title: value.title }));
          if (busyList) { json(response, 200, { busy: rows }); return true; }
          const failed: typeof rows = [];
          for (const row of rows) {
            try {
              await update(row.workspaceId, row.id, value => {
                // Already stopping, or it finished since the list was read.
                if (!conversationBusy(value) || value.pendingControl) return;
                requestConversationControl(value, "pause", `desktop-quit-${randomUUID()}`);
              }, "conversation.pause", { source: "desktop.quit" });
            } catch { failed.push(row); }
          }
          json(response, 200, { paused: rows.length - failed.length, failed });
        } catch (error) {
          if (error instanceof ApiError) json(response, error.status, { code: error.code });
          else json(response, 503, { code: "AUTHORITY_UNAVAILABLE" });
        }
        return true;
      }
      try {
        if (stopping) throw new ApiError(503, "SERVICE_DRAINING");
        const result = await serialize(async () => {
          if (request.method === 'GET' && url.pathname === '/api/v1/conversations' && url.searchParams.get('view') === 'sidebar') {
            const workspaceId = url.searchParams.get('workspaceId');
            const rows = Array.from(inbox.values()).filter(row => workspaceId === null || row.workspaceId === workspaceId);
            return { conversations: rows.map(({ workspaceId, conversationId: id, title, state, lastChatAt, approvals, running }) => {
              const questions = approvals.filter(a => a.kind === "question").length, confirmations = approvals.length - questions;
              return { workspaceId, id, title, state, lastChatAt, ...(running ? { running } : {}), ...(confirmations ? { pendingApprovals: confirmations } : {}), ...(questions ? { pendingQuestions: questions } : {}) };
            }) };
          }
          await initialize();
          if (url.pathname === "/api/v1/workspaces") {
            if (request.method === "GET") return { workspaces: store.listClientWorkspaces() };
            if (request.method !== "POST") throw new ApiError(405, "METHOD_NOT_ALLOWED");
            const input = await body(request) as Record<string, unknown>;
            if (!input || typeof input.path !== "string" || !id(input.requestId) || (input.confirmLegacyWorkspaceId !== undefined && !id(input.confirmLegacyWorkspaceId)) || Object.keys(input).some(k => !["path", "requestId", "confirmLegacyWorkspaceId"].includes(k))) throw new ApiError(400, "INVALID_WORKSPACE");
            try { return await store.openWorkspace(input.path, input.confirmLegacyWorkspaceId as string | undefined); }
            catch (error) {
              if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new ApiError(400, "WORKSPACE_UNAVAILABLE");
              if (["WORKSPACE_RECONFIRM_MISMATCH", "WORKSPACE_IDENTITY_CHANGED"].includes((error as Error).message)) throw new ApiError(409, (error as Error).message);
              if (/workspace.*(overlap|directory|identity)/i.test((error as Error).message)) throw new ApiError(409, "WORKSPACE_IDENTITY_INVALID");
              throw error;
            }
          }
          const workspaceRoute = /^\/api\/v1\/workspaces\/([a-zA-Z0-9_.:-]+)$/.exec(url.pathname);
          if (workspaceRoute && request.method === "POST") {
            const input = await body(request) as Record<string, unknown>;
            if (!input || Object.keys(input).some(key => !["enabled", "label"].includes(key)) || input.enabled !== undefined && typeof input.enabled !== "boolean" || input.label !== undefined && typeof input.label !== "string") throw new ApiError(400, "INVALID_WORKSPACE");
            if (!store.listClientWorkspaces().some(w => w.id === workspaceRoute[1])) throw new ApiError(404, "WORKSPACE_NOT_FOUND");
            return store.updateClientWorkspace(workspaceRoute[1], input as { enabled?: boolean; label?: string });
          }
          if (workspaceRoute && request.method === "DELETE") {
            const id = workspaceRoute[1];
            if (!store.listClientWorkspaces().some(w => w.id === id)) throw new ApiError(404, "WORKSPACE_NOT_FOUND");
            const conversations = store.list().filter(c => c.workspaceId === id && c.state !== "deleted");
            if (conversations.length > 0) throw new ApiError(409, "WORKSPACE_HAS_CONVERSATIONS");
            await store.removeClientWorkspace(id);
            return { removed: true };
          }
          if (url.pathname === "/api/v1/conversations") {
            if (request.method === "GET") {
              const values: Conversation[] = [];
              for (const value of store.list()) if (!url.searchParams.has("workspaceId") || value.workspaceId === url.searchParams.get("workspaceId")) values.push(await recover(value, context.instanceId));
              const participantId = url.searchParams.get("participantId");
              if (participantId !== null) {
                if (!participantId) throw new ApiError(400, "INVALID_PARTICIPANT");
                const scoped = values.filter(value => value.participants.some(participant => participant.id === participantId && participant.enabled))
                  .map(value => scopedConversation(value, participantId));
                return { conversations: scoped.map(value => ({ ...view(value, 20, true, participantId), transport: value.transport ? { queue: value.transport.queue, messages: [], events: [] } : undefined })) };
              }
              return { conversations: values.map(value => ({ ...view(value), transport: value.transport ? { queue: value.transport.queue, messages: [], events: [] } : undefined })) };
            }
            if (request.method !== "POST") throw new ApiError(405, "METHOD_NOT_ALLOWED");
            const input = await body(request) as Record<string, unknown>;
            if (!input || input.schemaVersion !== 1 || !id(input.clientId) || !id(input.requestId)
              || Object.keys(input).some(k => !["schemaVersion", "clientId", "requestId", "input"].includes(k))) throw new ApiError(400, "INVALID_ENVELOPE");
            const parsed = CreateConversationInputSchema.parse(input.input); assertConversationCreation(parsed);
            const workspace = store.listClientWorkspaces().find(w => w.id === parsed.workspaceId);
            if (!workspace) throw new ApiError(404, "WORKSPACE_NOT_FOUND");
            const conversationId = `c-${digest([parsed.workspaceId, input.requestId]).slice(0, 40)}`;
            const hash = digest(parsed);
            const existing = store.list().find(c => c.id === conversationId && c.workspaceId === parsed.workspaceId);
            if (existing) {
              const receipt = existing.transport?.receipts[0];
              if (receipt?.digest !== hash) throw new ApiError(409, "REQUEST_ID_CONFLICT");
              return receipt.result;
            }
            const defaultPermission = parsed.permissionMode === undefined ? defaultConversationPermission(generalSettings()) : undefined;
            const permissionMode = parsed.permissionMode ?? defaultPermission!.permissionMode;
            const fullAccessMembers = parsed.participants.filter(p => (p.permissionMode ?? permissionMode) === "full-access");
            if (permissionMode === "full-access" || fullAccessMembers.length) requireFullAccessConfirmation(parsed.confirmedFullAccess,
              fullAccessMembers.map(member => ({ id: member.sourceAgentId, name: member.name })));
            // Profile discovery has a bounded worker pool. Validate in order so
            // one team cannot exhaust it just by containing several tools.
            const participants: Conversation["participants"] = [];
            const participantNames = new Set<string>();
            for (const p of parsed.participants) {
              if (participantNames.has(p.name)) throw new ApiError(400, "DUPLICATE_MEMBER_NAME", { participantIndex: participants.length });
              participantNames.add(p.name);
              const profile = await validateParticipantProfile(p.profile, participants.length);
              participants.push({ profileId: p.profileId, name: p.name, ...(p.sourceAgentId ? { sourceAgentId: p.sourceAgentId } : {}), permissionMode: p.permissionMode, ...(profile ? { profile, toolId: profile.toolId, configRevision: 0 } : {}), id: randomUUID(), enabled: true,
                joinedSequence: 0, leftSequence: null, sessionEpoch: 1, configHash: profile ? digest(profile) : null });
            }
            const transport: ConversationTransport = { queue: { frozen: false, reason: "none", ownerInstanceId: context.instanceId }, messages: [], events: [], receipts: [] };
            const receipt = { conversationId, revision: 0, sequence: 1 };
            transport.receipts.push({ requestId: input.requestId, digest: hash, result: receipt });
            const value: Conversation = { schemaVersion: 1, id: conversationId, workspaceId: parsed.workspaceId, title: parsed.title, ...(parsed.titleAuto ? { titleAuto: true } : {}),
              state: "active", permissionMode, ...(parsed.commandNetwork !== undefined ? { commandNetwork: parsed.commandNetwork } : {}), ...((parsed.confirmChanges ?? defaultPermission?.confirmChanges) ? { confirmChanges: true } : {}), primaryParticipantId: participants[parsed.primaryParticipantIndex].id, primaryRevision: 0, primaryCoordination: parsed.primaryCoordination ?? true, ...(parsed.coordinatorAutoParticipation ? { coordinatorAutoParticipation: true } : {}),
              participants, historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0, transport };
            pinPermissionRoot(value, workspace);
            append(transport, "conversation.created", input.requestId, { conversationId }, activityNotice(value, undefined, "conversation.created", activityActor(input.clientId as string)));
            assertBound(value, true); await save(value);
            return receipt;
          }
          const impactRoute = /^\/api\/v1\/conversations\/([a-zA-Z0-9_.:-]+)\/members\/([a-zA-Z0-9_.:-]+)\/impact$/.exec(url.pathname);
          if (impactRoute && request.method === "GET") {
            const workspace = url.searchParams.get("workspaceId"); if (!id(workspace)) throw new ApiError(400, "WORKSPACE_REQUIRED");
            const conversation = await recover(read(workspace, impactRoute[1]), context.instanceId);
            if (!conversation.participants.some(p => p.id === impactRoute[2])) throw new ApiError(404, "PARTICIPANT_NOT_FOUND");
            return memberRemovalImpact(conversation, impactRoute[2]);
          }
          const evidenceRoute = /^\/api\/v1\/conversations\/([a-zA-Z0-9_.:-]+)\/messages\/([a-zA-Z0-9_.:-]+)\/evidence$/.exec(url.pathname);
          if (evidenceRoute && request.method === "GET") {
            const workspace = url.searchParams.get("workspaceId"); if (!id(workspace)) throw new ApiError(400, "WORKSPACE_REQUIRED");
            const conversation = read(workspace, evidenceRoute[1]), message = conversation.transport?.messages.find(m => m.id === evidenceRoute[2]);
            const participantId = url.searchParams.get("participantId");
            if (participantId !== null && (!participantId || !visibleConversationMessages(conversation, participantId).some(m => m.id === evidenceRoute[2]))) throw new ApiError(403, "HISTORY_SCOPE_DENIED");
            if (!message) throw new ApiError(404, "NOT_FOUND"); return conversationMessageEvidence(conversation, message, store.root);
          }
          const attachmentRoute = /^\/api\/v1\/conversations\/([a-zA-Z0-9_.:-]+)\/attachments\/([a-zA-Z0-9_.:-]+)$/.exec(url.pathname);
          if (attachmentRoute && request.method === "GET") {
            const workspace = url.searchParams.get("workspaceId"); if (!id(workspace)) throw new ApiError(400, "WORKSPACE_REQUIRED");
            const conversation = read(workspace, attachmentRoute[1]), attachment = conversation.attachments?.find(item => item.id === attachmentRoute[2]);
            if (!attachment) throw new ApiError(404, "ATTACHMENT_NOT_FOUND");
            const participantId = url.searchParams.get("participantId");
            if (participantId !== null && (!participantId || !attachmentAccess(conversation, attachment.id, participantId))) throw new ApiError(403, "ATTACHMENT_SCOPE_DENIED");
            return { attachment, availability: "metadata_only" };
          }
          const match = /^\/api\/v1\/conversations\/([a-zA-Z0-9_.:-]+)(?:\/(commands|events|messages|timeline|activity|attachment-access))?$/.exec(url.pathname);
          if (!match) throw new ApiError(404, "NOT_FOUND");
          const workspaceId = url.searchParams.get("workspaceId");
          if (!id(workspaceId)) throw new ApiError(400, "WORKSPACE_REQUIRED");
          const value = await recover(read(workspaceId, match[1]), context.instanceId);
          if (!match[2] && request.method === "GET") {
            const participantId = url.searchParams.get("participantId");
            if (participantId === null) return view(value);
            if (!participantId) throw new ApiError(400, "INVALID_PARTICIPANT");
            if (!value.participants.some(p => p.id === participantId && p.enabled)) throw new ApiError(404, "PARTICIPANT_NOT_FOUND");
            return view(scopedConversation(value, participantId), 20, true, participantId);
          }
          if (match[2] === "attachment-access" && request.method === "GET") {
            if (url.searchParams.has("participantId")) throw new ApiError(400, "ATTACHMENT_ACCESS_CLIENT_ONLY");
            const members = value.participants.filter(member => member.enabled);
            return { memberCount: members.length, files: (value.attachments ?? []).map(file => ({
              id: file.id, readers: members.flatMap(member => {
                const access = attachmentAccess(value, file.id, member.id);
                return access ? [{ id: member.id, name: member.name, access }] : [];
              }),
            })) };
          }
          if (match[2] === "activity" && request.method === "GET") {
            if (url.searchParams.has("participantId")) throw new ApiError(400, "ACTIVITY_CLIENT_ONLY");
            return recentConversationActivity(value);
          }
          if (match[2] === "timeline" && request.method === "GET") {
            const before = Number(url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER), limit = Number(url.searchParams.get("limit") ?? 20);
            if (!Number.isSafeInteger(before) || before < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new ApiError(400, "INVALID_CURSOR");
            // This is the local client audit view. Member context remains on the scoped /messages API.
            if (url.searchParams.has("participantId")) throw new ApiError(400, "TIMELINE_CLIENT_ONLY");
            const pinned = before === Number.MAX_SAFE_INTEGER ? messageRevisionStatus(value).editable?.messageId : undefined;
            return conversationTimeline(value, before, limit, pinned);
          }
          if (match[2] === "messages" && request.method === "GET") {
            const before = Number(url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER), limit = Number(url.searchParams.get("limit") ?? 20);
            if (!Number.isSafeInteger(before) || before < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new ApiError(400, "INVALID_CURSOR");
            const participantId = url.searchParams.get("participantId");
            if (participantId !== null && !value.participants.some(p => p.id === participantId && p.enabled)) throw new ApiError(404, "PARTICIPANT_NOT_FOUND");
            const available = (participantId !== null ? visibleConversationMessages(value, participantId) : value.transport?.messages ?? []).filter(message => message.sequence < before), messages = available.slice(-limit);
            return { messages, hasMore: available.length > messages.length, nextBefore: messages[0]?.sequence ?? before };
          }
          if (match[2] === "events" && request.method === "GET") {
            if (url.searchParams.has("participantId")) throw new ApiError(400, "EVENTS_CLIENT_ONLY");
            const raw = request.headers["last-event-id"] ?? url.searchParams.get("after") ?? "0";
            const cursor = Number(raw), limit = Number(url.searchParams.get("limit") ?? 100);
            if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new ApiError(400, "INVALID_CURSOR");
            const page = events(value, cursor, limit);
            if (request.headers.accept !== "text/event-stream") return page;
            response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
            streams.add(response); let after = cursor, polling = false;
            const emit = (items: ConversationEvent[]) => { for (const event of items) { response.write(`id: ${event.sequence}\nevent: conversation\ndata: ${JSON.stringify(event)}\n\n`); after = event.sequence; } };
            emit(page.events);
            const timer = setInterval(() => {
              if (polling || response.destroyed || response.writableEnded) return;
              // Bound each poll and disconnect slow consumers; cursor replay recovers.
              if (response.writableLength > 256 * 1024) { response.end(); return; }
              polling = true;
              void serialize(async () => events(read(workspaceId, match[1]), after, limit)).then(page => {
                emit(page.events); if (!page.events.length) response.write(": heartbeat\n\n");
              }).catch(() => response.end()).finally(() => { polling = false; });
            }, 250);
            response.once("close", () => { clearInterval(timer); streams.delete(response); });
            return undefined;
          }
          if (match[2] !== "commands" || request.method !== "POST") throw new ApiError(405, "METHOD_NOT_ALLOWED");
          const envelope = CommandEnvelopeSchema.parse(await body(request));
          if (envelope.workspaceId !== workspaceId || envelope.conversationId !== value.id) throw new ApiError(403, "SCOPE_MISMATCH");
          const transport = value.transport;
          if (!transport) throw new ApiError(409, "TRANSPORT_NOT_INITIALIZED");
          const hash = digest({ workspaceId, conversationId: value.id, expectedRevision: envelope.expectedRevision, command: envelope.command });
          const previous = transport.receipts.find(r => r.requestId === envelope.requestId);
          if (previous) { if (previous.digest !== hash) throw new ApiError(409, "REQUEST_ID_CONFLICT"); return previous.result; }
          if (envelope.expectedRevision !== undefined && value.revision !== envelope.expectedRevision) throw new ApiError(409, "REVISION_CONFLICT");
          // An answer targets one pending confirmation by id; members keep changing the revision while it waits.
          if (!["send", "intent.submit", "approval.answer", "question.answer"].includes(envelope.command.kind) && envelope.expectedRevision === undefined) throw new ApiError(400, "REVISION_REQUIRED");
          if (value.state === "deleted" && envelope.command.kind !== "delete") throw new ApiError(409, "CONVERSATION_DELETED");
          if (value.executionPending && envelope.command.kind !== "message.revise") throw new ApiError(409,"EXECUTION_CHANGE_PENDING");
          const revision = value.revision, command = envelope.command;
          let answered: { id: string; decision: ApprovalDecision } | undefined, asked: { id: string; answer: QuestionDecision } | undefined;
          if (command.kind === "message.revise") assertRevisionTarget(value, command);
          const routing = command.kind === "send" || command.kind === "intent.submit" || command.kind === "message.revise" ? freezeMessageRouting(value, { ...command, kind: "send" }) : undefined;
          if ("messageId" in command && command.kind !== "message.revise" && transport.messages.find(m => m.id === command.messageId)?.supersededBy) throw new ApiError(409, "MESSAGE_SUPERSEDED");
          // Explicitly enabled legacy classification retains its mutable legacy
          // addressing contract. Versioned writes always bypass classification.
          if (routing && options.classifyMessages && (command.kind === "send" || command.kind === "intent.submit") && command.routingVersion === undefined) delete (routing as { routing?: unknown }).routing;
          const before = activitySnapshot(value, command);
          const states = executionStateSnapshot(value);
          let messageId: string | undefined;
          let controlState: "stopping" | "paused" | "deleted" | undefined;
          if (command.kind === "primary.set" && command.targetParticipantId === value.primaryParticipantId) {
            if (command.expectedPrimaryRevision !== undefined && command.expectedPrimaryRevision !== value.primaryRevision) throw new ApiError(409, "PRIMARY_REVISION_CONFLICT");
            value.revision++;
            const result = { conversationId: value.id, revision: value.revision, sequence: transport.events.length };
            transport.receipts.push({ requestId: envelope.requestId, digest: hash, result }); assertBound(value, true); await save(value, revision); return result;
          }
          if (command.kind === "send" || command.kind === "intent.submit" || command.kind === "work.create" || command.kind === "message.revise") {
            if ("planOnly" in command && command.planOnly) pinPermissionRoot(value, store.listClientWorkspaces().find(w => w.id === workspaceId));
            if(command.attachmentIds?.length&&!value.executionRoot){const w=store.listClientWorkspaces().find(w=>w.id===workspaceId)!;value.executionRoot={id:`source:${workspaceId}`,workspaceId,path:w.path,...assertDirectoryIdentity(w.path,w),kind:"source"};value.executionRootId=value.executionRoot.id;}
            for (const attachmentId of command.attachmentIds ?? []) {
              try {validateWorkspaceReference(store,value,attachmentId);}catch{throw new ApiError(409,"FILE_REFERENCE_STALE");}
              const attachment = value.attachments?.find(item => item.id === attachmentId);
              if (!attachment || [...new Set([...(routing?.effectiveParticipantIds ?? []), ...(command.participantIds ?? [value.primaryParticipantId])])].some(id => !attachmentAccess(value, attachmentId, id))) throw new ApiError(403, "ATTACHMENT_SCOPE_DENIED");
              if (attachment.source.kind === "upload" && (await uploads.status(value.workspaceId, value.id, attachmentId)).state !== "ready") throw new ApiError(409, "ATTACHMENT_NOT_READY");
            }
          }
          if (command.kind === "permission.set" || command.kind === "member.permission.set") {
            setPermissionMode(value, command, store.listClientWorkspaces().find(w => w.id === workspaceId));
          } else if (command.kind === "coordination.set") {
            value.primaryCoordination = command.enabled;
          } else if (command.kind === "participation.set") {
            value.coordinatorAutoParticipation = command.enabled;
          } else if (command.kind === "rebind.set") {
            updateGeneralSettings({ rebindOnRouteChange: command.enabled }, generalSettingsFile);
            if (command.enabled) value.rebindOnRouteChange = true; else delete value.rebindOnRouteChange;
          } else if (command.kind === "title.set") {
            // A person-chosen title stays put; the coordinator no longer replaces it.
            value.title = command.title; delete value.titleAuto;
          } else if (command.kind === "network.set") {
            value.commandNetwork = command.commandNetwork;
          } else if (command.kind === "confirm.set") {
            if (command.confirmChanges) value.confirmChanges = true; else delete value.confirmChanges;
          } else if (command.kind === "approval.answer") {
            const approval = value.approvals?.find(item => item.id === command.approvalId);
            if (!approval) throw new ApiError(404, "APPROVAL_NOT_FOUND");
            if (approval.state !== "pending") throw new ApiError(409, "APPROVAL_NOT_PENDING");
            // The call that asked must still be waiting; otherwise the answer would reach nothing.
            if (!approvalWaiting(approval.id)) { approval.state = "cancelled"; approval.decidedAt = new Date().toISOString(); }
            else {
              approval.state = command.decision === "deny" ? "denied" : "allowed";
              if (command.decision === "allow_request") approval.scope = "request";
              if (command.message) approval.message = command.message;
              approval.decidedAt = new Date().toISOString();
              answered = { id: approval.id, decision: { allow: command.decision !== "deny", scope: command.decision === "allow_request" ? "request" : "once", ...(command.message ? { message: command.message } : {}), reason: "answered" } };
            }
          } else if (command.kind === "question.answer") {
            const question = value.questions?.find(item => item.id === command.questionId);
            if (!question) throw new ApiError(404, "QUESTION_NOT_FOUND");
            if (question.state !== "pending") throw new ApiError(409, "QUESTION_NOT_PENDING");
            if (!questionWaiting(question.id)) { question.state = "cancelled"; question.decidedAt = new Date().toISOString(); }
            else {
              const answers: Record<string, string[]> = {};
              if (command.action === "submit") {
                for (const [key, values] of Object.entries(command.answers ?? {})) {
                  const item = question.questions.find(q => q.id === key);
                  if (!item) throw new ApiError(400, "QUESTION_ANSWER_INVALID");
                  // A secret answer is never accepted through the conversation; it can only be skipped.
                  if (item.secret || !values.length) continue;
                  const labels = new Set(item.options.map(option => option.label));
                  if (!item.other && values.some(answer => !labels.has(answer))) throw new ApiError(400, "QUESTION_ANSWER_INVALID");
                  if (!item.multiple && values.filter(answer => labels.has(answer)).length > 1) throw new ApiError(400, "QUESTION_ANSWER_INVALID");
                  answers[key] = values;
                }
                if (!Object.keys(answers).length) throw new ApiError(400, "QUESTION_ANSWER_REQUIRED");
              }
              question.state = command.action === "submit" ? "answered" : "skipped";
              if (command.action === "submit") question.answers = answers;
              question.decidedAt = new Date().toISOString();
              asked = { id: question.id, answer: { action: command.action, answers } };
            }
          } else if (command.kind === "member.execution.set") {
            const member = value.participants.find(member => member.enabled && member.id === command.participantId);
            if (!member) throw new ApiError(404, "PARTICIPANT_NOT_FOUND");
            if (command.commandNetwork === null) delete member.commandNetwork; else if (command.commandNetwork !== undefined) member.commandNetwork = command.commandNetwork;
            if (command.confirmChanges === null) delete member.confirmChanges; else if (command.confirmChanges !== undefined) member.confirmChanges = command.confirmChanges;
          } else if (command.kind === "request.duration.set") {
            // The setting is global now; accept the legacy conversation command as a global update so old clients still work.
            const settings = updateGeneralSettings({ requestDurationMs: command.durationMs }, generalSettingsFile);
            if (settings.requestDurationMs === DEFAULT_REQUEST_DURATION_MS) delete value.requestDurationMs; else value.requestDurationMs = command.durationMs;
          } else if (command.kind === "primary.set" || command.kind === "member.remove" || command.kind === "work.handoff") {
            applyMemberControl(value, command, envelope.requestId);
            if (command.kind === "work.handoff") abandonWorkSessionDecisions(value, command.workItemId);
          } else if (command.kind === "work.control") {
            if (command.action === "resume" && hasUnresolvedDispatchUnknown(value)) throw new ApiError(409, "WAITING_RECONCILE");
            applyWorkControl(value, command);
          } else if (command.kind === "execution.retryCoordinated") {
            messageId = queueCoordinatedRetry(value, command.executionId);
          } else if (command.kind === "execution.control") {
            const execution = value.executions?.find(item => item.id === command.executionId);
            const grantAllowed = command.action === "resume" && !!execution && canUsePausedDispatchGrant(value, execution.rootMessageId);
            if (command.action === "resume" && hasUnresolvedDispatchUnknown(value)) throw new ApiError(409, "WAITING_RECONCILE");
            if (value.pendingControl || (value.state !== "active" && !grantAllowed) || (transport.queue.frozen && !grantAllowed)) throw new ApiError(409, "CONVERSATION_NOT_ACTIVE");
            if (command.allowance && command.action !== "resume") throw new ApiError(400, "EXECUTION_ALLOWANCE_INVALID");
            controlMessageExecution(value, command.executionId, command.action, command.expectedExecutionRevision, command.allowance, command.text);
          } else if (command.kind === "request.close") {
            closeConversationRequest(value, command, envelope.requestId, store.root);
            settleConversationControl(value);
            unfreezeResolvedUnknownQueue(value);
            if (value.state === "deleted") controlState = "deleted";
          } else if (command.kind === "work.create") {
            if (value.pendingControl?.kind === "delete") throw new ApiError(409, "CONVERSATION_DELETING");
            messageId = randomUUID(); const participants = command.participantIds ?? [value.primaryParticipantId];
            if (new Set(participants).size !== participants.length || participants.some(id => !value.participants.some(p => p.id === id && p.enabled))) throw new ApiError(400, "INVALID_RECIPIENT");
            transport.messages.push({ id: messageId, sequence: transport.messages.length + 1, text: command.text, addressedParticipantIds: participants, recipientSource: command.participantIds ? "explicit" : "primary", primaryRevision: value.primaryRevision, status: "queued", intentStatus: "pending", intentSource: "structured", attachmentIds: command.attachmentIds ?? [], createdAt: new Date().toISOString() });
            commitConversationIntent(value, { messageId, kind: "work.create", participantIds: participants, targetWorkItemId: null, title: command.text.slice(0, 80), request: command.text, explanation: "用户通过结构化交办提交", ambiguity: "none", proposedSteps: [] });
            if (command.requireAcceptance) value.work!.find(work => work.authority.originMessageId === messageId)!.requiresAcceptance = true;
          } else if (command.kind === "work.request") {
            const work = value.work?.find(work => work.goal.id === command.workItemId); if (!work) throw new ApiError(404, "WORK_NOT_FOUND");
            if (work.authority.authorityRevision !== command.expectedAuthorityRevision) throw new ApiError(409, "WORK_AUTHORITY_CONFLICT");
            messageId = randomUUID(); transport.messages.push({ id: messageId, sequence: transport.messages.length + 1, text: command.text, addressedParticipantIds: [value.primaryParticipantId], primaryRevision: value.primaryRevision, status: "queued", intentStatus: "pending", createdAt: new Date().toISOString() });
            commitConversationIntent(value, { messageId, kind: command.action === "supplement" ? "work.update" : "control", ...(command.action === "summary" ? { action: "work.summary" as const } : {}), participantIds: [work.authority.coordinatorParticipantId], targetWorkItemId: work.goal.id, title: command.text.slice(0,80), request: command.text, explanation: "用户提交现有工作的结构化请求", ambiguity: "none", proposedSteps: [] });
          } else if (command.kind === "work.accept") {
            acceptWorkResult(value, command);
          } else if (command.kind === "work.review") {
            const work = value.work?.find(work=>work.goal.id===command.workItemId),task = work?.tasks.find(task=>task.id===command.taskId);
            if (!work || !task || !work.taskInputs?.[task.id]) throw new ApiError(404,"TASK_NOT_FOUND");
            if (["completed","failed","cancelled"].includes(work.goal.state) || task.revision !== command.expectedTaskRevision || task.state !== "done" || !value.participants.some(member=>member.id===command.reviewerParticipantId&&member.enabled)) throw new ApiError(409,"TASK_REVIEW_STALE");
            const existingClosing = work.closingMessageId ? transport.messages.find(message => message.id === work.closingMessageId) : undefined;
            const liveClosing = !!existingClosing && ["running","unknown"].includes(existingClosing.status)
              && !!value.turns?.some(turn => turn.messageId === existingClosing.id && ["starting","running","unknown"].includes(turn.state));
            const pendingCalls = pendingWorkCalls(value, work);
            const remainingNow = work.goal.budget.maxCalls - work.goal.budget.chargedCalls;
            const remainingWithRefund = remainingNow + (liveClosing ? 1 : 0);
            const neededCalls = pendingCalls.total + 2;
            if (remainingWithRefund < neededCalls || work.goal.budget.activeElapsedMs >= work.goal.budget.activeDurationMs) throw new ApiError(409,"WORK_BUDGET_EXHAUSTED");
            const reliesOnRefund = liveClosing && remainingNow < neededCalls;
            const priorDispatchMessageId = work.taskInputs[task.id].dispatchMessageId;
            if (work.closingMessageId) {
              if (existingClosing) {
                if (reliesOnRefund) {
                  work.reviewSnapshots = [...(work.reviewSnapshots ?? []).filter(item => item.closingMessageId !== existingClosing.id),
                    { closingMessageId: existingClosing.id, taskId: task.id, task: structuredClone(task), dispatchMessageId: priorDispatchMessageId }].slice(-32);
                }
                work.retiredClosingMessageIds = [...new Set([...(work.retiredClosingMessageIds ?? []), existingClosing.id])].slice(-100);
                if (existingClosing.runtime === "read-result") work.closingEvidenceIds = [...new Set([...(work.closingEvidenceIds ?? []), existingClosing.id])];
                if (existingClosing.status === "queued") existingClosing.status = "cancelled";
                if (existingClosing.status === "succeeded" && work.resultMessageId
                  && existingClosing.deliveries?.some(delivery => delivery.outputMessageId === work.resultMessageId)) work.resultMessageId = null;
                for (const record of unresolvedSessionDecisions(value).filter(item => item.workItemId === work.goal.id && item.messageId === existingClosing.id)) {
                  cancelSessionDecisionDelivery(value, record);
                  resolveSessionDecision(value, record.id, "cancelled", "cancel");
                }
              }
              work.closingMessageId = null;
            }
            delete work.pendingSupplementState;
            if (!hasCancelledDecisionTask(work)) {
              if (work.goal.state === "ready_for_user" || work.goal.state === "waiting_user") {
                if (work.goal.state === "waiting_user" && (work.supplements ?? []).some(item => item.state === "pending"
                  && transport.messages.some(message => message.id === item.messageId))) {
                  work.pendingSupplementState ??= work.goal.state;
                  reactivateWorkTasks(value, work, { awaitingSupplement: true });
                }
                work.goal.state = "active"; work.goal.revision++;
              }
              if (work.conversationSuspendedState) work.conversationSuspendedState = "active";
              if (work.workSuspendedState) work.workSuspendedState = "active";
            }
            task.reviewerId=command.reviewerParticipantId;task.state="in_review";task.acceptance=null;task.revision++;work.taskInputs[task.id].dispatchMessageId=null;
          } else if (command.kind === "intent.submit") {
            if (value.pendingControl) throw new ApiError(409, value.pendingControl.kind === "delete" ? "CONVERSATION_DELETING" : "CONTROL_PENDING");
            messageId = randomUUID();
            transport.messages.push({ id: messageId, sequence: transport.messages.length + 1, text: command.text, ...(command.planOnly ? { planOnly: true } : {}), ...routing!, createdAt: new Date().toISOString(), status: "queued", ...(options.classifyMessages && command.routingVersion === undefined ? { intentStatus: "pending" as const, intentSource: "natural" as const } : {}), attachmentIds: command.attachmentIds ?? [] });
            if (value.state === "paused") grantMessageDispatch(value, messageId);
          } else if (command.kind === "message.deliver") {
            const target = transport.messages.find(message => message.id === command.messageId);
            if (!target || target.internal || target.senderParticipantId || target.workItemId || !["queued", "needs_user_choice", "failed"].includes(target.status) || !["pending", "needs_user_choice", "failed"].includes(target.intentStatus ?? "")) throw new ApiError(409, "MESSAGE_NOT_AWAITING_DELIVERY");
            if (target.classificationAttempts?.some(attempt => ["running", "unknown"].includes(attempt.state)) || target.attempts?.length || target.deliveries?.length) throw new ApiError(409, "WAITING_RECONCILE");
            if ((target.effectiveParticipantIds ?? target.addressedParticipantIds).some(id => !value.participants.some(p => p.id === id && p.enabled))) throw new ApiError(409, "INVALID_RECIPIENT");
            target.status = "queued"; delete target.intentStatus; delete target.intentKind; delete target.intentProposal; delete target.intentClaim; delete target.intentFailureCode;
            messageId = target.id;
          } else if (command.kind === "message.revise") {
            messageId = reviseMessage(value, command);
          } else if (command.kind === "message.edit" || command.kind === "message.cancel") {
            changeQueuedMessage(value, command);
            messageId = command.messageId;
            if (command.kind === "message.edit" && value.state === "paused") grantMessageDispatch(value, messageId);
            if (command.kind === "message.cancel") revokeMessageDispatch(value, messageId);
          } else if (command.kind === "intent.resolve") {
            const target = transport.messages.find(message => message.id === command.messageId);
            if (!target || target.status === "cancelled" || !["needs_user_choice", "failed"].includes(target.intentStatus ?? "")) throw new ApiError(409, "INTENT_NOT_WAITING_FOR_CHOICE");
            if (target.classificationAttempts?.some(attempt => attempt.state === "unknown")) throw new ApiError(409, "WAITING_RECONCILE");
            if (command.decision === "confirm_control") {
              const proposal = target.intentProposal;
              if (proposal?.kind !== "control" || !["work.cancel", "work.accept"].includes(proposal.action ?? "") || !proposal.targetWorkItemId || command.expectedWorkRevision === undefined || command.expectedAuthorityRevision === undefined) throw new ApiError(409, "CONTROL_CONFIRMATION_INVALID");
              if (proposal.action === "work.accept") {
                if (command.expectedResultRevision === undefined) throw new ApiError(409, "CONTROL_CONFIRMATION_INVALID");
                if (value.work?.find(work => work.goal.id === proposal.targetWorkItemId)?.authority.authorityRevision !== command.expectedAuthorityRevision) throw new ApiError(409, "WORK_AUTHORITY_CONFLICT");
                acceptWorkResult(value, { kind: "work.accept", workItemId: proposal.targetWorkItemId, expectedWorkRevision: command.expectedWorkRevision, expectedResultRevision: command.expectedResultRevision });
              } else applyWorkControl(value, { kind: "work.control", action: "cancel", workItemId: proposal.targetWorkItemId, expectedWorkRevision: command.expectedWorkRevision, expectedAuthorityRevision: command.expectedAuthorityRevision });
              target.intentStatus = "classified"; target.status = "succeeded"; target.workItemId = proposal.targetWorkItemId;
            } else if (command.decision === "retry_classification") {
              if (target.classificationAttempts?.some(attempt => attempt.state === "unknown")) throw new ApiError(409, "WAITING_RECONCILE");
              if ((target.classificationAttempts?.filter(attempt => !["INTENT_CLASSIFIER_QUEUE_TIMEOUT", "INTENT_CLASSIFIER_SUPERSEDED", "INTENT_CLASSIFIER_INTERRUPTED"].includes(attempt.code ?? "")).length ?? 0) >= 3) throw new ApiError(409, "INTENT_RETRY_LIMIT");
              if ((target.classificationAttempts?.length ?? 0) >= 8) throw new ApiError(409, "INTENT_ATTEMPT_LIMIT");
              delete target.intentFailureCode; target.intentStatus = "pending"; target.intentKind = undefined; target.intentProposal = undefined; target.status = "queued";
              target.createdAt = new Date().toISOString();
            } else {
            const participants = command.participantIds ?? target.addressedParticipantIds;
            if (!participants.length || participants.some(id => !value.participants.some(p => p.id === id && p.enabled))) throw new ApiError(400, "INVALID_RECIPIENT");
            target.intentStatus = "pending"; target.status = "queued";
            commitConversationIntent(value, { messageId: target.id, kind: command.decision, participantIds: participants, targetWorkItemId: null, title: target.text.slice(0, 80), request: target.text, explanation: "用户明确选择处理方式", ambiguity: "none", proposedSteps: [] });
            }
          } else if (command.kind === "member.config") {
            const target = value.participants.find(participant => participant.id === command.participantId && participant.enabled);
            if (!target) throw new ApiError(404, "PARTICIPANT_NOT_FOUND");
            if (command.name !== undefined && value.participants.some(participant => participant.id !== target.id && participant.name === command.name)) throw new ApiError(409, "DUPLICATE_MEMBER_NAME");
            if (command.profile.toolId !== target.toolId) throw new ApiError(409, "PARTICIPANT_TOOL_FIXED");
            if (command.expectedEpoch !== undefined && command.expectedEpoch !== target.sessionEpoch) throw new ApiError(409, "SESSION_EPOCH_CONFLICT");
            if (!options.validateProfile) throw new ApiError(503, "PROFILE_UNAVAILABLE");
            let profile: ConversationProfile;
            try { profile = withDefaultContextLevel(await options.validateProfile(command.profile)); }
            catch (error) { const failure = conversationProfileFailure(error); throw new ApiError(failure.status, failure.code); }
            if (profile.toolId !== target.toolId) throw new ApiError(409, "PARTICIPANT_TOOL_FIXED");
            if (command.name !== undefined) target.name = command.name;
            const hasSession = value.providerSessionBindings.some(binding => binding.participantId === target.id && binding.epoch === target.sessionEpoch)
              || value.turns?.some(turn => turn.participantId === target.id && turn.epoch === target.sessionEpoch);
            if (command.replaceSession === true && hasSession && command.expectedEpoch === undefined) throw new ApiError(409, "SESSION_REPLACEMENT_CONFIRMATION_REQUIRED");
            const hash = profileHash(profile);
            const samePending = target.pendingConfig?.hash === hash && target.pendingConfig.expectedEpoch === target.sessionEpoch && command.replaceSession !== true;
            const beforeKey = JSON.stringify([target.pendingConfig?.hash, target.pendingConfig?.revision, target.pendingConfig?.replaceSession, target.configHash]);
            const priorDecisions = unresolvedSessionDecisions(value).filter(record => record.participantId === target.id);
            if (samePending) { /* Saving the already pending configuration is idempotent. */ }
            else if (hash === target.configHash && target.profile && command.replaceSession !== true) delete target.pendingConfig;
            else target.pendingConfig = { profile, revision: Math.max((target.pendingConfig?.revision ?? 0) + 1, (target.configRevision ?? 0) + 1),
              hash, expectedEpoch: target.sessionEpoch, replaceSession: command.replaceSession === true };
            if (beforeKey !== JSON.stringify([target.pendingConfig?.hash, target.pendingConfig?.revision, target.pendingConfig?.replaceSession, target.configHash])) {
              for (const record of priorDecisions) abandonSessionDecision(value, record, "superseded", "supersede");
              resolvePendingSessionDecisions(value, target.id, "superseded");
            }
          } else if (command.kind === "sessionDecision.answer") {
            const message = transport.messages.find(item => item.id === command.messageId);
            const member = value.participants.find(participant => participant.id === command.participantId && participant.enabled);
            const turn = value.turns?.find(item => item.id === command.attemptId && item.messageId === command.messageId && item.participantId === command.participantId);
            const delivery = message?.deliveries?.find(item => item.participantId === command.participantId && item.turnId === command.attemptId);
            const attempt = message?.attempts?.find(item => item.id === command.attemptId);
            if (!message || !member || !turn || !delivery || !attempt) throw new ApiError(404, "SESSION_DECISION_NOT_FOUND");
            const pending = pendingSessionDecisionForAttempt(value, command.attemptId);
            if (!pending || pending.messageId !== message.id || pending.participantId !== member.id) throw new ApiError(409, "SESSION_DECISION_NOT_PENDING");
            if (attempt.state !== "failed" || delivery.state !== "failed" || turn.state !== "failed" || attempt.code !== pending.failureCode)
              throw new ApiError(409, "SESSION_DECISION_NOT_PENDING");
            const decisionRoot = pending.executionId ? value.executions?.find(item => item.id === pending.executionId)?.rootMessageId
              : pending.workItemId ? value.work?.find(item => item.goal.id === pending.workItemId)?.authority.originMessageId
              : message.executionId ? value.executions?.find(item => item.id === message.executionId)?.rootMessageId
              : message.workItemId ? value.work?.find(item => item.goal.id === message.workItemId)?.authority.originMessageId : message.id;
            const grantAllowed = canUsePausedDispatchGrant(value, decisionRoot);
            if (value.pendingControl || (value.state !== "active" && !grantAllowed) || (transport.queue.frozen && !grantAllowed)) throw new ApiError(409, "CONVERSATION_NOT_ACTIVE");
            if (command.expectedEpoch !== member.sessionEpoch || member.sessionEpoch !== pending.epoch || member.sessionEpoch !== turn.epoch) throw new ApiError(409, "SESSION_EPOCH_CONFLICT");
            if (member.pendingConfig || !member.profile || member.configHash !== pending.profileHash || member.configRevision !== pending.configRevision
              || turn.profileHash !== pending.profileHash || turn.configRevision !== pending.configRevision) throw new ApiError(409, "SESSION_DECISION_STALE");
            if (pending.executionId) {
              const execution = value.executions?.find(item => item.id === pending.executionId);
              if (!execution || turn.executionId !== execution.id || ["completed", "failed", "cancelled"].includes(execution.state)) throw new ApiError(409, "SESSION_DECISION_STALE");
              if (execution.pendingControl) throw new ApiError(409, "EXECUTION_RETRY_UNSAFE");
              if (command.decision === "replace" && execution.state === "paused") throw new ApiError(409, "EXECUTION_NOT_ACTIVE");
              if (command.decision === "replace") {
                const coordinated = !!coordinatedExecutionRoot(value, execution);
                const closing = execution.closingMessageId === message.id;
                const limit = coordinated && !closing && executionReservesClosing(execution) ? Math.max(0, execution.budget.maxCalls - 1) : execution.budget.maxCalls;
                const abandoned = unresolvedSessionDecisions(value).filter(item => item.participantId === member.id && item.id !== pending.id).map(item => item.messageId);
                const queued = queuedExecutionRetryCount(value, execution, [message.id, ...abandoned]);
                const reserveClosing = coordinated && !closing && executionReservesClosing(execution);
                const bucket = executionCallBucket(value, execution, message, command.participantId);
                const bucketQueued = queuedExecutionRetryCount(value, execution, [message.id, ...abandoned], bucket);
                if (execution.budget.calls + queued >= limit || execution.budget.elapsedMs >= execution.budget.maxDurationMs
                  || !executionBucketHasCapacity(execution, bucket, reserveClosing, bucketQueued)
                  || (coordinated && !closing && executionReservesClosing(execution) && !durationForTurn(value, execution, message))) throw new ApiError(409, "EXECUTION_BUDGET_EXHAUSTED");
              }
            }
            if (pending.workItemId) {
              const work = value.work?.find(item => item.goal.id === pending.workItemId);
              if (!work || ["completed", "failed", "cancelled"].includes(work.goal.state)) throw new ApiError(409, "SESSION_DECISION_STALE");
              if (work.pendingControl) throw new ApiError(409, "WORK_NOT_ACTIVE");
              if (command.decision === "replace" && (work.goal.state !== "active" && !(work.goal.state === "waiting_user" && work.closingMessageId === message.id))) throw new ApiError(409, "WORK_NOT_ACTIVE");
              if (command.decision === "replace") {
                const supplementSource = (work.supplements ?? []).some(item => item.messageId === message.id);
                const pendingReviews = pendingReviewCalls(value, work);
                const canFoldIntoClosing = supplementSource
                  && work.tasks.every(task => task.state === "done" || (task.state === "in_review" && !!work.taskInputs?.[task.id]?.resultMessageId))
                  && work.goal.budget.chargedCalls + pendingReviews + 1 <= work.goal.budget.maxCalls;
                const closingReserve = work.closingMessageId === message.id || canFoldIntoClosing;
                const limit = workBudgetLimit(work, closingReserve);
                const abandoned = unresolvedSessionDecisions(value).filter(item => item.participantId === member.id && item.id !== pending.id).map(item => item.messageId);
                let queued = queuedWorkRetryCount(value, work, [message.id, ...abandoned]);
                if (turn.reviewTask) {
                  const supplementRetries = (work.supplements ?? []).filter(item => item.state === "pending").map(item => item.messageId)
                    .filter(id => value.transport?.messages.some(item => item.id === id && item.status === "queued" && (item.attempts?.length ?? 0) > 0));
                  if (supplementRetries.length) queued = queuedWorkRetryCount(value, work, [message.id, ...abandoned, ...supplementRetries]);
                }
                if (work.goal.budget.chargedCalls + queued >= limit
                  || work.goal.budget.activeElapsedMs >= work.goal.budget.activeDurationMs) throw new ApiError(409, "WORK_BUDGET_EXHAUSTED");
              }
            }
            if (command.decision === "replace") {
              for (const record of unresolvedSessionDecisions(value).filter(item => item.participantId === member.id && item.id !== pending.id)) {
                abandonSessionDecision(value, record, "superseded", "cancel");
              }
              replaceParticipantEpoch(value, member.id, turn.epoch);
              let retireClosing = false;
              if (turn.workItemId) {
                const work = value.work?.find(item => item.goal.id === turn.workItemId);
                if (work?.closingMessageId === message.id) {
                  const unreadSupplement = (work.supplements ?? []).some(item => item.state === "pending" && !message.inputMessageIds?.includes(item.messageId));
                  const availableCalls = work.goal.budget.maxCalls - work.goal.budget.chargedCalls;
                  if (unreadSupplement && availableCalls < 2) {
                    // Not enough budget to replay the stale closing and then close again: retire it and
                    // preserve any confirmed tool evidence for the fresh closing that follows.
                    if (message.runtime === "read-result") work.closingEvidenceIds = [...new Set([...(work.closingEvidenceIds ?? []), message.id])];
                    retireClosing = true; work.closingMessageId = null;
                  }
                  if (work.goal.state === "waiting_user" && !work.pendingControl) { work.goal.state = "active"; work.goal.revision++; }
                } else if (work && turn.taskId) {
                  const task = work.tasks.find(item => item.id === turn.taskId);
                  if (task && task.revision === turn.taskRevision) task.state = turn.reviewTask ? "in_review" : "ready";
                }
              }
              if (turn.executionId) {
                const execution = value.executions?.find(item => item.id === turn.executionId);
                if (execution) {
                  if (turn.delegationId) {
                    const edge = execution.delegations.find(item => item.id === turn.delegationId);
                    if (edge && !["done", "failed", "cancelled"].includes(edge.state)) edge.state = turn.reviewTask ? "reviewing" : "queued";
                  } else if (execution.state === "waiting") { execution.state = "active"; delete execution.waitingReason; execution.revision++; }
                }
              }
              message.deliveries = (message.deliveries ?? []).filter(item => !(item.participantId === member.id && item.turnId === turn.id));
              message.status = retireClosing ? "cancelled" : deliveryStatus(message, value);
              resolveSessionDecision(value, pending.id, "answered", "replace");
            } else {
              const otherDecisions = pending.previousConfig
                ? unresolvedSessionDecisions(value).filter(item => item.participantId === member.id && item.id !== pending.id) : [];
              const rolledBack = pending.previousConfig ? applyPreviousConfiguration(value, member.id, pending.previousConfig) : false;
              // Settle the answered choice itself first; a rollback also invalidates every other choice
              // of this member, which must not vanish just because the member revision advanced.
              abandonSessionDecision(value, pending, "answered", "cancel", "cancel", !rolledBack);
              for (const record of otherDecisions) abandonSessionDecision(value, record, "superseded", "supersede");
              if (rolledBack) resolvePendingSessionDecisions(value, member.id, "superseded");
              settleOrphanedExecutionDecisions(value);
            }
            messageId = message.id;
          } else if (command.kind === "attachment.add") {
            if (value.attachments?.some(attachment => attachment.id === command.attachment.id)) throw new ApiError(409, "ATTACHMENT_EXISTS");
            const participants = new Set(value.participants.filter(participant => participant.enabled).map(participant => participant.id));
            if (command.attachment.permissions.some(permission => !participants.has(permission.participantId))) throw new ApiError(403, "ATTACHMENT_PERMISSION_SCOPE");
            const attachment = ConversationAttachmentSchema.parse({ ...command.attachment, conversationId: value.id, uploaderParticipantId: "user", permissions: command.attachment.permissions.map(permission => ({ ...permission, epoch: value.participants.find(p => p.id === permission.participantId)!.sessionEpoch, revision: 0 })), permissionRevision: 0, createdAt: new Date().toISOString() });
            value.attachments = [...(value.attachments ?? []), attachment];
          } else if (command.kind === "attachment.remove") {
            const attachment = value.attachments?.find(item => item.id === command.attachmentId);
            if (!attachment) throw new ApiError(404, "ATTACHMENT_NOT_FOUND");
            if (attachment.source.kind !== "upload") throw new ApiError(409, "ATTACHMENT_NOT_REMOVABLE");
            const used = value.transport?.messages.some(message => message.attachmentIds?.includes(attachment.id)
              || message.previousVersions?.some(version => version.attachmentIds?.includes(attachment.id)))
              || (value.attachments ?? []).some(item => item.source.kind === "derived" && item.source.parentAttachmentIds.includes(attachment.id));
            if (used) throw new ApiError(409, "ATTACHMENT_IN_USE");
            value.attachments = (value.attachments ?? []).filter(item => item.id !== attachment.id);
          } else if (command.kind === "attachment.permissions") {
            const attachment = value.attachments?.find(attachment => attachment.id === command.attachmentId);
            if (!attachment) throw new ApiError(404, "ATTACHMENT_NOT_FOUND");
            if (attachment.permissionRevision !== command.expectedPermissionRevision) throw new ApiError(409, "ATTACHMENT_PERMISSION_CONFLICT");
            const participants = new Set(value.participants.filter(participant => participant.enabled).map(participant => participant.id));
            if (command.permissions.some(permission => !participants.has(permission.participantId))) throw new ApiError(403, "ATTACHMENT_PERMISSION_SCOPE");
            const preview = structuredClone(value), previewAttachment = preview.attachments!.find(item => item.id === attachment.id)!;
            previewAttachment.permissions = command.permissions.map(permission => ({ ...permission, epoch: value.participants.find(p => p.id === permission.participantId)!.sessionEpoch, revision: attachment.permissionRevision }));
            const affected = value.participants.filter(participant => participant.enabled && (value.providerSessionBindings.some(binding => binding.participantId === participant.id && binding.epoch === participant.sessionEpoch)
              || value.turns?.some(turn => turn.participantId === participant.id && turn.epoch === participant.sessionEpoch)) && (value.attachments ?? []).some(item => {
                const before = attachmentAccess(value, item.id, participant.id), after = attachmentAccess(preview, item.id, participant.id);
                return before && (!after || before === "edit" && after === "read");
              }));
            const replacements = new Map(command.replaceSessions?.map(item => [item.participantId, item.expectedEpoch]) ?? []);
            if (affected.some(participant => replacements.get(participant.id) !== participant.sessionEpoch)) throw new ApiError(409, "SESSION_REPLACEMENT_REQUIRED");
            if (replacements.size !== affected.length || replacements.size !== (command.replaceSessions?.length ?? 0)) throw new ApiError(400, "INVALID_SESSION_REPLACEMENTS");
            const priorDecisions = unresolvedSessionDecisions(value).filter(record => affected.some(participant => participant.id === record.participantId));
            for (const participant of affected) replaceParticipantEpoch(value, participant.id, participant.sessionEpoch);
            for (const record of priorDecisions) abandonSessionDecision(value, record, "superseded", "supersede");
            attachment.permissions = command.permissions.map(permission => ({ ...permission, epoch: value.participants.find(p => p.id === permission.participantId)!.sessionEpoch, revision: attachment.permissionRevision + 1 })); attachment.permissionRevision++;
          } else if (command.kind === "history.grant") {
            const participant = value.participants.find(p => p.id === command.participantId && p.enabled);
            if (!participant?.profile) throw new ApiError(400, "PROFILE_REQUIRED");
            expandHistoryGrant(value, command);
          } else if (command.kind === "invite") {
            const validated = await validateParticipantProfile(command.participant.profile);
            const memberName = command.participant.name;
            if (value.participants.some(participant => participant.name === memberName)) throw new ApiError(409, "DUPLICATE_MEMBER_NAME");
            if ((command.participant.permissionMode ?? value.permissionMode) === "full-access") requireFullAccessConfirmation(command.confirmedFullAccess, [{ name: memberName }]);
            if (command.participant.permissionMode || value.permissionMode) pinPermissionRoot(value, store.listClientWorkspaces().find(w => w.id === workspaceId));
            validateHistorySelection(value, command.grant);
            const selected = new Set(command.grant.selectedMessageIds);
            if (!validated) throw new ApiError(400, "PROFILE_REQUIRED");
            const participant = { profileId: command.participant.profileId, name: memberName, ...(command.participant.sourceAgentId ? { sourceAgentId: command.participant.sourceAgentId } : {}), permissionMode: command.participant.permissionMode ?? value.permissionMode,
              ...(validated ? { profile: validated, toolId: validated.toolId, configRevision: 0 } : {}), id: randomUUID(), enabled: true,
              joinedSequence: transport.messages.length, leftSequence: null, sessionEpoch: 1, configHash: validated ? digest(validated) : null };
            value.participants.push(participant);
            const grant = HistoryGrantSchema.parse({ id: randomUUID(), conversationId: value.id, recipientParticipantId: participant.id,
              boundarySequence: command.grant.boundarySequence, selectedMessageIds: command.grant.selectedMessageIds, summaryRef: command.grant.summaryRef ?? null,
              sourceRefs: command.grant.sourceRefs ?? [], scopeRevision: value.revision + 1, createdBy: "user", epoch: participant.sessionEpoch });
            value.historyGrants.push(grant);
          } else if (command.kind === "send") {
            if (value.pendingControl) throw new ApiError(409, value.pendingControl.kind === "delete" ? "CONVERSATION_DELETING" : "CONTROL_PENDING");
            messageId = randomUUID();
            transport.messages.push({ id: messageId, sequence: transport.messages.length + 1, text: command.text,
              ...(command.planOnly ? { planOnly: true } : {}), ...routing!, createdAt: new Date().toISOString(), status: "queued", attachmentIds: command.attachmentIds ?? [], ...(options.classifyMessages && command.routingVersion === undefined ? { intentStatus: "pending" as const, intentSource: "natural" as const } : {}) });
            if (value.state === "paused") grantMessageDispatch(value, messageId);
          } else if (command.kind === "retry") {
            const message = transport.messages.find(message => message.id === command.messageId);
            if (!message) throw new ApiError(404, "NOT_FOUND");
            if (hasUnresolvedDispatchUnknown(value)) throw new ApiError(409, "WAITING_RECONCILE");
            const recipients = new Set(message.effectiveParticipantIds ?? message.addressedParticipantIds);
            if (pendingSessionDecisions(value).some(item => item.messageId === message.id || recipients.has(item.participantId) || item.participantId === command.replacement?.participantId))
              throw new ApiError(409, "SESSION_DECISION_PENDING");
            if (!conversationMessageEvidence(value, message).canRetry) throw new ApiError(409, "RETRY_REQUIRES_UNSPAWNED");
            await prepareBindingRetry(store, value, message, command.replacement, options);
            retryMessageExecution(value, message);
            message.status = "queued";
            message.deliveries = [];
            if (value.state === "paused") grantMessageDispatch(value, message.executionId ? value.executions?.find(execution => execution.id === message.executionId)?.rootMessageId ?? message.id : message.workItemId ? value.work?.find(work => work.goal.id === message.workItemId)?.authority.originMessageId ?? message.id : message.id);
            messageId = message.id;
          } else {
            if (command.kind === "pause" || command.kind === "delete") {
              revokeDispatchGrants(value);
              controlState = requestConversationControl(value, command.kind, envelope.requestId);
            }
            else {
              if (command.kind !== "resume") throw new ApiError(400, "UNSUPPORTED_COMMAND");
              if (value.pendingControl) throw new ApiError(409, "CONTROL_PENDING");
              if (hasUnresolvedDispatchUnknown(value)) throw new ApiError(409, "WAITING_RECONCILE");
              assertConversationQuiescent(value);
              const targetKind = command.target?.kind ?? "default";
              const plan = resolveResumePlan(value);
              const selectedRootIds = targetKind === "queue" ? []
                : targetKind === "roots" ? (command.target as { kind: "roots"; rootMessageIds: string[] }).rootMessageIds
                : plan.defaultRootIds;
              if (targetKind === "roots" && selectedRootIds.some(rootId => !plan.resumableRootIds.includes(rootId)))
                throw new ApiError(409, "RESUME_TARGET_UNAVAILABLE");
              // A restart freeze is unfrozen on its own; a generic resume must not silently release queued work.
              const restartUnfreeze = targetKind === "default" && !selectedRootIds.length && value.state === "active" && transport.queue.reason === "service_restart";
              const emptyUnfreeze = targetKind === "default" && !selectedRootIds.length
                && !plan.foregroundRootMessageId && !plan.resumableRootIds.length && !plan.queueMessageIds.length;
              if (targetKind === "default" && !selectedRootIds.length && !restartUnfreeze && !emptyUnfreeze)
                throw new ApiError(409, "RESUME_TARGET_UNAVAILABLE");
              value.state = "active";
              transport.queue = { frozen: false, reason: "none", ownerInstanceId: context.instanceId };
              const resumeWork = (rootIds: ReadonlySet<string>) => {
                for (const work of value.work ?? []) {
                  if (work.goal.state !== "paused" || !work.conversationSuspendedState || work.pendingControl) continue;
                  if (!rootIds.has(work.authority.originMessageId ?? "")) continue;
                  if (work.workSuspendedState) { delete work.conversationSuspendedState; continue; }
                  work.goal.state = work.conversationSuspendedState; work.goal.revision++;
                  delete work.conversationSuspendedState;
                  if (work.goal.state === "active") queueWorkContinuation(value, work);
                }
              };
              if (targetKind === "queue") {
                // Queue restore also reactivates paused work whose queued origin is being restored.
                resumeWork(new Set(plan.queueMessageIds));
              } else {
                const selected = new Set(selectedRootIds);
                resumeMessageExecutions(value, selected);
                resumeWork(selected);
              }
              settleResumeScopeAfterResume(value, selectedRootIds, targetKind);
            }
          }
          if (routing?.routing?.mode === "coordinated") assertDelegationWaitGraph(value);
          const event = append(transport, command.kind === "send" ? "message.accepted" : `conversation.${command.kind}`, envelope.requestId,
            { ...(messageId ? { messageId } : {}), state: value.state, ...(command.kind === "primary.set" ? { primaryParticipantId: value.primaryParticipantId, primaryRevision: value.primaryRevision } : {}),
              ...(command.kind === "permission.set" || command.kind === "member.permission.set" ? { permissionMode: command.permissionMode, ...(command.kind === "member.permission.set" ? { participantId: command.participantId } : {}) } : {}),
              ...(command.kind === "message.revise" ? { revisedMessageId: command.messageId } : {}),
              ...(command.kind === "member.remove" ? { participantId: command.participantId, pendingMessages: command.pendingMessages ?? null } : {}),
              ...(command.kind === "work.handoff" ? { workItemId: command.workItemId, targetParticipantId: command.targetParticipantId, authorityRevision: command.expectedAuthorityRevision + 1, reason: command.reason } : {}) },
            activityNotice(value, before, `conversation.${command.kind}`, activityActor(envelope.clientId), command));
          if (messageId && routing && activityActor(envelope.clientId) !== "desktop") {
            const incoming = transport.messages.find(message => message.id === messageId);
            if (incoming) event.payload.incomingMessageSequence = incoming.sequence;
          }
          event.payload.executionStates = executionStateChanges(value, states);
          value.revision++;
          const receipt = { conversationId: value.id, revision: value.revision, sequence: event.sequence, ...(messageId ? { messageId } : {}), ...(controlState ? { controlState } : {}) };
          transport.receipts.push({ requestId: envelope.requestId, digest: hash, result: receipt });
          assertBound(value, command.kind !== "delete", command.kind === "delete" ? recoveryBytes : 0);
          await save(value, revision);
          if (command.kind === "attachment.remove") await uploads.remove(value.workspaceId, value.id, command.attachmentId).catch(() => undefined);
          // Only a saved decision resumes the call that asked. If that call ended in between, the saved
          // answer reached nothing, so it is marked as no longer pending.
          const unreached = (answered && !deliverApproval(answered.id, answered.decision) ? { approval: answered.id } : undefined)
            ?? (asked && !deliverQuestion(asked.id, asked.answer) ? { question: asked.id } : undefined);
          if (unreached) void update(workspaceId, value.id, current => {
            const item = unreached.approval ? current.approvals?.find(a => a.id === unreached.approval) : current.questions?.find(q => q.id === unreached.question);
            if (item) item.state = "cancelled";
          }, "answer.unreached", unreached).catch(() => undefined);
          if ((command.kind === "delete" || command.kind === "request.close") && controlState === "deleted")
            await purgeConversationData(store, value.workspaceId, value.id);
          return receipt;
        });
        if (!response.headersSent) json(response, 200, result);
      } catch (error) {
        if (error instanceof ApiError) json(response, error.status, { code: error.code, ...error.details });
        else if ((error as Error).name === "ZodError") json(response, 400, { code: "INVALID_ENVELOPE" });
        else json(response, 503, { code: "AUTHORITY_UNAVAILABLE" });
      }
      return true;
    },
  };
}
