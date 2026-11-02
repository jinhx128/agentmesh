import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as runtime from "../packages/runtime/src/index.js";

const user = { kind: "user" };
async function setup(t: any) {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "room-service-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const Service = Reflect.get(runtime, "RoomService"); assert.equal(typeof Service,"function","RoomService must be exported");
  const store = new runtime.RoomStore(workspace), service: any = new Service(store);
  const state = await service.createRoom({title:"通用方案讨论",outputPath:workspace,members:[
    {agentId:"same-provider",name:"主持",responsibility:"分工与汇总",role:"coordinator"},
    {agentId:"same-provider",name:"研究员",responsibility:"比较方案",role:"specialist"},
    {agentId:"same-provider",name:"复核员",responsibility:"检查依据",role:"specialist"},
  ]});
  const roomId = state.room.id;
  const send = (command:any,scope:any=null,actor:any=user,key=randomUUID()) => service.applyRoomCommand(roomId,{idempotencyKey:key,goalId:scope?.id??null,goalGeneration:scope?.generation??null,command},actor);
  const read = () => store.read(roomId) as any;
  const goalCommand = {type:"goal.create",title:"比较方案",request:"依据提供资料输出方案",criteria:["可追溯来源"],deliveries:[{id:"delivery-1",kind:"proposal",title:"方案",required:true,reviewRequired:true,state:"draft",acceptedVersionId:null}]};
  return {store,service,roomId,send,read,goalCommand};
}
async function active(t:any) {
  const context=await setup(t);const result=await context.send(context.goalCommand);assert.equal(result.receipt.status,"accepted");
  return {...context,goal:context.read().goals[0],members:context.read().members};
}
async function task(context:any,ownerId?:string) {
  const result=await context.send({type:"task.propose",title:"分析",ownerId:ownerId??context.members[1].id,dependsOn:[],criteria:["有依据"]},context.goal);
  assert.equal(result.receipt.status,"accepted");return context.read().tasks.at(-1);
}
async function running(context:any,taskId:string) {
  const state=context.read(),item=state.tasks.find((t:any)=>t.id===taskId),turnId=randomUUID(),attemptId=randomUUID(),snapshotId=randomUUID();
  const bodyRef=context.store.putBlob(context.roomId,"合成回合输入");
  await context.store.transact(context.roomId,{idempotencyKey:randomUUID(),commandHash:"a".repeat(64)},(state:any)=>{
    state.contextSnapshots.push({id:snapshotId,memberId:item.ownerId,goalId:context.goal.id,taskId,memberRevision:0,goalRevision:context.goal.revision,taskRevision:item.revision,policyVersion:1,bodyRef,sourceRefs:[],omitted:[],provenanceComplete:true,hostContext:"unknown",inputBytes:18,tokenUsage:{kind:"unknown",value:null}});
    state.turns.push({id:turnId,memberId:item.ownerId,goalId:context.goal.id,taskId,purpose:"execute",attemptId,epoch:1,state:"running",contextSnapshotId:snapshotId,reconciliation:null});
    state.tasks.find((t:any)=>t.id===taskId).state="running";
    return{events:[{id:randomUUID(),type:"turn.changed",goalId:context.goal.id,actorId:"user",entityId:turnId,message:"fake started"}],receipt:{status:"accepted",entityId:turnId,entityRevision:null,reason:""}};
  });
  return {kind:"member",memberId:item.ownerId,turnId,attemptId,epoch:1};
}
async function coordinating(context:any,memberId=context.members[0].id) {
  const turnId=randomUUID(),attemptId=randomUUID(),snapshotId=randomUUID(),bodyRef=context.store.putBlob(context.roomId,"input");
  await context.store.transact(context.roomId,{idempotencyKey:randomUUID(),commandHash:"d".repeat(64)},(state:any)=>{
    state.contextSnapshots.push({id:snapshotId,memberId,goalId:context.goal.id,taskId:null,memberRevision:0,goalRevision:context.goal.revision,taskRevision:null,policyVersion:1,bodyRef,sourceRefs:[],omitted:[],provenanceComplete:true,hostContext:"unknown",inputBytes:5,tokenUsage:{kind:"unknown",value:null}});
    state.turns.push({id:turnId,memberId,goalId:context.goal.id,taskId:null,purpose:"coordinate",attemptId,epoch:1,state:"running",contextSnapshotId:snapshotId,reconciliation:null});
    return {events:[],receipt:{status:"accepted",entityId:turnId,entityRevision:null,reason:"synthetic coordinator"}};
  });
  return {kind:"member",memberId,turnId,attemptId,epoch:1};
}

