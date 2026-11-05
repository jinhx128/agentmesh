import { z } from "zod";

// Room contracts are pure data: no provider, filesystem, clock or process access.
export const ROOM_SCHEMA_VERSION = 1 as const;
export const ROOM_MAX_ENVELOPE_BYTES = 256 * 1024;
export const ROOM_MAX_ACTIONS = 16;
export const ROOM_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const Text = z.string().min(1);
const Revision = z.number().int().nonnegative();
const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const NullableId = Id.nullable();
const Ids = z.array(Id).refine((ids) => new Set(ids).size === ids.length, "duplicate reference");

export const RoomTaskStateSchema = z.enum([
  "todo", "ready", "running", "waiting_reply", "waiting_dependency", "waiting_user",
  "in_review", "needs_revision", "done", "failed", "cancelled", "interrupted",
]);
export type RoomTaskState = z.infer<typeof RoomTaskStateSchema>;
export const RoomGoalStateSchema = z.enum([
  "queued", "active", "waiting_user", "paused", "ready_for_user", "completed", "cancelled", "failed",
]);
export const RoomTurnStateSchema = z.enum([
  "queued", "starting", "running", "stopping", "succeeded", "failed", "cancelled", "interrupted",
]);
export const RoomWaitingOnSchema = z.strictObject({
  kind: z.enum(["member", "task", "decision", "grant", "action_request", "resource", "material"]), id: Id,
});
export const RoomSourceRefSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("material"), materialId: Id, versionId: Id, contentHash: Hash }),
  z.strictObject({ kind: z.literal("context_entry"), entryId: Id, versionId: Id }),
  z.strictObject({ kind: z.literal("decision"), decisionId: Id }),
  z.strictObject({ kind: z.literal("message"), messageId: Id }),
  z.strictObject({ kind: z.literal("artifact"), artifactVersionId: Id }),
  z.strictObject({ kind: z.literal("trace"), traceId: Id, contentHash: Hash }),
  z.strictObject({ kind: z.literal("self_reported"), locator: Text, reportedBy: Id }),
]);
export type RoomSourceRef = z.infer<typeof RoomSourceRefSchema>;
const Sources = z.array(RoomSourceRefSchema);
const Capability = z.enum(["verified", "declared", "unsupported"]);
export const RoomMemberSchema = z.strictObject({
  id: Id, agentId: Id, name: Text, responsibility: Text, revision: Revision,
  role: z.enum(["coordinator", "specialist"]), enabled: z.boolean(), configVersion: Text,
  capabilities: z.strictObject({ toolsDisabled: Capability, finalText: Capability, cancellation: Capability, textStreaming: Capability }),
});
export const RoomBudgetSchema = z.strictObject({
  maxCalls: z.number().int().min(1), reservedClosingCalls: Revision,
  activeDurationMs: z.number().int().positive(), maxConcurrency: z.number().int().min(1).max(32),
  chargedCalls: Revision, startedCalls: Revision, activeElapsedMs: Revision,
  maxContextBytes: z.number().int().min(1024).max(8 * 1024 * 1024).optional(),
  activeSince: z.iso.datetime().optional(), closingTurnId: Id.optional(),
}).refine((b) => b.reservedClosingCalls <= b.maxCalls && b.startedCalls <= b.chargedCalls && b.chargedCalls <= b.maxCalls, "invalid budget accounting");
export const RoomDeliverySchema = z.strictObject({
  id: Id, kind: z.enum(["proposal", "research", "document", "software", "custom"]), title: Text,
  required: z.boolean(), reviewRequired: z.boolean(),
  state: z.enum(["draft", "in_review", "needs_revision", "ready_for_user", "accepted", "superseded"]),
  acceptedVersionId: NullableId,
}).refine((d) => d.state !== "accepted" || d.acceptedVersionId !== null, "accepted delivery requires a version");
export const RoomGoalSchema = z.strictObject({
  id: Id, revision: Revision, title: Text, request: Text, state: RoomGoalStateSchema,
  generation: z.number().int().positive(), criteriaVersion: z.number().int().positive(),
  criteria: z.array(Text).min(1), deliveries: z.array(RoomDeliverySchema).min(1), budget: RoomBudgetSchema,
  completion: z.strictObject({
    acceptedBy: Id, criteriaVersion: z.number().int().positive(), deliveryVersionIds: Ids, reviewIds: Ids,
    taskIds: Ids, decisionIds: Ids, sequence: Revision,
  }).nullable(),
});
export const RoomAcceptanceEvidenceSchema = z.strictObject({ kind: z.enum(["artifact", "message", "decision"]), id: Id });
export const RoomTaskAcceptanceSchema = z.strictObject({
  acceptedBy: Id, criteria: z.array(Text).min(1), evidence: z.array(RoomAcceptanceEvidenceSchema).min(1), sequence: Revision,
});
export const RoomCompletionConditionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reply"), questionId: Id, responderId: Id }),
  z.strictObject({ kind: z.literal("decision"), decisionId: Id }),
]);
export const RoomTaskSchema = z.strictObject({
  id: Id, goalId: Id, revision: Revision, title: Text, ownerId: NullableId, reviewerId: NullableId,
  reviewBaselineRevision: Revision.default(0), stale: z.boolean().default(false),
  criteria: z.array(Text).min(1), required: z.boolean(),
  waiver: z.strictObject({ acceptedBy: Id, reason: Text }).nullable(),
  acceptance: RoomTaskAcceptanceSchema.nullable(),
  completionCondition: RoomCompletionConditionSchema.nullable().optional(),
  nativeExecution: z.strictObject({ target: Text, settingsPath: Text, registeredCheckId: Id }).optional(),
  executionRequest: z.strictObject({ id: Id, memberId: Id, goalGeneration: Revision, configurationHash: Hash, prompt: Text }).optional(),
  state: RoomTaskStateSchema, suspended: z.boolean(), userPaused: z.boolean().optional(), dependsOn: Ids,
  waitingOn: z.array(RoomWaitingOnSchema), priority: z.number().int(), nextStep: Text.nullable(),
});
/** Execution provenance is not task acceptance or software delivery evidence. */
export const RoomExecutionRefSchema = z.strictObject({
  id: Id, goalId: Id, taskId: Id, memberId: Id,
  kind: z.enum(["restricted", "check", "workflow", "run", "call"]), referenceId: NullableId, targetPath: Text.nullable(),
  state: z.enum(["reserved", "running", "awaiting_current", "succeeded", "failed", "cancelled", "interrupted"]),
  beforeCheckpointId: Hash.nullable(), afterCheckpointId: Hash.nullable(), resultRef: Hash.nullable(),
  dispatchId: Id.optional(),
  createdAt: z.iso.datetime(), endedAt: z.iso.datetime().nullable(),
}).superRefine((execution, ctx) => {
  const issue = (field: string, message: string) => ctx.addIssue({ code: "custom", path: [field], message });
  if (["restricted", "check"].includes(execution.kind) && execution.targetPath === null) issue("targetPath", "restricted execution requires a target path");
  if (execution.referenceId === null && (!["restricted", "check"].includes(execution.kind) || ["running", "awaiting_current", "succeeded"].includes(execution.state))) issue("referenceId", "execution requires an existing reference");
  if (["restricted", "check"].includes(execution.kind) && execution.state === "succeeded") {
    for (const field of ["beforeCheckpointId", "afterCheckpointId", "resultRef"] as const) if (execution[field] === null) issue(field, "successful restricted execution requires captured evidence");
  }
  const terminal = ["succeeded", "failed", "cancelled", "interrupted"].includes(execution.state);
  if (terminal !== (execution.endedAt !== null)) issue("endedAt", "only terminal executions require an end time");
  if (execution.endedAt !== null && Date.parse(execution.endedAt) < Date.parse(execution.createdAt)) issue("endedAt", "execution cannot end before creation");
});
export type RoomExecutionRef = z.infer<typeof RoomExecutionRefSchema>;
export const roomExecutionIsUnresolved = (execution: RoomExecutionRef): boolean => ["reserved", "running", "awaiting_current", "interrupted"].includes(execution.state);
export const RoomTurnSchema = z.strictObject({
  id: Id, memberId: Id, goalId: NullableId, taskId: NullableId,
  purpose: z.enum(["execute", "consult", "review", "coordinate", "direct_reply", "summarize"]),
  attemptId: Id, epoch: Revision, state: RoomTurnStateSchema, contextSnapshotId: Id,
  invocationRef: Hash.nullable().optional(), invocationStartedRef: Hash.nullable().optional(), invocationResultRef: Hash.nullable().optional(), protocolRef: Hash.nullable().optional(),
  repairOfAttemptId: NullableId.optional(), budgetChargedAt: z.iso.datetime().optional(),
  disposition: z.enum(["continue", "wait", "done"]).optional(), nextStep: Text.nullable().optional(), waitingOn: z.array(RoomWaitingOnSchema).optional(),
  completionProposal: z.strictObject({deliveryVersionIds:Ids,goalGeneration:Revision}).optional(),
  reconciliation: z.strictObject({ resolvedBy: Id, resolution: z.enum(["continue", "abandon"]), evidence: Text, sequence: Revision }).nullable().default(null),
  interruptionReason: Text.optional(), recoveryRef: Hash.optional(),
  preflightFailure: z.strictObject({ code: z.enum(["configuration", "capability", "resource", "authentication", "session", "preflight"]), unspawned: z.boolean() }).optional(),
  retryOfTurnId: Id.optional(),
});
export const RoomMessageSchema = z.strictObject({
  id: Id, sequence: Revision, goalId: NullableId, taskId: NullableId, authorId: Id, to: Id,
  body: Text, kind: z.enum(["message", "question", "reply", "handoff", "notification"]),
  inReplyTo: NullableId, turnId: NullableId, contextSnapshotId: NullableId,
  deliveryState: z.enum(["queued", "claimed", "delivered", "responded", "failed", "cancelled"]),
  goalGeneration: z.number().int().positive().nullable(),
});
const ContextKind = z.enum(["material", "fact", "inference", "recommendation"]);
export const RoomContextEntrySchema = z.strictObject({
  id: Id, versionId: Id, revision: Revision, goalId: NullableId, kind: ContextKind,
  taskId: NullableId.default(null), conflictsWith: Sources.default([]), stale: z.boolean().default(false), materialVersionId: NullableId.default(null),
  body: Text, sourceRefs: Sources, state: z.enum(["proposed", "accepted", "rejected", "superseded", "removed"]),
  verification: z.enum(["unverified", "reviewed"]), hardConstraint: z.boolean(), authorId: Id, supersedes: NullableId,
});
export const RoomReferenceEncodingSchema = z.strictObject({
  version: z.literal(1),
  entities: z.array(z.strictObject({
    ref: Id, kind: z.enum(["member", "task", "message", "artifact", "artifact_version", "decision", "decision_request", "grant", "action_request", "material_request"]), id: Id,
  })),
  sources: z.array(z.strictObject({ ref: Id, source: RoomSourceRefSchema })),
}).superRefine((encoding, ctx) => {
  const refs = [...encoding.entities, ...encoding.sources].map(item => item.ref);
  if (new Set(refs).size !== refs.length) ctx.addIssue({ code: "custom", message: "duplicate model reference" });
});
export const RoomContextSnapshotSchema = z.strictObject({
  id: Id, memberId: Id, goalId: NullableId, taskId: NullableId,
  memberRevision: Revision, goalRevision: Revision.nullable(), taskRevision: Revision.nullable(), policyVersion: Revision,
  bodyRef: Hash, sourceRefs: Sources,
  referenceEncoding: RoomReferenceEncodingSchema.optional(),
  reviewTargetId: NullableId.optional(), criteriaVersion: Revision.nullable().optional(),
  sourceFingerprints: z.array(z.strictObject({ key: Text, fingerprint: Hash })).default([]),
  goalGeneration: Revision.nullable().default(null), triggerMessageIds: Ids.default([]), inputFingerprint: Hash.nullable().default(null), policyHash: Hash.nullable().default(null), createdAt: z.iso.datetime().nullable().default(null),
  inputRefs: z.array(z.strictObject({ ref: Text, layer: z.enum(["room", "goal", "task", "member"]), contentHash: Hash, mandatory: z.boolean(), start: Revision, end: Revision })).default([]),
  redactions: z.array(z.strictObject({ start: Revision, end: Revision, reason: Text })).default([]),
  omitted: z.array(z.strictObject({ ref: Text, reason: z.enum(["updated_after_start", "budget", "out_of_scope", "removed", "secret_redacted", "source_changed", "not_accepted"]) })),
  provenanceComplete: z.boolean(), hostContext: z.enum(["unknown", "captured", "none"]), inputBytes: Revision,
  tokenUsage: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("unknown"), value: z.null() }),
    z.strictObject({ kind: z.literal("actual"), value: Revision }),
    z.strictObject({ kind: z.literal("estimated"), value: Revision }),
  ]),
});
export const RoomArtifactVersionSchema = z.strictObject({
  id: Id, artifactId: Id, goalId: Id, taskId: Id, authorId: Id, turnId: NullableId, contextSnapshotId: NullableId,
  baseVersion: NullableId, branch: z.boolean(), title: Text, format: z.enum(["md", "txt", "json"]),
  bodyRef: Hash, contentHash: Hash, sourceRefs: Sources, stale: z.boolean(),
  executionStatus: z.enum(["unexecuted", "verified_files"]).optional(), containsExampleCode: z.boolean().optional(),
  executionBinding: z.strictObject({ executionId: Id, targetPath: Text, checkpointId: Hash, checkId: Id, checkResultRef: Hash }).optional(),
});
export const RoomReviewTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("artifact"), artifactVersionId: Id }),
  z.strictObject({ kind: z.literal("workspace"), checkpointId: Id, checkResultIds: Ids }),
]);
export const RoomReviewSchema = z.strictObject({
  id: Id, goalId: Id, taskId: Id, reviewerId: Id, artifactVersionId: Id, criteriaVersion: z.number().int().positive(),
  assignmentRevision: Revision,
  turnId: NullableId.optional(), contextSnapshotId: NullableId.optional(), stale: z.boolean().optional(),
  verdict: z.enum(["pass", "revise"]), findings: z.array(Text), sourceRefs: Sources,
});
export const RoomDecisionRequestSchema = z.strictObject({
  id: Id, goalId: Id, revision: Revision, question: Text, options: z.array(Text).min(1),
  required: z.boolean(), state: z.enum(["pending", "resolved", "cancelled"]), blockedTaskIds: Ids,
  resolution: Text.nullable(), resolvedBy: NullableId,
});
const DecisionScope = z.enum(["work_method", "task_allocation", "document_structure", "user_scope"]);
export const RoomDecisionSchema = z.strictObject({
  id: Id, goalId: Id, scope: DecisionScope, statement: Text, adoptedBy: Id, sourceRefs: Sources, supersedes: NullableId,
});
export const RoomGrantSchema = z.strictObject({
  id: Id, goalId: Id, revision: Revision, capability: z.enum(["material.read", "decision.adopt", "task.manage", "artifact.accept", "workspace.write", "check.execute", "workflow.dispatch"]),
  object: Text, memberId: NullableId, maxUses: z.number().int().positive(), used: Revision,
  expiresAt: z.iso.datetime().nullable(), state: z.enum(["active", "revoked", "exhausted"]),
});
export const RoomActionRequestSchema = z.strictObject({
  id: Id, revision: Revision, goalId: Id, goalGeneration: z.number().int().positive(), requesterId: Id, taskId: NullableId,
  capability: RoomGrantSchema.shape.capability, object: Text, actionRef: Id, reason: Text,
  state: z.enum(["pending", "granted", "rejected", "cancelled", "expired"]), grantId: NullableId, resolvedBy: NullableId, resolution: Text.nullable(),
});
export const RoomControlRequestSchema = z.strictObject({
  id: Id, revision: Revision, requestedBy: Id, reason: Text, goalId: NullableId, goalGeneration: z.number().int().positive().nullable(),
  operation: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("member.disable"), memberId: Id, reassignTo: NullableId }),
    z.strictObject({ type: z.literal("coordinator.handoff"), fromMemberId: NullableId, toMemberId: Id }),
    z.strictObject({ type: z.literal("task.assign"), taskId: Id, ownerId: Id, reviewerId: NullableId }),
    z.strictObject({ type: z.literal("task.pause"), taskId: Id }),
    z.strictObject({ type: z.enum(["goal.pause", "goal.cancel"]), goalId: Id }),
    z.strictObject({ type: z.literal("room.archive") }),
  ]),
  affectedTaskIds: Ids, waitingTurns: z.array(z.strictObject({ turnId: Id, epoch: Revision })),
  state: z.enum(["waiting_stop", "waiting_reconcile", "waiting_assignment", "applied", "cancelled"]),
});
export const RoomMaterialRequestSchema = z.strictObject({
  id: Id, goalId: Id, goalGeneration: z.number().int().positive(), memberId: Id, taskId: NullableId,
  clientRequestId: NullableId.default(null), missingLocator: Text.nullable().default(null),
  reader: z.strictObject({ pid: z.number().int().positive(), host: Text, start: Text.nullable() }).nullable().default(null),
  revision: Revision.default(0), shareWithGoal: z.boolean().default(false),
  locator: Text, purpose: Text, grantId: NullableId,
  state: z.enum(["pending", "reading", "completed", "failed", "cancelled"]), resultVersionId: NullableId, error: Text.nullable(),
});
export const RoomMaterialVersionSchema = z.strictObject({
  id: Id, requestId: Id, goalId: Id, locator: Text, readAt: z.iso.datetime(), contentHash: Hash, bodyRef: Hash, bytes: Revision,
});

