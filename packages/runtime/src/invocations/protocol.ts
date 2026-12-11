import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { parseRoomTurnResult, roomControlBlocksWork, RoomActionReceiptSchema, RoomTurnResultSchema, type RoomState } from "@agentmesh/core";
import { RoomService, type RoomActor } from "../member-sessions/service.js";
import { redactRoomContext } from "../member-sessions/context.js";
import { RoomCommandError } from "../member-sessions/tasks.js";
import type { RoomEventDraft } from "../member-sessions/store.js";
import { roomWaitTargetIsValid } from "../member-sessions/wakeups.js";
import { decodeRoomReferences, RoomReferenceError } from "../member-sessions/references.js";

export type RoomTurnActor = Extract<RoomActor, {kind:"member"}>;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const RoomProtocolResultSchema = z.strictObject({
  schemaVersion: z.literal(1), finalHash: z.string(), bodyRef: z.string(), envelope: RoomTurnResultSchema.nullable(),
  category: z.enum(["invalid_envelope", "stale_revision", "rejected", "unsupported", "unknown"]).nullable(),
  acceptedActions: z.number().int().nonnegative(), repairEligible: z.boolean(),
  actions: z.array(z.strictObject({ actionId: z.string(), receipt: RoomActionReceiptSchema })),
});
export type RoomProtocolResult = z.infer<typeof RoomProtocolResultSchema>;

export function assertRoomTurnActor(state: RoomState, actor: RoomTurnActor, requireRunning = true) {
  const turn = state.turns.find(t => t.id === actor.turnId && t.memberId === actor.memberId && t.attemptId === actor.attemptId && t.epoch === actor.epoch);
  if (!turn || !state.members.some(m => m.id === actor.memberId && m.enabled)) throw new RoomCommandError("回合身份或代际无效");
  if (requireRunning && (turn.state !== "running" || state.room.state !== "open" || state.controlRequests.some(r => roomControlBlocksWork(state,r,turn)))) throw new RoomCommandError("回合正在停止或身份已失效");
  const snapshot = state.contextSnapshots.find(s => s.id === turn.contextSnapshotId)!;
  if (turn.goalId && (state.room.currentGoalId !== turn.goalId || !state.goals.some(g => g.id === turn.goalId && g.generation === snapshot.goalGeneration && (!requireRunning || g.state === "active")))) throw new RoomCommandError("回合目标或代际已变化");
  return {turn,snapshot};
}

/** Eligibility is rechecked by the scheduler in the reservation transaction.
 * This is a single new attempt with normal budget charging, never a retry loop.
 */
export function canRepairRoomTurn(state: RoomState, turnId: string, result: RoomProtocolResult): boolean {
  const turn=state.turns.find(t=>t.id===turnId), goal=state.goals.find(g=>g.id===turn?.goalId);
  const snapshot=state.contextSnapshots.find(s=>s.id===turn?.contextSnapshotId), task=state.tasks.find(t=>t.id===turn?.taskId);
  if (!turn || !goal || !result.repairEligible || result.acceptedActions !== 0 || turn.repairOfAttemptId
    || !["invalid_envelope","stale_revision"].includes(result.category ?? "") || !["running","failed"].includes(turn.state)
    || goal.state !== "active" || state.room.currentGoalId !== goal.id || state.room.state !== "open" || !state.room.coordinatorId
    || goal.budget.chargedCalls >= goal.budget.maxCalls-goal.budget.reservedClosingCalls || goal.budget.activeElapsedMs >= goal.budget.activeDurationMs
    || !snapshot || snapshot.goalGeneration!==goal.generation
    || !state.members.some(m=>m.id===turn.memberId && m.enabled) || task?.suspended
    || (turn.purpose==="execute" && (!task || task.ownerId!==turn.memberId || !["running","failed"].includes(task.state) || task.waitingOn.length
      || !task.dependsOn.every(id=>state.tasks.some(d=>d.id===id && d.goalId===goal.id && ((d.state==="done" && !d.stale) || d.waiver!==null)))))
    || (turn.purpose==="review" && (!task || task.reviewerId!==turn.memberId || task.state!=="in_review"))
    || state.turns.slice(state.turns.indexOf(turn)+1).some(t=>t.memberId===turn.memberId && t.goalId===turn.goalId && t.taskId===turn.taskId)
    || state.turns.some(t=>t.id!==turn.id && (t.memberId===turn.memberId || (turn.taskId!==null && t.taskId===turn.taskId && t.purpose==="execute")) && (["queued","starting","running","stopping"].includes(t.state) || (t.state==="interrupted" && !t.reconciliation)))
    || state.turns.some(t=>t.repairOfAttemptId===turn.attemptId) || state.controlRequests.some(r=>roomControlBlocksWork(state,r,turn))) return false;
  return true;
}