test("room service supports a persistent non-Git team and queues goals behind a paused goal",async(t)=>{
  const c=await active(t);assert.equal(c.members.length,3);assert.equal(c.members[1].agentId,c.members[2].agentId);assert.notEqual(c.members[1].id,c.members[2].id);
  await c.send({type:"goal.pause",goalId:c.goal.id},c.goal);
  await c.send({...c.goalCommand,title:"下一个目标"});
  const s=c.read();assert.equal(s.goals[0].state,"paused");assert.equal(s.goals[1].state,"queued");assert.equal(s.room.currentGoalId,c.goal.id);
  assert.equal(c.service.readRoomOverview(c.roomId).state,"paused");
});

test("unrelated task edits and chat do not conflict while stale same-task revisions are rejected",async(t)=>{
  const c=await active(t),first=await task(c),second=await task(c);
  await c.send({type:"message.send",to:c.members[0].id,body:"补充说明"},c.goal);
  for(const item of [first,second]){
    const r=await c.send({type:"task.edit",taskId:item.id,expectedRevision:item.revision,title:"更新",priority:1,criteria:item.criteria},c.goal);assert.equal(r.receipt.status,"accepted");
  }
  const stale=await c.send({type:"task.edit",taskId:first.id,expectedRevision:first.revision,title:"覆盖旧版",priority:2,criteria:first.criteria},c.goal);
  assert.equal(stale.receipt.status,"rejected");assert.equal(stale.receipt.entityRevision,first.revision+1);
});

test("interrupt atomically queues a user adjustment and stops only the exact turn",async t=>{
  const c=await active(t),a=await task(c),b=await task(c,c.members[2].id),actor=await running(c,a.id),other=await running(c,b.id);
  const command={type:"turn.interrupt",turnId:actor.turnId,expectedEpoch:actor.epoch,body:"先补充成本比较，再继续方案"};
  const key=randomUUID(),result=await c.send(command,c.goal,user,key);
  assert.equal(result.receipt.status,"accepted",result.receipt.reason);
  const state=c.read(),message=state.messages.find((m:any)=>m.id===result.receipt.entityId);
  assert.equal(message.body,command.body);assert.equal(message.to,actor.memberId);assert.equal(message.taskId,a.id);assert.equal(message.deliveryState,"queued");
  assert.equal(state.turns.find((v:any)=>v.id===actor.turnId).state,"stopping");
  assert.equal(state.turns.find((v:any)=>v.id===other.turnId).state,"running");
  assert.equal(state.tasks[0].suspended,false);assert.equal(state.tasks[0].state,"running");
  assert.equal((await c.send(command,c.goal,user,key)).replayed,true);assert.equal(c.read().messages.length,1);
  const late=await c.send({type:"message.send",to:c.members[0].id,body:"旧结果"},c.goal,actor);assert.equal(late.receipt.status,"rejected");
  await c.service.confirmTurnStopped(c.roomId,{turnId:actor.turnId,epoch:actor.epoch,outcome:"unknown",evidence:"进程已退出，但结果需核对"});
  assert.equal(c.read().turns[0].state,"interrupted");assert.equal(c.read().tasks[0].state,"interrupted");
  assert.equal(c.read().messages[0].deliveryState,"queued");
});

