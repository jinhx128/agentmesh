import { z } from "zod";
import { RoomGoalStateSchema } from "./rooms.js";
import type { Conversation } from "./conversations.js";
const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const Revision = z.number().int().nonnegative();
/** Work authority overlay keyed by the canonical Goal identity; it does not own Goal state. */
export const WorkItemSchema = z.strictObject({
  id: Id, conversationId: Id, originMessageId: Id.nullable(), presentation: z.enum(["lightweight", "structured"]),
  ownerParticipantId: Id.nullable(), coordinatorParticipantId: Id, authorityRevision: Revision,
  budgetRevision: Revision,
});
export type WorkItem = z.infer<typeof WorkItemSchema>;
export const WorkItemProjectionSchema = WorkItemSchema.extend({ state: RoomGoalStateSchema });
export type WorkItemProjection = z.infer<typeof WorkItemProjectionSchema>;
export function projectWorkItem(goal: { id: string; state: WorkItemProjection["state"] }, work: WorkItem): WorkItemProjection {
  const authority = WorkItemSchema.parse(work);
  if (goal.id !== authority.id) throw new Error("work item identity does not match its canonical goal");
  return WorkItemProjectionSchema.parse({ ...authority, state: goal.state });
}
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
export function assertWorkAuthorityChange(change: WorkAuthorityChange, current: WorkItem, conversation: Conversation, nextAuthorityRevision: number = current.authorityRevision + 1): void {
  WorkAuthorityChangeSchema.parse(change);
  assertWorkItemScope(current, conversation);
  if (change.workItemId !== current.id) throw new Error("work authority change belongs to another work item");
  if (change.fromCoordinatorParticipantId !== current.coordinatorParticipantId) throw new Error("work authority source is stale");
  if (change.expectedAuthorityRevision !== current.authorityRevision) throw new Error("work authority revision is stale");
  if (nextAuthorityRevision !== current.authorityRevision + 1) throw new Error("work authority revision must advance exactly once");
  if (!conversation.participants.some(p => p.id === change.toCoordinatorParticipantId && p.enabled)) throw new Error("new coordinator must be enabled in this conversation");
}
export function canRetryUnspawned(state: WorkItemProjection["state"], attempts: number): boolean {
  return state === "failed" && attempts < 3;
}