export const RoomActionSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("execution.request"), taskId: Id, prompt: z.string().min(1).max(262144) }),
  z.strictObject({ type: z.literal("message.send"), to: Id, taskId: Id.optional(), body: Text, inReplyTo: Id.optional() }),
  z.strictObject({ type: z.literal("task.propose"), title: Text, ownerId: Id.optional(), dependsOn: Ids, criteria: z.array(Text).min(1) }),
  z.strictObject({ type: z.literal("task.update"), taskId: Id, expectedRevision: Revision, state: RoomTaskStateSchema, reason: Text, evidence: z.array(RoomAcceptanceEvidenceSchema).optional() }),
  z.strictObject({ type: z.literal("task.assign"), taskId: Id, expectedRevision: Revision, ownerId: Id, reviewerId: Id.optional() }),
  z.strictObject({ type: z.literal("task.dependencies.update"), taskId: Id, expectedRevision: Revision, dependsOn: Ids }),
  z.strictObject({ type: z.literal("context.propose"), taskId: Id.optional(), kind: ContextKind, body: Text, sourceRefs: Sources, conflictsWith: Sources.optional() }),
  z.strictObject({ type: z.literal("material.request"), requestId: Id, locator: Text, purpose: Text, taskId: Id.optional() }),
  z.strictObject({ type: z.literal("artifact.submit"), taskId: Id, artifactId: Id.optional(), baseVersion: Id.optional(), title: Text, format: z.enum(["md", "txt", "json"]), body: Text, sourceRefs: Sources, containsExampleCode: z.boolean().optional() }),
  z.strictObject({ type: z.literal("review.submit"), taskId: Id, target: RoomReviewTargetSchema, criteriaVersion: z.number().int().positive(), verdict: z.enum(["pass", "revise"]), findings: z.array(Text), sourceRefs: Sources }),
  z.strictObject({ type: z.literal("check.request"), taskId: Id, registeredCheckId: Id, checkpointId: Id }),
  z.strictObject({ type: z.literal("decision.record"), scope: DecisionScope, statement: Text, sourceRefs: Sources, supersedes: Id.optional() }),
  z.strictObject({ type: z.literal("decision.request"), question: Text, options: z.array(Text).min(1), recommendation: Text.optional(), blockedTaskIds: Ids }),
  z.strictObject({ type: z.literal("goal.propose_completion"), deliveryVersionIds: Ids }),
]);
export type RoomAction = z.infer<typeof RoomActionSchema>;
export const RoomTurnResultSchema = z.strictObject({
  schemaVersion: z.literal(ROOM_SCHEMA_VERSION), message: z.string(),
  actions: z.array(z.strictObject({ id: Id, action: RoomActionSchema })).max(ROOM_MAX_ACTIONS),
  nextStep: Text.nullable(), waitingOn: z.array(RoomWaitingOnSchema), disposition: z.enum(["continue", "wait", "done"]),
}).superRefine((result, ctx) => {
  if (new Set(result.actions.map((a) => a.id)).size !== result.actions.length) {
    ctx.addIssue({ code: "custom", path: ["actions"], message: "duplicate action id" });
  }
});
export type RoomTurnResult = z.infer<typeof RoomTurnResultSchema>;
export function parseRoomTurnResult(text: string, scope: { goalId: string | null }): RoomTurnResult {
  if (new TextEncoder().encode(text).byteLength > ROOM_MAX_ENVELOPE_BYTES) throw new Error("envelope bytes exceed limit");
  // Parse the entire verified final-answer channel; never search logs for JSON.
  const result = RoomTurnResultSchema.parse(JSON.parse(text));
  if (scope.goalId === null && (result.actions.length || result.disposition !== "done" || result.waitingOn.length || result.nextStep !== null)) {
    throw new Error("a direct reply without a goal cannot schedule collaboration");
  }
  return result;
}

