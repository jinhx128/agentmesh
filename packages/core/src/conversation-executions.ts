import { z } from "zod";

const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const Revision = z.number().int().nonnegative();
const Hash = z.string().regex(/^[a-f0-9]{64}$/);
export const ConversationManualCloseSchema = z.strictObject({ requestId: Id, closedAt: z.string().datetime(), resultUnverified: z.literal(true),
  turnProofs: z.array(z.strictObject({ turnId: Id, evidenceHash: Hash })).max(1000) });
/** Auto-participation may involve at most this many distinct members besides the coordinator. */
export const AUTO_PARTICIPATION_MAX_MEMBERS = 4;
/** Default call budgets for one request. Coordinator work and ordinary member execution use separate buckets. */
export const EXECUTION_COORDINATOR_CALL_LIMIT = 6;
export const EXECUTION_MEMBER_CALL_LIMIT = 2;
/** Automatic member expansion stops here. An explicit user allowance may raise one bucket beyond this value. */
export const EXECUTION_CALL_SAFETY_CAP = 24;

const CallBudgetBucketFields = {
  limit: z.number().int().positive(),
  charged: Revision,
  reserved: Revision,
};
export const CoordinatorCallBudgetSchema = z.strictObject(CallBudgetBucketFields)
  .refine(bucket => bucket.charged + bucket.reserved <= bucket.limit, "coordinator call budget exceeded");
export const MemberCallBudgetSchema = z.strictObject({ participantId: Id, ...CallBudgetBucketFields })
  .refine(bucket => bucket.charged + bucket.reserved <= bucket.limit, "member call budget exceeded");
export const ConversationExecutionBudgetSchema = z.strictObject({
  /** Reserved plus charged calls across every bucket. Schedulers use this and maxCalls as an atomic global safety valve. */
  calls: Revision,
  maxCalls: z.number().int().positive(),
  elapsedMs: Revision,
  maxDurationMs: z.number().int().positive(),
  /** Wall-clock time is charged up to here, so calls running side by side are charged once. */
  chargedThrough: z.string().datetime().optional(),
  /** Coordination-role calls. The role slot survives a coordinator handoff instead of resetting for a new person. */
  coordinator: CoordinatorCallBudgetSchema.optional(),
  /** Execution calls, one independent bucket per participant, including a coordinator who takes over an ordinary task. */
  members: z.array(MemberCallBudgetSchema).min(1).max(64),
}).superRefine((budget, context) => {
  const buckets = [...(budget.coordinator ? [budget.coordinator] : []), ...budget.members];
  const ids = budget.members.map(bucket => bucket.participantId);
  if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", path: ["members"], message: "member call buckets must be unique" });
  const used = buckets.reduce((sum, bucket) => sum + bucket.charged + bucket.reserved, 0);
  const capacity = buckets.reduce((sum, bucket) => sum + bucket.limit, 0);
  if (budget.calls !== used) context.addIssue({ code: "custom", path: ["calls"], message: "global calls must equal charged plus reserved bucket calls" });
  if (budget.maxCalls > capacity) context.addIssue({ code: "custom", path: ["maxCalls"], message: "global call limit cannot exceed bucket capacity" });
  if (budget.calls > budget.maxCalls) context.addIssue({ code: "custom", path: ["calls"], message: "call budget exceeded" });
});

export const ConversationPauseCheckpointSchema = z.strictObject({
  turnId: Id, participantId: Id, inputMessageIds: z.array(Id).max(1000), delegationId: Id.optional(), reviewTask: z.boolean().optional(),
  closing: z.boolean().optional(), disposition: z.boolean().optional(), continuationMessageId: Id.optional(), toolResults: z.array(z.unknown()).max(200).optional(),
});

/** Runtime receipts for a message and its child calls, without a product task model. */
export const ConversationExecutionSchema = z.strictObject({
  id: Id, rootMessageId: Id, ownerParticipantId: Id, revision: Revision,
  state: z.enum(["active", "waiting", "paused", "completed", "failed", "cancelled"]),
  /** Audit-only root execution retired by an in-place edit before the provider accepted a prompt. */
  superseded: z.boolean().optional(),
  waitingReason: z.enum(["user", "budget"]).optional(),
  budget: ConversationExecutionBudgetSchema,
  files: z.strictObject({ rootId: Id, scopeRevision: Revision,
    evidence: z.array(z.strictObject({ operation: z.string().max(16), path: z.string().max(4096), hash: Hash, passed: z.boolean().optional() })).max(512) }).optional(),
  delegations: z.array(z.strictObject({
    id: Id, parentId: Id.nullable(), ownerParticipantId: Id, reviewerParticipantId: Id.nullable(),
    request: z.string().min(1).max(16000), dependsOn: z.array(Id).max(32), depth: z.number().int().min(1).max(3), revision: Revision,
    state: z.enum(["queued", "running", "waiting", "reviewing", "changes_requested", "done", "failed", "cancelled"]),
    inputMessageIds: z.array(Id).max(1000), dispatchMessageId: Id.nullable(), resultMessageId: Id.nullable(), reviewMessageId: Id.nullable().optional(),
    failureCode: z.string().max(80).optional(),
    /** The coordinator was already given this failure to dispose of; never ask twice. */
    dispositioned: z.boolean().optional(),
    /** One automatic reattempt was already granted to this step for a transient unspawned failure. */
    autoRetryUsed: z.boolean().optional(),
    /** The coordinator took this failed step over; the one narrow exception to "never delegate to yourself". */
    takenOverBy: Id.optional(),
    /** false: a read-only step that may run alongside others; absent or true writes and takes the workspace in turn. */
    writes: z.boolean().optional(),
  })).max(32),
  retryMessageId: Id.optional(), resultMessageId: Id.nullable(), closingMessageId: Id.nullable(),
  /** The one bounded automatic retry issued after this disposition reply failed format validation. */
  dispositionCorrectionUsed: z.boolean().optional(),
  /** The one original-round turn that hands failed steps back to the coordinator before closing. */
  dispositionMessageId: Id.optional(),
  nonParticipation: z.array(z.strictObject({ participantId: Id, reason: z.string().min(1).max(500), sourceMessageId: Id,
    /** Why the member is listed; concrete facts outrank a plain "the coordinator did not assign them". */
    kind: z.enum(["cap", "dependency", "review-not-started", "not-started", "skipped"]).optional() })).max(32).optional(),
  /** Auto-participation candidates dropped because the per-round member cap was reached. */
  participationOmitted: z.array(Id).max(32).optional(),
  pendingControl: z.enum(["pause", "cancel"]).optional(),
  suspendedState: z.enum(["active", "waiting"]).optional(),
  /** A pause records what would be needed to continue, but creates no runnable message until
   * the user explicitly resumes the conversation. */
  pauseCheckpoints: z.array(ConversationPauseCheckpointSchema).max(32).optional(),
  manualClose: ConversationManualCloseSchema.optional(),
});
export type ConversationExecution = z.infer<typeof ConversationExecutionSchema>;
