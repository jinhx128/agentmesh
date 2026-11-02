import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as runtime from "../packages/runtime/src/index.js";
import { roomProcessOwner } from "../packages/runtime/src/rooms/transactions.js";
import { invocationProcessGroupGone } from "../packages/runtime/src/invocations/process.js";
import { RoomStateSchema } from "../packages/core/src/rooms.js";

async function setup(t:any, options:any={}) {
  const workspace=mkdtempSync(path.join(tmpdir(),"room-recovery-")),output=path.join(workspace,"out");mkdirSync(output);
  t.after(()=>rmSync(workspace,{recursive:true,force:true}));
  const store=new runtime.RoomStore(workspace),service=new runtime.RoomService(store);
  const initial=await service.createRoom({title:"恢复核对",outputPath:output,members:[
    {agentId:"provider",name:"主持",responsibility:"汇总",role:"coordinator"},
    {agentId:"provider",name:"作者",responsibility:"撰写",role:"specialist"},
  ]});
  const roomId=initial.room.id,members=initial.members;
  await service.applyRoomCommand(roomId,{idempotencyKey:randomUUID(),goalId:null,goalGeneration:null,command:{type:"goal.create",title:"报告",request:"完成报告",criteria:["清楚"],deliveries:[{id:"report",kind:"document",title:"报告",required:true,reviewRequired:false,state:"draft",acceptedVersionId:null}]}},{kind:"user"});
  await service.applyRoomCommand(roomId,{idempotencyKey:randomUUID(),goalId:store.read(roomId).goals[0].id,goalGeneration:1,command:{type:"task.propose",title:"撰写报告",ownerId:members[1].id,criteria:["清楚"],dependsOn:[]}},{kind:"user"});
  const taskId=store.read(roomId).tasks[0].id,attemptId=randomUUID(),turnId=randomUUID(),snapshotId=randomUUID();
  const bodyRef=store.putBlob(roomId,"冻结输入");
  await store.transact(roomId,{idempotencyKey:randomUUID(),commandHash:"a".repeat(64)},s=>{
    const task=s.tasks.find(t=>t.id===taskId)!;
    s.contextSnapshots.push({id:snapshotId,memberId:members[1].id,goalId:s.goals[0].id,taskId,memberRevision:0,goalRevision:s.goals[0].revision,taskRevision:task.revision,policyVersion:2,bodyRef,sourceRefs:[],sourceFingerprints:[],goalGeneration:s.goals[0].generation,triggerMessageIds:[],inputFingerprint:null,policyHash:null,createdAt:new Date().toISOString(),inputRefs:[],redactions:[],omitted:[],provenanceComplete:true,hostContext:"unknown",inputBytes:Buffer.byteLength("冻结输入"),tokenUsage:{kind:"unknown",value:null}});
    s.turns.push({id:turnId,memberId:members[1].id,goalId:s.goals[0].id,taskId,purpose:"execute",attemptId,epoch:1,state:"running",contextSnapshotId:snapshotId,reconciliation:null});
    task.state="running";
    s.messages.push({id:"frozen-question",sequence:s.room.sequence+1,goalId:s.goals[0].id,goalGeneration:1,taskId,authorId:"user",to:members[1].id,body:"继续写报告",kind:"message",inReplyTo:null,turnId:null,contextSnapshotId:null,deliveryState:"claimed"});
    return {events:[{id:randomUUID(),type:"message.sent",actorId:"user",entityId:"frozen-question",goalId:s.goals[0].id,message:"合成恢复输入"}],receipt:{status:"accepted",entityId:turnId,entityRevision:null,reason:"synthetic orphan"}};
  });
  const Recovery=Reflect.get(runtime,"RoomRecoveryService");assert.equal(typeof Recovery,"function","RoomRecoveryService must be exported");
  const recovery=new Recovery(service,options);
  return {store,service,roomId,taskId,turnId,read:()=>store.read(roomId),recovery};
}

test("a claimed turn without an invocation intent freezes as interrupted without redelivery",async t=>{
  const c=await setup(t),events=await c.recovery.recover(c.roomId),state=c.read();
  assert.equal(events.length,1);assert.equal(state.turns[0].state,"interrupted");assert.equal(state.turns[0].epoch,2);
  assert.equal(state.tasks[0].state,"interrupted");assert.equal(state.messages[0].deliveryState,"claimed");
  assert.equal(state.turns[0].reconciliation,null);assert.ok(state.turns[0].interruptionReason);
});