function safeOutput(text: string) {
  // Parse first so escaped PEM/newlines in JSON strings are redacted as text.
  const redact=(value: unknown): unknown => typeof value === "string" ? redactRoomContext(value).content
    : Array.isArray(value) ? value.map(redact) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k,v])=>[k,redact(v)])) : value;
  try { return JSON.stringify(redact(JSON.parse(text))); }
  catch { return redactRoomContext(text).content; }
}
export function readRoomProtocolResult(service: RoomService, roomId: string, turnId: string): RoomProtocolResult | null {
  const turn=service.store.read(roomId).turns.find(t=>t.id===turnId);
  return turn?.protocolRef ? RoomProtocolResultSchema.parse(JSON.parse(service.store.readBlob(roomId,turn.protocolRef).toString("utf8"))) : null;
}

/** Internal only: finalText has already passed provider lifecycle, model,
 * cwd, process exit and tool checks. No actor or goal is read from model text. */
export async function applyRoomTurnResult(service: RoomService, roomId: string, actor: RoomTurnActor, finalText: string): Promise<RoomProtocolResult> {
  const initial=service.store.read(roomId), bound=assertRoomTurnActor(initial,actor,false), finalHash=hash(finalText);
  if (bound.turn.protocolRef) {
    const prior=readRoomProtocolResult(service,roomId,actor.turnId)!;
    if (prior.finalHash !== finalHash) throw new RoomCommandError("同一 attempt 已经提交不同结果");
    return prior;
  }
  assertRoomTurnActor(initial,actor);
  let envelope: RoomProtocolResult["envelope"]=null, category: RoomProtocolResult["category"]=null;
  try {
    // A no-goal reply still validates the entire schema. Retain its text while
    // explicitly declining collaboration; it cannot create an invisible goal.
    const scope={goalId:bound.turn.goalId??"schema-only"};
    const decoded = decodeRoomReferences(finalText, bound.snapshot.referenceEncoding);
    parseRoomTurnResult(decoded,scope);
    envelope=parseRoomTurnResult(safeOutput(decoded),scope);
    if(bound.turn.goalId===null) {
      const needsGoal=envelope.actions.length||envelope.disposition!=="done"||envelope.waitingOn.length||envelope.nextStep!==null;
      envelope={...envelope,message:envelope.message+(needsGoal?"\n\n这些协作操作需要先创建明确目标，本次仅保留答复。":""),actions:[],disposition:"done",waitingOn:[],nextStep:null};
    }
    if(bound.turn.purpose==="summarize" && envelope.actions.length) {
      envelope={...envelope,message:envelope.message+"\n\n预算已进入收尾阶段，本轮仅汇总已有结果，不执行新动作。",actions:[],disposition:"done",waitingOn:[],nextStep:null};
    }
  }
  catch (error) { category=error instanceof RoomReferenceError ? "rejected" : "invalid_envelope"; }
  const invalidWait=envelope?.waitingOn.some(wait=>!roomWaitTargetIsValid(initial,wait,bound.turn));
  if(invalidWait) {category="rejected";envelope=null;}
  const bodyRef=service.store.putBlob(roomId,safeOutput(finalText));
  await service.store.transact(roomId,{attemptId:actor.attemptId,idempotencyKey:"sys.protocol.begin",commandHash:hash(JSON.stringify({actor,finalHash}))},state=>{
    const {turn,snapshot}=assertRoomTurnActor(state,actor);
    const events: RoomEventDraft[] = [];
    if (envelope?.message.trim()) {
      const id=randomUUID();
      const trigger=snapshot.triggerMessageIds.length===1?state.messages.find(m=>m.id===snapshot.triggerMessageIds[0]):null;
      const recipient=trigger&&trigger.kind!=="reply"?trigger.authorId:"user";
      state.messages.push({id,sequence:state.room.sequence+1,goalId:turn.goalId,goalGeneration:snapshot.goalGeneration,taskId:turn.taskId,authorId:turn.memberId,to:recipient,body:envelope.message,kind:"reply",
        inReplyTo:trigger?.id??null,turnId:turn.id,contextSnapshotId:turn.contextSnapshotId,deliveryState:recipient==="user"?"responded":"queued"});
      events.push({id:randomUUID(),type:"message.sent",actorId:turn.memberId,entityId:id,goalId:turn.goalId,message:"成员本轮答复"});
    }
    return {events,receipt:{status:invalidWait?"rejected":"accepted",entityId:turn.id,entityRevision:null,reason:invalidWait?"等待对象不存在、跨目标、指向自身或尚不支持；本轮信封未执行":category ?? ""}};
  });
  // Internal prefixes and hashed client IDs occupy disjoint key spaces. An
  // action named "sys.protocol.begin" cannot collide with a runtime receipt.
  const actions: RoomProtocolResult["actions"]=[]; let acceptedActions=0, failed=false;
  for (const entry of envelope?.actions ?? []) {
    const key="action."+hash(entry.id);
    let receipt: RoomProtocolResult["actions"][number]["receipt"];
    if (failed) {
      const skipped=await service.store.transact(roomId,{attemptId:actor.attemptId,idempotencyKey:key,commandHash:hash(JSON.stringify({actor,entry,skipped:true}))},()=>({
        events:[],receipt:{status:"skipped",entityId:null,entityRevision:null,reason:"前序动作失败，本动作未执行"},
      })); receipt=skipped.receipt;
    } else {
      try {
        const applied=await service.applyRoomCommand(roomId,{idempotencyKey:key,goalId:bound.turn.goalId,goalGeneration:bound.snapshot.goalGeneration,command:entry.action},actor);
        receipt=applied.receipt;
      } catch {
        // Storage/output errors can have unknown side effects. Never label them
        // a safe format repair or continue with later dependent actions.
        category="unknown"; failed=true;
        const committed=service.store.read(roomId).receipts.find(r=>r.attemptId===actor.attemptId && r.actionId===key);
        if(committed) receipt=committed;
        else receipt=(await service.store.transact(roomId,{attemptId:actor.attemptId,idempotencyKey:key,commandHash:hash(JSON.stringify({actor,entry,unknown:true}))},()=>({
          events:[],receipt:{status:"rejected",entityId:null,entityRevision:null,reason:"动作执行结果未知，需要核对；未自动重试"},
        }))).receipt;
      }
      if(receipt.status==="accepted") acceptedActions++;
      else { failed=true; if(category!=="unknown") category=receipt.status==="unsupported" ? "unsupported" : receipt.failureCode==="stale_revision" ? "stale_revision" : "rejected"; }
    }
    actions.push({actionId:entry.id,receipt});
  }
  const result=RoomProtocolResultSchema.parse({schemaVersion:1,finalHash,bodyRef,envelope,category,acceptedActions,actions,repairEligible:acceptedActions===0 && ["invalid_envelope","stale_revision"].includes(category ?? "") && !bound.turn.repairOfAttemptId && bound.turn.goalId!==null});
  // Keep the redacted schema envelope needed by the scheduler, never raw
  // provider diagnostics, thinking blocks or credentials.
  const ref=service.store.putBlob(roomId,JSON.stringify(result));
  await service.store.transact(roomId,{attemptId:actor.attemptId,idempotencyKey:"sys.protocol.result",commandHash:hash(JSON.stringify({actor,finalHash,ref}))},state=>{
    const turn=state.turns.find(t=>t.id===actor.turnId && t.attemptId===actor.attemptId && t.memberId===actor.memberId);
    if(!turn) throw new RoomCommandError("动作回执没有对应回合");
    turn.protocolRef=ref;
    return {events:[{id:randomUUID(),type:"turn.changed",actorId:actor.memberId,entityId:turn.id,goalId:turn.goalId,message:category ? "回合结果包含未执行或失败动作" : "回合动作回执已保存"}],receipt:{status:"accepted",entityId:turn.id,entityRevision:null,reason:category ?? ""}};
  });
  return result;
}
