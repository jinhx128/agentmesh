import { z } from "zod";
import { ConversationProfileSchema } from "./conversation-profile.js";
import { ConversationPermissionModeSchema } from "./conversation-permissions.js";
import { ConversationIntentProposalSchema } from "./conversation-intents.js";

const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const Revision = z.number().int().nonnegative();
const RoutingVersion = z.union([z.literal(1), z.literal(2)]);
/** One native tool call a member made: what kind, a short title, and how it ended. */
export const ConversationToolCallSchema = z.strictObject({
  kind: z.enum(["command", "edit", "read", "search", "web", "other"]),
  title: z.string().min(1).max(300),
  status: z.enum(["succeeded", "failed", "denied"]),
  detail: z.string().max(300).optional(),
});
export type ConversationToolCall = z.infer<typeof ConversationToolCallSchema>;
export const ConversationRoutingSchema = z.union([
  z.strictObject({ version: RoutingVersion, mode: z.literal("direct"), primaryRevision: Revision }),
  z.strictObject({ version: z.literal(1), mode: z.literal("coordinated"), coordinatorParticipantId: Id, coordinatorAutoParticipation: z.boolean().optional(), primaryRevision: Revision }),
  z.strictObject({ version: z.literal(2), mode: z.literal("coordinated"), coordinatorParticipantId: Id, coordinatorSource: z.enum(["primary", "first_selected", "explicit"]), coordinatorAutoParticipation: z.boolean().optional(), primaryRevision: Revision }),
]);
const RoutingInput = { planOnly: z.boolean().optional(), expectedPrimaryCoordination: z.boolean().optional(), expectedCoordinatorAutoParticipation: z.boolean().optional(), coordinatorParticipantId: Id.optional(), routingVersion: RoutingVersion.optional(), expectedPrimaryRevision: Revision.optional(), inputMessageIds: z.array(Id).max(1000).optional() };
const GrantInput = z.strictObject({ boundarySequence: Revision, selectedMessageIds: z.array(Id).max(1000), summaryRef: Id.nullable().optional(), sourceRefs: z.array(Id).max(1000).optional() });
export const ConversationMessageSchema = z.strictObject({
  id: Id, sequence: Revision, text: z.string().min(1).max(65536), planOnly: z.boolean().optional(),
  addressedParticipantIds: z.array(Id).min(1).max(32), primaryRevision: Revision,
  recipientSource: z.enum(["primary", "explicit"]).optional(),
  routing: ConversationRoutingSchema.optional(),
  effectiveParticipantIds: z.array(Id).min(1).max(32).optional(), disposition: z.enum(["redirected", "cancelled"]).optional(),
  senderParticipantId: Id.optional(), inputMessageIds: z.array(Id).max(1000).optional(), attachmentIds: z.array(Id).max(100).optional(),
  workItemId: Id.nullable().optional(),
  taskId: Id.nullable().optional(), internal: z.boolean().optional(), reviewTask: z.boolean().optional(),
  /** Messages the runtime itself writes: a read result repeats records one member asked for. */
  runtime: z.enum(["read-result"]).optional(),
  retryOfExecutionId: Id.optional(), executionId: Id.optional(), delegationId: Id.optional(),
  messageRevision: Revision.optional(), dispatchOrder: Revision.optional(), revisionOf: Id.optional(), supersededBy: Id.optional(),
  previousVersions: z.array(z.strictObject({ revision: Revision, text: z.string().min(1).max(65536), addressedParticipantIds: z.array(Id).max(32), attachmentIds: z.array(Id).max(100), revisedAt: z.string().datetime() })).max(32).optional(),
  intentKind: z.enum(["chat", "work.create", "work.update", "control", "clarify"]).optional(),
  intentStatus: z.enum(["pending", "classifying", "classified", "needs_user_choice", "failed"]).optional(), intentProposal: ConversationIntentProposalSchema.optional(),
  intentSource: z.enum(["natural", "structured"]).optional(), intentFailureCode: z.string().max(80).optional(),
  intentClaim: z.strictObject({ id: Id, revision: Revision, startedAt: z.string().datetime() }).optional(),
  classificationAttempts: z.array(z.strictObject({ id: Id, code: z.string().max(80).nullable(), state: z.enum(["running", "succeeded", "failed", "unknown"]), startedAt: z.string().datetime(), endedAt: z.string().datetime().nullable(), processGroup: z.strictObject({ pid: z.number().int().positive(), host: z.string().min(1).max(255) }).optional() })).max(8).optional(),
  effectiveAuthorityRevision: Revision.optional(),
  createdAt: z.string().datetime().optional(),
  deliveries: z.array(z.strictObject({ participantId: Id, turnId: Id, state: z.enum(["starting", "running", "succeeded", "failed", "cancelled", "unknown"]), outputMessageId: Id.nullable() })).max(32).optional(),
  status: z.enum(["queued", "running", "needs_user_choice", "succeeded", "failed", "cancelled", "unknown"]),
  attempts: z.array(z.strictObject({ id: Id, epoch: z.number().int().positive(),
    state: z.enum(["queued", "starting", "running", "succeeded", "failed", "cancelled", "unknown"]),
    code: z.string().max(80).nullable(), cliError: z.string().min(1).max(500).optional(), unspawned: z.boolean(), startedAt: z.string().nullable(), endedAt: z.string().nullable(),
    /** A classified transient preparation failure that never started; eligible for one automatic reattempt. */
    retryable: z.boolean().optional(),
    /** When the call was claimed for this request's budget, before any provider process starts. */
    claimedAt: z.string().datetime().optional(),
    /** The member's own tool calls in this attempt, in order; summaries only. */
    tools: z.array(ConversationToolCallSchema).max(200).optional(),
  })).optional(),
});
export const ConversationEventSchema = z.strictObject({
  sequence: z.number().int().positive(), kind: z.string().min(1),
  requestId: Id.nullable(), payload: z.record(z.string(), z.unknown()),
  createdAt: z.string().datetime().optional(), messageSequence: Revision.optional(),
  notice: z.strictObject({
    category: z.enum(["membership", "configuration", "history", "permissions", "control", "interruption", "queue"]),
    title: z.string().min(1).max(500), details: z.array(z.string().max(2000)).max(300),
    actor: z.enum(["desktop", "sdk", "cli", "runtime", "client"]),
  }).optional(),
});
export const ConversationTransportSchema = z.strictObject({
  queue: z.strictObject({ frozen: z.boolean(), reason: z.enum(["none", "service_restart", "user", "deleted"]), ownerInstanceId: Id }),
  messages: z.array(ConversationMessageSchema), events: z.array(ConversationEventSchema),
  receipts: z.array(z.strictObject({ requestId: Id, digest: z.string().regex(/^[a-f0-9]{64}$/),
    result: z.strictObject({ conversationId: Id, revision: Revision, messageId: Id.optional(), sequence: Revision, controlState: z.enum(["stopping", "paused", "deleted", "waiting_reconcile"]).optional() }) })),
});
export const ConversationCommandSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("send"), text: z.string().trim().min(1).max(65536), participantIds: z.array(Id).min(1).max(32).optional(), attachmentIds: z.array(Id).max(100).optional(), ...RoutingInput }),
  z.strictObject({ kind: z.literal("intent.submit"), text: z.string().trim().min(1).max(65536), participantIds: z.array(Id).min(1).max(32).optional(), attachmentIds: z.array(Id).max(100).optional(), ...RoutingInput }),
  z.strictObject({ kind: z.literal("intent.resolve"), messageId: Id, decision: z.enum(["chat", "work.create", "retry_classification", "confirm_control"]), participantIds: z.array(Id).min(1).max(32).optional(), expectedWorkRevision: Revision.optional(), expectedAuthorityRevision: Revision.optional(), expectedResultRevision: Revision.optional() }),
  z.strictObject({ kind: z.literal("message.edit"), messageId: Id, text: z.string().trim().min(1).max(65536) }),
  z.strictObject({ kind: z.literal("message.revise"), planOnly: z.boolean().optional(), messageId: Id, expectedMessageRevision: Revision, text: z.string().trim().min(1).max(65536), participantIds: z.array(Id).min(1).max(32), attachmentIds: z.array(Id).max(100), coordinatorParticipantId: Id.optional(), routingVersion: RoutingVersion, expectedPrimaryRevision: Revision, expectedPrimaryCoordination: z.boolean().optional(), expectedCoordinatorAutoParticipation: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("message.cancel"), messageId: Id }),
  z.strictObject({ kind: z.literal("message.deliver"), messageId: Id }),
  z.strictObject({ kind: z.literal("request.close"), executionId: Id.optional(), workItemId: Id.optional(), expectedRequestRevision: Revision }).refine(v => !!v.executionId !== !!v.workItemId, "exactly one root request is required"),
  z.strictObject({ kind: z.literal("pause") }),
  z.strictObject({ kind: z.literal("resume"), target: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("default") }),
    z.strictObject({ kind: z.literal("queue") }),
    z.strictObject({ kind: z.literal("roots"), rootMessageIds: z.array(Id).min(1).max(32) }),
  ]).optional() }).superRefine((command, ctx) => {
    if (command.target?.kind === "roots" && new Set(command.target.rootMessageIds).size !== command.target.rootMessageIds.length)
      ctx.addIssue({ code: "custom", path: ["target", "rootMessageIds"], message: "duplicate resume target root" });
  }),
  z.strictObject({ kind: z.literal("execution.retryCoordinated"), executionId: Id }),
  z.strictObject({ kind: z.literal("execution.control"), executionId: Id, action: z.enum(["pause", "resume", "cancel"]), expectedExecutionRevision: Revision,
    text: z.string().trim().min(1).max(65536).optional(),
    // Add what ran out: calls, time or both.
    allowance: z.strictObject({ calls: z.number().int().min(0).max(32), durationMs: z.number().int().min(0).max(1800000),
      /** Call allowances always name one explicit role/member bucket. Duration-only allowances omit it. */
      target: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("coordinator") }), z.strictObject({ kind: z.literal("member"), participantId: Id })]).optional() })
      .superRefine((value, context) => {
        if (value.calls === 0 && value.durationMs === 0) context.addIssue({ code: "custom", message: "allowance adds nothing" });
        if (value.calls > 0 && !value.target) context.addIssue({ code: "custom", path: ["target"], message: "call allowance requires a role or member target" });
        if (value.calls === 0 && value.target) context.addIssue({ code: "custom", path: ["target"], message: "duration-only allowance cannot target a call bucket" });
      }).optional() }),
  z.strictObject({ kind: z.literal("delete") }),
  z.strictObject({ kind: z.literal("retry"), messageId: Id, replacement: z.strictObject({ participantId: Id, expectedEpoch: z.number().int().positive() }).optional() }),
  z.strictObject({ kind: z.literal("invite"), confirmedFullAccess: z.boolean().optional(), participant: z.strictObject({ permissionMode: ConversationPermissionModeSchema.optional(), profileId: Id, name: z.string().trim().min(1).max(160), responsibility: z.string().trim().min(1).max(500).optional(), sourceAgentId: Id.optional(), profile: ConversationProfileSchema.optional() }), grant: z.strictObject({ boundarySequence: Revision, selectedMessageIds: z.array(Id).max(1000), summaryRef: Id.nullable().optional(), sourceRefs: z.array(Id).max(1000).optional() }) }),
  z.strictObject({ kind: z.literal("history.grant"), participantId: Id, expectedEpoch: z.number().int().positive(), expectedScopeRevision: Revision, grant: GrantInput }),
  z.strictObject({ kind: z.literal("attachment.add"), attachment: z.object({ id: Id, name: z.string().min(1).max(255), mimeType: z.string().min(1).max(160), size: z.number().int().nonnegative().max(128 * 1024 * 1024), contentHash: z.string().regex(/^[a-f0-9]{64}$/), source: z.unknown(), permissions: z.array(z.object({ participantId: Id, access: z.enum(["read", "edit"]) })).max(32) }) }),
  z.strictObject({ kind: z.literal("attachment.permissions"), attachmentId: Id, expectedPermissionRevision: Revision, permissions: z.array(z.object({ participantId: Id, access: z.enum(["read", "edit"]) })).max(32), replaceSessions: z.array(z.strictObject({ participantId: Id, expectedEpoch: z.number().int().positive() })).max(32).optional() }),
  z.strictObject({ kind: z.literal("attachment.remove"), attachmentId: Id }),
  z.strictObject({ kind: z.literal("permission.set"), permissionMode: ConversationPermissionModeSchema, confirmedFullAccess: z.boolean().optional(), confirmChanges: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("member.permission.set"), participantId: Id, permissionMode: ConversationPermissionModeSchema.nullable(), confirmedFullAccess: z.boolean().optional(), confirmChanges: z.boolean().nullable().optional() }),
  z.strictObject({ kind: z.literal("coordination.set"), enabled: z.boolean() }),
  z.strictObject({ kind: z.literal("title.set"), title: z.string().trim().min(1).max(120) }),
  z.strictObject({ kind: z.literal("participation.set"), enabled: z.boolean() }),
  z.strictObject({ kind: z.literal("rebind.set"), enabled: z.boolean() }),
  z.strictObject({ kind: z.literal("network.set"), commandNetwork: z.boolean() }),
  // commandNetwork null clears the member's override and follows the team.
  z.strictObject({ kind: z.literal("member.execution.set"), participantId: Id, commandNetwork: z.boolean().nullable().optional(), confirmChanges: z.boolean().nullable().optional() }),
  z.strictObject({ kind: z.literal("confirm.set"), confirmChanges: z.boolean() }),
  z.strictObject({ kind: z.literal("approval.answer"), approvalId: Id, decision: z.enum(["allow", "allow_request", "deny"]), message: z.string().trim().max(2000).optional() }),
  z.strictObject({ kind: z.literal("question.answer"), questionId: Id, action: z.enum(["submit", "skip"]),
    answers: z.record(z.string().max(200), z.array(z.string().trim().min(1).max(4000)).max(20)).optional() }),
  z.strictObject({ kind: z.literal("request.duration.set"), durationMs: z.union([z.literal(300000), z.literal(600000), z.literal(900000), z.literal(1800000)]) }),
  z.strictObject({ kind: z.literal("primary.set"), targetParticipantId: Id, expectedPrimaryRevision: Revision.optional() }),
  z.strictObject({ kind: z.literal("member.remove"), participantId: Id, replacementParticipantId: Id.optional(), pendingMessages: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("cancel") }), z.strictObject({ kind: z.literal("redirect"), participantId: Id })]).optional() }),
  z.strictObject({ kind: z.literal("member.config"), participantId: Id, expectedEpoch: z.number().int().positive().optional(), replaceSession: z.boolean().optional(), name: z.string().trim().min(1).max(160).optional(), profile: ConversationProfileSchema }),
  z.strictObject({ kind: z.literal("sessionDecision.answer"), participantId: Id, messageId: Id, attemptId: Id, expectedEpoch: z.number().int().positive(), decision: z.enum(["replace", "cancel"]) }),
  z.strictObject({ kind: z.literal("work.handoff"), workItemId: Id, targetParticipantId: Id, expectedAuthorityRevision: Revision, reason: z.string().trim().min(1).max(2000) }),
  z.strictObject({ kind: z.literal("work.control"), workItemId: Id, action: z.enum(["pause", "resume", "cancel", "progress"]), expectedWorkRevision: Revision, expectedAuthorityRevision: Revision }),
  z.strictObject({ kind: z.literal("work.create"), text: z.string().trim().min(1).max(65536), participantIds: z.array(Id).min(1).max(32).optional(), attachmentIds: z.array(Id).max(100).optional(), requireAcceptance: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("work.request"), workItemId: Id, action: z.enum(["supplement", "summary"]), text: z.string().trim().min(1).max(65536), expectedAuthorityRevision: Revision }),
  z.strictObject({ kind: z.literal("work.accept"), workItemId: Id, expectedWorkRevision: Revision, expectedResultRevision: Revision }),
  z.strictObject({ kind: z.literal("work.review"), workItemId: Id, taskId: Id, reviewerParticipantId: Id, expectedTaskRevision: Revision }),
]);
export const CommandEnvelopeSchema = z.strictObject({
  schemaVersion: z.literal(1), clientId: Id, requestId: Id, workspaceId: Id,
  conversationId: Id, expectedRevision: Revision.optional(), command: ConversationCommandSchema,
});
export type ConversationTransport = z.infer<typeof ConversationTransportSchema>;
export type ConversationEvent = z.infer<typeof ConversationEventSchema>;
export type ConversationCommand = z.infer<typeof ConversationCommandSchema>;
export type CommandEnvelope = z.infer<typeof CommandEnvelopeSchema>;