test("a process group that cannot be confirmed gone retains stopping ownership",async t=>{
  const c=await setup(t,{processGroupGone:()=>false,ownerStatus:()=>"unknown",signalProcessGroup:()=>{},wait:async()=>{}});
  const ref=c.store.putBlob(c.roomId,JSON.stringify({schemaVersion:1,intentRef:"a".repeat(64),startedAt:new Date().toISOString(),owner:{pid:12345,host:os.hostname(),start:"identity"}}));
  await c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"b".repeat(64)},s=>{s.turns[0].invocationStartedRef=ref;return{events:[],receipt:{status:"accepted",entityId:c.turnId,entityRevision:null,reason:"started evidence"}};});
  await c.recovery.recover(c.roomId);const state=c.read();
  assert.equal(state.turns[0].state,"stopping");assert.equal(state.tasks[0].state,"running");
  assert.equal(state.turns[0].reconciliation,null);assert.equal(state.turns[0].epoch,1);
});

test("foreign process owners remain stopping and are never signalled locally",async t=>{
  const calls:string[]=[],c=await setup(t,{processGroupGone:()=>false,ownerStatus:()=>"unknown",signalProcessGroup:()=>calls.push("signal"),wait:async()=>{}});
  const ref=c.store.putBlob(c.roomId,JSON.stringify({schemaVersion:1,intentRef:"a2".repeat(32),startedAt:new Date().toISOString(),owner:{pid:12345,host:"foreign-host",start:"identity"}}));
  await c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"b2".repeat(32)},s=>{s.turns[0].invocationStartedRef=ref;return{events:[],receipt:{status:"accepted",entityId:c.turnId,entityRevision:null,reason:"started evidence"}};});
  await c.recovery.recover(c.roomId);assert.deepEqual(calls,[]);assert.equal(c.read().turns[0].state,"stopping");
});

test("a restart that stops a live old process still freezes the result as unknown",async t=>{
  let checks=0;const c=await setup(t,{processGroupGone:()=>++checks>1,ownerStatus:()=>"live",signalProcessGroup:()=>{},wait:async()=>{}});
  const ref=c.store.putBlob(c.roomId,JSON.stringify({schemaVersion:1,intentRef:"b".repeat(64),startedAt:new Date().toISOString(),owner:{pid:12345,host:os.hostname(),start:"live"}}));
  await c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"c".repeat(64)},s=>{s.turns[0].invocationStartedRef=ref;return{events:[],receipt:{status:"accepted",entityId:c.turnId,entityRevision:null,reason:"started evidence"}};});
  await c.recovery.recover(c.roomId);const state=c.read();
  assert.equal(state.turns[0].state,"interrupted");assert.equal(state.turns[0].epoch,2);assert.equal(state.tasks[0].state,"interrupted");
});

test("a confirmed exited process becomes unknown interrupted work, never successful output",async t=>{
  const c=await setup(t,{processGroupGone:()=>true,ownerStatus:()=>"dead",signalProcessGroup:()=>{},wait:async()=>{}});
  const ref=c.store.putBlob(c.roomId,JSON.stringify({schemaVersion:1,intentRef:"c".repeat(64),startedAt:new Date().toISOString(),owner:{pid:12345,host:os.hostname(),start:"old"}}));
  await c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"d".repeat(64)},s=>{s.turns[0].invocationStartedRef=ref;return{events:[],receipt:{status:"accepted",entityId:c.turnId,entityRevision:null,reason:"started evidence"}};});
  await c.recovery.recover(c.roomId);const state=c.read();
  assert.equal(state.turns[0].state,"interrupted");assert.equal(state.turns[0].epoch,2);assert.equal(state.tasks[0].state,"interrupted");
  assert.equal(state.turns[0].protocolRef,undefined);assert.ok(state.turns[0].recoveryRef);
});