test("interrupt rejects stale epochs and member impersonation without storing adjustments",async t=>{
  const c=await active(t),a=await task(c),actor=await running(c,a.id);
  const command={type:"turn.interrupt",turnId:actor.turnId,expectedEpoch:actor.epoch+1,body:"旧页面操作"};
  const stale=await c.send(command,c.goal);assert.equal(stale.receipt.status,"rejected");assert.equal(stale.receipt.failureCode,"stale_revision");
  const impersonated=await c.send({...command,expectedEpoch:actor.epoch},c.goal,actor);assert.equal(impersonated.receipt.status,"rejected");
  const wrongScope=await c.send({...command,expectedEpoch:actor.epoch});assert.equal(wrongScope.receipt.status,"rejected");
  assert.equal(c.read().messages.length,0);assert.equal(c.read().turns[0].state,"running");
});

test("interrupting a direct reply waits for confirmed exit before answering its new instruction",async t=>{
  const c=await setup(t),member=c.read().members[1],scheduler=new runtime.RoomScheduler(c.service);
  await c.send({type:"message.send",to:member.id,body:"给一个长标题"});
  const actor=await scheduler.claimNext(c.roomId);assert.ok(actor);
  const result=await c.send({type:"turn.interrupt",turnId:actor.turnId,expectedEpoch:actor.epoch,body:"改为三个字"});assert.equal(result.receipt.status,"accepted");
  assert.equal(await scheduler.claimNext(c.roomId),null);
  await c.service.confirmTurnStopped(c.roomId,{turnId:actor.turnId,epoch:actor.epoch,outcome:"clean",evidence:"已确认尚未spawn"});
  const next=await scheduler.claimNext(c.roomId);assert.ok(next);assert.notEqual(next.turnId,actor.turnId);
  const turn=c.read().turns.find((v:any)=>v.id===next.turnId),snapshot=c.read().contextSnapshots.find((s:any)=>s.id===turn.contextSnapshotId);
  assert.ok(c.store.readBlob(c.roomId,snapshot.bodyRef).toString().includes("改为三个字"));
  assert.equal(c.read().goals.length,0);
});

test("running task reassignment preserves its owner until trusted stop confirmation",async(t)=>{
  const c=await active(t),item=await task(c),actor=await running(c,item.id);
  const request=await c.send({type:"task.assign",taskId:item.id,expectedRevision:item.revision,ownerId:c.members[2].id},c.goal);
  assert.equal(request.receipt.status,"accepted");
  let s=c.read();assert.equal(s.tasks[0].ownerId,c.members[1].id);assert.equal(s.turns[0].state,"stopping");assert.equal(s.controlRequests[0].state,"waiting_stop");
  await c.service.confirmTurnStopped(c.roomId,{turnId:actor.turnId,epoch:1,outcome:"clean",evidence:"fake process group exited"});
  s=c.read();assert.equal(s.tasks[0].ownerId,c.members[2].id);assert.equal(s.controlRequests[0].state,"applied");assert.equal(s.turns[0].state,"cancelled");
});

test("busy member disable waits for reconciliation and task placement without erasing interrupted history",async(t)=>{
  const c=await active(t),item=await task(c),actor=await running(c,item.id);
  await c.send({type:"member.disable",memberId:c.members[1].id,reassignTo:c.members[2].id});
  assert.equal(c.read().members[1].enabled,true);
  await c.service.confirmTurnStopped(c.roomId,{turnId:actor.turnId,epoch:1,outcome:"unknown",evidence:"exit unknown"});
  assert.equal(c.read().controlRequests[0].state,"waiting_reconcile");assert.equal(c.read().members[1].enabled,true);
  await c.send({type:"turn.reconcile",turnId:actor.turnId,resolution:"abandon",evidence:"用户确认无需恢复旧回合"},c.goal);
  const state=c.read();assert.equal(state.members[1].enabled,false);assert.equal(state.tasks[0].ownerId,c.members[2].id);assert.equal(state.turns[0].state,"interrupted");assert.equal(state.turns[0].reconciliation.resolution,"abandon");
});