export const RoomUserCommandSchema = z.union([
  RoomActionSchema,
  z.strictObject({ type: z.literal("goal.create"), title: Text, request: Text, criteria: z.array(Text).min(1), deliveries: z.array(RoomDeliverySchema).min(1) }),
  z.strictObject({ type: z.enum(["goal.pause", "goal.resume", "goal.cancel"]), goalId: Id }),
  z.strictObject({ type: z.enum(["task.pause", "task.resume"]), taskId: Id }),
  z.strictObject({ type: z.literal("task.waive"), taskId: Id, expectedRevision: Revision, reason: Text }),
  z.strictObject({ type: z.literal("task.accept"), taskId: Id, expectedRevision: Revision, evidence: z.array(RoomAcceptanceEvidenceSchema).min(1) }),
  z.strictObject({ type: z.literal("task.edit"), taskId: Id, expectedRevision: Revision, title: Text, priority: z.number().int(), criteria: z.array(Text).min(1) }),
  z.strictObject({ type: z.literal("task.completion.set"), taskId: Id, expectedRevision: Revision, condition: RoomCompletionConditionSchema.nullable() }),
  z.strictObject({ type: z.literal("budget.update"), goalId: Id, expectedRevision: Revision, maxCalls: z.number().int().positive(), activeDurationMs: z.number().int().positive(), maxConcurrency: z.number().int().min(1).max(32), maxContextBytes: z.number().int().min(1024).max(8 * 1024 * 1024).optional() }),
  z.strictObject({ type: z.literal("member.add"), agentId: Id, name: Text, responsibility: Text }),
  z.strictObject({ type: z.literal("member.edit"), memberId: Id, expectedRevision: Revision, name: Text, responsibility: Text }),
  z.strictObject({ type: z.literal("member.disable"), memberId: Id, reassignTo: Id.optional() }),
  z.strictObject({ type: z.literal("coordinator.handoff"), memberId: Id }),
  z.strictObject({ type: z.literal("context.add"), goalId: NullableId, kind: ContextKind, body: Text, hardConstraint: z.boolean(), sourceRefs: Sources, conflictsWith: Sources.optional() }),
  z.strictObject({ type: z.enum(["context.accept", "context.reject", "context.remove", "context.promote"]), entryId: Id, expectedRevision: Revision }),
  z.strictObject({ type: z.literal("context.revise"), entryId: Id, expectedRevision: Revision, body: Text, sourceRefs: Sources, conflictsWith: Sources.optional() }),
  z.strictObject({ type: z.literal("decision.respond"), decisionId: Id, expectedRevision: Revision, resolution: Text }),
  z.strictObject({ type: z.literal("grant.create"), goalId: Id, capability: RoomGrantSchema.shape.capability, object: Text, memberId: NullableId, maxUses: z.number().int().positive(), expiresAt: z.iso.datetime().nullable(), requestId: Id.optional() }),
  z.strictObject({ type: z.literal("grant.revoke"), grantId: Id }),
  z.strictObject({ type: z.literal("action_request.reject"), requestId: Id, expectedRevision: Revision, reason: Text }),
  z.strictObject({ type: z.literal("view_cursor.update"), sequence: Revision }),
  z.strictObject({ type: z.literal("artifact.accept"), goalId: Id, deliveryId: Id, versionId: Id, expectedRevision: Revision }),
  z.strictObject({ type: z.literal("turn.reconcile"), turnId: Id, resolution: z.enum(["continue", "abandon"]), evidence: Text }),
  z.strictObject({ type: z.literal("turn.retry"), turnId: Id, expectedEpoch: z.number().int().positive() }),
  z.strictObject({ type: z.literal("turn.interrupt"), turnId: Id, expectedEpoch: z.number().int().positive(), body: Text }),
  z.strictObject({ type: z.enum(["room.archive", "room.restore"]) }),
  z.strictObject({ type: z.literal("room.output.configure"), expectedOutputPath: Text, outputPath: Text }),
]);
export type RoomUserCommand = z.infer<typeof RoomUserCommandSchema>;
export const RoomCommandRequestSchema = z.strictObject({
  idempotencyKey: Id, goalId: NullableId, goalGeneration: z.number().int().positive().nullable(), command: RoomUserCommandSchema,
}).refine((r) => (r.goalId === null) === (r.goalGeneration === null), "request goal generation mismatch");
export const RoomActionReceiptSchema = z.strictObject({
  id: Id, attemptId: NullableId, actionId: Id, status: z.enum(["accepted", "rejected", "unsupported", "skipped"]),
  revision: Revision, entityId: NullableId, entityRevision: Revision.nullable(), reason: z.string(),
  failureCode: z.enum(["stale_revision"]).optional(),
});
export const ROOM_WAKE_EVENTS = {
  "goal.activated": "coordinator", "task.ready": "owner", "artifact.in_review": "reviewer",
  "review.revise": "owner", "delivery.ready": "coordinator", "dependency.resolved": "waiters",
  "message.received": "recipient", "material.completed": "waiters", "decision.resolved": "waiters",
  "task.proposed": "coordinator", "turn.continue": "member",
} as const;
export const RoomOutboxItemSchema = z.strictObject({
  id: Id, eventId: Id, goalId: Id, goalGeneration: z.number().int().positive(), memberId: Id,
  taskId: NullableId, objectId: Id, objectVersion: Text.nullable(), cause: z.enum(Object.keys(ROOM_WAKE_EVENTS) as [keyof typeof ROOM_WAKE_EVENTS, ...(keyof typeof ROOM_WAKE_EVENTS)[]]),
  state: z.enum(["queued", "claimed", "delivered", "responded", "cancelled", "failed"]),
  turnId: NullableId.optional(),
});
export const RoomEventSchema = z.strictObject({
  id: Id, sequence: z.number().int().positive(), revision: z.number().int().positive(), at: z.iso.datetime(),
  type: z.enum(["goal.activated", "task.ready", "artifact.in_review", "review.revise", "delivery.ready", "dependency.resolved", "message.received", "material.completed", "material.changed", "decision.resolved", "room.created", "room.archived", "room.restored", "room.configured", "member.changed", "goal.changed", "task.changed", "turn.changed", "execution.changed", "message.sent", "context.changed", "artifact.submitted", "review.submitted", "decision.requested", "grant.changed", "budget.changed", "command.rejected", "control.requested", "control.changed", "action_request.changed", "task.proposed", "turn.continue"]),
  goalId: NullableId, actorId: Id, entityId: Id, message: z.string(),
});
export const RoomViewCursorSchema = z.strictObject({ sequence: Revision });
const RoomSchema = z.strictObject({
  id: Id, title: Text, workspacePath: Text, outputPath: Text, revision: Revision,
  outputAnchor: z.strictObject({ dev: Revision, ino: Revision }).optional(),
  creationRequestHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  state: z.enum(["open", "archived"]), currentGoalId: NullableId, coordinatorId: NullableId, viewSequence: Revision, sequence: Revision,
});
const RoomStateDataSchema = z.strictObject({
  schemaVersion: z.literal(ROOM_SCHEMA_VERSION), room: RoomSchema, members: z.array(RoomMemberSchema).min(1),
  goals: z.array(RoomGoalSchema), tasks: z.array(RoomTaskSchema), turns: z.array(RoomTurnSchema),
  messages: z.array(RoomMessageSchema), contextEntries: z.array(RoomContextEntrySchema), contextSnapshots: z.array(RoomContextSnapshotSchema),
  artifactVersions: z.array(RoomArtifactVersionSchema), reviews: z.array(RoomReviewSchema), decisions: z.array(RoomDecisionRequestSchema),
  recordedDecisions: z.array(RoomDecisionSchema), grants: z.array(RoomGrantSchema),
  materialRequests: z.array(RoomMaterialRequestSchema), materialVersions: z.array(RoomMaterialVersionSchema),
  outbox: z.array(RoomOutboxItemSchema), receipts: z.array(RoomActionReceiptSchema),
  controlRequests: z.array(RoomControlRequestSchema).default([]), actionRequests: z.array(RoomActionRequestSchema).default([]),
  executions: z.array(RoomExecutionRefSchema).default([]),
});
export type RoomState = z.infer<typeof RoomStateDataSchema>;
const liveGoal = (state: string) => ["active", "waiting_user", "paused", "ready_for_user"].includes(state);
const activeTurn = (state: string) => ["starting", "running", "stopping"].includes(state);

