import { z } from "zod";
import { deliveryFailureReason, type RoomState } from "@agentmesh/core";
import type { RoomStore } from "../member-sessions/store.js";
import { RoomInvocationIntentSchema, RoomInvocationResultSchema, RoomInvocationStartedSchema } from "../invocations/room.js";
import { RoomProtocolResultSchema } from "../invocations/protocol.js";
import { unspawnedRetryIssue } from "../member-sessions/retry.js";
import { redactRoomContext } from "../member-sessions/context.js";

/** The view only exposes recorded evidence. A reservation or budget charge is
 * not a process start, and a configured model is not an observed model. */
export function readRoomTurnEvidence(store: RoomStore, roomId: string, turn: RoomState["turns"][number], details = true) {
  const read = <S extends z.ZodType>(ref: string | null | undefined, schema: S): z.infer<S> | null => ref ? schema.parse(JSON.parse(store.readBlob(roomId, ref).toString("utf8"))) : null;
  const intent = read(turn.invocationRef, RoomInvocationIntentSchema), started = read(turn.invocationStartedRef, RoomInvocationStartedSchema), result = read(turn.invocationResultRef, RoomInvocationResultSchema);
  const protocol = details ? read(turn.protocolRef, RoomProtocolResultSchema) : null;
  if (intent && (intent.turnId !== turn.id || intent.memberId !== turn.memberId || intent.attemptId !== turn.attemptId)) throw new Error("回合调用证据不匹配");
  if (started && started.intentRef !== turn.invocationRef || result && result.intentRef !== turn.invocationRef) throw new Error("回合启动或结束证据不匹配");
  // Receipts commit independently before the final protocol blob. Recovery
  // must expose actions from that crash window, including rejected actions.
  const actions = new Map((protocol?.actions ?? []).map(action => [action.receipt.id, action]));
  if (details) for (const receipt of store.read(roomId).receipts) {
    if (receipt.attemptId === turn.attemptId && receipt.actionId.startsWith("action.") && !actions.has(receipt.id)) actions.set(receipt.id, { actionId: receipt.actionId, receipt });
  }
  return {
    turnId: turn.id, memberId: turn.memberId, startedAt: started?.startedAt ?? result?.startedAt ?? null,
    endedAt: result?.exitedAt ?? null, configuredModel: intent?.model ?? null, actualModel: result?.observations.model ?? null,
    result, actions: [...actions.values()], protocolComplete: protocol !== null, category: protocol?.category ?? null,
    output: protocol ? redactRoomContext(store.readBlob(roomId, protocol.bodyRef).toString("utf8")).content : null,
  };
}

export function readMessageDeliveryEvidence(store: RoomStore, roomId: string, messageId: string) {
  const state=store.read(roomId),message=state.messages.find(m=>m.id===messageId);
  if(!message)throw new Error("消息不存在");
  const attempts=state.turns.filter(turn=>turn.memberId===message.to&&state.contextSnapshots.some(snapshot=>snapshot.id===turn.contextSnapshotId&&snapshot.triggerMessageIds.includes(messageId))).map(turn=>{
    const facts=readRoomTurnEvidence(store,roomId,turn,false);
    return {turnId:turn.id,attemptId:turn.attemptId,epoch:turn.epoch,state:turn.state,code:turn.state==="interrupted"||turn.state==="stopping"?"unknown":turn.preflightFailure?.code??facts.result?.failureCode??(facts.result?.timedOut?"timeout":facts.result?.failure==="commit"?"unknown":facts.result?.failure==="provider"?"provider":facts.result?.failure==="process"?"process":null),unspawned:turn.preflightFailure?.unspawned===true,startedAt:facts.startedAt,endedAt:facts.endedAt};
  });
  const latest=attempts.at(-1),turn=state.turns.find(t=>t.id===latest?.turnId);
  const retryIssue=turn?unspawnedRetryIssue(state,turn):null;
  const canRetry=!!turn&&!retryIssue;
  const code=latest&&["queued","starting","running"].includes(latest.state)?latest.state:latest?.code??(message.deliveryState==="queued"?"queued":message.deliveryState==="failed"?"unknown":"none");

  return {messageId,attempts,code,reason:turn?.state==="failed"&&turn.preflightFailure?.unspawned&&retryIssue?retryIssue:deliveryFailureReason(code),canRetry:Boolean(canRetry),nextAction:canRetry?"retry_unspawned":code==="resource"?"permit_recovery":code==="session"||code==="provider"?"member_recovery":"inspect_evidence"};
}