test("explicit continue makes one fresh attempt and preserves the frozen message",async t=>{
  const c=await setup(t,{processGroupGone:()=>true,ownerStatus:()=>"dead",signalProcessGroup:()=>{},wait:async()=>{}});
  await c.recovery.recover(c.roomId);
  const goal=c.read().goals[0];
  const command=await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command:{type:"turn.reconcile",turnId:c.turnId,resolution:"continue",evidence:"核对进程组已退出；旧回合结果未知"}},{kind:"user"});
  assert.equal(command.receipt.status,"accepted",command.receipt.reason);
  const state=c.read();assert.equal(state.turns[0].reconciliation?.resolution,"continue");assert.equal(state.turns[1].attemptId===state.turns[0].attemptId,false);
  assert.equal(state.messages[0].deliveryState,"claimed");assert.equal(state.tasks[0].state,"ready");
  const again=await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command:{type:"turn.reconcile",turnId:c.turnId,resolution:"continue",evidence:"再次继续"}},{kind:"user"});
  assert.equal(again.receipt.status,"rejected");assert.equal(c.read().turns.length,2);
});

test("a control stop kills and waits for its exact provider process group",async t=>{
  const calls:string[]=[],c=await setup(t,{processGroupGone:()=>calls.filter(x=>x==="gone").length>0,ownerStatus:()=>"live",signalProcessGroup:(_pid:number,signal:string)=>calls.push(signal),wait:async()=>{calls.push("gone");}});
  const ref=c.store.putBlob(c.roomId,JSON.stringify({schemaVersion:1,intentRef:"e".repeat(64),startedAt:new Date().toISOString(),owner:{pid:12345,host:os.hostname(),start:"exact"}}));
  await c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"f".repeat(64)},s=>{s.turns[0].state="stopping";s.turns[0].invocationStartedRef=ref;return{events:[],receipt:{status:"accepted",entityId:c.turnId,entityRevision:null,reason:"control requested"}};});
  const result=await c.recovery.stop(c.roomId,c.turnId);
  assert.equal(result,"confirmed");assert.deepEqual(calls,["SIGTERM","gone"]);
  assert.equal(c.read().turns[0].state,"cancelled");assert.equal(c.read().tasks[0].state,"ready");
});

test("a pending goal stop blocks continuation until the same control is reconciled",async t=>{
  const c=await setup(t,{processGroupGone:()=>true,ownerStatus:()=>"dead",signalProcessGroup:()=>{},wait:async()=>{}});
  await c.recovery.recover(c.roomId);
  const goal=c.read().goals[0];
  const pause=await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command:{type:"goal.pause",goalId:goal.id}},{kind:"user"});
  assert.equal(pause.receipt.status,"accepted");assert.equal(c.read().controlRequests[0].state,"waiting_reconcile");
  const reconcile=await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command:{type:"turn.reconcile",turnId:c.turnId,resolution:"continue",evidence:"停止请求优先，继续回合已取消"}},{kind:"user"});
  assert.equal(reconcile.receipt.status,"rejected");
  const state=c.read();assert.equal(state.goals[0].state,"active");assert.equal(state.turns.length,1);assert.equal(state.controlRequests[0].state,"waiting_reconcile");
});

async function recordStarted(c:Awaited<ReturnType<typeof setup>>) {
  const ref=c.store.putBlob(c.roomId,JSON.stringify({schemaVersion:1,intentRef:"e".repeat(64),startedAt:new Date().toISOString(),owner:{pid:12345,host:os.hostname(),start:"exact"}}));
  await c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"e".repeat(64)},s=>{s.turns[0].invocationStartedRef=ref;return{events:[],receipt:{status:"accepted",entityId:c.turnId,entityRevision:null,reason:"started"}};});
}

test("a recovered process exiting on a later tick stays unknown across recovery instances",async t=>{
  let gone=false;
  const options={processGroupGone:()=>gone,ownerStatus:()=>"live" as const,signalProcessGroup:()=>{},wait:async()=>{}};
  const c=await setup(t,options);await recordStarted(c);
  await c.recovery.recover(c.roomId);
  assert.equal(c.read().turns[0].state,"stopping");
  const goal=c.read().goals[0];
  await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command:{type:"goal.pause",goalId:goal.id}},{kind:"user"});
  gone=true;
  await new runtime.RoomRecoveryService(c.service,options).stop(c.roomId,c.turnId);
  assert.equal(c.read().turns[0].state,"interrupted");
  assert.equal(c.read().tasks[0].state,"interrupted");
  assert.equal(c.read().controlRequests[0].state,"waiting_reconcile");
});

