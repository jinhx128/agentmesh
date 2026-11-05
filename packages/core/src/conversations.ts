import { z } from "zod";

const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const Text = z.string().min(1);
const Revision = z.number().int().nonnegative();
export const CONVERSATION_SCHEMA_VERSION = 1 as const;
export const ConversationParticipantSchema = z.strictObject({
  id: Id, profileId: Id, name: Text, responsibility: Text,
  enabled: z.boolean(), joinedSequence: Revision, leftSequence: Revision.nullable(),
  sessionEpoch: z.number().int().positive(), configHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
});
export type ConversationParticipant = z.infer<typeof ConversationParticipantSchema>;
export const HistoryGrantSchema = z.strictObject({
  id: Id, conversationId: Id, recipientParticipantId: Id, boundarySequence: Revision,
  selectedMessageIds: z.array(Id).max(1000), summaryRef: Id.nullable(), sourceRefs: z.array(Id).max(1000),
  scopeRevision: Revision, createdBy: z.literal("user"), epoch: z.number().int().positive(),
});
export type HistoryGrant = z.infer<typeof HistoryGrantSchema>;
export const ConversationSchema = z.strictObject({
  schemaVersion: z.literal(CONVERSATION_SCHEMA_VERSION), id: Id, workspaceId: Id, title: Text,
  state: z.enum(["active", "paused", "deleted"]), primaryParticipantId: Id, primaryRevision: Revision,
  participants: z.array(ConversationParticipantSchema).min(1).max(32), historyGrants: z.array(HistoryGrantSchema),
  executionRootId: Id.nullable(), executionEpoch: z.number().int().positive(), revision: Revision,
}).superRefine((conversation, ctx) => {
  const enabled = conversation.participants.filter(p => p.enabled);
  if (enabled.length === 0) ctx.addIssue({ code: "custom", path: ["participants"], message: "active conversation requires one enabled participant" });
  if (!enabled.some(p => p.id === conversation.primaryParticipantId)) ctx.addIssue({ code: "custom", path: ["primaryParticipantId"], message: "primary must be enabled" });
  if (new Set(conversation.participants.map(p => p.id)).size !== conversation.participants.length) ctx.addIssue({ code: "custom", path: ["participants"], message: "duplicate participant" });
  for (const grant of conversation.historyGrants) if (grant.conversationId !== conversation.id || !conversation.participants.some(p => p.id === grant.recipientParticipantId)) ctx.addIssue({ code: "custom", path: ["historyGrants"], message: "history grant scope mismatch" });
});
export type Conversation = z.infer<typeof ConversationSchema>;
export const CreateConversationInputSchema = z.strictObject({
  workspaceId: Id, title: Text, mode: z.enum(["single", "team"]), primaryProfileId: Id,
  participants: z.array(z.strictObject({ profileId: Id, name: Text, responsibility: Text })).min(1).max(32),
});
export type CreateConversationInput = z.infer<typeof CreateConversationInputSchema>;
export function assertConversationCreation(input: CreateConversationInput): void {
  const parsed = CreateConversationInputSchema.parse(input);
  const count = parsed.participants.length;
  if (parsed.mode === "single" && count !== 1) throw new Error("single conversation requires exactly one participant");
  if (parsed.mode === "team" && count < 2) throw new Error("team conversation requires at least two participants");
  if (!parsed.participants.some(p => p.profileId === parsed.primaryProfileId)) throw new Error("primary profile must be a participant");
}
