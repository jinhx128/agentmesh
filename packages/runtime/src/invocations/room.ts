import { randomUUID, createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { roomControlBlocksWork } from "@agentmesh/core";
import { prepareRegisteredRoomInvocation } from "../adapters.js";
import { prepareRoomInvocation, assessRoomCapabilities, RoomCapabilityEvidenceSchema, readRoomProviderFinal, observeRoomProviderOutput, type RoomCapabilityIdentity } from "../adapters/room-capabilities.js";
import { RoomService } from "../member-sessions/service.js";
import { readStorageFile, storageDirectory, processOwner } from "../fs/transactions.js";
import { RoomCommandError, roomTaskReadyState } from "../member-sessions/tasks.js";
import { invocationDiagnostic, type InvocationProcessResult } from "./process.js";
import { RoomMemberSessionStore, type RoomMemberSessionClaim } from "../member-sessions/member-session.js";
import { InvocationNotStartedError, startResourceInvocation } from "./resource-invocation.js";
import { InvocationResourcePermits } from "./resource-permits.js";
import { applyRoomTurnResult, assertRoomTurnActor, type RoomProtocolResult, type RoomTurnActor } from "./protocol.js";
import type { RoomEventDraft } from "../member-sessions/store.js";
import { reserveRoomRepair } from "./repair.js";
import { roomWaitResolved } from "../member-sessions/wakeups.js";

const Hash = z.string().regex(/^[a-f0-9]{64}$/);
export const RoomInvocationIntentSchema = z.strictObject({
  schemaVersion:z.literal(1), attemptId:z.string(), turnId:z.string(), epoch:z.number().int(), memberId:z.string(), agentId:z.string(),
  configurationWorkspace:z.string(), executionCwd:z.string(), snapshotId:z.string(), inputHash:Hash, probeRef:Hash,
  identity:RoomCapabilityEvidenceSchema.shape.identity, probeId:z.string(), probedAt:z.iso.datetime(), model:z.string(), plugins:z.array(z.string()).nullable(),
  memberSession: z.strictObject({ bindingRef: Hash, epoch: z.number().int().positive(), mode: z.enum(["fresh", "resume"]) }).optional(),
  createdAt:z.iso.datetime(), hostIsolation:z.literal("unsupported"), hostContext:z.literal("unknown"),
});
const Diagnostic = z.strictObject({bytes:z.number().int().nonnegative(),hash:Hash});
export const RoomInvocationStartedSchema = z.strictObject({
  schemaVersion:z.literal(1), intentRef:Hash, startedAt:z.iso.datetime(),
  owner:z.strictObject({pid:z.number().int().positive(),host:z.string(),start:z.string().nullable()}),
});
export const RoomInvocationResultSchema = z.strictObject({
  schemaVersion:z.literal(1), intentRef:Hash, pid:z.number().int().nullable(), spawned:z.boolean(), startedAt:z.iso.datetime().nullable(),
  exitedAt:z.iso.datetime().nullable(), settledAt:z.iso.datetime(), exitCode:z.number().int().nullable(), signal:z.string().nullable(),
  closeConfirmed:z.boolean(), processGroupGone:z.boolean(), cancelled:z.boolean(), timedOut:z.boolean(), overflow:z.boolean(), observerFailed:z.boolean(),
  stopReason:z.string().nullable(), stopSignal:z.string().nullable(), escalated:z.boolean(),
  diagnostics:z.strictObject({stdout:Diagnostic,stderr:Diagnostic,error:Diagnostic.nullable()}),
  observations:z.strictObject({
    parseComplete:z.boolean(),model:z.string().nullable(),plugins:z.array(z.string()).nullable(),hookEvents:z.number().int().nullable(),
    activityTrigger:z.strictObject({type:z.string(),subtype:z.string().nullable(),index:z.number().int()}).nullable(),
    toolsEmpty:z.boolean().nullable(),mcpEmpty:z.boolean().nullable(),cwdMatched:z.boolean().nullable(),toolEvents:z.number().int().nullable(),
    requestActivityObserved:z.boolean(),finalObserved:z.boolean(),
  }),
  failure:z.enum(["process","provider","binding","commit"]).nullable(), parserDiagnostic:Diagnostic.nullable(),
  failureCode:z.enum(["authentication","connection","timeout","provider","process","unknown"]).optional(),
});
export type RoomInvocationCompletion = { process: InvocationProcessResult; protocol: RoomProtocolResult | null; evidenceRef: string; repairTurnId?: string; repair?: RoomInvocationCompletion };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
class PreflightNotOwned extends Error {}

/** Only files beneath the runtime-owned probe directory are considered. Agent
 * registration and model replies cannot self-declare a capability certificate. */
export function findRoomCapabilityEvidence(workspace: string, identity: RoomCapabilityIdentity) {
  let root:string;
  try { root=storageDirectory(workspace,[".agentmesh","room-capability-probes"]); }
  catch { throw new RoomCommandError("该成员尚无有效能力探针，不能启动自主调用"); }
  const candidates=[];
  for (const name of readdirSync(root)) {
    if(!/^probe-[a-zA-Z0-9_-]+$/.test(name)) continue;
    try {
      const dir=storageDirectory(root,[name]), value=JSON.parse(readStorageFile(path.join(dir,"capability.json")).toString("utf8"));
      const parsed=RoomCapabilityEvidenceSchema.parse(value);
      if(parsed.probeId===name && assessRoomCapabilities(identity,parsed).eligible) candidates.push(parsed);
    } catch { /* Incomplete, stale or foreign probes cannot enable execution. */ }
  }
  const evidence=candidates.sort((a,b)=>Date.parse(b.probedAt)-Date.parse(a.probedAt))[0];
  if(!evidence) throw new RoomCommandError("该成员配置、CLI 或能力证据已变化，需要重新探针");
  return evidence;
}

/** Internal runner. The supervisor owns reservation/scheduling; the runner
 * binds an already-claimed turn to one fresh, cancellable provider invocation. */
export class RoomInvocationRunner {
  private active = new Map<string,AbortController>();
  constructor(readonly service:RoomService,private readonly options:{configPath?:string; permits?:InvocationResourcePermits; persistentMemberSessions?:boolean; memberSessionDirectory?:string}={}) {}
  memberAvailable(roomId:string,memberId:string) {
    if (!this.options.persistentMemberSessions) return true;
    const status = new RoomMemberSessionStore(this.service.store.workspace,{directory:this.options.memberSessionDirectory}).status(roomId,memberId);
    if (status === "blocked") throw new RoomCommandError("成员会话上次调用未安全完成，请核对证据；当前不能自动继续");
    return status !== "pending";
  }
  stopTurn(roomId:string,turnId:string) { this.active.get(roomId+":"+turnId)?.abort(); }
  async startTurn(roomId:string,actor:RoomTurnActor,options:{timeoutMs:number}): Promise<{stop:()=>void;result:Promise<RoomInvocationCompletion>}> {
    const key=roomId+":"+actor.turnId;
    if(this.active.has(key)) throw new RoomCommandError("该回合已经启动");
    const controller=new AbortController(); this.active.set(key,controller);
    let validated=false,processCreated=false,spawnRequested=false,ownedIntentRef:string|null=null;
    let sessions: RoomMemberSessionStore | undefined, sessionClaim: RoomMemberSessionClaim | undefined;
    try {
      if(!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs<1) throw new RoomCommandError("调用超时必须为正整数");
      const state=this.service.store.read(roomId), {turn,snapshot}=assertRoomTurnActor(state,actor,false);
      validated=true;
      if(turn.state!=="starting" || turn.invocationRef || state.room.state!=="open" || state.controlRequests.some(r=>roomControlBlocksWork(state,r,turn)) || (turn.goalId && !state.goals.some(g=>g.id===turn.goalId && g.state==="active"))) throw new RoomCommandError("回合当前不可启动");
      if(turn.goalId && !turn.budgetChargedAt) throw new RoomCommandError("回合尚未预留调用预算，不能启动");
      // Version detection yields to the event loop. Claim preparation first so
      // a competing runner cannot fail or spawn the same turn while it waits.
      validated=false;
      const preparation=await this.service.store.transact(roomId,{attemptId:actor.attemptId,idempotencyKey:"sys.invocation.prepare",commandHash:hash({actor})},s=>{
        const current=assertRoomTurnActor(s,actor,false).turn;
        if(current.state!=="starting" || current.invocationRef || s.controlRequests.some(r=>roomControlBlocksWork(s,r,current))) throw new RoomCommandError("回合当前不可启动");
        return {events:[],receipt:{status:"accepted",entityId:current.id,entityRevision:null,reason:"调用准备已预留"}};
      });
      if(preparation.replayed) throw new RoomCommandError("该 attempt 的调用准备已被预留，不能重复启动");
      validated=true;
      const member=state.members.find(m=>m.id===turn.memberId)!;
      sessions = this.options.persistentMemberSessions ? new RoomMemberSessionStore(this.service.store.workspace, { directory: this.options.memberSessionDirectory }) : undefined;
      const priorBinding = state.turns.some(t => t.memberId === member.id && t.invocationRef && RoomInvocationIntentSchema.parse(JSON.parse(this.service.store.readBlob(roomId,t.invocationRef).toString("utf8"))).memberSession);
      const binding = sessions ? await sessions.open(roomId, member.id, member.agentId, priorBinding) : undefined;
      const cwd=binding?.cwd ?? storageDirectory(this.service.store.workspace,[".agentmesh","rooms",roomId,"attempts",turn.attemptId],true);
      const input=this.service.store.readBlob(roomId,snapshot.bodyRef).toString("utf8");
      const call=await prepareRegisteredRoomInvocation({workspace:this.service.store.workspace,executionCwd:cwd,agentId:member.agentId,prompt:input,configPath:this.options.configPath,signal:controller.signal,permitDirectory:this.options.permits?.directory,persistentMemberSession:!!sessions});
      const probe=findRoomCapabilityEvidence(call.workspace,call.identity), probeRef=this.service.store.putBlob(roomId,JSON.stringify(probe));
      if (sessions && binding) {
        sessionClaim = await sessions.claim(binding, actor.attemptId, hash(call.identity));
        call.prepared = prepareRoomInvocation(call.agent, { prompt: input, workspace: cwd }, { mode: sessionClaim.mode, sessionId: sessionClaim.sessionId });
      }
      const intent=RoomInvocationIntentSchema.parse({
        schemaVersion:1,attemptId:turn.attemptId,turnId:turn.id,epoch:turn.epoch,memberId:member.id,agentId:member.agentId,
        configurationWorkspace:call.workspace,executionCwd:call.executionCwd,snapshotId:snapshot.id,inputHash:snapshot.bodyRef,probeRef,
        identity:call.identity,probeId:probe.probeId,probedAt:probe.probedAt,model:probe.observations.models[0],plugins:probe.observations.plugins,
        ...(sessionClaim ? { memberSession: { bindingRef: sessionClaim.key, epoch: sessionClaim.epoch, mode: sessionClaim.mode } } : {}),
        createdAt:new Date().toISOString(),hostIsolation:"unsupported",hostContext:"unknown",
      });
      const intentRef=this.service.store.putBlob(roomId,JSON.stringify(intent));
      const reservation=await this.service.store.transact(roomId,{attemptId:actor.attemptId,idempotencyKey:"sys.invocation.intent",commandHash:hash({actor,intentRef})},s=>{
        const current=assertRoomTurnActor(s,actor,false).turn;
        if(current.state!=="starting" || current.invocationRef || s.controlRequests.some(r=>roomControlBlocksWork(s,r,current)) || (current.goalId && !s.goals.some(g=>g.id===current.goalId && g.state==="active"))) throw new RoomCommandError("回合启动前已被停止");
        current.invocationRef=intentRef;
        return {events:[{id:randomUUID(),type:"turn.changed",actorId:actor.memberId,entityId:current.id,goalId:current.goalId,message:"调用配置和能力证据已冻结"}],receipt:{status:"accepted",entityId:current.id,entityRevision:null,reason:""}};
      });
      if(reservation.replayed) throw new RoomCommandError("该 attempt 的调用已被预留，不能重复启动");
      ownedIntentRef=intentRef;
      let startWrite:Promise<unknown>=Promise.resolve();
      const goal=state.goals.find(g=>g.id===turn.goalId), timeoutMs=Math.min(options.timeoutMs,goal ? goal.budget.activeDurationMs-goal.budget.activeElapsedMs : options.timeoutMs);
      spawnRequested = true;
      const processHandle=await startResourceInvocation({
        command:call.execution.resolvedCommand,args:call.prepared.command.slice(1),cwd:call.executionCwd,env:call.execution.env,stdin:call.prepared.stdin,timeoutMs,signal:controller.signal,waitTimeoutMs:0,permits:this.options.permits,
        beforeSpawn: () => { if (sessions && sessionClaim) sessions.assertOwned(sessionClaim); },
        onEvent:event=>{
          if(event.type!=="started") return;
          const started=RoomInvocationStartedSchema.parse({schemaVersion:1,intentRef,startedAt:event.at,owner:processOwner(event.pid)});
          const startedRef=this.service.store.putBlob(roomId,JSON.stringify(started));
          startWrite=this.service.store.transact(roomId,{attemptId:actor.attemptId,idempotencyKey:"sys.invocation.started",commandHash:hash({actor,intentRef,pid:event.pid,at:event.at})},s=>{
            const current=s.turns.find(t=>t.id===actor.turnId && t.attemptId===actor.attemptId && t.memberId===actor.memberId);
            if(!current) throw new RoomCommandError("进程启动记录没有对应回合");
            current.invocationStartedRef=startedRef;
            const currentGoal=s.goals.find(g=>g.id===current.goalId);
            if(currentGoal) currentGoal.budget.startedCalls++;
            if(current.state!=="starting" || current.epoch!==actor.epoch || s.controlRequests.some(r=>roomControlBlocksWork(s,r,current))) controller.abort();
            else current.state="running";
            return {events:[{id:randomUUID(),type:"turn.changed",actorId:actor.memberId,entityId:current.id,goalId:current.goalId,message:"成员进程已启动"}],receipt:{status:"accepted",entityId:current.id,entityRevision:null,reason:""}};
          });
          void startWrite.catch(()=>controller.abort());
        },
      });
      processCreated=true;
      const result=(async():Promise<RoomInvocationCompletion>=>{
        const output=await processHandle.result;
        let failure:z.infer<typeof RoomInvocationResultSchema>["failure"]=null,parserDiagnostic:null|ReturnType<typeof invocationDiagnostic>=null,protocol:RoomProtocolResult|null=null;
        let protocolStarted=false,commitUnknown=false;
        try {
          await startWrite;
          if(!output.spawned || !output.closeConfirmed || !output.processGroupGone || output.observerFailed || output.diagnostics.error) throw new Error("unconfirmed process lifecycle");
          const final=readRoomProviderFinal(call.agent.adapter,output,{cwd:call.executionCwd,expectedModel:intent.model,expectedPlugins:intent.plugins,expectedSessionId:sessionClaim?.sessionId});
          // Text-only providers have exited and cannot write business files.
          // Runtime artifact writes take their own short output-root permit;
          // releasing the attempt first avoids parent/output-root self-deadlock.
          await processHandle.release();
          assertRoomTurnActor(this.service.store.read(roomId),actor);
          protocolStarted=true;
          protocol=await applyRoomTurnResult(this.service,roomId,actor,final.finalText);
        } catch(error) {
          // Once protocol application starts, any unexpected persistence error
          // may follow committed actions (including a published final receipt).
          // Provider/process failure handling cannot erase that uncertainty.
          commitUnknown=protocolStarted;
          failure=commitUnknown ? "commit" : output.exitCode!==0 || output.cancelled || output.timedOut || output.overflow || !output.processGroupGone ? "process" : "provider";
          parserDiagnostic=invocationDiagnostic(String(error));
        }
        const {stdout,stderr,cwd:unusedCwd,...facts}=output;
        // Persist a bounded category, never raw stderr or provider credentials.
        const failureCode=commitUnknown?"unknown":output.timedOut?"timeout":failure&&/\b401\b|unauthorized|authentication failed|not logged in|invalid api key/i.test(stderr)?"authentication":failure&&/ECONNREFUSED|ENOTFOUND|connection refused|network unreachable/i.test(stderr)?"connection":failure==="provider"?"provider":failure?"process":undefined;
        const evidence=RoomInvocationResultSchema.parse({schemaVersion:1,intentRef,...facts,observations:observeRoomProviderOutput(stdout,call.executionCwd),failure,parserDiagnostic,...(failureCode?{failureCode}:{})});
        const evidenceRef=this.service.store.putBlob(roomId,JSON.stringify(evidence));
        await this.finish(roomId,actor,evidenceRef,output,protocol,commitUnknown);
        if (sessions && sessionClaim) {
          const current = this.service.store.read(roomId).turns.find(t => t.id === actor.turnId);
          // A stop arriving after durable success cannot invalidate a provider
          // that already exited cleanly and committed under this exact epoch.
          const committed = current?.state === "succeeded" && current.epoch === actor.epoch
            && current.attemptId === actor.attemptId && !current.recoveryRef && !failure
            && output.exitCode === 0 && output.closeConfirmed && output.processGroupGone
            && !output.cancelled && !output.timedOut && !output.overflow && !output.observerFailed && !output.diagnostics.error;
          await sessions.settle(sessionClaim, !output.spawned ? "unspawned" : committed ? "ready" : "blocked");
          sessionClaim = undefined;
        }
        // Protected finish precedes release; a repair is a new invocation and
        // must not inherit or wait on its parent's resource token.
        await processHandle.release();
        const completion:RoomInvocationCompletion={process:output,protocol,evidenceRef};
        const repairActor=!sessions && !controller.signal.aborted && protocol?.repairEligible ? await reserveRoomRepair(this.service,roomId,actor.turnId) : null;
        if(repairActor) {
          completion.repairTurnId=repairActor.turnId;
          let repair:Awaited<ReturnType<RoomInvocationRunner["startTurn"]>>;
          try { repair=await this.startTurn(roomId,repairActor,options); }
          catch(error) {
            // A recorded preflight failure is terminal and has no spawned
            // process. Unknown storage failures still surface to recovery.
            if(this.service.store.read(roomId).turns.some(t=>t.id===repairActor.turnId && ["failed","cancelled"].includes(t.state))) return completion;
            throw error;
          }
          const stop=()=>repair.stop();
          controller.signal.addEventListener("abort",stop,{once:true});
          if(controller.signal.aborted) repair.stop();
          try { completion.repair=await repair.result; }
          finally { controller.signal.removeEventListener("abort",stop); }
        }
        return completion;
      })().finally(async()=>{
        try { if (sessions && sessionClaim) { await sessions.settle(sessionClaim,"blocked"); sessionClaim=undefined; } }
        finally { try { await processHandle.release(); } finally { this.active.delete(key); } }
      });
      return {stop:()=>controller.abort(),result};
    } catch(error) {
      this.active.delete(key);
      if (sessions && sessionClaim) {
        await sessions.settle(sessionClaim, !spawnRequested || error instanceof InvocationNotStartedError ? "unspawned" : "blocked");
        sessionClaim=undefined;
      }
      if(validated && !processCreated) await this.failBeforeSpawn(roomId,actor,ownedIntentRef,invocationDiagnostic(String(error)), !spawnRequested || error instanceof InvocationNotStartedError, String(error));
      throw error;
    }
  }
  private async failBeforeSpawn(roomId:string,actor:RoomTurnActor,ownedIntentRef:string|null,diagnostic:ReturnType<typeof invocationDiagnostic>,unspawned:boolean,errorText:string) {
    try { await this.service.store.transact(roomId,{attemptId:actor.attemptId,idempotencyKey:"sys.invocation.preflight",commandHash:hash({actor,diagnostic})},s=>{
      const turn=s.turns.find(t=>t.id===actor.turnId && t.attemptId===actor.attemptId && t.memberId===actor.memberId && t.epoch===actor.epoch);
      // The gap between intent commit and PID persistence belongs to its
      // successful reserver. A competing starter cannot release that permit.
      if(!turn || turn.invocationStartedRef || !["starting","stopping"].includes(turn.state) || (turn.invocationRef && turn.invocationRef!==ownedIntentRef)) {
        // No receipt either: the loser must not consume the owner's cleanup key.
        throw new PreflightNotOwned();
      }
      const code = /session|会话/i.test(errorText) ? "session" : /permit|resource.*busy|resource.*changed|许可/i.test(errorText) ? "resource" : /capabilit|探针|能力/i.test(errorText) ? "capability" : /auth|401|登录|认证/i.test(errorText) ? "authentication" : /config|agent.*(found|unknown)|unknown.*agent|配置/i.test(errorText) ? "configuration" : "preflight";
      turn.preflightFailure={code,unspawned};
      turn.state=!unspawned ? "interrupted" : turn.state==="stopping" ? "cancelled" : "failed";
      if(!unspawned)turn.interruptionReason="启动结果未知，请核对进程与动作证据，不能直接重试";
      if(turn.taskId && turn.purpose==="execute") {
        const task=s.tasks.find(t=>t.id===turn.taskId)!;
        if(task.state==="running") {task.state=turn.state==="cancelled" ? roomTaskReadyState(s,task) : turn.state==="interrupted" ? "interrupted" : "failed";task.revision++;task.nextStep=unspawned?"调用启动前准备失败，请检查成员能力和配置":"启动结果未知，请核对";}
      }
      const events:RoomEventDraft[]=[{id:randomUUID(),type:"turn.changed",actorId:actor.memberId,entityId:turn.id,goalId:turn.goalId,message:unspawned?"启动前准备失败，未创建进程；已预留额度保留":"启动结果未知，保留原尝试等待核对"}];
      this.service.settleAfterTurn(s,(type,entityId,message,goalId=turn.goalId)=>events.push({id:randomUUID(),type,entityId,message,goalId,actorId:actor.memberId}));
      return {events,receipt:{status:"accepted",entityId:turn.id,entityRevision:null,reason:JSON.stringify(diagnostic)}};
    }); } catch(error) { if(!(error instanceof PreflightNotOwned)) throw error; }
  }
  private async finish(roomId:string,actor:RoomTurnActor,evidenceRef:string,output:InvocationProcessResult,protocol:RoomProtocolResult|null,commitUnknown=false) {
    await this.service.store.transact(roomId,{attemptId:actor.attemptId,idempotencyKey:"sys.invocation.finished",commandHash:hash({actor,evidenceRef})},s=>{
      // Always retain late execution evidence; an old epoch can never commit
      // actions or change the newer turn's business state.
      const turn=s.turns.find(t=>t.id===actor.turnId && t.attemptId===actor.attemptId && t.memberId===actor.memberId);
      if(!turn) throw new RoomCommandError("调用记录没有对应回合");
      turn.invocationResultRef=evidenceRef;
      if(turn.epoch===actor.epoch && !turn.recoveryRef && ["starting","running","stopping"].includes(turn.state)) {
        if(!output.processGroupGone || (output.spawned && !output.closeConfirmed)) turn.state="stopping";
        else {
          const stopping=turn.state==="stopping";
          turn.state=commitUnknown || protocol?.category==="unknown" ? "interrupted" : stopping || output.cancelled ? "cancelled" : protocol && protocol.category===null ? "succeeded" : "failed";
          if(turn.state==="interrupted")turn.interruptionReason=commitUnknown ? "协议持久化结果未知，请核对已提交动作后继续或放弃" : "动作结果未知，请核对后继续或放弃";
          if(turn.state==="succeeded"&&protocol?.envelope) {
            turn.disposition=protocol.envelope.disposition;turn.nextStep=protocol.envelope.nextStep;turn.waitingOn=protocol.envelope.waitingOn;
          }
          if(stopping || output.cancelled || turn.state==="interrupted") turn.epoch++;
          if(turn.taskId && turn.purpose==="execute") {
            const task=s.tasks.find(t=>t.id===turn.taskId)!;
            if(task.state==="running") {
              if(turn.state==="succeeded")task.waitingOn=[...new Map([...task.waitingOn,...(turn.waitingOn??[])].map(w=>[`${w.kind}:${w.id}`,w])).values()].filter(w=>!roomWaitResolved(s,w,{memberId:actor.memberId,goalId:turn.goalId,taskId:task.id}));
              task.state=turn.state==="cancelled" ? roomTaskReadyState(s,task) : turn.state==="interrupted" ? "interrupted" : turn.state==="failed" ? "failed"
                : task.waitingOn.length ? task.waitingOn.every(w=>w.kind==="member")?"waiting_reply":task.waitingOn.every(w=>w.kind==="task")?"waiting_dependency":"waiting_user"
                : s.artifactVersions.some(a=>a.turnId===turn.id && !a.branch && !a.stale) ? "in_review" : (turn.disposition==="continue"&&turn.nextStep) || (turn.disposition==="wait" && !!turn.waitingOn?.length) ? roomTaskReadyState(s,task) : "waiting_user";
              task.nextStep=protocol?.envelope?.nextStep ?? (task.state==="waiting_user" ? "本轮未提供可验收成果或明确下一步" : task.nextStep); task.revision++;
            }
          }
        }
      }
      const events:RoomEventDraft[]=[{id:randomUUID(),type:"turn.changed",actorId:actor.memberId,entityId:turn.id,goalId:turn.goalId,message:turn.state==="stopping" ? "未确认进程退出，继续保留运行占用" : "调用证据和动作回执已保存"}];
      this.service.settleAfterTurn(s,(type,entityId,message,goalId=turn.goalId)=>events.push({id:randomUUID(),type,entityId,message,goalId,actorId:actor.memberId}));
      return {events,receipt:{status:"accepted",entityId:turn.id,entityRevision:null,reason:""}};
    });
  }
}