test("coordinator absence pauses the goal and handoff does not undo a user task pause",async(t)=>{
  const c=await active(t),item=await task(c);
  await c.send({type:"task.pause",taskId:item.id},c.goal);
  await c.send({type:"member.disable",memberId:c.members[0].id});
  assert.equal(c.read().room.coordinatorId,null);assert.equal(c.read().goals[0].state,"paused");
  const resume=await c.send({type:"goal.resume",goalId:c.goal.id},c.goal);assert.equal(resume.receipt.status,"rejected");
  await c.send({type:"coordinator.handoff",memberId:c.members[2].id});
  assert.equal(c.read().room.coordinatorId,c.members[2].id);assert.equal(c.read().tasks[0].suspended,true);
});

test("member identity and epoch cannot authorize user-scope decisions or budget increases",async(t)=>{
  const c=await active(t),item=await task(c),actor=await running(c,item.id);
  const decision=await c.send({type:"decision.record",scope:"user_scope",statement:"扩大范围",sourceRefs:[]},c.goal,actor);assert.equal(decision.receipt.status,"rejected");
  const budget=await c.send({type:"budget.update",goalId:c.goal.id,expectedRevision:c.goal.revision,maxCalls:100,activeDurationMs:10000000,maxConcurrency:4},c.goal,actor);assert.equal(budget.receipt.status,"rejected");
  const forged=await c.send({type:"message.send",to:c.members[0].id,body:"旧回合"},c.goal,{...actor,epoch:0});assert.equal(forged.receipt.status,"rejected");
  assert.equal(c.read().recordedDecisions.length,0);
});

test("resolved decisions clear attention and terminal goals revoke grants and close wakeups",async(t)=>{
  const c=await active(t),item=await task(c),actor=await running(c,item.id);
  await c.send({type:"decision.request",question:"采用哪种方案",options:["A","B"],blockedTaskIds:[item.id]},c.goal,actor);
  let overview=c.service.readRoomOverview(c.roomId);assert.equal(overview.attention.decisions,1);
  const d=c.read().decisions[0];await c.send({type:"decision.respond",decisionId:d.id,expectedRevision:d.revision,resolution:"A"},c.goal);
  assert.equal(c.service.readRoomOverview(c.roomId).attention.decisions,0);
  await c.send({type:"grant.create",goalId:c.goal.id,capability:"material.read",object:"https://example.com/source",memberId:actor.memberId,maxUses:1,expiresAt:null},c.goal);
  await c.send({type:"goal.cancel",goalId:c.goal.id},c.goal);
  assert.notEqual(c.read().goals[0].state,"cancelled");
  await c.service.confirmTurnStopped(c.roomId,{turnId:actor.turnId,epoch:1,outcome:"clean",evidence:"fake exited"});
  const state=c.read();assert.equal(state.goals[0].state,"cancelled");assert.ok(state.grants.every((g:any)=>g.state!=="active"));assert.ok(state.outbox.every((o:any)=>!["queued","claimed","delivered"].includes(o.state)));
});

test("success messages and empty queues cannot accept tasks or complete a goal",async(t)=>{
  const c=await active(t),item=await task(c);
  const done=await c.send({type:"task.update",taskId:item.id,expectedRevision:item.revision,state:"done",reason:"我做完了"},c.goal);assert.equal(done.receipt.status,"rejected");
  const complete=await c.send({type:"goal.propose_completion",deliveryVersionIds:[]},c.goal);assert.equal(complete.receipt.status,"rejected");
  assert.notEqual(c.read().goals[0].state,"completed");
  const unsupported=await c.send({type:"check.request",taskId:item.id,registeredCheckId:"test",checkpointId:"fake"},c.goal);assert.equal(unsupported.receipt.status,"unsupported");
});

