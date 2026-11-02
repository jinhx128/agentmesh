import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { RoomInvocationRunner } from "../invocations/room.js";
import type { RoomTurnActor } from "../invocations/protocol.js";
import { RoomService } from "./service.js";
import { RoomScheduler } from "./scheduler.js";
import { RoomMaterialService } from "./materials.js";
import { RoomRecoveryService, type RoomRecoveryOptions } from "./recovery.js";
import { readRoomFile, replaceRoomFile, roomDirectory, roomProcessOwner, roomProcessOwnerIsLive, syncRoomDirectory, withRoomTransaction, writeRoomFile } from "./transactions.js";

const OwnerSchema=z.strictObject({pid:z.number().int().positive(),host:z.string(),start:z.string().nullable(),token:z.string().uuid()});
type Owner=z.infer<typeof OwnerSchema>;
type Handle={stop:()=>void;result:Promise<unknown>};
export interface RoomSupervisorOptions {
  runner?:{startTurn(roomId:string,actor:RoomTurnActor,options:{timeoutMs:number}):Promise<Handle>};
  materials?:Pick<RoomMaterialService,"process"|"recoverInterrupted">;
  recovery?:RoomRecoveryOptions;
  turnTimeoutMs?:number; pollIntervalMs?:number;
}

/** One local owner per room. Ownership is acquired under the existing atomic
 * local lock, and only an exited/replaced process can be reclaimed. No TTL. */
export class RoomSupervisor {
  private roomId:string|null=null;
  private leaseDirectory:string|null=null;
  private readonly owner:Owner={...roomProcessOwner(),token:randomUUID()};
  private readonly scheduler:RoomScheduler;
  private readonly runner:NonNullable<RoomSupervisorOptions["runner"]>;
  private readonly materials:NonNullable<RoomSupervisorOptions["materials"]>;
  private readonly recovery:RoomRecoveryService;
  private readonly handles=new Map<string,Handle>();
  private readonly readers=new Map<string,Promise<void>>();
  private ticking:Promise<number>|null=null;
  private timer:ReturnType<typeof setInterval>|null=null;
  private closing=false;
  lastError:string|null=null;
  constructor(readonly service:RoomService,private readonly options:RoomSupervisorOptions={}) {
    this.scheduler=new RoomScheduler(service);
    this.runner=options.runner??new RoomInvocationRunner(service);
    this.materials=options.materials??new RoomMaterialService(service.store);
    this.recovery=new RoomRecoveryService(service, options.recovery);
    if(options.pollIntervalMs!==undefined&&(!Number.isSafeInteger(options.pollIntervalMs)||options.pollIntervalMs<0))throw new Error("invalid room poll interval");
    if(options.turnTimeoutMs!==undefined&&(!Number.isSafeInteger(options.turnTimeoutMs)||options.turnTimeoutMs<1))throw new Error("invalid room turn timeout");
  }
  async start(roomId:string):Promise<boolean> {
    if(this.roomId)return this.roomId===roomId;
    this.service.store.readIndex(roomId);
    const directory=roomDirectory(this.service.store.workspace,[".agentmesh","rooms",roomId,"supervisor"],true),file=path.join(directory,"OWNER.json");
    const acquired=await withRoomTransaction(directory,()=>{
      if(existsSync(file)&&roomProcessOwnerIsLive(OwnerSchema.parse(JSON.parse(readRoomFile(file).toString()))))return false;
      const temporary=path.join(directory,`.owner-${this.owner.token}`);
      writeRoomFile(temporary,JSON.stringify(this.owner));replaceRoomFile(temporary,file);return true;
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
    return !!this.leaseDirectory&&OwnerSchema.parse(JSON.parse(readRoomFile(path.join(this.leaseDirectory,"OWNER.json")).toString())).token===this.owner.token;
  }
  tick():Promise<number> {
    if(this.ticking)return this.ticking;
    this.ticking=this.pump().finally(()=>{this.ticking=null;});return this.ticking;
  }
  private async pump():Promise<number> {
    const roomId=this.roomId;
    if(!roomId||this.closing||!this.ownsLease())return 0;
    await this.scheduler.maintain(roomId);
    let state=this.service.store.read(roomId),started=0;
    // Continuations use the same atomic scheduling checks as fresh work.
    for (const queued of state.turns.filter(t=>t.state==="queued")) {
      if(this.closing)break;
      const actor=await this.scheduler.promoteQueued(roomId,queued.id,queued.epoch);
      if(!actor)continue;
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
      const actor=await this.scheduler.claimNext(roomId);if(!actor)break;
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
  async close():Promise<void> {
    this.closing=true;if(this.timer){clearInterval(this.timer);this.timer=null;}
    await this.ticking?.catch(()=>{});
    for(const handle of this.handles.values())handle.stop();
    await Promise.allSettled([...this.handles.values()].map(h=>h.result));
    await Promise.allSettled(this.readers.values());
    const directory=this.leaseDirectory;
    if(directory)await withRoomTransaction(directory,()=>{
      const file=path.join(directory,"OWNER.json");
      if(existsSync(file)&&OwnerSchema.parse(JSON.parse(readRoomFile(file).toString())).token===this.owner.token){unlinkSync(file);syncRoomDirectory(directory);}
    });
    this.roomId=null;this.leaseDirectory=null;
  }
}