test("recovery does not signal a reused or unverified process identity",async t=>{
  for(const status of ["dead","unknown"] as const) {
    const signals:string[]=[],c=await setup(t,{processGroupGone:()=>false,ownerStatus:()=>status,signalProcessGroup:()=>signals.push("signal")});
    await recordStarted(c);await c.recovery.recover(c.roomId);await c.recovery.stop(c.roomId,c.turnId);
    assert.deepEqual(signals,[],status);assert.equal(c.read().turns[0].state,"stopping");
  }
});

test("an invocation intent without a saved PID is never a clean unspawned cancellation",async t=>{
  const c=await setup(t);
  const ref=c.store.putBlob(c.roomId,"reserved invocation intent");
  await c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"d".repeat(64)},s=>{s.turns[0].state="stopping";s.turns[0].invocationRef=ref;return{events:[],receipt:{status:"accepted",entityId:c.turnId,entityRevision:null,reason:"crash between spawn and PID persistence"}};});
  await c.recovery.stop(c.roomId,c.turnId);
  assert.equal(c.read().turns[0].state,"interrupted");assert.equal(c.read().tasks[0].state,"interrupted");
});

test("queued continuation freezes current task input only when it is promoted",async t=>{
  const c=await setup(t);await c.recovery.recover(c.roomId);
  const goal=c.read().goals[0];
  const command=(command:any)=>c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command},{kind:"user"});
  await command({type:"turn.reconcile",turnId:c.turnId,resolution:"continue",evidence:"已检查旧输出"});
  const queued=c.read().turns[1],priorSnapshot=queued.contextSnapshotId,task=c.read().tasks[0];
  await command({type:"task.edit",taskId:task.id,expectedRevision:task.revision,title:task.title,priority:0,criteria:["新要求：给出来源清单"]});
  const seen:string[]=[];
  const supervisor=new runtime.RoomSupervisor(c.service,{pollIntervalMs:0,runner:{startTurn:async(_roomId,actor)=>{
    if(actor.turnId===queued.id) {
      const state=c.read(),turn=state.turns.find(t=>t.id===actor.turnId)!,snapshot=state.contextSnapshots.find(s=>s.id===turn.contextSnapshotId)!;
      assert.notEqual(snapshot.id,priorSnapshot);
      assert.equal(snapshot.taskRevision,state.tasks[0].revision);
      seen.push(c.store.readBlob(c.roomId,snapshot.bodyRef).toString("utf8"));
    }
    return{stop:()=>{},result:Promise.resolve()};
  }}});
  await supervisor.start(c.roomId);try {await supervisor.tick();assert.equal(supervisor.lastError,null);assert.match(seen[0],/新要求：给出来源清单/);}finally{await supervisor.close();}
});

test("queued continuation cancelled during promotion never reaches the runner",async t=>{
  const c=await setup(t);await c.recovery.recover(c.roomId);const goal=c.read().goals[0];
  await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command:{type:"turn.reconcile",turnId:c.turnId,resolution:"continue",evidence:"已核对"}},{kind:"user"});
  const queued=c.read().turns[1],starts:string[]=[];
  const supervisor=new runtime.RoomSupervisor(c.service,{pollIntervalMs:0,runner:{startTurn:async(_room,actor)=>{starts.push(actor.turnId);return{stop:()=>{},result:Promise.resolve()};}}});
  await supervisor.start(c.roomId);
  const transact=c.store.transact.bind(c.store);let paused=false;
  c.store.transact=async(roomId,request,mutate)=>{
    if(!paused&&request.idempotencyKey.startsWith("sys.recovery.promote")) {
      paused=true;
      await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command:{type:"task.pause",taskId:c.taskId}},{kind:"user"});
    }
    return transact(roomId,request,mutate);
  };
  try {await supervisor.tick();assert.equal(paused,true);assert.equal(c.read().turns[1].state,"cancelled");assert.equal(starts.includes(queued.id),false);}finally{await supervisor.close();}
});

test("a normal pending stop cannot hide the unknown result of a later restart",async t=>{
  let gone=false;
  const options={processGroupGone:()=>gone,ownerStatus:()=>"live" as const,signalProcessGroup:()=>{},wait:async()=>{}};
  const c=await setup(t,options);await recordStarted(c);
  assert.equal(await c.recovery.stop(c.roomId,c.turnId),"pending");
  const restarted=new runtime.RoomRecoveryService(c.service,options);
  await restarted.recover(c.roomId);assert.ok(c.read().turns[0].recoveryRef);
  gone=true;await restarted.stop(c.roomId,c.turnId);assert.equal(c.read().turns[0].state,"interrupted");
});

