import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { RoomInvocationRunner } from "../invocations/room.js";
import type { RoomTurnActor } from "../invocations/protocol.js";
import { RoomService } from "../member-sessions/service.js";
import { RoomScheduler } from "./scheduler.js";
import { RoomMaterialService } from "../member-sessions/materials.js";
import { RoomRecoveryService, type RoomRecoveryOptions } from "./recovery.js";
import { pauseRoomForDisabledConfig, type RoomEmitter } from "../member-sessions/controls.js";
import { activeRoomTurn, closedRoomGoal, pendingRoomControl } from "../member-sessions/tasks.js";
import { readStorageFile, replaceStorageFile, storageDirectory, processOwner, processOwnerIsLive, syncStorageDirectory, withStorageTransaction, writeStorageFile } from "../fs/transactions.js";

const OwnerSchema=z.strictObject({pid:z.number().int().positive(),host:z.string(),start:z.string().nullable(),token:z.string().uuid()});
type Owner=z.infer<typeof OwnerSchema>;
type Handle={stop:()=>void;result:Promise<unknown>};
export interface RoomSupervisorOptions {
  runner?:{memberAvailable?:(roomId:string,memberId:string)=>boolean;startTurn(roomId:string,actor:RoomTurnActor,options:{timeoutMs:number}):Promise<Handle>};
  materials?:Pick<RoomMaterialService,"process"|"recoverInterrupted">;
  recovery?:RoomRecoveryOptions;
  turnTimeoutMs?:number; pollIntervalMs?:number;
  enabled?:()=>boolean|Promise<boolean>;
  configPath?:string; persistentMemberSessions?:boolean;
}

/** One local owner per room. Ownership is acquired under the existing atomic
 * local lock, and only an exited/replaced process can be reclaimed. No TTL. */
