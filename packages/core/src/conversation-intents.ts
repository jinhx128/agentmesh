import { z } from "zod";
const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
export const ConversationIntentProposalSchema = z.strictObject({ messageId: Id, kind: z.enum(["chat", "work.create", "work.update", "control", "clarify"]), participantIds: z.array(Id).max(32), targetWorkItemId: Id.nullable(), title: z.string().min(1).max(200), request: z.string().min(1).max(65536), explanation: z.string().min(1).max(1000), ambiguity: z.enum(["none", "needs_user_choice"]), proposedSteps: z.array(z.string().min(1).max(500)).max(32) });
export type ConversationIntentProposal = z.infer<typeof ConversationIntentProposalSchema>;
