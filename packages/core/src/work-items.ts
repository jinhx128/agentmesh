import { z } from "zod";
import type { Conversation } from "./conversations.js";
const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const Revision = z.number().int().nonnegative();
export const WorkItemSchema = z.strictObject({
  id: Id, conversationId: Id, originMessageId: Id.nullable(), presentation: z.enum(["lightweight", "structured"]),
  ownerParticipantId: Id.nullable(), coordinatorParticipantId: Id, authorityRevision: Revision,
  status: z.enum(["queued", "running", "waiting_dependency", "waiting_user", "paused", "succeeded", "failed", "cancelled", "unknown"]),
  goalId: Id, budgetRevision: Revision,
}).superRefine((work, ctx) => {
  if (work.status === "running" && work.coordinatorParticipantId.length === 0) ctx.addIssue({ code: "custom", path: ["coordinatorParticipantId"], message: "running work requires coordinator" });
});
export type WorkItem = z.infer<typeof WorkItemSchema>;
export function assertWorkItemScope(work: WorkItem, conversation: Conversation): void {
  WorkItemSchema.parse(work); if (work.conversationId !== conversation.id) throw new Error("work item belongs to another conversation");
  const enabled = conversation.participants.filter(p => p.enabled);
  if (!enabled.some(p => p.id === work.coordinatorParticipantId)) throw new Error("work coordinator is not an enabled conversation participant");
  if (work.ownerParticipantId && !conversation.participants.some(p => p.id === work.ownerParticipantId)) throw new Error("work owner is not a conversation participant");
}
export const WorkAuthorityChangeSchema = z.strictObject({
  workItemId: Id, fromCoordinatorParticipantId: Id, toCoordinatorParticipantId: Id,
  expectedAuthorityRevision: Revision, reason: z.string().min(1).max(2000), requestId: Id,
}).superRefine((change, ctx) => {
  if (change.fromCoordinatorParticipantId === change.toCoordinatorParticipantId) ctx.addIssue({ code: "custom", path: ["toCoordinatorParticipantId"], message: "authority change must change coordinator" });
});
export type WorkAuthorityChange = z.infer<typeof WorkAuthorityChangeSchema>;
export function assertWorkAuthorityChange(change: WorkAuthorityChange, currentCoordinatorParticipantId: string, currentAuthorityRevision: number, nextAuthorityRevision: number = currentAuthorityRevision + 1, conversation?: Conversation): void {
  WorkAuthorityChangeSchema.parse(change);
  if (change.fromCoordinatorParticipantId !== currentCoordinatorParticipantId) throw new Error("work authority source is stale");
  if (change.expectedAuthorityRevision !== currentAuthorityRevision) throw new Error("work authority revision is stale");
  if (nextAuthorityRevision !== currentAuthorityRevision + 1) throw new Error("work authority revision must advance exactly once");
  if (conversation && !conversation.participants.some(p => p.id === change.toCoordinatorParticipantId && p.enabled)) throw new Error("new coordinator must be enabled in this conversation");
}
export function canRetryUnspawned(status: WorkItem["status"], attempts: number): boolean {
  return status === "failed" && attempts < 3;
}