test("continuation includes committed action receipts even without a final protocol record",async t=>{
  const c=await setup(t),before=c.read(),turn=before.turns[0],goal=before.goals[0];
  const actionId="action."+"f".repeat(64);
  const applied=await c.service.applyRoomCommand(c.roomId,{idempotencyKey:actionId,goalId:goal.id,goalGeneration:goal.generation,command:{type:"task.propose",title:"已创建的后续研究",criteria:["补充证据"],dependsOn:[]}},{kind:"member",memberId:turn.memberId,turnId:turn.id,attemptId:turn.attemptId,epoch:turn.epoch});
  assert.equal(applied.receipt.status,"accepted");assert.equal(c.read().turns[0].protocolRef,undefined);
  await c.recovery.recover(c.roomId);
  await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command:{type:"turn.reconcile",turnId:turn.id,resolution:"continue",evidence:"确认只创建了一个后续任务，不得重做"}},{kind:"user"});
  const resumed=c.read().turns[1],actor=await new runtime.RoomScheduler(c.service).promoteQueued(c.roomId,resumed.id,resumed.epoch);assert.ok(actor);
  const state=c.read(),snapshot=state.contextSnapshots.find(s=>s.id===state.turns[1].contextSnapshotId)!;
  const body=c.store.readBlob(c.roomId,snapshot.bodyRef).toString("utf8");
  const createdRef=snapshot.referenceEncoding?.entities.find(e=>e.kind==="task"&&e.id===applied.receipt.entityId)?.ref;
  assert.ok(createdRef);assert.ok(body.includes(actionId));assert.ok(body.includes(createdRef));assert.match(body,/确认只创建了一个后续任务/);
});

test("a no-goal interrupted direct reply can be explicitly continued once",async t=>{
  const c=await setup(t);
  await c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"c".repeat(64)},s=>{
    s.tasks=[];s.goals=[];s.outbox=[];s.room.currentGoalId=null;
    s.turns[0].goalId=null;s.turns[0].taskId=null;s.turns[0].purpose="direct_reply";
    const snap=s.contextSnapshots[0];Object.assign(snap,{goalId:null,taskId:null,goalRevision:null,taskRevision:null,goalGeneration:null,triggerMessageIds:["frozen-question"]});
    Object.assign(s.messages[0],{goalId:null,taskId:null,goalGeneration:null});
    return{events:[],receipt:{status:"accepted",entityId:c.turnId,entityRevision:null,reason:"direct reply fixture"}};
  });
  await c.recovery.recover(c.roomId);
  const result=await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:null,goalGeneration:null,command:{type:"turn.reconcile",turnId:c.turnId,resolution:"continue",evidence:"确认旧回答未发出"}},{kind:"user"});
  assert.equal(result.receipt.status,"accepted");assert.equal(c.read().turns.length,2);
  const next=c.read().turns[1];assert.equal(next.purpose,"direct_reply");assert.equal(next.goalId,null);
  assert.ok(await new runtime.RoomScheduler(c.service).promoteQueued(c.roomId,next.id,next.epoch));
  assert.equal(c.read().goals.length,0);assert.equal(c.read().messages[0].deliveryState,"claimed");
});

test("wall budget expiry cancels an unstarted continuation and exposes budget attention",async t=>{
  const c=await setup(t);await c.recovery.recover(c.roomId);const goal=c.read().goals[0];
  await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command:{type:"turn.reconcile",turnId:c.turnId,resolution:"continue",evidence:"已核对"}},{kind:"user"});
  await c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"c".repeat(64)},s=>{s.goals[0].budget.activeElapsedMs=s.goals[0].budget.activeDurationMs;return{events:[],receipt:{status:"accepted",entityId:goal.id,entityRevision:null,reason:"time budget exhausted"}};});
  assert.equal(c.read().turns[1].state,"cancelled");assert.equal(c.read().goals[0].state,"waiting_user");
});