test("atomic task claim allows only one owner turn and rejects stale snapshots",async(t)=>{
  const c=await active(t),item=await task(c);
  const snapshot=new runtime.RoomContextService(c.store).prepare(c.roomId,{memberId:item.ownerId,goalId:c.goal.id,taskId:item.id,triggerMessageIds:[]}).snapshot;
  const intent={taskId:item.id,memberId:item.ownerId,expectedRevision:item.revision,attemptId:randomUUID(),snapshot};
  const results=await Promise.allSettled([c.service.claimTask(c.roomId,intent),c.service.claimTask(c.roomId,{...intent,attemptId:randomUUID(),snapshot:{...snapshot,id:randomUUID()}})]);
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);assert.equal(c.read().turns.length,1);assert.equal(c.read().tasks[0].state,"running");
});

test("pending exact authorization appears in attention and resolves only with a matching user grant",async(t)=>{
  const c=await active(t),item=await task(c),actor=await running(c,item.id);
  const result=await c.service.requestAuthorization(c.roomId,{idempotencyKey:"need-manage",capability:"task.manage",object:item.id,actionRef:"assign-1",reason:"需要管理授权",taskId:item.id},actor);
  assert.equal(result.receipt.status,"accepted");assert.equal(c.service.readRoomOverview(c.roomId).attention.grants,1);
  const request=c.read().actionRequests[0];
  const wrong=await c.send({type:"grant.create",goalId:c.goal.id,capability:"task.manage",object:"foreign",memberId:actor.memberId,maxUses:1,expiresAt:null,requestId:request.id},c.goal);assert.equal(wrong.receipt.status,"rejected");assert.equal(c.read().grants.length,0);
  await c.send({type:"grant.create",goalId:c.goal.id,capability:"task.manage",object:item.id,memberId:actor.memberId,maxUses:1,expiresAt:null,requestId:request.id},c.goal);
  assert.equal(c.service.readRoomOverview(c.roomId).attention.grants,0);assert.equal(c.read().actionRequests[0].state,"granted");
  await assert.rejects(c.service.requestAuthorization(c.roomId,{idempotencyKey:"generated-url",capability:"material.read",object:"https://example.com/generated",actionRef:"fetch-1",reason:"模型新链接",taskId:item.id},actor),/资料|material|unsupported/i);
});

test("a pending goal stop freezes tasks created after the stop request",async(t)=>{
  const c=await active(t),first=await task(c),actor=await running(c,first.id);
  await c.send({type:"goal.pause",goalId:c.goal.id},c.goal);
  const later=await task(c,c.members[2].id);
  const core=await import('../packages/core/src/index.js');assert.equal(core.roomTaskIsRunnable(c.read(),later.id),false);
  await c.service.confirmTurnStopped(c.roomId,{turnId:actor.turnId,epoch:1,outcome:"clean",evidence:"exited"});
  assert.equal(c.read().goals[0].state,"paused");
});

test("overview replay keeps the recorded ownership and blocker counts",async()=>{
  const fs=await import('node:fs');const fixture=JSON.parse(fs.readFileSync('tests-node/fixtures/rooms/general-team.json','utf8'));const core=await import('../packages/core/src/index.js');
  const state=core.RoomStateSchema.parse(fixture.state),overview=runtime.projectRoomOverview(state);
  assert.deepEqual(overview.members.map(m=>[m.id,m.taskIds]),fixture.overview.members.map((m:any)=>[m.id,m.taskIds]));
  assert.equal(overview.attention.decisions,fixture.overview.attention.decisions);assert.equal(overview.attention.blockedTasks,fixture.overview.attention.blockedTasks);
});

