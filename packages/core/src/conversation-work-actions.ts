import { z } from "zod";
const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const Revision = z.number().int().nonnegative();
export const ConversationWorkActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("task.delegate"), id: Id, ownerParticipantId: Id, title: z.string().min(1).max(200), request: z.string().min(1).max(16000), dependsOn: z.array(Id).max(32), reviewerParticipantId: Id.nullable().optional(),
    /** false: the step only reads and analyzes, so it runs read-only and in parallel with others. */
    writes: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("task.rework"), taskId: Id, request: z.string().min(1).max(16000),
    /** The member who redoes the step; the coordinator may name itself to take a failed step over. */
    ownerParticipantId: Id.optional(),
    /** The revision the coordinator saw fail; a step that moved on is not reworked. */
    expectedTaskRevision: Revision.optional() }),
]);
export const ConversationWorkOutputSchema = z.strictObject({ text: z.string().min(1).max(65536), disposition: z.enum(["done", "wait", "continue"]), actions: z.array(ConversationWorkActionSchema).max(8), review: z.enum(["pass", "changes_requested"]).optional(),
  /** Only honored for the first user request of a conversation whose title was generated automatically. */
  title: z.string().min(1).max(120).optional() });
export const ConversationContextReadSchema = z.union([
  z.strictObject({ messageIds: z.array(Id).min(1).max(50) }),
  z.strictObject({ cursor: z.string().min(1).max(4096) }),
  z.strictObject({ latest: z.literal(true) }),
]);
export const ConversationWorkOutputWithFilesSchema = ConversationWorkOutputSchema.extend({ contextRead: ConversationContextReadSchema.optional() });
export type ConversationWorkAction = z.infer<typeof ConversationWorkActionSchema>;
export type ConversationWorkOutput = z.infer<typeof ConversationWorkOutputSchema>;