export const RoomStateSchema = RoomStateDataSchema.superRefine((s, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  for (const [key, values] of Object.entries(s)) {
    if (!Array.isArray(values)) continue;
    const keys = values.map((v) => "versionId" in v ? v.versionId : v.id);
    if (new Set(keys).size !== keys.length) issue([key], "duplicate entity id");
  }
  const members = new Map(s.members.map((m) => [m.id, m]));
  if (members.has("user")) issue(["members"], "user is a reserved actor identity");
  const goals = new Map(s.goals.map((g) => [g.id, g]));
  const tasks = new Map(s.tasks.map((t) => [t.id, t]));
  const versions = new Map(s.artifactVersions.map((v) => [v.id, v]));
  const snapshots = new Map(s.contextSnapshots.map((v) => [v.id, v]));
  if (s.room.viewSequence > s.room.sequence) issue(["room", "viewSequence"], "view cursor exceeds committed event sequence");
  const coordinator = s.room.coordinatorId ? members.get(s.room.coordinatorId) : undefined;
  if (s.room.coordinatorId ? (!coordinator?.enabled || coordinator.role !== "coordinator" || s.members.filter((m) => m.role === "coordinator").length !== 1)
    : (s.members.some((m) => m.role === "coordinator") || s.goals.some((g) => liveGoal(g.state) && g.state !== "paused"))) issue(["room", "coordinatorId"], "one enabled coordinator or paused coordinator vacancy required");
  const current = s.goals.filter((g) => liveGoal(g.state));
  if (current.length > 1 || (current[0]?.id ?? null) !== s.room.currentGoalId) issue(["room", "currentGoalId"], "only one current live goal permitted");
  if (s.room.state === "archived" && (current.length || s.turns.some((t) => activeTurn(t.state) || t.state === "queued"))) issue(["room", "state"], "archived room cannot have live work");
  const scope = (goalId: string | null, taskId: string | null, path: (string | number)[]) => {
    if (goalId !== null && !goals.has(goalId)) issue(path, "missing goal");
    if (taskId !== null && (!tasks.has(taskId) || tasks.get(taskId)?.goalId !== goalId)) issue(path, "missing or cross-goal task");
  };
  const actor = (id: string, path: (string | number)[], user = false) => {
    if (!(user && id === "user") && !members.has(id)) issue(path, "unknown member");
  };
  s.executions.forEach((execution, i) => {
    const p = ["executions", i];
    scope(execution.goalId, execution.taskId, p); actor(execution.memberId, p);
  });
  const sources = (refs: RoomSourceRef[], goalId: string | null, path: (string | number)[], promoted = false) => {
    for (const ref of refs) {
      if (ref.kind === "context_entry") {
        const source = s.contextEntries.find((v) => v.id === ref.entryId && v.versionId === ref.versionId);
        if (!source || (!promoted && source.goalId !== null && source.goalId !== goalId)) issue(path, "missing or cross-goal context source");
      } else if (ref.kind === "material") {
        const source = s.materialVersions.find((v) => v.id === ref.versionId && v.requestId === ref.materialId);
        if (!source || source.contentHash !== ref.contentHash || (!promoted && source.goalId !== goalId)) issue(path, "missing, changed or cross-goal material source");
      } else if (ref.kind === "decision" || ref.kind === "message") {
        const source = ref.kind === "decision" ? s.recordedDecisions.find((v) => v.id === ref.decisionId) : s.messages.find((v) => v.id === ref.messageId);
        if (!source || (!promoted && source.goalId !== goalId)) issue(path, "missing or cross-goal discussion source");
      } else if (ref.kind === "artifact") {
        const source = versions.get(ref.artifactVersionId);
        if (!source || (!promoted && source.goalId !== goalId)) issue(path, "missing or cross-goal artifact source");
      } else if (ref.kind === "self_reported") actor(ref.reportedBy, path, true);
      else issue(path, "native tool trace sources unsupported until tool capability is enabled");
    }
  };
  const waitRefs = (refs: z.infer<typeof RoomWaitingOnSchema>[], goalId: string, path: (string | number)[]) => {
    for (const ref of refs) {
      if (ref.kind === "member") actor(ref.id, path);
      else if (ref.kind === "task") scope(goalId, ref.id, path);
      else if (ref.kind !== "resource") {
        const list = ref.kind === "decision" ? s.decisions : ref.kind === "grant" ? s.grants : ref.kind === "action_request" ? s.actionRequests : s.materialRequests;
        if (!list.some((v) => v.id === ref.id && v.goalId === goalId)) issue(path, "missing or cross-goal wait target");
      }
    }
  };
  s.tasks.forEach((t, i) => {
    const p = ["tasks", i];
    scope(t.goalId, null, p);
    if (t.ownerId !== null) actor(t.ownerId, p);
    if (t.reviewerId !== null) actor(t.reviewerId, p);
    if (t.ownerId !== null && t.ownerId === t.reviewerId) issue(p, "reviewer must be independent");
    if (t.reviewBaselineRevision > t.revision) issue(p, "review baseline exceeds task revision");
    const condition = t.completionCondition;
    if (condition?.kind === "reply" && !s.messages.some(m => m.id === condition.questionId && m.goalId === t.goalId && m.taskId === t.id && m.to === condition.responderId)) issue(p, "completion question scope mismatch");
    if (condition?.kind === "decision" && !s.decisions.some(d => d.id === condition.decisionId && d.goalId === t.goalId && d.blockedTaskIds.includes(t.id))) issue(p, "completion decision scope mismatch");
    if (t.waiver) actor(t.waiver.acceptedBy, p, true);
    if (t.state === "done" && !t.acceptance) issue(p, "done task requires acceptance evidence");
    if (t.acceptance) {
      actor(t.acceptance.acceptedBy, p, true);
      if (t.acceptance.sequence > s.room.sequence) issue(p, "acceptance beyond committed sequence");
      if (JSON.stringify(t.acceptance.criteria) !== JSON.stringify(t.criteria)) issue(p, "acceptance criteria mismatch");
      for (const ref of t.acceptance.evidence) {
        const target = ref.kind === "artifact" ? versions.get(ref.id)
          : ref.kind === "message" ? s.messages.find((m) => m.id === ref.id)
            : s.recordedDecisions.find((d) => d.id === ref.id) ?? s.decisions.find((d) => d.id === ref.id && d.state === "resolved");
        if (!target || target.goalId !== t.goalId) issue(p, "missing or cross-goal task acceptance evidence");
      }
    }
    for (const id of t.dependsOn) {
      scope(t.goalId, id, p);
      if (id === t.id) issue(p, "self dependency");
    }
    waitRefs(t.waitingOn, t.goalId, p);
    const ownerTurns = s.turns.filter((turn) => turn.taskId === t.id && turn.purpose === "execute" && activeTurn(turn.state));
    if (t.state === "running" && (ownerTurns.length !== 1 || ownerTurns[0]?.memberId !== t.ownerId)) issue(p, "running task requires one active owner turn");
    if (t.state !== "running" && ownerTurns.length) issue(p, "non-running task cannot hold an owner turn");
  });
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return false;
    if (visited.has(id)) return true;
    visiting.add(id);
    for (const dependency of tasks.get(id)?.dependsOn ?? []) if (!visit(dependency)) return false;
    visiting.delete(id); visited.add(id); return true;
  };
  if (s.tasks.some((t) => !visit(t.id))) issue(["tasks"], "cyclic dependency");
  const activeMembers = new Set<string>();
  const attempts = new Set<string>();
  s.turns.forEach((t, i) => {
    const p = ["turns", i];
    actor(t.memberId, p); scope(t.goalId, t.taskId, p);
    if(t.waitingOn?.length) {if(t.goalId)waitRefs(t.waitingOn,t.goalId,p);else issue(p,"direct reply cannot wait for collaboration");}
    if (t.reconciliation) {
      actor(t.reconciliation.resolvedBy, p, true);
      if (t.state !== "interrupted" || t.reconciliation.sequence > s.room.sequence) issue(p, "invalid turn reconciliation");
    }
    const snapshot = snapshots.get(t.contextSnapshotId);
    if (!snapshot || snapshot.memberId !== t.memberId || snapshot.goalId !== t.goalId || snapshot.taskId !== t.taskId) issue(p, "turn context scope mismatch");
    if (attempts.has(t.attemptId)) issue(p, "duplicate attempt");
    if(t.retryOfTurnId) {
      const prior=s.turns.slice(0,i).find(v=>v.id===t.retryOfTurnId);
      if(!prior||prior.memberId!==t.memberId||prior.goalId!==t.goalId||prior.taskId!==t.taskId||prior.purpose!==t.purpose||!prior.preflightFailure?.unspawned||prior.state!=="failed"||s.turns.filter(v=>v.retryOfTurnId===t.retryOfTurnId).length!==1)issue(p,"invalid unspawned retry origin");
    }
    if(t.preflightFailure?.unspawned&&(t.invocationStartedRef||t.invocationResultRef))issue(p,"unspawned preflight cannot have process evidence");
    attempts.add(t.attemptId);
    if ((t.goalId === null) !== (t.purpose === "direct_reply") || (t.goalId === null && t.taskId !== null)) issue(p, "direct reply must have no goal or task");
    if (activeTurn(t.state) || t.state === "queued") {
      if (activeMembers.has(t.memberId)) issue(p, "member already has an active turn");
      activeMembers.add(t.memberId);
      if (t.goalId !== null && !liveGoal(goals.get(t.goalId)?.state ?? "")) issue(p, "active turn cannot belong to terminal or queued goal");
    }
  });
  s.contextSnapshots.forEach((v, i) => {
    const p = ["contextSnapshots", i]; actor(v.memberId, p); scope(v.goalId, v.taskId, p); sources(v.sourceRefs, v.goalId, p);
    if ((v.goalId === null) !== (v.goalRevision === null) || (v.taskId === null) !== (v.taskRevision === null)) issue(p, "context revision scope mismatch");
    if (v.reviewTargetId && !s.artifactVersions.some(a => a.id === v.reviewTargetId && a.taskId === v.taskId && a.goalId === v.goalId && v.sourceRefs.some(r => r.kind === "artifact" && r.artifactVersionId === a.id))) issue(p, "review context target mismatch");
    for (const id of v.triggerMessageIds) if (!s.messages.some((m) => m.id === id && m.goalId === v.goalId && m.to === v.memberId)) issue(p, "context trigger scope mismatch");
  });
  s.contextEntries.forEach((v, i) => {
    const p = ["contextEntries", i]; actor(v.authorId, p, true); scope(v.goalId, v.taskId, p);
    sources(v.sourceRefs, v.goalId, p, v.goalId === null && v.authorId === "user");
    sources(v.conflictsWith, v.goalId, p, v.goalId === null && v.authorId === "user");
    if (v.materialVersionId && !s.materialVersions.some(m => m.id === v.materialVersionId && v.sourceRefs.some(r => (r.kind === "material" && r.versionId === m.id) || (r.kind === "context_entry" && s.contextEntries.some(e => e.id === r.entryId && e.versionId === r.versionId && e.materialVersionId === m.id))))) issue(p, "material context body requires a captured version reference");
    if (v.hardConstraint && v.authorId !== "user") issue(p, "only user can set hard constraints");
    if (v.supersedes && !s.contextEntries.some((old) => old.versionId === v.supersedes && old.id === v.id && old.goalId === v.goalId && old.revision < v.revision)) issue(p, "invalid context predecessor");
  });
  s.artifactVersions.forEach((v, i) => {
    const p = ["artifactVersions", i];
    actor(v.authorId, p, true); scope(v.goalId, v.taskId, p);
    sources(v.sourceRefs, v.goalId, p);
    if (v.executionBinding) {
      const execution = s.executions.find(e => e.id === v.executionBinding!.executionId);
      if (v.executionStatus !== "verified_files" || v.authorId !== "user" || !execution || execution.kind !== "restricted" || execution.state !== "succeeded" || execution.goalId !== v.goalId || execution.taskId !== v.taskId || execution.targetPath !== v.executionBinding.targetPath) issue(p, "software report must bind a successful same-task runtime execution");
    } else if (v.executionStatus === "verified_files") issue(p, "verified files require runtime execution binding");
    const snapshot = v.contextSnapshotId ? snapshots.get(v.contextSnapshotId) : null;
    if (v.authorId === "user") {
      if (v.contextSnapshotId !== null || v.turnId !== null) issue(p, "user upload cannot impersonate a member turn");
    } else if (!snapshot || snapshot.goalId !== v.goalId || snapshot.taskId !== v.taskId || snapshot.memberId !== v.authorId) issue(p, "artifact context scope mismatch");
    if (v.turnId && !s.turns.some((t) => t.id === v.turnId && t.goalId === v.goalId && t.taskId === v.taskId && t.memberId === v.authorId && t.contextSnapshotId === v.contextSnapshotId)) issue(p, "artifact turn scope mismatch");
    if (v.baseVersion && (!versions.has(v.baseVersion) || versions.get(v.baseVersion)?.artifactId !== v.artifactId || versions.get(v.baseVersion)?.goalId !== v.goalId || v.baseVersion === v.id)) issue(p, "invalid artifact base version");
  });
  // Stored versions are append-only in commit order, so the base must precede
  // the child. This rules out cycles and forward references without recursion.
  const priorVersions = new Set<string>();
  s.artifactVersions.forEach((v, i) => {
    if (v.baseVersion && !priorVersions.has(v.baseVersion)) issue(["artifactVersions", i], "artifact base must precede its child");
    priorVersions.add(v.id);
  });
  s.reviews.forEach((v, i) => {
    const p = ["reviews", i]; const target = versions.get(v.artifactVersionId);
    actor(v.reviewerId, p); scope(v.goalId, v.taskId, p);
    sources(v.sourceRefs, v.goalId, p);
    if (!target || target.goalId !== v.goalId || target.taskId !== v.taskId) issue(p, "review target scope mismatch");
    if (target?.authorId === v.reviewerId) issue(p, "review requires independent reviewer");
    if (v.assignmentRevision > (tasks.get(v.taskId)?.revision ?? -1)) issue(p, "review assignment cannot reference a future revision");
    if (v.turnId || v.contextSnapshotId) {
      const turn = s.turns.find(t => t.id === v.turnId), snapshot = snapshots.get(v.contextSnapshotId ?? "");
      if (!turn || turn.purpose !== "review" || turn.memberId !== v.reviewerId || turn.taskId !== v.taskId || turn.contextSnapshotId !== v.contextSnapshotId || snapshot?.reviewTargetId !== v.artifactVersionId) issue(p, "review turn or frozen target mismatch");
    }
  });
  s.goals.forEach((g, i) => {
    if (new Set(g.deliveries.map((d) => d.id)).size !== g.deliveries.length) issue(["goals", i], "duplicate delivery id");
    for (const d of g.deliveries) if (d.acceptedVersionId !== null && versions.get(d.acceptedVersionId)?.goalId !== g.id) issue(["goals", i], "accepted version must belong to goal");
    // Completion is a historical event. Later source invalidation must not make
    // a closed room unreadable or silently reopen an already delivered goal.
    if ((g.state === "completed") !== (g.completion !== null)) issue(["goals", i], "completed goal requires immutable completion evidence");
    if (g.completion) {
      const p = ["goals", i]; actor(g.completion.acceptedBy, p, true);
      if (g.completion.sequence > s.room.sequence || g.completion.criteriaVersion !== g.criteriaVersion) issue(p, "completion evidence version mismatch");
      for (const id of g.completion.deliveryVersionIds) if (versions.get(id)?.goalId !== g.id) issue(p, "completion version scope mismatch");
      for (const d of g.deliveries.filter((d) => d.required)) {
        if (d.state !== "accepted" || !d.acceptedVersionId || !g.completion.deliveryVersionIds.includes(d.acceptedVersionId)) issue(p, "completion missing required delivery");
        if (d.reviewRequired && !s.reviews.some((r) => g.completion!.reviewIds.includes(r.id) && r.artifactVersionId === d.acceptedVersionId && r.goalId === g.id && r.criteriaVersion === g.completion!.criteriaVersion && r.verdict === "pass")) issue(p, "completion missing frozen review evidence");
      }
      for (const id of g.completion.reviewIds) if (!s.reviews.some((r) => r.id === id && r.goalId === g.id && (g.completion!.deliveryVersionIds.includes(r.artifactVersionId) || s.tasks.some(t => g.completion!.taskIds.includes(t.id) && t.id === r.taskId && t.goalId === g.id && t.acceptance?.evidence.some(e => e.kind === "artifact" && e.id === r.artifactVersionId))) && r.criteriaVersion === g.completion!.criteriaVersion && r.verdict === "pass")) issue(p, "completion review scope mismatch");
      for (const id of g.completion.taskIds) if (tasks.get(id)?.goalId !== g.id) issue(p, "completion task scope mismatch");
      for (const t of s.tasks.filter((t) => t.goalId === g.id && t.required)) if (!g.completion.taskIds.includes(t.id) || ((t.state !== "done" || !t.acceptance) && !t.waiver)) issue(p, "completion missing task acceptance");
      for (const id of g.completion.decisionIds) if (!s.decisions.some((d) => d.id === id && d.goalId === g.id && d.state === "resolved")) issue(p, "completion decision scope mismatch");
      for (const d of s.decisions.filter((d) => d.goalId === g.id && d.required)) if (!g.completion.decisionIds.includes(d.id)) issue(p, "completion missing required decision");
      if (s.turns.some((t) => t.goalId === g.id && (activeTurn(t.state) || t.state === "queued" || (t.state === "interrupted" && !t.reconciliation)))) issue(p, "completed goal has unfinished or unreconciled turn");
      if (s.executions.some((execution) => execution.goalId === g.id && roomExecutionIsUnresolved(execution))) issue(p, "completed goal has unfinished or unreconciled execution");
    }
  });
  s.decisions.forEach((d, i) => {
    const p = ["decisions", i]; scope(d.goalId, null, p); d.blockedTaskIds.forEach((id) => scope(d.goalId, id, p));
    if (d.resolvedBy) actor(d.resolvedBy, p, true);
    if (d.state === "resolved" && (!d.resolution || !d.resolvedBy)) issue(p, "resolved decision requires acceptance evidence");
  });
  s.recordedDecisions.forEach((d, i) => {
    const p = ["recordedDecisions", i]; scope(d.goalId, null, p); actor(d.adoptedBy, p, true); sources(d.sourceRefs, d.goalId, p);
    if (d.scope === "user_scope" && d.adoptedBy !== "user") issue(p, "user scope requires user adoption");
    if (d.supersedes && !s.recordedDecisions.some((v) => v.id === d.supersedes && v.id !== d.id && v.goalId === d.goalId)) issue(p, "invalid decision predecessor");
  });
  s.grants.forEach((g, i) => { scope(g.goalId, null, ["grants", i]); if (g.memberId) actor(g.memberId, ["grants", i]); if (g.used > g.maxUses) issue(["grants", i], "grant usage exceeds maximum"); });
  s.messages.forEach((m, i) => {
    const p = ["messages", i]; scope(m.goalId, m.taskId, p); actor(m.authorId, p, true); actor(m.to, p, true);
    if ((m.goalId === null) !== (m.goalGeneration === null)) issue(p, "message goal generation mismatch");
    if (m.goalId && ["queued", "claimed", "delivered"].includes(m.deliveryState) && (!liveGoal(goals.get(m.goalId)?.state ?? "") || goals.get(m.goalId)?.generation !== m.goalGeneration)) issue(p, "pending message belongs to a closed goal generation");
    if (m.contextSnapshotId && (!snapshots.has(m.contextSnapshotId) || snapshots.get(m.contextSnapshotId)?.goalId !== m.goalId || snapshots.get(m.contextSnapshotId)?.memberId !== m.authorId)) issue(p, "message context scope mismatch");
    if (m.turnId && !s.turns.some((t) => t.id === m.turnId && t.memberId === m.authorId && t.goalId === m.goalId && t.contextSnapshotId === m.contextSnapshotId)) issue(p, "message turn scope mismatch");
    if (m.sequence > s.room.sequence) issue(p, "message beyond committed sequence");
    if (m.inReplyTo && !s.messages.some((v) => v.id === m.inReplyTo && v.goalId === m.goalId)) issue(p, "missing or cross-goal reply");
  });
  s.materialRequests.forEach((m, i) => {
    const p = ["materialRequests", i]; scope(m.goalId, m.taskId, p); actor(m.memberId, p);
    if (m.grantId && !s.grants.some((g) => g.id === m.grantId && g.goalId === m.goalId)) issue(p, "material grant scope mismatch");
    if (m.resultVersionId && !s.materialVersions.some((v) => v.id === m.resultVersionId && v.requestId === m.id)) issue(p, "material result mismatch");
    if (["pending", "reading"].includes(m.state) && ((!liveGoal(goals.get(m.goalId)?.state ?? "") && !(m.state === "pending" && goals.get(m.goalId)?.state === "queued")) || goals.get(m.goalId)?.generation !== m.goalGeneration)) issue(p, "pending material belongs to a closed goal generation");
  });
  s.materialVersions.forEach((v, i) => { if (!s.materialRequests.some((r) => r.id === v.requestId && r.goalId === v.goalId)) issue(["materialVersions", i], "material request scope mismatch"); });
  s.outbox.forEach((v, i) => {
    const p = ["outbox", i]; scope(v.goalId, v.taskId, p); actor(v.memberId, p);
    const goal = goals.get(v.goalId);
    if(v.turnId && !s.turns.some(t=>t.id===v.turnId && t.goalId===v.goalId && t.memberId===v.memberId)) issue(p,"outbox turn binding mismatch");
    if (["queued", "claimed", "delivered"].includes(v.state) && (!goal || !liveGoal(goal.state) || goal.generation !== v.goalGeneration)) issue(p, "pending work cannot belong to a closed goal generation");
  });
  s.actionRequests.forEach((r, i) => {
    const p = ["actionRequests", i]; scope(r.goalId, r.taskId, p); actor(r.requesterId, p, true);
    if (r.resolvedBy) actor(r.resolvedBy, p, true);
    if (r.state === "pending" && (!liveGoal(goals.get(r.goalId)?.state ?? "") || goals.get(r.goalId)?.generation !== r.goalGeneration)) issue(p, "pending authorization belongs to closed goal generation");
    if (r.state === "granted" && (!r.grantId || !s.grants.some((g) => g.id === r.grantId && g.goalId === r.goalId && g.capability === r.capability && g.object === r.object && (g.memberId === null || g.memberId === r.requesterId)))) issue(p, "authorization grant does not match request");
  });
  s.controlRequests.forEach((r, i) => {
    const p = ["controlRequests", i]; actor(r.requestedBy, p, true); scope(r.goalId, null, p);
    if ((r.goalId === null) !== (r.goalGeneration === null)) issue(p, "control goal generation mismatch");
    for (const id of r.affectedTaskIds) if (!tasks.has(id)) issue(p, "unknown control task");
    for (const wait of r.waitingTurns) if (!s.turns.some((t) => t.id === wait.turnId && t.epoch >= wait.epoch)) issue(p, "unknown control turn epoch");
    const op = r.operation;
    if ("memberId" in op) actor(op.memberId, p);
    if ("reassignTo" in op && op.reassignTo) actor(op.reassignTo, p);
    if ("toMemberId" in op) { actor(op.toMemberId, p); if (op.fromMemberId) actor(op.fromMemberId, p); }
    if ("ownerId" in op) { actor(op.ownerId, p); if (op.reviewerId) actor(op.reviewerId, p); }
    if ("taskId" in op && !tasks.has(op.taskId)) issue(p, "unknown control target task");
    if ("goalId" in op && !goals.has(op.goalId)) issue(p, "unknown control target goal");
  });
});