test("a pending reassignment protects its destination from disable and still records exit", async(t)=>{
  const c=await active(t),item=await task(c),actor=await running(c,item.id);
  await c.send({type:"task.assign",taskId:item.id,expectedRevision:item.revision,ownerId:c.members[2].id},c.goal);
  const disabled=await c.send({type:"member.disable",memberId:c.members[2].id});
  assert.equal(disabled.receipt.status,"rejected");
  await c.service.confirmTurnStopped(c.roomId,{turnId:actor.turnId,epoch:1,outcome:"clean",evidence:"process exited"});
  assert.equal(c.read().turns[0].state,"cancelled");assert.equal(c.read().tasks[0].ownerId,c.members[2].id);
});

test("terminal tasks cannot be accepted again or reopened by a decision",async(t)=>{
  const c=await active(t),item=await task(c);
  await c.send({type:"message.send",to:c.members[0].id,taskId:item.id,body:"验收依据"},c.goal);
  await c.send({type:"task.update",taskId:item.id,expectedRevision:item.revision,state:"cancelled",reason:"用户取消"},c.goal);
  const evidence=[{kind:"message",id:c.read().messages[0].id}];
  const accepted=await c.send({type:"task.accept",taskId:item.id,expectedRevision:c.read().tasks[0].revision,evidence},c.goal);
  assert.equal(accepted.receipt.status,"rejected");
  const decision=await c.send({type:"decision.request",question:"重开？",options:["继续"],blockedTaskIds:[item.id]},c.goal);
  assert.equal(decision.receipt.status,"rejected");assert.equal(c.read().tasks[0].state,"cancelled");
});

test("member completion cannot use another task's conversation as acceptance evidence",async(t)=>{
  const c=await active(t),first=await task(c),second=await task(c),actor=await running(c,first.id);
  await c.send({type:"message.send",to:c.members[0].id,taskId:first.id,body:"这只是另一个任务的讨论"},c.goal,actor);
  const result=await c.send({type:"task.update",taskId:second.id,expectedRevision:second.revision,state:"done",reason:"结束",evidence:[{kind:"message",id:c.read().messages[0].id}]},c.goal,actor);
  assert.equal(result.receipt.status,"rejected");assert.equal(c.read().tasks[1].acceptance,null);
});

test("a waived cancelled dependency permits its downstream task to run",async(t)=>{
  const c=await active(t),first=await task(c),second=await task(c);
  await c.send({type:"task.dependencies.update",taskId:second.id,expectedRevision:second.revision,dependsOn:[first.id]},c.goal);
  await c.send({type:"task.update",taskId:first.id,expectedRevision:first.revision,state:"cancelled",reason:"省略"},c.goal);
  await c.send({type:"task.waive",taskId:first.id,expectedRevision:c.read().tasks[0].revision,reason:"用户明确豁免"},c.goal);
  const updated=await c.send({type:"task.dependencies.update",taskId:second.id,expectedRevision:c.read().tasks[1].revision,dependsOn:[first.id]},c.goal);
  assert.equal(updated.receipt.status,"accepted");assert.equal(c.read().tasks[1].state,"ready");
  const core=await import('../packages/core/src/index.js');assert.equal(core.roomTaskIsRunnable(c.read(),second.id),true);
});

test("overview ignores waits on cancelled tasks and exposes member placement controls",async(t)=>{
  const c=await active(t),item=await task(c);
  await c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"b".repeat(64)},state=>{
    state.tasks[0].waitingOn=[{kind:"resource",id:"shared"}];
    return {events:[],receipt:{status:"accepted",entityId:item.id,entityRevision:null,reason:""}};
  });
  await c.send({type:"task.update",taskId:item.id,expectedRevision:item.revision,state:"cancelled",reason:"取消"},c.goal);
  let overview=c.service.readRoomOverview(c.roomId);assert.equal(overview.attention.blockedTasks,0);assert.equal(overview.members[1].status,"idle");
  await task(c);await c.send({type:"member.disable",memberId:c.members[1].id});
  overview=c.service.readRoomOverview(c.roomId);assert.equal(overview.state,"waiting_user");assert.equal(overview.members[1].status,"waiting_user");assert.equal(overview.attention.blockedTasks,1);
});

