import { z } from "zod";

const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const Text = z.string().min(1);
const Revision = z.number().int().nonnegative();
export const CONVERSATION_SCHEMA_VERSION = 1 as const;
export const ConversationParticipantSchema = z.strictObject({
  id: Id, profileId: Id, name: Text, responsibility: Text,
  enabled: z.boolean(), joinedSequence: Revision, leftSequence: Revision.nullable(),
  sessionEpoch: z.number().int().positive(), configHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
}).superRefine((participant, ctx) => {
  if (participant.leftSequence !== null && participant.leftSequence < participant.joinedSequence) ctx.addIssue({ code: "custom", path: ["leftSequence"], message: "left sequence cannot precede join" });
  if (participant.enabled && participant.leftSequence !== null) ctx.addIssue({ code: "custom", path: ["enabled"], message: "enabled participant cannot have left sequence" });
  if (!participant.enabled && participant.leftSequence === null) ctx.addIssue({ code: "custom", path: ["leftSequence"], message: "disabled participant requires left sequence" });
});
export type ConversationParticipant = z.infer<typeof ConversationParticipantSchema>;
export const HistoryGrantSchema = z.strictObject({
  id: Id, conversationId: Id, recipientParticipantId: Id, boundarySequence: Revision,
  selectedMessageIds: z.array(Id).max(1000), summaryRef: Id.nullable(), sourceRefs: z.array(Id).max(1000),
  scopeRevision: Revision, createdBy: z.literal("user"), epoch: z.number().int().positive(),
}).superRefine((grant, ctx) => {
  if (grant.selectedMessageIds.length === 0 && grant.summaryRef === null && grant.sourceRefs.length === 0) ctx.addIssue({ code: "custom", path: ["selectedMessageIds"], message: "history grant must contain selected messages, summary or sources" });
  if (new Set(grant.selectedMessageIds).size !== grant.selectedMessageIds.length || new Set(grant.sourceRefs).size !== grant.sourceRefs.length) ctx.addIssue({ code: "custom", path: ["selectedMessageIds"], message: "history grant references must be unique" });
});
export type HistoryGrant = z.infer<typeof HistoryGrantSchema>;
export function assertHistoryGrantExpansion(previous: HistoryGrant, next: HistoryGrant): void {
  HistoryGrantSchema.parse(previous); HistoryGrantSchema.parse(next);
  if (previous.conversationId !== next.conversationId || previous.recipientParticipantId !== next.recipientParticipantId || previous.epoch !== next.epoch) throw new Error("history grant identity changed");
  if (next.scopeRevision <= previous.scopeRevision || next.boundarySequence < previous.boundarySequence) throw new Error("history grant must expand at a newer scope revision");
  const selected = new Set(next.selectedMessageIds); if (!previous.selectedMessageIds.every(id => selected.has(id))) throw new Error("history grant cannot shrink selected messages");
  if (previous.summaryRef !== null && previous.summaryRef !== next.summaryRef) throw new Error("history grant cannot remove its summary");
  if (!previous.sourceRefs.every(ref => next.sourceRefs.includes(ref))) throw new Error("history grant cannot shrink source refs");
}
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
  if (new Set(conversation.historyGrants.map(g => g.id)).size !== conversation.historyGrants.length) ctx.addIssue({ code: "custom", path: ["historyGrants"], message: "duplicate history grant" });
  for (const grant of conversation.historyGrants) {
    const recipient = conversation.participants.find(p => p.id === grant.recipientParticipantId);
    if (grant.conversationId !== conversation.id || !recipient) ctx.addIssue({ code: "custom", path: ["historyGrants"], message: "history grant scope mismatch" });
    else if (grant.epoch !== recipient.sessionEpoch || grant.scopeRevision > conversation.revision || grant.boundarySequence < recipient.joinedSequence || (recipient.leftSequence !== null && grant.boundarySequence > recipient.leftSequence)) ctx.addIssue({ code: "custom", path: ["historyGrants"], message: "history grant crosses participant epoch or revision boundary" });
  }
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