// This only tests the state graph. Authorization and evidence are checked by
// the command service inside the same transaction that writes the transition.
const TASK_TRANSITIONS: Record<RoomTaskState, readonly RoomTaskState[]> = {
  todo: ["ready", "waiting_dependency", "waiting_user", "cancelled"],
  ready: ["running", "waiting_dependency", "waiting_user", "cancelled"],
  running: ["ready", "waiting_reply", "waiting_dependency", "waiting_user", "in_review", "done", "failed", "cancelled", "interrupted"],
  waiting_reply: ["ready", "waiting_user", "cancelled", "failed"],
  waiting_dependency: ["ready", "waiting_user", "cancelled", "failed"],
  waiting_user: ["ready", "cancelled", "failed"],
  in_review: ["done", "needs_revision", "waiting_user", "cancelled"],
  needs_revision: ["ready", "waiting_user", "cancelled"],
  interrupted: ["ready", "cancelled", "failed"], failed: ["ready", "cancelled"], done: [], cancelled: [],
};
export function isRoomTaskTransitionAllowed(from: RoomTaskState, to: RoomTaskState): boolean {
  return TASK_TRANSITIONS[from]?.includes(to) ?? false;
}
/** Latest verdict for the current assignment and exact immutable target. */
export function roomValidArtifactReview(s: RoomState, versionId: string) {
  const version = s.artifactVersions.find(v => v.id === versionId), task = s.tasks.find(t => t.id === version?.taskId), goal = s.goals.find(g => g.id === version?.goalId);
  if (!version || version.stale || !task || !goal) return undefined;
  const review = [...s.reviews].reverse().find(r => r.artifactVersionId === versionId && r.taskId === task.id && r.goalId === goal.id && r.criteriaVersion === goal.criteriaVersion && r.reviewerId === task.reviewerId && r.reviewerId !== version.authorId && r.assignmentRevision >= task.reviewBaselineRevision);
  return review && !review.stale ? review : undefined;
}
/** Match the current operation scope, including work added after a stop request. */
export function roomControlBlocksWork(s: RoomState, request: RoomState["controlRequests"][number], work: { goalId: string | null; taskId: string | null; memberId: string }): boolean {
  if (["applied", "cancelled"].includes(request.state)) return false;
  const op = request.operation;
  if (op.type === "room.archive" || op.type === "coordinator.handoff") return true;
  if (op.type === "goal.pause" || op.type === "goal.cancel") return op.goalId === work.goalId;
  if (op.type === "task.assign" || op.type === "task.pause") return op.taskId === work.taskId;
  if (op.type === "member.disable") {
    const task = s.tasks.find((t) => t.id === work.taskId);
    return s.room.coordinatorId === op.memberId || work.memberId === op.memberId || task?.ownerId === op.memberId || task?.reviewerId === op.memberId;
  }
  return false;
}
export function roomTaskIsRunnable(s: RoomState, taskId: string): boolean {
  const task = s.tasks.find((t) => t.id === taskId);
  if (!task || task.state !== "ready" || task.suspended || task.waitingOn.length || !task.ownerId) return false;
  return s.room.state === "open" && !!s.room.coordinatorId && s.room.currentGoalId === task.goalId
    && s.goals.some((g) => g.id === task.goalId && g.state === "active")
    && s.members.some((m) => m.id === task.ownerId && m.enabled)
    && !s.turns.some((t) => (t.memberId === task.ownerId && (activeTurn(t.state) || t.state === "queued")) || ((t.memberId === task.ownerId || t.taskId === task.id) && t.state === "interrupted" && !t.reconciliation))
    && !s.executions.some((execution) => (execution.taskId === task.id || execution.memberId === task.ownerId) && roomExecutionIsUnresolved(execution))
    && !s.controlRequests.some((r) => roomControlBlocksWork(s, r, { goalId: task.goalId, taskId: task.id, memberId: task.ownerId! }))
    && task.dependsOn.every((id) => s.tasks.some((d) => d.id === id && d.goalId === task.goalId && ((d.state === "done" && !d.stale) || d.waiver !== null)));
}
export function roomGoalCompletionIssues(s: RoomState, goalId: string): string[] {
  const goal = s.goals.find((g) => g.id === goalId);
  if (!goal) return ["missing goal"];
  const issues: string[] = [];
  for (const delivery of goal.deliveries.filter((d) => d.required)) {
    const version = s.artifactVersions.find((v) => v.id === delivery.acceptedVersionId && v.goalId === goalId);
    if (delivery.state !== "accepted" || !version) { issues.push(`delivery ${delivery.id} is not accepted`); continue; }
    if (version.stale) issues.push(`delivery ${delivery.id} has stale sources`);
    // Reviews are append-only in commit order; a later revise invalidates a pass.
    const review = roomValidArtifactReview(s, version.id);
    if (delivery.reviewRequired && review?.verdict !== "pass") issues.push(`delivery ${delivery.id} requires review of accepted version and criteria`);
  }
  if (s.tasks.some((t) => t.goalId === goalId && t.required && (t.state !== "done" || !t.acceptance) && !t.waiver)) issues.push("required tasks unresolved");
  if (s.tasks.some((t) => t.goalId === goalId && t.required && t.stale && !t.waiver)) issues.push("required tasks have changed sources");
  if (s.decisions.some((d) => d.goalId === goalId && d.required && d.state !== "resolved")) issues.push("required decisions unresolved");
  if (s.turns.some((t) => t.goalId === goalId && (activeTurn(t.state) || t.state === "queued" || (t.state === "interrupted" && !t.reconciliation)))) issues.push("active or unreconciled turns remain");
  if (s.executions.some((execution) => execution.goalId === goalId && roomExecutionIsUnresolved(execution))) issues.push("active or unreconciled executions remain");
  return issues;
}

