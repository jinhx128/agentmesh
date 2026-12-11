import { createHash, randomUUID } from "node:crypto";
import { RoomService } from "../member-sessions/service.js";
import { RoomCommandError } from "../member-sessions/tasks.js";
import { reserveRoomCall } from "../member-sessions/budget.js";
import { canRepairRoomTurn, RoomProtocolResultSchema, type RoomTurnActor } from "./protocol.js";

/** One fresh attempt, with no committed business actions from the failed turn.
 * The eligibility check, budget charge, task claim and input freeze are atomic. */
export async function reserveRoomRepair(service: RoomService, roomId: string, turnId: string): Promise<RoomTurnActor | null> {
  try {
    const result = await service.store.transact(roomId, {
      idempotencyKey: `sys.repair.${turnId}`, commandHash: createHash("sha256").update(turnId).digest("hex"),
    }, state => {
      const prior = state.turns.find(t => t.id === turnId);
      if (!prior?.protocolRef || prior.state !== "failed") throw new RoomCommandError("该回合不能自动修正");
      const protocol = RoomProtocolResultSchema.parse(JSON.parse(service.store.readBlob(roomId, prior.protocolRef).toString("utf8")));
      if (!canRepairRoomTurn(state, turnId, protocol)) throw new RoomCommandError("修正条件、权限或预算已变化");
      const previous = state.contextSnapshots.find(s => s.id === prior.contextSnapshotId)!;
      const budgetChargedAt = reserveRoomCall(state, prior.goalId!, prior.memberId);
      const id = randomUUID(), attemptId = randomUUID(), snapshotId = randomUUID();
      state.turns.push({ id, attemptId, memberId: prior.memberId, goalId: prior.goalId, taskId: prior.taskId, purpose: prior.purpose,
        epoch: 1, state: "starting", contextSnapshotId: snapshotId, reconciliation: null, repairOfAttemptId: prior.attemptId, budgetChargedAt });
      for(const item of state.outbox.filter(o=>o.turnId===prior.id&&o.state==="failed")){item.state="claimed";item.turnId=id;}
      for(const message of state.messages.filter(m=>previous.triggerMessageIds.includes(m.id)&&m.deliveryState==="failed"))message.deliveryState="claimed";
      if (prior.purpose === "execute") {
        const task = state.tasks.find(t => t.id === prior.taskId)!;
        task.state = "running"; task.revision++;
      }
      service.freezeTurnContext(state, previous, snapshotId);
      return {
        events: [{ id: randomUUID(), type: "turn.changed", actorId: prior.memberId, entityId: id, goalId: prior.goalId, message: "已扣额度，准备唯一一次格式或版本修正" }],
        receipt: { status: "accepted", entityId: id, entityRevision: null, reason: "" },
      };
    });
    if (result.replayed) return null;
    const turn = result.state.turns.find(t => t.id === result.receipt.entityId)!;
    return { kind: "member", memberId: turn.memberId, turnId: turn.id, attemptId: turn.attemptId, epoch: turn.epoch };
  } catch (error) {
    if (error instanceof RoomCommandError) return null;
    throw error;
  }
}
