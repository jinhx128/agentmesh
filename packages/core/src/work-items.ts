import { z } from "zod";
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
export const WorkAuthorityChangeSchema = z.strictObject({
  workItemId: Id, fromCoordinatorParticipantId: Id, toCoordinatorParticipantId: Id,
  expectedAuthorityRevision: Revision, reason: z.string().min(1).max(2000), requestId: Id,
});
export type WorkAuthorityChange = z.infer<typeof WorkAuthorityChangeSchema>;
export function canRetryUnspawned(status: WorkItem["status"], attempts: number): boolean {
  return status === "failed" && attempts < 3;
}