export const RoomOverviewSchema = z.strictObject({
  schemaVersion: z.literal(ROOM_SCHEMA_VERSION),
  roomId: Id, title: Text, revision: Revision, cursor: Revision, currentGoalId: NullableId,
  state: z.enum(["idle", "active", "waiting_user", "paused", "ready_for_user", "stopping", "archived", "offline"]),
  members: z.array(z.strictObject({
    id: Id, name: Text, agentId: Id, responsibility: Text, enabled: z.boolean(),
    status: z.enum(["idle", "queued", "running", "stopping", "waiting_reply", "waiting_dependency", "waiting_user", "waiting_resource", "waiting_grant", "interrupted", "failed", "paused", "disabled"]),
    taskIds: Ids, activeTurnId: NullableId, queued: Revision, waitingOn: z.array(RoomWaitingOnSchema), nextStep: Text.nullable(), lastActivityAt: z.iso.datetime().nullable(),
  })),
  taskCounts: z.strictObject({ total: Revision, done: Revision, running: Revision, blocked: Revision }),
  attention: z.strictObject({ decisions: Revision, grants: Revision, blockedTasks: Revision, failures: Revision, interrupted: Revision, budget: Revision }),
  deliveryIds: Ids, unreadChanges: Revision,
});
export type RoomOverview = z.infer<typeof RoomOverviewSchema>;