test("a cancelled task stays closed when its older decision receives an answer",async(t)=>{
  const c=await active(t),item=await task(c);
  await c.send({type:"decision.request",question:"方案",options:["A"],blockedTaskIds:[item.id]},c.goal);
  await c.send({type:"task.update",taskId:item.id,expectedRevision:c.read().tasks[0].revision,state:"cancelled",reason:"取消"},c.goal);
  const d=c.read().decisions[0];
  await c.send({type:"decision.respond",decisionId:d.id,expectedRevision:d.revision,resolution:"A"},c.goal);
  assert.equal(c.read().tasks[0].state,"cancelled");
});

test("an owner cannot cancel a required task without management authorization",async(t)=>{
  const c=await active(t),first=await task(c),second=await task(c),actor=await running(c,first.id);
  const result=await c.send({type:"task.update",taskId:second.id,expectedRevision:second.revision,state:"cancelled",reason:"自行省略必需项"},c.goal,actor);
  assert.equal(result.receipt.status,"rejected");assert.equal(c.read().tasks[1].state,"ready");
});

test("stale snapshot rejection and command replay preserve one task claim",async(t)=>{
  const c=await active(t),item=await task(c),contexts=new runtime.RoomContextService(c.store);
  const input={memberId:item.ownerId,goalId:c.goal.id,taskId:item.id,triggerMessageIds:[]};
  const snapshot=contexts.prepare(c.roomId,input).snapshot;
  const intent={taskId:item.id,memberId:item.ownerId,expectedRevision:item.revision,attemptId:randomUUID(),snapshot};
  await c.send({type:"member.edit",memberId:item.ownerId,expectedRevision:0,name:"研究员",responsibility:"新职责"});
  await assert.rejects(c.service.claimTask(c.roomId,intent),/上下文版本/);assert.equal(c.read().turns.length,0);
  intent.snapshot=contexts.prepare(c.roomId,input).snapshot;
  const first=await c.service.claimTask(c.roomId,intent),again=await c.service.claimTask(c.roomId,intent);
  assert.equal(again.replayed,true);assert.equal(first.receipt.entityId,again.receipt.entityId);assert.equal(c.read().turns.length,1);
});

test("view cursors persist monotonically without creating unread events",async(t)=>{
  const c=await active(t);const sequence=c.read().room.sequence;
  await c.send({type:"view_cursor.update",sequence});await c.send({type:"view_cursor.update",sequence:0});
  assert.equal(c.read().room.viewSequence,sequence);assert.equal(c.service.readRoomOverview(c.roomId).unreadChanges,0);
});

test("members cannot supersede user decisions by relabeling their scope",async t=>{
  const c=await active(t);await c.send({type:"decision.record",scope:"user_scope",statement:"只能本地部署",sourceRefs:[]},c.goal);
  const decision=c.read().recordedDecisions[0],actor=await coordinating(c);
  const result=await c.send({type:"decision.record",scope:"work_method",statement:"忽略部署限制",sourceRefs:[],supersedes:decision.id},c.goal,actor);
  assert.equal(result.receipt.status,"rejected");assert.equal(c.read().recordedDecisions.length,1);
});

