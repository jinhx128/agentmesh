import { z } from "zod";

const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const Revision = z.number().int().nonnegative();
const Hash = z.string().regex(/^[a-f0-9]{64}$/);
export const ConversationManualCloseSchema = z.strictObject({ requestId: Id, closedAt: z.string().datetime(), resultUnverified: z.literal(true),
  turnProofs: z.array(z.strictObject({ turnId: Id, evidenceHash: Hash })).max(1000) });
/** Auto-participation may involve at most this many distinct members besides the coordinator. */
export const AUTO_PARTICIPATION_MAX_MEMBERS = 4;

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
  budget: z.strictObject({ calls: Revision, maxCalls: z.number().int().positive(), elapsedMs: Revision, maxDurationMs: z.number().int().positive(),
    /** Wall-clock time is charged up to here, so calls running side by side are charged once. */
    chargedThrough: z.string().datetime().optional() }),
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
    /** The coordinator took this failed step over; the one narrow exception to "never delegate to yourself". */
    takenOverBy: Id.optional(),
    /** false: a read-only step that may run alongside others; absent or true writes and takes the workspace in turn. */
    writes: z.boolean().optional(),
  })).max(32),
  retryMessageId: Id.optional(), resultMessageId: Id.nullable(), closingMessageId: Id.nullable(),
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
