import { z } from "zod";
const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
export const ConversationIntentProposalSchema = z.strictObject({
  messageId: Id, kind: z.enum(["chat", "work.create", "work.update", "control", "clarify"]),
  participantIds: z.array(Id).min(1).max(32), targetWorkItemId: Id.nullable(),
  title: z.string().min(1).max(200), request: z.string().min(1).max(65536),
  explanation: z.string().min(1).max(1000), ambiguity: z.enum(["none", "needs_user_choice"]),
  proposedSteps: z.array(z.string().min(1).max(500)).max(32),
  action: z.enum(["primary.set", "work.pause", "work.resume", "work.progress", "work.cancel", "work.summary", "work.handoff", "work.accept"]).optional(),
  targetParticipantId: Id.optional(),
});
export type ConversationIntentProposal = z.infer<typeof ConversationIntentProposalSchema>;
