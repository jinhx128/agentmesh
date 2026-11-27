import { z } from "zod";
const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
export const ConversationWorkActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("task.delegate"), id: Id, ownerParticipantId: Id, title: z.string().min(1).max(200), request: z.string().min(1).max(16000), dependsOn: z.array(Id).max(32), reviewerParticipantId: Id.nullable().optional() }),
  z.strictObject({ kind: z.literal("task.rework"), taskId: Id, request: z.string().min(1).max(16000) }),
]);
export const ConversationWorkOutputSchema = z.strictObject({ text: z.string().min(1).max(65536), disposition: z.enum(["done", "wait", "continue"]), actions: z.array(ConversationWorkActionSchema).max(8), review: z.enum(["pass", "changes_requested"]).optional() });
export const ConversationFileActionSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("terminal.run"), command: z.string().min(1).max(4096),
    args: z.array(z.string().max(32768)).max(128).optional(),
    cwdPath: z.string().min(1).max(4096).optional(),
    stdinPath: z.string().min(1).max(4096).optional(), stdoutPath: z.string().min(1).max(4096).optional(),
    expectedHash: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
  }),
  z.strictObject({ operation: z.literal("dependencies.install") }),
  z.strictObject({ operation: z.literal("web.read"), url: z.string().url().max(4096), find: z.string().min(1).max(256).optional() }),
  z.strictObject({operation:z.literal("attachment.write"),attachmentId:Id,content:z.string().max(4*1024*1024),expectedHash:z.string().regex(/^[a-f0-9]{64}$/)}),
  z.strictObject({ operation: z.literal("read"), path: z.string().min(1).max(4096) }),
  z.strictObject({ operation: z.literal("list"), path: z.string().max(4096) }),
  z.strictObject({ operation: z.literal("check"), path: z.string().min(1).max(4096), contains: z.string().max(1000).optional() }),
  z.strictObject({ operation: z.literal("write"), path: z.string().min(1).max(4096), content: z.string().max(4 * 1024 * 1024), expectedHash: z.string().regex(/^[a-f0-9]{64}$/).nullable() }),
  z.strictObject({ operation: z.literal("delete"), path: z.string().min(1).max(4096), expectedHash: z.string().regex(/^[a-f0-9]{64}$/) }),
]);
export type ConversationFileAction = z.infer<typeof ConversationFileActionSchema>;
export const ConversationContextReadSchema = z.union([
  z.strictObject({ messageIds: z.array(Id).min(1).max(50) }),
  z.strictObject({ cursor: z.string().min(1).max(4096) }),
  z.strictObject({ latest: z.literal(true) }),
]);
export const ConversationWorkOutputWithFilesSchema = ConversationWorkOutputSchema.extend({ fileActions: z.array(ConversationFileActionSchema).max(16).optional(), contextRead: ConversationContextReadSchema.optional() });
export type ConversationWorkAction = z.infer<typeof ConversationWorkActionSchema>;
export type ConversationWorkOutput = z.infer<typeof ConversationWorkOutputSchema>;
