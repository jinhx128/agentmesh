import { z } from "zod";
const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const Hash = z.string().regex(/^[a-f0-9]{64}$/);
export const AttachmentPermissionSchema = z.strictObject({ participantId: Id, epoch: z.number().int().positive().default(1), access: z.enum(["read", "edit"]), revision: z.number().int().nonnegative() });
export const AttachmentSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("upload"), attachmentId: Id, contentHash: Hash }),
  z.strictObject({ kind: z.literal("workspace"), workspaceId: Id, executionRootId: Id.nullable(), relativePath: z.string().min(1).max(4096).refine(value => !value.includes("\\") && !value.includes("\0") && !value.startsWith("/") && !/^[A-Za-z]:/.test(value) && value.split("/").every(part => part !== ".." && part !== "." && part !== ""), "unsafe relative path"), contentHash: Hash }),
  z.strictObject({ kind: z.literal("derived"), parentAttachmentIds: z.array(Id).min(1).max(100), operation: z.string().min(1).max(160) }),
]);
export const ConversationAttachmentSchema = z.strictObject({ id: Id, conversationId: Id, uploaderParticipantId: z.literal("user"), name: z.string().min(1).max(255), mimeType: z.string().min(1).max(160), size: z.number().int().nonnegative().max(128 * 1024 * 1024), contentHash: Hash, source: AttachmentSourceSchema, permissions: z.array(AttachmentPermissionSchema).max(32), permissionRevision: z.number().int().nonnegative(), createdAt: z.string().datetime() });
export type ConversationAttachment = z.infer<typeof ConversationAttachmentSchema>;
