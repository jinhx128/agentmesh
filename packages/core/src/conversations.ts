import { z } from "zod";
import { ConversationPermissionModeSchema } from "./conversation-permissions.js";
import { ConversationProfileSchema } from "./conversation-profile.js";
import { ConversationTransportSchema } from "./conversation-transport.js";
import { ConversationAttachmentSchema } from "./conversation-attachments.js";
import { WorkItemSchema } from "./work-items.js";
import { RoomGoalSchema, RoomTaskSchema } from "./rooms.js";
import { ExecutionRootSchema } from "./conversation-files.js";
import { ConversationExecutionSchema, ConversationManualCloseSchema } from "./conversation-executions.js";

const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const Text = z.string().min(1);
const Revision = z.number().int().nonnegative();
const Hash = z.string().regex(/^[a-f0-9]{64}$/);
export const CONVERSATION_SCHEMA_VERSION = 1 as const;
/** How long one request may run, all its calls together, unless the conversation chose otherwise. */
export const DEFAULT_REQUEST_DURATION_MS = 1800000;
export { ConversationProfileSchema, withoutConversationProfileEnvironment } from "./conversation-profile.js";
export type { ConversationProfile } from "./conversation-profile.js";
export const ConversationParticipantSchema = z.strictObject({
  id: Id, profileId: Id, name: Text, responsibility: Text.optional(),
  /** The global Agent this member was created from. Audit provenance only; runtime never re-reads it. */
  sourceAgentId: Id.optional(),
  permissionMode: ConversationPermissionModeSchema.optional(),
  /** Member override of the team's command network setting; absent follows the team. */
  commandNetwork: z.boolean().optional(),
  confirmChanges: z.boolean().optional(),
  enabled: z.boolean(), joinedSequence: Revision, leftSequence: Revision.nullable(),
  sessionEpoch: z.number().int().positive(), configHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  toolId: Id.optional(), profile: ConversationProfileSchema.optional(), configRevision: Revision.optional(),
  pendingConfig: z.strictObject({ profile: ConversationProfileSchema, revision: Revision, hash: Hash,
    expectedEpoch: z.number().int().positive(), replaceSession: z.boolean() }).optional(),
}).superRefine((participant, ctx) => {
  if (participant.profile && (participant.toolId !== participant.profile.toolId || participant.configRevision === undefined || participant.configHash === null)) ctx.addIssue({ code: "custom", path: ["profile"], message: "direct profile requires its fixed tool, configuration revision and hash" });
  if (participant.leftSequence !== null && participant.leftSequence < participant.joinedSequence) ctx.addIssue({ code: "custom", path: ["leftSequence"], message: "left sequence cannot precede join" });
  if (participant.enabled && participant.leftSequence !== null) ctx.addIssue({ code: "custom", path: ["enabled"], message: "enabled participant cannot have left sequence" });
  if (!participant.enabled && participant.leftSequence === null) ctx.addIssue({ code: "custom", path: ["leftSequence"], message: "disabled participant requires left sequence" });
});
export type ConversationParticipant = z.infer<typeof ConversationParticipantSchema>;
/** A member's question to the person before a change or command, and what they decided. */
export const ConversationApprovalSchema = z.strictObject({
  id: Id, turnId: Id, participantId: Id, messageId: Id, executionId: Id.optional(),
  kind: z.enum(["command", "edit", "other"]), title: z.string().min(1).max(2000), detail: z.string().max(4000).optional(),
  state: z.enum(["pending", "allowed", "denied", "expired", "cancelled"]),
  /** "request": same kind of step is allowed without asking until this request ends. */
  scope: z.enum(["once", "request"]).optional(), message: z.string().max(2000).optional(),
  createdAt: z.string().datetime(), decidedAt: z.string().datetime().optional(),
});
export type ConversationApproval = z.infer<typeof ConversationApprovalSchema>;
/** A member's questions to the person through its tool's own ask feature, and the answers. */
export const ConversationQuestionItemSchema = z.strictObject({
  id: z.string().min(1).max(200), header: z.string().max(200), question: z.string().min(1).max(4000),
  options: z.array(z.strictObject({ label: z.string().min(1).max(500), description: z.string().max(2000).optional() })).max(20),
  multiple: z.boolean(), other: z.boolean(),
  /** Asks for a value that must not be stored; the first version only lets the person skip it. */
  secret: z.boolean(),
});
export const ConversationQuestionSchema = z.strictObject({
  id: Id, turnId: Id, participantId: Id, messageId: Id, executionId: Id.optional(),
  questions: z.array(ConversationQuestionItemSchema).min(1).max(10),
  state: z.enum(["pending", "answered", "skipped", "expired", "cancelled"]),
  /** By question id; never holds an answer to a secret question. */
  answers: z.record(z.string(), z.array(z.string().max(4000)).max(20)).optional(),
  createdAt: z.string().datetime(), decidedAt: z.string().datetime().optional(),
});
export type ConversationQuestion = z.infer<typeof ConversationQuestionSchema>;
export const HistoryGrantSchema = z.strictObject({
  id: Id, conversationId: Id, recipientParticipantId: Id, boundarySequence: Revision,
  selectedMessageIds: z.array(Id).max(1000), summaryRef: Id.nullable(), sourceRefs: z.array(Id).max(1000),
  scopeRevision: Revision, createdBy: z.literal("user"), epoch: z.number().int().positive(),
}).superRefine((grant, ctx) => {
  if (new Set(grant.selectedMessageIds).size !== grant.selectedMessageIds.length || new Set(grant.sourceRefs).size !== grant.sourceRefs.length) ctx.addIssue({ code: "custom", path: ["selectedMessageIds"], message: "history grant references must be unique" });
});
export type HistoryGrant = z.infer<typeof HistoryGrantSchema>;
export const ProviderSessionBindingSchema = z.strictObject({
  workspaceId: Id, conversationId: Id, participantId: Id,
  executionEpoch: z.number().int().positive().optional(),
  channel: z.enum(["control", "execution"]), epoch: z.number().int().positive(), profileHash: Hash,
  /** AgentMesh-owned context generation. Provider revert may keep the same native ID, so receipts,
   * read cursors and worker claims are scoped to this generation as well. */
  contextGeneration: z.number().int().positive().optional(),
  /** Active physical session-store key. Rebuilds switch to a new key; in-place rewinds keep it. */
  bindingKey: z.string().min(1).max(240).optional(),
  cwdPath: z.string().min(1).refine(value => value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\"), "cwd path must be absolute"),
  cwdDev: Revision, cwdIno: Revision, cwdVolumeId: z.string().uuid().optional(), cwdBirthtimeMs: z.number().positive().optional(), executionRootId: Id.nullable(),
}).superRefine((binding, ctx) => {
  if (binding.channel === "control" && binding.executionRootId !== null) ctx.addIssue({ code: "custom", path: ["executionRootId"], message: "control binding cannot use an execution root" });
  if (binding.channel === "execution" && binding.executionRootId === null) ctx.addIssue({ code: "custom", path: ["executionRootId"], message: "execution binding requires an execution root" });
});
export type ProviderSessionBinding = z.infer<typeof ProviderSessionBindingSchema>;
/** A finite permission that lets one user root run while the conversation is otherwise paused.
 * Children created by that root inherit it. It never resumes older paused work. */
export const ConversationDispatchGrantSchema = z.strictObject({
  id: Id, rootMessageId: Id, state: z.enum(["active", "consumed", "revoked"]),
  createdAt: z.string().datetime(), consumedAt: z.string().datetime().optional(),
});
/** Context that must be removed from one member's native binding before its next turn. */
export const ConversationHistoryRecoverySchema = z.strictObject({
  id: Id, revisionMessageId: Id, sourceMessageIds: z.array(Id).min(1).max(1000),
  participantId: Id, channel: z.enum(["control", "execution"]), epoch: z.number().int().positive(), executionEpoch: z.number().int().positive().optional(),
  fromGeneration: z.number().int().positive(), toGeneration: z.number().int().positive(),
  strategy: z.enum(["revert", "rebuild"]), beforeTurnId: Id.optional(), bindingKey: z.string().min(1).max(240).optional(),
  state: z.enum(["pending", "applying", "applied", "blocked"]),
  failureCode: z.string().max(80).optional(), createdAt: z.string().datetime(), appliedAt: z.string().datetime().optional(),
});
export const ConversationTurnSchema = z.strictObject({
  id: Id, messageId: Id, participantId: Id, workItemId: Id.nullable(),
  permissionMode: ConversationPermissionModeSchema.optional(),
  /** While the member waits for another writer in its workspace: who that is, for the person to see. */
  waitingFor: z.string().max(300).optional(),
  /** When the running call last produced output, so a silent call can be shown as such. */
  lastActivityAt: z.string().datetime().optional(),
  /** Frozen with the turn: whether commands the member runs may reach the network. */
  commandNetwork: z.boolean().optional(),
  confirmChanges: z.boolean().optional(),
  executionEpoch: z.number().int().positive().optional(),
  channel: z.enum(["control", "execution"]), epoch: z.number().int().positive(),
  contextGeneration: z.number().int().positive().optional(),
  /** Provider turn ID reported by the native lifecycle. Required for an exact native rewind. */
  nativeTurnId: z.string().min(1).max(200).optional(),
  historyRecoveryId: Id.optional(),
  /** Effects observed when a tool starts, before its completion event can be lost. */
  toolStarts: z.array(z.strictObject({ kind: z.enum(["command", "edit", "read", "search", "web", "other"]), title: z.string().min(1).max(300), startedAt: z.string().datetime() })).max(200).optional(),
  configRevision: Revision, profileHash: Hash, profile: ConversationProfileSchema,
  inputMessageIds: z.array(Id).max(1000).optional(),
  contextBoundarySequence: Revision.optional(),
  supplementIds: z.array(Id).max(1000).optional(), authorityRevision: Revision.optional(),
  executionId: Id.optional(), executionRevision: Revision.optional(), delegationId: Id.optional(), delegationRevision: Revision.optional(),
  /** Frozen budget bucket for this turn. Coordinator-role turns use coordinator; delegated/review/direct work uses the member's own bucket. */
  budgetBucket: z.enum(["coordinator", "member"]).optional(),
  /** reserved is released when the provider never started, charged once it starts, released only by an unstarted preflight result. */
  budgetState: z.enum(["reserved", "charged", "released"]).optional(),
  durationLimitMs: z.number().int().positive().optional(),
  taskId: Id.nullable().optional(), taskRevision: Revision.optional(), reviewTask: z.boolean().optional(),
  /** Tokens the provider reported for this call, and its context window when the tool knows it.
   * `inputTokens` is the provider's input report and may aggregate several model calls. `contextTokens`, when present,
   * is a measured single-call prompt and is the only value used for current-context occupancy. `spentInputTokens` and
   * `spentOutputTokens` are what the whole call consumed, and are absent when the tool did not report it (an unknown, never zero). */
  usage: z.strictObject({ inputTokens: z.number().int().nonnegative(), cachedTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(), contextTokens: z.number().int().nonnegative().optional(), contextWindow: z.number().int().positive().optional(),
    spentInputTokens: z.number().int().nonnegative().optional(), spentOutputTokens: z.number().int().nonnegative().optional() }).optional(),
  state: z.enum(["starting", "running", "succeeded", "failed", "cancelled", "unknown"]),
  failureCode: z.string().max(80).optional(),
});
export const ConversationWorkSchema = z.strictObject({ goal: RoomGoalSchema, authority: WorkItemSchema, tasks: z.array(RoomTaskSchema),
  manualClose: ConversationManualCloseSchema.optional(),
  execution: z.strictObject({rootId:Id,scopeRevision:Revision,evidence:z.array(z.strictObject({operation:z.string().max(16),path:z.string().max(4096),hash:Hash,passed:z.boolean().optional()})).max(512).optional()}).optional(),
  pendingControl: z.strictObject({ kind: z.enum(["pause", "cancel", "fail"]), requestedAt: z.string().datetime() }).optional(),
  supplements: z.array(z.strictObject({ id: Id, messageId: Id, deliveryId: Id, state: z.enum(["pending", "consumed", "undelivered"]), authorityRevision: Revision, consumedTurnId: Id.nullable() })).optional(),
  pendingSupplementState: z.enum(["waiting_user", "ready_for_user"]).optional(),
  resultMessageId: Id.nullable().optional(), resultRevision: Revision.optional(),
  requiresAcceptance: z.boolean().optional(),
  conversationSuspendedState: z.enum(["active", "queued", "waiting_user", "ready_for_user"]).optional(),
  workSuspendedState: z.enum(["active", "queued", "waiting_user", "ready_for_user"]).optional(),
  taskInputs: z.record(Id, z.strictObject({ request: z.string().min(1).max(16000), parentTaskId: Id.nullable(), inputMessageIds: z.array(Id).max(1000), resultMessageId: Id.nullable(), depth: z.number().int().min(1).max(3), dispatchMessageId: Id.nullable(),
    /** A failed execution or review the coordinator has not resolved yet; cleared by rework. */
    failure: z.strictObject({ taskRevision: Revision, stage: z.enum(["execute", "review"]), noticeMessageId: Id.nullable(), code: z.string().max(80).optional() }).optional(),
    /** Recovered from a waiting step while a user supplement still needs coordinator consumption. */
    awaitingSupplement: z.literal(true).optional(),
    /** The user cancelled this task's session decision; pending supplements wait for explicit resume. */
    cancelledDecision: z.literal(true).optional() })).optional(),
  closingMessageId: Id.nullable().optional(),
  closingEvidenceIds: z.array(Id).max(100).optional(),
  retiredClosingMessageIds: z.array(Id).max(100).optional(),
  reviewSnapshots: z.array(z.strictObject({ closingMessageId: Id, taskId: Id, task: RoomTaskSchema, dispatchMessageId: Id.nullable() })).max(32).optional(),
});
export function assertHistoryGrantExpansion(previous: HistoryGrant, next: HistoryGrant): void {
  HistoryGrantSchema.parse(previous); HistoryGrantSchema.parse(next);
  if (previous.conversationId !== next.conversationId || previous.recipientParticipantId !== next.recipientParticipantId || previous.epoch !== next.epoch) throw new Error("history grant identity changed");
  if (next.scopeRevision <= previous.scopeRevision || next.boundarySequence < previous.boundarySequence) throw new Error("history grant must expand at a newer scope revision");
  const selected = new Set(next.selectedMessageIds); if (!previous.selectedMessageIds.every(id => selected.has(id))) throw new Error("history grant cannot shrink selected messages");
  if (previous.summaryRef !== null && previous.summaryRef !== next.summaryRef) throw new Error("history grant cannot remove its summary");
  if (!previous.sourceRefs.every(ref => next.sourceRefs.includes(ref))) throw new Error("history grant cannot shrink source refs");
}
/** Which user request roots the next conversation continue may restore by default.
 * Absent on legacy records; an empty rootMessageIds means the current request has no resumable pause. */
export const ConversationResumeScopeSchema = z.strictObject({
  pauseRequestId: Id.optional(),
  rootMessageIds: z.array(Id).max(32),
  foregroundRootMessageId: Id.nullable(),
}).superRefine((scope, ctx) => {
  if (new Set(scope.rootMessageIds).size !== scope.rootMessageIds.length) ctx.addIssue({ code: "custom", path: ["rootMessageIds"], message: "duplicate resume root" });
});
export const ConversationSchema = z.strictObject({
  schemaVersion: z.literal(CONVERSATION_SCHEMA_VERSION), id: Id, workspaceId: Id, title: Text,
  /** The title was derived automatically; the coordinator may replace it with a short summary on the first request. */
  titleAuto: z.boolean().optional(),
  permissionMode: ConversationPermissionModeSchema.optional(),
  /** Whether commands members run may reach the network. Absent: on for workspace write, off for read-only; full access is always on. */
  commandNetwork: z.boolean().optional(),
  /** Ask the person before each change or command; members may override. */
  confirmChanges: z.boolean().optional(),
  approvals: z.array(ConversationApprovalSchema).max(200).optional(),
  questions: z.array(ConversationQuestionSchema).max(200).optional(),
  /** How long each new request may run, all its calls together. Absent: the 30-minute default. */
  requestDurationMs: z.number().int().min(300000).max(1800000).optional(),
  state: z.enum(["active", "paused", "deleted"]), primaryParticipantId: Id, primaryRevision: Revision, primaryCoordination: z.boolean().optional(),
  /** Let the primary coordinator decide which selected members actually take part. Absent: off. */
  coordinatorAutoParticipation: z.boolean().optional(),
  /** Continue a member's native session when its service route changes (credentials, endpoint or
   * account), instead of refusing the call. Absent: off; credentials alone keep the session either way. */
  rebindOnRouteChange: z.boolean().optional(),
  pendingControl: z.strictObject({ kind: z.enum(["pause", "delete"]), requestId: Id, requestedAt: z.string().datetime(), state: z.enum(["stopping", "waiting_reconcile"]) }).optional(),
  participants: z.array(ConversationParticipantSchema).min(1), historyGrants: z.array(HistoryGrantSchema),
  providerSessionBindings: z.array(ProviderSessionBindingSchema),
  dispatchGrants: z.array(ConversationDispatchGrantSchema).max(1000).optional(),
  resumeScope: ConversationResumeScopeSchema.optional(),
  historyRecoveries: z.array(ConversationHistoryRecoverySchema).optional(),
  executionRootId: Id.nullable(), executionEpoch: z.number().int().positive(), revision: Revision,
  executionPending: z.strictObject({requestId:Id,reason:z.enum(["configure","apply"]),requestHash:Hash,wasFrozen:z.boolean()}).optional(),
  executionReceipts: z.array(z.strictObject({requestId:Id,requestHash:Hash,result:z.union([
    z.strictObject({root:ExecutionRootSchema,permissionsReset:z.literal(true),executionEpoch:z.number().int().positive()}),
    z.strictObject({rootId:Id,token:Hash,requestId:Id,applied:z.literal(true),sourceIndexUnchanged:z.literal(true)})
  ])})).max(1000).optional(),
  executionRoot: ExecutionRootSchema.optional(),
  transport: ConversationTransportSchema.optional(),
  attachments: z.array(ConversationAttachmentSchema).optional(),
  turns: z.array(ConversationTurnSchema).optional(), work: z.array(ConversationWorkSchema).optional(),
  executions: z.array(ConversationExecutionSchema).optional(),
}).superRefine((conversation, ctx) => {
  const enabled = conversation.participants.filter(p => p.enabled);
  if (enabled.length > 32) ctx.addIssue({ code: "custom", path: ["participants"], message: "conversation allows at most 32 enabled participants" });
  if (enabled.length === 0) ctx.addIssue({ code: "custom", path: ["participants"], message: "active conversation requires one enabled participant" });
  if (!enabled.some(p => p.id === conversation.primaryParticipantId)) ctx.addIssue({ code: "custom", path: ["primaryParticipantId"], message: "primary must be enabled" });
  if (new Set(conversation.participants.map(p => p.id)).size !== conversation.participants.length) ctx.addIssue({ code: "custom", path: ["participants"], message: "duplicate participant" });
  if (new Set(conversation.historyGrants.map(g => g.id)).size !== conversation.historyGrants.length) ctx.addIssue({ code: "custom", path: ["historyGrants"], message: "duplicate history grant" });
  if (new Set(conversation.providerSessionBindings.map(b => `${b.participantId}:${b.channel}:${b.epoch}:${b.executionEpoch??0}`)).size !== conversation.providerSessionBindings.length) ctx.addIssue({ code: "custom", path: ["providerSessionBindings"], message: "duplicate provider session binding epoch" });
  for (const binding of conversation.providerSessionBindings) {
    const participant = conversation.participants.find(p => p.id === binding.participantId);
    if (binding.conversationId !== conversation.id || binding.workspaceId !== conversation.workspaceId || !participant || binding.epoch > participant.sessionEpoch || participant.configHash === null || (binding.epoch === participant.sessionEpoch && participant.configHash !== binding.profileHash)) ctx.addIssue({ code: "custom", path: ["providerSessionBindings"], message: "provider session binding scope or profile mismatch" });
  }
  for (const grant of conversation.historyGrants) {
    const recipient = conversation.participants.find(p => p.id === grant.recipientParticipantId);
    if (grant.conversationId !== conversation.id || !recipient) ctx.addIssue({ code: "custom", path: ["historyGrants"], message: "history grant scope mismatch" });
    else if (grant.epoch > recipient.sessionEpoch || grant.scopeRevision > conversation.revision || grant.boundarySequence < recipient.joinedSequence || (recipient.leftSequence !== null && grant.boundarySequence > recipient.leftSequence)) ctx.addIssue({ code: "custom", path: ["historyGrants"], message: "history grant crosses participant epoch or revision boundary" });
  }
  for (const work of conversation.work ?? []) {
    if (work.goal.id !== work.authority.id || work.authority.conversationId !== conversation.id || work.tasks.some(task => task.goalId !== work.goal.id)
      || !conversation.participants.some(p => p.id === work.authority.coordinatorParticipantId)) ctx.addIssue({ code: "custom", path: ["work"], message: "work identity or authority scope mismatch" });
    const ids = new Set(work.tasks.map(task => task.id));
    if (ids.size !== work.tasks.length || ids.size > 32 || work.tasks.some(task => task.dependsOn.some(id => !ids.has(id)) || task.ownerId && !conversation.participants.some(p => p.id === task.ownerId) || task.reviewerId && !conversation.participants.some(p => p.id === task.reviewerId))) ctx.addIssue({ code: "custom", path: ["work"], message: "task identity, dependency or participant scope invalid" });
    const visited = new Set<string>(), visiting = new Set<string>();
    const visit = (id: string): boolean => { if (visiting.has(id)) return false; if (visited.has(id)) return true; visiting.add(id); const task = work.tasks.find(task => task.id === id); if (!task || !task.dependsOn.every(visit)) return false; visiting.delete(id); visited.add(id); return true; };
    if (!work.tasks.every(task => visit(task.id))) ctx.addIssue({ code: "custom", path: ["work"], message: "task dependency cycle" });
    for (const [id, input] of Object.entries(work.taskInputs ?? {})) if (!ids.has(id) || input.parentTaskId && !ids.has(input.parentTaskId)) ctx.addIssue({ code: "custom", path: ["work"], message: "task input scope mismatch" });
  }
  if (new Set((conversation.work ?? []).map(work => work.goal.id)).size !== (conversation.work ?? []).length) ctx.addIssue({ code: "custom", path: ["work"], message: "duplicate canonical goal" });
  for (const turn of conversation.turns ?? []) if (!conversation.participants.some(p => p.id === turn.participantId && turn.epoch <= p.sessionEpoch)
    || !conversation.transport?.messages.some(m => m.id === turn.messageId)) ctx.addIssue({ code: "custom", path: ["turns"], message: "turn scope mismatch" });
  const executionIds = new Set<string>(), executionRoots = new Set<string>();
  for (const execution of conversation.executions ?? []) {
    const members = new Set(conversation.participants.map(p => p.id));
    const root = conversation.transport?.messages.find(m => m.id === execution.rootMessageId && !m.senderParticipantId && !m.internal);
    const edges = new Map(execution.delegations.map(edge => [edge.id, edge]));
    const visiting = new Set<string>(), visited = new Set<string>();
    const valid = (id: string): boolean => {
      if (visiting.has(id)) return false;
      if (visited.has(id)) return true;
      const edge = edges.get(id); if (!edge) return false;
      visiting.add(id);
      const children = execution.delegations.filter(e => e.parentId === id).map(e => e.id);
      if (![...edge.dependsOn, ...children].every(valid)) return false;
      visiting.delete(id); visited.add(id); return true;
    };
    const coordinated = root?.routing?.mode === "coordinated" ? root.routing : undefined;
    const rootKey = coordinated ? execution.rootMessageId : `${execution.rootMessageId}:${execution.ownerParticipantId}`;
    const hasMessage = (id: string | null | undefined) => !id || !!conversation.transport?.messages.some(m => m.id === id);
    if (executionIds.has(execution.id) || !execution.superseded && executionRoots.has(rootKey) || !root || !execution.superseded && !(root.effectiveParticipantIds ?? root.addressedParticipantIds).includes(execution.ownerParticipantId) || !members.has(execution.ownerParticipantId) || edges.size !== execution.delegations.length
      || !execution.superseded && coordinated && (execution.ownerParticipantId !== coordinated.coordinatorParticipantId || execution.delegations.some(edge => edge.parentId || edge.depth !== 1
        || edge.ownerParticipantId === coordinated.coordinatorParticipantId && edge.takenOverBy !== coordinated.coordinatorParticipantId
        || edge.takenOverBy !== undefined && edge.takenOverBy !== edge.ownerParticipantId
        || edge.takenOverBy === undefined && !root!.addressedParticipantIds.includes(edge.ownerParticipantId)
        || edge.reviewerParticipantId && edge.reviewerParticipantId !== coordinated.coordinatorParticipantId && !root!.addressedParticipantIds.includes(edge.reviewerParticipantId)))
      || ![execution.resultMessageId, execution.closingMessageId].every(hasMessage)
      || execution.delegations.some(edge => !members.has(edge.ownerParticipantId) || edge.reviewerParticipantId && !members.has(edge.reviewerParticipantId)
        || edge.parentId && !edges.has(edge.parentId) || edge.depth !== (edge.parentId ? (edges.get(edge.parentId)?.depth ?? -1) + 1 : 1)
        || new Set(edge.dependsOn).size !== edge.dependsOn.length || ![edge.dispatchMessageId, edge.resultMessageId, edge.reviewMessageId, ...edge.inputMessageIds].every(hasMessage))
      || !execution.delegations.every(edge => valid(edge.id))) ctx.addIssue({ code: "custom", path: ["executions"], message: "message execution identity, participants or dependency graph invalid" });
    executionIds.add(execution.id); if (!execution.superseded) executionRoots.add(rootKey);
  }
  for (const turn of conversation.turns ?? []) if (turn.executionId) {
    const execution = conversation.executions?.find(e => e.id === turn.executionId), edge = execution?.delegations.find(d => d.id === turn.delegationId);
    const source = conversation.transport?.messages.find(m => m.id === turn.messageId);
    if (turn.workItemId || !execution || turn.executionRevision === undefined || turn.executionRevision > execution.revision
      || (source?.executionId ? source.executionId !== turn.executionId || source.delegationId !== turn.delegationId
        : source?.id !== execution?.rootMessageId || !!turn.delegationId))
      ctx.addIssue({ code: "custom", path: ["turns"], message: "turn execution scope mismatch" });
    // A finished turn of an earlier owner stays valid after the step is handed to someone else.
    const liveTurn = ["starting", "running", "unknown"].includes(turn.state);
    if (turn.delegationId && (!edge || turn.delegationRevision === undefined || turn.delegationRevision > edge.revision
      || liveTurn && (turn.reviewTask ? edge.reviewerParticipantId : edge.ownerParticipantId) !== turn.participantId)
      || !turn.delegationId && liveTurn && execution?.ownerParticipantId !== turn.participantId)
      ctx.addIssue({ code: "custom", path: ["turns"], message: "turn delegation authority mismatch" });
  }
  const attachments = new Map((conversation.attachments ?? []).map(attachment => [attachment.id, attachment]));
  if (attachments.size !== (conversation.attachments ?? []).length) ctx.addIssue({ code: "custom", path: ["attachments"], message: "duplicate attachment" });
  const visited = new Set<string>(), visiting = new Set<string>();
  const validSources = (id: string): boolean => {
    if (visited.has(id)) return true;
    const attachment = attachments.get(id); if (!attachment || visiting.has(id)) return false;
    visiting.add(id);
    if (attachment.source.kind === "derived" && !attachment.source.parentAttachmentIds.every(validSources)) return false;
    visiting.delete(id); visited.add(id); return true;
  };
  for (const attachment of attachments.values()) {
    if (attachment.conversationId !== conversation.id || !validSources(attachment.id)) ctx.addIssue({ code: "custom", path: ["attachments"], message: "attachment scope, source or dependency cycle invalid" });
    const source = attachment.source;
    if (source.kind === "upload" && (source.attachmentId !== attachment.id || source.contentHash !== attachment.contentHash)
      || source.kind === "workspace" && source.workspaceId !== conversation.workspaceId) ctx.addIssue({ code: "custom", path: ["attachments"], message: "attachment source identity mismatch" });
    if (new Set(attachment.permissions.map(p => p.participantId)).size !== attachment.permissions.length
      || attachment.permissions.some(permission => !conversation.participants.some(p => p.id === permission.participantId && permission.epoch <= p.sessionEpoch) || permission.revision !== attachment.permissionRevision)) ctx.addIssue({ code: "custom", path: ["attachments"], message: "attachment permission scope mismatch" });
  }
  const messages = new Map((conversation.transport?.messages ?? []).map(message => [message.id, message]));
  for (const message of messages.values()) {
    if (message.routing) {
      const route = message.routing, effective = message.effectiveParticipantIds;
      const expected = route.mode === "coordinated" ? [route.coordinatorParticipantId] : message.addressedParticipantIds;
      if (message.senderParticipantId || message.internal || route.primaryRevision !== message.primaryRevision || route.primaryRevision > conversation.primaryRevision
        || new Set(message.addressedParticipantIds).size !== message.addressedParticipantIds.length
        || message.addressedParticipantIds.some(id => !conversation.participants.some(p => p.id === id))
        || route.mode === "coordinated" && (!message.addressedParticipantIds.some(id => id !== route.coordinatorParticipantId) && !(route.version === 2 && message.retryOfExecutionId)
          || !conversation.participants.some(p => p.id === route.coordinatorParticipantId)
          || route.version === 2 && route.coordinatorSource !== "primary" && (!message.addressedParticipantIds.includes(route.coordinatorParticipantId)
            || route.coordinatorSource === "first_selected" && message.addressedParticipantIds[0] !== route.coordinatorParticipantId)
          || route.coordinatorAutoParticipation && route.version === 2 && route.coordinatorSource !== "primary")
        || !effective || effective.length !== expected.length || effective.some((id, i) => id !== expected[i])
        || message.deliveries?.some(delivery => !expected.includes(delivery.participantId)))
        ctx.addIssue({ code: "custom", path: ["transport", "messages"], message: "frozen routing or delivery scope mismatch" });
    }
    const execution = message.executionId ? conversation.executions?.find(e => e.id === message.executionId) : undefined;
    if (message.executionId && (!execution || message.workItemId || message.delegationId && !execution.delegations.some(d => d.id === message.delegationId))
      || message.delegationId && !message.executionId) ctx.addIssue({ code: "custom", path: ["transport", "messages"], message: "message execution scope mismatch" });
    if (message.senderParticipantId && (!conversation.participants.some(p => p.id === message.senderParticipantId) || !message.inputMessageIds?.length)
      || message.inputMessageIds?.some(id => !messages.has(id) || messages.get(id)!.sequence >= message.sequence)
      || message.attachmentIds?.some(id => !attachments.has(id))) ctx.addIssue({ code: "custom", path: ["transport", "messages"], message: "message source provenance or attachment scope invalid" });
  }
});
export type Conversation = z.infer<typeof ConversationSchema>;
export const ConversationParticipantInputSchema = z.strictObject({
  profileId: Id,
  name: z.string().trim().min(1).max(160),
  responsibility: Text.optional(),
  /** Provenance only when the fields below were prefilled from a global Agent. */
  sourceAgentId: Id.optional(),
  profile: ConversationProfileSchema.optional(),
  permissionMode: ConversationPermissionModeSchema.optional(),
});
export type ConversationParticipantInput = z.infer<typeof ConversationParticipantInputSchema>;
export const CreateConversationInputSchema = z.strictObject({
  workspaceId: Id, title: Text, titleAuto: z.boolean().optional(), mode: z.enum(["single", "team"]), primaryParticipantIndex: z.number().int().nonnegative(), primaryCoordination: z.boolean().optional(), coordinatorAutoParticipation: z.boolean().optional(),
  permissionMode: ConversationPermissionModeSchema.optional(), confirmedFullAccess: z.boolean().optional(), commandNetwork: z.boolean().optional(), confirmChanges: z.boolean().optional(),
  participants: z.array(ConversationParticipantInputSchema).min(1).max(32),
}).superRefine((input, ctx) => {
  if (input.primaryParticipantIndex >= input.participants.length) ctx.addIssue({ code: "custom", path: ["primaryParticipantIndex"], message: "primary participant index is out of range" });
});
export type CreateConversationInput = z.infer<typeof CreateConversationInputSchema>;
export function assertConversationCreation(input: CreateConversationInput): void {
  const parsed = CreateConversationInputSchema.parse(input);
  const count = parsed.participants.length;
  if (parsed.mode === "single" && count !== 1) throw new Error("single conversation requires exactly one participant");
  if (parsed.mode === "team" && count < 2) throw new Error("team conversation requires at least two participants");
}