test("late runner finalization cannot turn a recovery freeze into a clean cancellation",async t=>{
  const c=await setup(t,{processGroupGone:()=>false,ownerStatus:()=>"unknown",signalProcessGroup:()=>{}});await recordStarted(c);
  const turn=c.read().turns[0],actor={kind:"member" as const,memberId:turn.memberId,turnId:turn.id,attemptId:turn.attemptId,epoch:turn.epoch};
  await c.recovery.recover(c.roomId);
  await (new runtime.RoomInvocationRunner(c.service) as any).finish(c.roomId,actor,c.store.putBlob(c.roomId,"late process evidence"),{spawned:true,processGroupGone:true,closeConfirmed:true,cancelled:true},null);
  assert.equal(c.read().turns[0].state,"stopping");assert.ok(c.read().turns[0].invocationResultRef);
  await assert.rejects(runtime.applyRoomTurnResult(c.service,c.roomId,actor,JSON.stringify({schemaVersion:1,message:"旧回复",actions:[],disposition:"done",nextStep:null,waitingOn:[]})));
});

test("recovery terminates a real stubborn local process group before freezing its result",{timeout:15000},async t=>{
  const c=await setup(t);
  const child=spawn(process.execPath,["-e","process.on('SIGTERM',()=>{}); process.stdout.write('ready'); setInterval(()=>{},1000)"],{detached:true,stdio:["ignore","pipe","ignore"]});
  const closed=once(child,"close");
  t.after(async()=>{if(child.pid&&!invocationProcessGroupGone(child.pid)){try{process.kill(-child.pid,"SIGKILL");}catch{}}await closed;});
  await once(child.stdout!,"data");const owner=roomProcessOwner(child.pid!);assert.ok(owner.start);
  const ref=c.store.putBlob(c.roomId,JSON.stringify({schemaVersion:1,intentRef:"a".repeat(64),startedAt:new Date().toISOString(),owner}));
  await c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"a".repeat(64)},s=>{s.turns[0].invocationStartedRef=ref;return{events:[],receipt:{status:"accepted",entityId:c.turnId,entityRevision:null,reason:"real process evidence"}};});
  await c.recovery.recover(c.roomId);await closed;
  assert.equal(invocationProcessGroupGone(child.pid!),true);assert.equal(c.read().turns[0].state,"interrupted");assert.equal(c.read().tasks[0].state,"interrupted");
});

test("a changed dependency releases the queued member so it can do its prerequisite",async t=>{
  const c=await setup(t);await c.recovery.recover(c.roomId);const goal=c.read().goals[0];
  const command=(command:any)=>c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command},{kind:"user"});
  await command({type:"turn.reconcile",turnId:c.turnId,resolution:"continue",evidence:"已核对"});
  const queued=c.read().turns[1];
  const dependency=await command({type:"task.propose",title:"先核实引用",ownerId:queued.memberId,criteria:["可核实"],dependsOn:[]});assert.equal(dependency.receipt.status,"accepted");
  const task=c.read().tasks[0];
  const changed=await command({type:"task.dependencies.update",taskId:task.id,expectedRevision:task.revision,dependsOn:[dependency.receipt.entityId]});assert.equal(changed.receipt.status,"accepted");
  const scheduler=new runtime.RoomScheduler(c.service);
  assert.equal(await scheduler.promoteQueued(c.roomId,queued.id,queued.epoch),null);
  assert.equal(c.read().turns[1].state,"cancelled");
  const first=await scheduler.claimNext(c.roomId),second=await scheduler.claimNext(c.roomId);
  assert.ok([first,second].some(actor=>actor?.memberId===queued.memberId&&c.read().turns.find(t=>t.id===actor.turnId)?.taskId===dependency.receipt.entityId));
});

test("queued continuations retain the single-member permit in the state contract",async t=>{
  const c=await setup(t);await c.recovery.recover(c.roomId);const goal=c.read().goals[0];
  await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command:{type:"turn.reconcile",turnId:c.turnId,resolution:"continue",evidence:"已核对"}},{kind:"user"});
  const state=c.read(),queued=state.turns[1];
  state.turns.push({...queued,id:randomUUID(),attemptId:randomUUID()});
  assert.throws(()=>RoomStateSchema.parse(state),/member already/);
});

