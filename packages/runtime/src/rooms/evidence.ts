import { z } from "zod";
import type { RoomState } from "@agentmesh/core";
import type { RoomStore } from "./store.js";
import { RoomInvocationIntentSchema, RoomInvocationResultSchema, RoomInvocationStartedSchema } from "../invocations/room.js";
import { RoomProtocolResultSchema } from "../invocations/protocol.js";
import { unspawnedRetryIssue } from "./retry.js";
import { redactRoomContext } from "./context.js";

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
  const reasons:Record<string,string>={configuration:"成员配置或模型服务配置不可用，请检查Agent设置",capability:"成员能力验证缺失或已过期，请重新验证",resource:"工作目录许可被占用或身份变化，请到恢复中心核对",authentication:"模型服务认证未通过，请检查已有登录或环境配置",connection:"模型服务连接失败，请检查服务地址和网络；确认执行结果后再继续",session:"成员会话绑定待核对，请打开成员的会话恢复",preflight:"启动前准备失败，尚未创建模型进程",timeout:"调用超时，可能已执行；请先查看输出和动作证据",provider:"模型返回格式或会话身份验证失败，请核对成员会话",process:"调用进程失败，请核对退出和动作证据",unknown:"执行或提交结果未知，不可直接重试；先核对调用证据",queued:"新尝试已排队，等待成员可用，尚未实际启动",starting:"尝试正在准备启动",running:"尝试正在执行",none:"尚无失败证据"};
  return {messageId,attempts,code,reason:turn?.state==="failed"&&turn.preflightFailure?.unspawned&&retryIssue?retryIssue:reasons[code]??reasons.unknown,canRetry:Boolean(canRetry),nextAction:canRetry?"retry_unspawned":code==="resource"?"permit_recovery":code==="session"||code==="provider"?"member_recovery":"inspect_evidence"};
}