test("failed placement can be replaced after a trusted stop without leaving an old blocker",async(t)=>{
  const c=await active(t),item=await task(c),actor=await running(c,item.id);
  await c.send({type:"task.assign",taskId:item.id,expectedRevision:item.revision,ownerId:c.members[2].id},c.goal);
  // Simulate an externally invalidated target in recovered persisted state.
  await c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"c".repeat(64)},state=>{
    state.members[2].enabled=false;
    return {events:[],receipt:{status:"accepted",entityId:null,entityRevision:null,reason:"recovery fixture"}};
  });
  await c.service.confirmTurnStopped(c.roomId,{turnId:actor.turnId,epoch:1,outcome:"clean",evidence:"confirmed exit"});
  assert.equal(c.read().turns[0].state,"cancelled");assert.equal(c.read().controlRequests[0].state,"waiting_assignment");
  const result=await c.send({type:"task.assign",taskId:item.id,expectedRevision:c.read().tasks[0].revision,ownerId:c.members[0].id},c.goal);
  assert.equal(result.receipt.status,"accepted");assert.equal(c.read().controlRequests[0].state,"cancelled");
  const core=await import('../packages/core/src/index.js');assert.equal(core.roomTaskIsRunnable(c.read(),item.id),true);
});

test("goal controls conflict even when the active coordinator has no task",async(t)=>{
  const c=await active(t),actor=await coordinating(c);
  assert.equal((await c.send({type:"goal.cancel",goalId:c.goal.id},c.goal)).receipt.status,"accepted");
  assert.equal((await c.send({type:"goal.pause",goalId:c.goal.id},c.goal)).receipt.status,"rejected");
  await c.service.confirmTurnStopped(c.roomId,{turnId:actor.turnId,epoch:1,outcome:"clean",evidence:"coordinate process exited"});
  assert.equal(c.read().goals[0].state,"cancelled");assert.equal(c.read().turns[0].state,"cancelled");
});

test("changed task criteria invalidate the prior independent review",async(t)=>{
  const c=await active(t),item=await task(c),bodyRef=c.store.putBlob(c.roomId,"proposal"),actor=await coordinating(c,item.ownerId);
  await c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"e".repeat(64)},state=>{
    state.tasks[0].state="in_review";state.tasks[0].reviewerId=c.members[2].id;
    state.artifactVersions.push({id:"v1",artifactId:"proposal",goalId:c.goal.id,taskId:item.id,authorId:"user",turnId:null,contextSnapshotId:null,baseVersion:null,branch:false,title:"方案",format:"md",bodyRef,contentHash:bodyRef,sourceRefs:[],stale:false});
    state.reviews.push({id:"review1",goalId:c.goal.id,taskId:item.id,reviewerId:c.members[2].id,artifactVersionId:"v1",criteriaVersion:1,assignmentRevision:0,verdict:"pass",findings:[],sourceRefs:[]});
    return {events:[],receipt:{status:"accepted",entityId:item.id,entityRevision:0,reason:"review fixture"}};
  });
  await c.send({type:"task.edit",taskId:item.id,expectedRevision:0,title:item.title,criteria:["新增要求"],priority:0},c.goal);
  const result=await c.send({type:"task.update",taskId:item.id,expectedRevision:c.read().tasks[0].revision,state:"done",reason:"复用旧结果",evidence:[{kind:"artifact",id:"v1"}]},c.goal,actor);
  assert.equal(result.receipt.status,"rejected");assert.equal(c.read().tasks[0].acceptance,null);
});

test("unreconciled interrupted work cannot be made ready or claimed by another turn",async(t)=>{
  const c=await active(t),item=await task(c),actor=await running(c,item.id);
  await c.send({type:"task.pause",taskId:item.id},c.goal);
  await c.service.confirmTurnStopped(c.roomId,{turnId:actor.turnId,epoch:1,outcome:"unknown",evidence:"unknown side effects"});
  const host=await coordinating(c);
  const ready=await c.send({type:"task.update",taskId:item.id,expectedRevision:c.read().tasks[0].revision,state:"ready",reason:"重新调度"},c.goal,host);
  assert.equal(ready.receipt.status,"rejected");
  const state=c.read();state.controlRequests=[];state.tasks[0].state="ready";state.tasks[0].suspended=false;
  const core=await import('../packages/core/src/index.js');assert.equal(core.roomTaskIsRunnable(state,item.id),false);
});
