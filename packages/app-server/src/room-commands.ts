import { z } from "zod";
import { RoomCommandRequestSchema, type RoomUserCommand } from "@agentmesh/core";
import type { RoomStore } from "@agentmesh/runtime/src/rooms/store.js";
import { RoomCommandError } from "@agentmesh/runtime/src/rooms/tasks.js";

const Id = z.string().min(1).max(160), Revision = z.number().int().nonnegative();
const Commands = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("decision.choose"), decisionId: Id, expectedRevision: Revision, optionIndex: Revision }),
  z.strictObject({ type: z.literal("grant.approve"), requestId: Id, maxUses: z.number().int().min(1).max(100) }),
  z.strictObject({ type: z.literal("context.revise_saved_sources"), entryId: Id, expectedRevision: Revision, body: z.string().min(1) }),
  z.strictObject({ type: z.literal("decision.replace"), decisionId: Id, statement: z.string().min(1) }),
]);
const Request = z.strictObject({ idempotencyKey: Id, goalId: Id.nullable(), goalGeneration: z.number().int().positive().nullable(), command: Commands });

/** Display text may be redacted. Resolve immutable choices and references on
 * the server, then use the same authority/revision/idempotency path as CLI. */
export function resolveRoomStudioCommand(store: RoomStore, roomId: string, input: unknown) {
  const ui = Request.safeParse(input);
  if (!ui.success) return RoomCommandRequestSchema.parse(input);
  const request = ui.data, selected = request.command, state = store.read(roomId);
  let command: RoomUserCommand;
  if (selected.type === "decision.choose") {
    const decision = state.decisions.find(d => d.id === selected.decisionId && d.goalId === request.goalId), resolution = decision?.options[selected.optionIndex];
    if (resolution === undefined) throw new RoomCommandError("决策或选项不属于本次目标");
    command = { type: "decision.respond", decisionId: selected.decisionId, expectedRevision: selected.expectedRevision, resolution };
  } else if (selected.type === "grant.approve") {
    const action = state.actionRequests.find(r => r.id === selected.requestId && r.goalId === request.goalId && r.goalGeneration === request.goalGeneration);
    if (!action || !["task.manage", "decision.adopt"].includes(action.capability)) throw new RoomCommandError("请求不存在或执行能力尚未开放");
    command = { type: "grant.create", requestId: action.id, goalId: action.goalId, capability: action.capability, object: action.object, memberId: action.requesterId, maxUses: selected.maxUses, expiresAt: null };
  } else if (selected.type === "context.revise_saved_sources") {
    const entry = state.contextEntries.find(e => e.id === selected.entryId && e.revision === selected.expectedRevision && e.goalId === request.goalId);
    if (!entry) throw new RoomCommandError("资料版本不属于本次目标");
    command = { type: "context.revise", entryId: entry.id, expectedRevision: entry.revision, body: selected.body, sourceRefs: entry.sourceRefs, conflictsWith: entry.conflictsWith };
  } else {
    const prior = state.recordedDecisions.find(d => d.id === selected.decisionId && d.goalId === request.goalId);
    if (!prior) throw new RoomCommandError("决定不属于本次目标");
    command = { type: "decision.record", scope: prior.scope, statement: selected.statement, sourceRefs: prior.sourceRefs, supersedes: prior.id };
  }
  return RoomCommandRequestSchema.parse({ ...request, command });
}
