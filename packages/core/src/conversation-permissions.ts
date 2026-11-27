import { z } from "zod";

export const ConversationPermissionModeSchema = z.enum(["read-only", "workspace-write", "full-access"]);
export type ConversationPermissionMode = z.infer<typeof ConversationPermissionModeSchema>;