export class RoomSupervisor {
  private roomId:string|null=null;
  private leaseDirectory:string|null=null;
  private readonly owner:Owner={...processOwner(),token:randomUUID()};
  private readonly scheduler:RoomScheduler;
  private readonly runner:NonNullable<RoomSupervisorOptions["runner"]>;
  private readonly materials:NonNullable<RoomSupervisorOptions["materials"]>;
  private readonly recovery:RoomRecoveryService;
  private readonly handles=new Map<string,Handle>();
  private readonly readers=new Map<string,Promise<void>>();
  private ticking:Promise<number>|null=null;
  private timer:ReturnType<typeof setInterval>|null=null;
  private closing=false;
  private configError:string|null=null;
  lastError:string|null=null;
  constructor(readonly service:RoomService,private readonly options:RoomSupervisorOptions={}) {
    this.runner=options.runner??new RoomInvocationRunner(service,{configPath:options.configPath,persistentMemberSessions:options.persistentMemberSessions});
    this.scheduler=new RoomScheduler(service,memberId=>{
      try {
        const available=!this.roomId || !this.runner.memberAvailable || this.runner.memberAvailable(this.roomId,memberId);
        return available;
      } catch { this.lastError="成员会话已阻塞或记录无法安全读取，请核对证据；当前不能自动继续";return false; }
    });
    this.materials=options.materials??new RoomMaterialService(service.store);
    this.recovery=new RoomRecoveryService(service, options.recovery);
    if(options.pollIntervalMs!==undefined&&(!Number.isSafeInteger(options.pollIntervalMs)||options.pollIntervalMs<0))throw new Error("invalid room poll interval");
    if(options.turnTimeoutMs!==undefined&&(!Number.isSafeInteger(options.turnTimeoutMs)||options.turnTimeoutMs<1))throw new Error("invalid room turn timeout");
  }
  async start(roomId:string):Promise<boolean> {
    if(this.roomId)return this.roomId===roomId;
    this.service.store.readIndex(roomId);
    const directory=storageDirectory(this.service.store.workspace,[".agentmesh","rooms",roomId,"supervisor"],true),file=path.join(directory,"OWNER.json");
    const acquired=await withStorageTransaction(directory,()=>{
      if(existsSync(file)&&processOwnerIsLive(OwnerSchema.parse(JSON.parse(readStorageFile(file).toString()))))return false;
      const temporary=path.join(directory,`.owner-${this.owner.token}`);
      writeStorageFile(temporary,JSON.stringify(this.owner));replaceStorageFile(temporary,file);return true;
    });
    if(!acquired)return false;
    this.roomId=roomId;this.leaseDirectory=directory;this.closing=false;
    try {await this.recovery.recover(roomId);await this.materials.recoverInterrupted(roomId);}
    catch(error){await this.close();throw error;}
    if((this.options.pollIntervalMs??500)>0) {
      this.timer=setInterval(()=>{void this.tick().catch(error=>{this.lastError=String(error);});},this.options.pollIntervalMs??500);
      this.timer.unref();
    }
    return true;
  }
  private ownsLease():boolean {
    return !!this.leaseDirectory&&OwnerSchema.parse(JSON.parse(readStorageFile(path.join(this.leaseDirectory,"OWNER.json")).toString())).token===this.owner.token;
  }
  tick():Promise<number> {
    if(this.ticking)return this.ticking;
    this.ticking=this.pump().finally(()=>{this.ticking=null;});return this.ticking;
  }
  private async enabled():Promise<boolean|undefined> {
    try {
      const enabled=await this.options.enabled?.();
      if(this.configError&&this.lastError===this.configError)this.lastError=null;
      this.configError=null;
      return enabled!==false;
    } catch(error) {
      const code=(error as {code?:string})?.code;
      const definite=code==="config_unavailable"||code==="io_permission";
      this.configError=definite?"配置暂不可用，请检查配置语法和文件权限":"配置读取暂未完成，本轮不派发新工作";
      this.lastError=this.configError;
      // A saturated/closing observer is not a user disabling execution. Do not
      // turn transient read failures into persistent pause/cancel controls.
      return definite?false:undefined;
    }
  }
  private async pump():Promise<number> {
    const roomId=this.roomId;
    if(!roomId||this.closing||!this.ownsLease())return 0;
    const enabled = await this.enabled();
    if(this.closing)return 0;
    if(enabled!==true) {
      if(enabled===false)await this.suspend(roomId);
      for(const turn of this.service.store.read(roomId).turns.filter(t=>t.state==="stopping")) {
        const handle=this.handles.get(turn.id);
        if(handle)handle.stop();else await this.recovery.stop(roomId,turn.id);
      }
      return 0;
    }
    await this.scheduler.maintain(roomId);
    let state=this.service.store.read(roomId),started=0,attempted=false;
    // Continuations use the same atomic scheduling checks as fresh work.
    for (const queued of state.turns.filter(t=>t.state==="queued")) {
      if(this.closing)break;
      if(attempted&&(await this.enabled()!==true||this.closing))break;
      const actor=await this.scheduler.promoteQueued(roomId,queued.id,queued.epoch);
      if(!actor)continue;
      attempted=true;
      try {const handle=await this.runner.startTurn(roomId,actor,{timeoutMs:this.options.turnTimeoutMs??600_000});this.handles.set(actor.turnId,handle);started++;void handle.result.catch(error=>{this.lastError=String(error);}).finally(()=>this.handles.delete(actor.turnId));}
      catch(error){this.lastError=String(error);if(this.service.store.read(roomId).turns.some(t=>t.id===actor.turnId&&["starting","running","stopping"].includes(t.state)))throw error;}
    }
    for(const turn of this.service.store.read(roomId).turns.filter(t=>t.state==="stopping")) {
      const handle=this.handles.get(turn.id);
      if(handle) handle.stop();
      else {
        try { await this.recovery.stop(roomId,turn.id); }
        catch(error) { this.lastError=String(error); }
      }
    }
    for(const request of state.materialRequests.filter(r=>r.state==="pending")) {
      if(this.readers.size>=2)break;
      if(this.readers.has(request.id))continue;
      const result=this.materials.process(roomId,request.id).catch(error=>{this.lastError=String(error);}).finally(()=>this.readers.delete(request.id));
      this.readers.set(request.id,result);
    }
    // A bounded pump coalesces notifications; it never holds a transaction
    // during provider IO. The scheduler enforces per-member and goal capacity.
    for(let count=0;count<32&&!this.closing;count++) {
      // Preparation yields to configuration edits. Reuse the entry observation
      // only until the first dispatch, then recheck before every further claim.
      // A busy observer ends this pump; it does not persist a disable control.
      if(attempted&&(await this.enabled()!==true||this.closing))break;
      const actor=await this.scheduler.claimNext(roomId);if(!actor)break;
      attempted=true;
      try {
        const handle=await this.runner.startTurn(roomId,actor,{timeoutMs:this.options.turnTimeoutMs??600_000});
        this.handles.set(actor.turnId,handle);started++;
        void handle.result.catch(error=>{this.lastError=String(error);}).finally(()=>this.handles.delete(actor.turnId));
      } catch(error) {
        this.lastError=String(error);
        state=this.service.store.read(roomId);
        // A known preflight failure is recorded by the runner. Unknown state
        // stops this pump and remains visible for explicit recovery.
        if(state.turns.some(t=>t.id===actor.turnId&&["starting","running","stopping"].includes(t.state)))throw error;
      }
    }
    return started;
  }
  private async suspend(roomId:string):Promise<void> {
    const state=this.service.store.read(roomId),goal=state.goals.find(g=>g.id===state.room.currentGoalId);
    if((!goal||closedRoomGoal(goal.state)||goal.state==="paused"||state.controlRequests.some(r=>r.operation.type==="goal.pause"&&r.operation.goalId===goal.id&&pendingRoomControl(r.state)))&&!state.turns.some(t=>["queued","starting","running"].includes(t.state)))return;
    await this.service.store.transact(roomId,{idempotencyKey:`sys.disabled:${state.room.revision}`,commandHash:"d".repeat(64)},s=>{
      const events:import("../member-sessions/store.js").RoomEventDraft[]=[];
      const emit:RoomEmitter=(type,entityId,message,goalId=null)=>events.push({id:randomUUID(),type,actorId:"user",entityId,message,goalId});
      const current=s.goals.find(g=>g.id===s.room.currentGoalId);
      if(current&&!closedRoomGoal(current.state)&&current.state!=="paused"&&!s.controlRequests.some(r=>r.operation.type==="goal.pause"&&r.operation.goalId===current.id&&pendingRoomControl(r.state)))pauseRoomForDisabledConfig(s,current.id,emit);
      for(const turn of s.turns.filter(t=>activeRoomTurn(t.state)||t.state==="queued")) {
        if(turn.state==="stopping")continue;
        turn.state=turn.state==="queued"?"cancelled":"stopping";emit("turn.changed",turn.id,this.configError?"协作群配置暂不可用，停止当前回合":"协作群配置已关闭，停止当前回合",turn.goalId);
      }
      return{events,receipt:{status:"accepted",entityId:roomId,entityRevision:null,reason:this.configError?"configuration_unavailable":"rooms.enabled=false"}};
    });
  }
  async close():Promise<void> {
    this.closing=true;if(this.timer){clearInterval(this.timer);this.timer=null;}
    await this.ticking?.catch(()=>{});
    for(const handle of this.handles.values())handle.stop();
    await Promise.allSettled([...this.handles.values()].map(h=>h.result));
    await Promise.allSettled(this.readers.values());
    const directory=this.leaseDirectory;
    if(directory)await withStorageTransaction(directory,()=>{
      const file=path.join(directory,"OWNER.json");
      if(existsSync(file)&&OwnerSchema.parse(JSON.parse(readStorageFile(file).toString())).token===this.owner.token){unlinkSync(file);syncStorageDirectory(directory);}
    });
    this.roomId=null;this.leaseDirectory=null;
  }
}