const ReadView = { schemaVersion: z.literal(ROOM_SCHEMA_VERSION), roomId: Id, revision: Revision };
export const RoomEventPageSchema = z.strictObject({
  ...ReadView, cursor: Revision, hasMore: z.boolean(), events: z.array(RoomEventSchema),
});
export const RoomMemberDetailSchema = z.strictObject({
  ...ReadView, member: RoomMemberSchema, tasks: z.array(RoomTaskSchema), turns: z.array(RoomTurnSchema), pendingMessageIds: Ids,
});
export const RoomTurnContextViewSchema = z.strictObject({
  ...ReadView, turnId: Id, snapshot: RoomContextSnapshotSchema, body: z.string(),
  redactions: z.array(z.strictObject({ start: Revision, end: Revision, reason: Text })),
});
export const RoomArtifactVersionViewSchema = z.strictObject({
  ...ReadView, version: RoomArtifactVersionSchema, body: z.string(), reviews: z.array(RoomReviewSchema), acceptedByDeliveryIds: Ids,
});
export type RoomEventPage = z.infer<typeof RoomEventPageSchema>;
export type RoomMemberDetail = z.infer<typeof RoomMemberDetailSchema>;
export type RoomTurnContextView = z.infer<typeof RoomTurnContextViewSchema>;
export type RoomArtifactVersionView = z.infer<typeof RoomArtifactVersionViewSchema>;