test("a late clean stop acknowledgement cannot erase a restart's unknown outcome",async t=>{
  const c=await setup(t,{processGroupGone:()=>false,ownerStatus:()=>"unknown",signalProcessGroup:()=>{}});await recordStarted(c);
  await c.recovery.recover(c.roomId);
  const turn=c.read().turns[0];
  await c.service.confirmTurnStopped(c.roomId,{turnId:turn.id,epoch:turn.epoch,outcome:"clean",evidence:"旧停止确认晚返回"});
  assert.equal(c.read().turns[0].state,"interrupted");assert.equal(c.read().tasks[0].state,"interrupted");
});

test("two consecutive recoveries preserve earlier committed actions and user reconciliation",async t=>{
  const c=await setup(t),turn=c.read().turns[0],goal=c.read().goals[0],actionId="action."+"9".repeat(64);
  const applied=await c.service.applyRoomCommand(c.roomId,{idempotencyKey:actionId,goalId:goal.id,goalGeneration:goal.generation,command:{type:"task.propose",title:"已经提交的研究任务",criteria:["核实"],dependsOn:[]}},{kind:"member",memberId:turn.memberId,turnId:turn.id,attemptId:turn.attemptId,epoch:turn.epoch});
  assert.equal(applied.receipt.status,"accepted");
  const scheduler=new runtime.RoomScheduler(c.service);
  for(let attempt=0;attempt<2;attempt++) {
    await c.recovery.recover(c.roomId);
    const prior=c.read().turns.at(-1)!;
    const reconciled=await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command:{type:"turn.reconcile",turnId:prior.id,resolution:"continue",evidence:attempt===0?"首次核对：任务确已提交，不要重复创建":"再次核对：本次尚未执行新动作"}},{kind:"user"});
    assert.equal(reconciled.receipt.status,"accepted");
    const next=c.read().turns.at(-1)!;assert.ok(await scheduler.promoteQueued(c.roomId,next.id,next.epoch));
  }
  const state=c.read(),snapshot=state.contextSnapshots.find(s=>s.id===state.turns.at(-1)!.contextSnapshotId)!;
  const body=c.store.readBlob(c.roomId,snapshot.bodyRef).toString("utf8");
  const createdRef=snapshot.referenceEncoding?.entities.find(e=>e.kind==="task"&&e.id===applied.receipt.entityId)?.ref;
  assert.ok(createdRef);assert.ok(body.includes(actionId));assert.ok(body.includes(createdRef));assert.match(body,/首次核对：任务确已提交/);assert.match(body,/再次核对：本次尚未执行新动作/);
});

test("explicit continuation of an interrupted repair cannot reset the one-repair limit",async t=>{
  const c=await setup(t),original=c.read().turns[0],goal=c.read().goals[0];
  const actor={kind:"member" as const,memberId:original.memberId,turnId:original.id,attemptId:original.attemptId,epoch:original.epoch};
  const fail=async(turnId:string)=>c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"a".repeat(64)},s=>{
    s.turns.find(v=>v.id===turnId)!.state="failed";s.tasks[0].state="failed";
    return{events:[],receipt:{status:"accepted",entityId:null,entityRevision:null,reason:"synthetic confirmed process exit"}};
  });
  await runtime.applyRoomTurnResult(c.service,c.roomId,actor,"invalid JSON");await fail(original.id);
  const repair=await runtime.reserveRoomRepair(c.service,c.roomId,original.id);assert.ok(repair);
  await c.recovery.recover(c.roomId);
  const result=await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command:{type:"turn.reconcile",turnId:repair.turnId,resolution:"continue",evidence:"已核对修正回合未提交动作"}},{kind:"user"});
  assert.equal(result.receipt.status,"accepted",result.receipt.reason);
  const queued=c.read().turns.at(-1)!;
  const continued=await new runtime.RoomScheduler(c.service).promoteQueued(c.roomId,queued.id,queued.epoch);assert.ok(continued);
  await c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"b".repeat(64)},s=>{
    s.turns.find(v=>v.id===continued.turnId)!.state="running";
    return{events:[],receipt:{status:"accepted",entityId:null,entityRevision:null,reason:"synthetic start"}};
  });
  const protocol=await runtime.applyRoomTurnResult(c.service,c.roomId,continued,"invalid JSON again");
  assert.equal(protocol.repairEligible,false);
  await fail(continued.turnId);
  assert.equal(await runtime.reserveRoomRepair(c.service,c.roomId,continued.turnId),null);
  assert.equal(c.read().turns.length,3);
});
