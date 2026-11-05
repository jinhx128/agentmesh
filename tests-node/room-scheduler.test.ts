import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import * as runtime from "../packages/runtime/src/index.js";

const envelope=(actions:any[]=[],extra={})=>JSON.stringify({schemaVersion:1,message:"本轮结果",actions,nextStep:null,waitingOn:[],disposition:"done",...extra});
async function setup(t:any,withGoal=true,now?:()=>number) {
  const workspace=mkdtempSync(path.join(tmpdir(),"room-scheduler-")),output=path.join(workspace,"output");mkdirSync(output);
  const cleanup:Array<()=>Promise<void>>=[];
  t.after(async()=>{for(const close of cleanup)await close();rmSync(workspace,{recursive:true,force:true});});
  const store=new runtime.RoomStore(workspace,{now} as any),service=new runtime.RoomService(store);
  const initial=await service.createRoom({title:"研究团队",outputPath:output,members:[
    {agentId:"agent",name:"主持",role:"coordinator",responsibility:"分工和汇总"},
    {agentId:"agent",name:"撰写",role:"specialist",responsibility:"研究和写作"},
    {agentId:"agent",name:"复核",role:"specialist",responsibility:"独立复核"},
  ]});
  const roomId=initial.room.id,read=()=>store.read(roomId),members=initial.members;
  const send=async(command:any,goalId:string|null=read().room.currentGoalId)=>{
    const result=await service.applyRoomCommand(roomId,{idempotencyKey:randomUUID(),goalId,goalGeneration:read().goals.find(g=>g.id===goalId)?.generation??null,command},{kind:"user"});
    assert.equal(result.receipt.status,"accepted",result.receipt.reason);return result;
  };
  const mutate=(fn:(s:any)=>void)=>store.transact(roomId,{idempotencyKey:randomUUID(),commandHash:"a".repeat(64)},s=>{fn(s);return{events:[],receipt:{status:"accepted",entityId:null,entityRevision:null,reason:"fixture"}};});
  if(withGoal)await send({type:"goal.create",title:"研究方案",request:"一次给出目标后自行讨论、撰写与复核",criteria:["有明确建议"],deliveries:[{id:"report",kind:"research",title:"报告",required:true,reviewRequired:true,state:"draft",acceptedVersionId:null}]});
  const scheduler=()=>{const Ctor=Reflect.get(runtime,"RoomScheduler");assert.equal(typeof Ctor,"function");return new Ctor(service);};
  const finish=async(actor:any,text:string)=>{
    await mutate(s=>{const turn=s.turns.find((v:any)=>v.id===actor.turnId);turn.state="running";if(turn.goalId)s.goals.find((g:any)=>g.id===turn.goalId).budget.startedCalls++;});
    const protocol=await runtime.applyRoomTurnResult(service,roomId,actor,text);
    // Synthetic process evidence: scheduling tests exercise the real protocol,
    // store and finalizer; process/provider behavior is covered separately.
    const process={spawned:true,closeConfirmed:true,processGroupGone:true,cancelled:false};
    await (new runtime.RoomInvocationRunner(service) as any).finish(roomId,actor,store.putBlob(roomId,JSON.stringify({synthetic:true})),process,protocol);
    return protocol;
  };
  return {workspace,store,service,roomId,read,members,send,mutate,scheduler,finish,cleanup};
}

test("goal activation atomically queues one coordinator work item with its committed event",async t=>{
  const c=await setup(t),s=c.read();
  assert.equal(s.outbox.length,1);assert.equal(s.outbox[0].cause,"goal.activated");
  assert.equal(s.outbox[0].memberId,c.members[0].id);
  assert.ok(c.store.readEvents(c.roomId).events.some(e=>e.id===s.outbox[0].eventId));
  await c.send({type:"view_cursor.update",sequence:s.room.sequence});
  assert.equal(c.read().outbox.length,1);
});

test("two schedulers cannot claim one coordinator or charge the same work twice",async t=>{
  const c=await setup(t),a=c.scheduler(),b=c.scheduler();
  const claims=await Promise.all([a.claimNext(c.roomId),b.claimNext(c.roomId)]);
  assert.equal(claims.filter(Boolean).length,1);
  const s=c.read();assert.equal(s.turns.length,1);assert.equal(s.turns[0].purpose,"coordinate");
  assert.equal(s.goals[0].budget.chargedCalls,1);assert.equal(s.outbox[0].state,"claimed");
  assert.equal(Reflect.get(s.outbox[0],"turnId"),s.turns[0].id);
});

test("direct chat has one answer, no hidden goal, and retains text when actions need a goal",async t=>{
  const c=await setup(t,false),scheduler=c.scheduler();
  const question=await c.send({type:"message.send",to:c.members[1].id,body:"帮我想一个标题"});
  const actor=await scheduler.claimNext(c.roomId);assert.ok(actor);
  assert.equal(c.read().turns[0].purpose,"direct_reply");assert.equal(await scheduler.claimNext(c.roomId),null);
  await c.finish(actor,envelope([{id:"task",action:{type:"task.propose",title:"不应创建",criteria:["清晰"],dependsOn:[]}}],{message:"标题建议：更好的协作"}));
  const s=c.read();assert.equal(s.goals.length,0);assert.equal(s.tasks.length,0);
  assert.ok(s.messages.some(m=>m.inReplyTo===question.receipt.entityId && m.body.includes("更好的协作")));
  assert.ok(s.messages.some(m=>m.body.includes("目标")));
  assert.equal(await scheduler.claimNext(c.roomId),null);
});

test("directed help without an explicit task inherits its turn scope and resumes only that task",async t=>{
  const c=await setup(t),scheduler=c.scheduler(),host=c.members[0].id,writer=c.members[1].id,reviewer=c.members[2].id;
  const first=await scheduler.claimNext(c.roomId);assert.ok(first);assert.equal(first.memberId,host);
  await c.finish(first,envelope([{id:"draft",action:{type:"task.propose",title:"研究报告",ownerId:writer,criteria:["清晰"],dependsOn:[]}}]));
  const taskId=c.read().tasks[0].id,author=await scheduler.claimNext(c.roomId);assert.ok(author);assert.equal(author.memberId,writer);
  await c.finish(author,envelope([{id:"ask",action:{type:"message.send",to:reviewer,body:"有哪些遗漏？"}}],{disposition:"wait",nextStep:"等复核建议",waitingOn:[{kind:"member",id:reviewer}]}));
  assert.equal(c.read().messages.find(m=>m.body==="有哪些遗漏？")!.taskId,taskId);
  assert.equal(c.read().tasks[0].state,"waiting_reply");
  assert.ok(!c.read().turns.some(t=>["starting","running","stopping"].includes(t.state)));
  const consult=await scheduler.claimNext(c.roomId);assert.ok(consult);assert.equal(consult.memberId,reviewer);
  assert.equal(c.read().turns.at(-1)!.purpose,"consult");assert.equal(c.read().tasks[0].ownerId,writer);
  await c.finish(consult,envelope([],{message:"请补充风险和替代方案"}));
  const resumed=await scheduler.claimNext(c.roomId);assert.ok(resumed);assert.equal(resumed.memberId,writer);
  const s=c.read(),turn=s.turns.find(t=>t.id===resumed.turnId)!;
  const snapshot=s.contextSnapshots.find(v=>v.id===turn.contextSnapshotId)!;
  assert.ok(c.store.readBlob(c.roomId,snapshot.bodyRef).toString().includes("请补充风险和替代方案"));
  assert.equal(s.tasks[0].state,"running");assert.deepEqual(s.tasks[0].waitingOn,[]);
  await c.finish(resumed,envelope([],{message:"建议已收到，这次没有继续提问"}));
  assert.equal(await scheduler.claimNext(c.roomId),null,"answering a reply must not start another reply loop");
});

test("one goal drives assignment, independent review, revision and a final user acceptance",async t=>{
  const c=await setup(t),scheduler=c.scheduler(),writer=c.members[1].id,reviewer=c.members[2].id;
  const next=async(member:string,purpose:string)=>{const actor=await scheduler.claimNext(c.roomId);assert.ok(actor);assert.equal(actor.memberId,member);assert.equal(c.read().turns.at(-1)!.purpose,purpose);return actor;};
  await c.finish(await next(c.members[0].id,"coordinate"),envelope([{id:"draft",action:{type:"task.propose",title:"报告",criteria:["覆盖风险"],dependsOn:[]}}]));
  const taskId=c.read().tasks[0].id;
  await c.finish(await next(c.members[0].id,"coordinate"),envelope([{id:"assign",action:{type:"task.assign",taskId,expectedRevision:c.read().tasks[0].revision,ownerId:writer,reviewerId:reviewer}}]));
  await c.finish(await next(writer,"execute"),envelope([{id:"v1",action:{type:"artifact.submit",taskId,title:"报告",format:"md",body:"建议正文",sourceRefs:[]}}]));
  const v1=c.read().artifactVersions[0];
  await c.finish(await next(reviewer,"review"),envelope([{id:"review",action:{type:"review.submit",taskId,target:{kind:"artifact",artifactVersionId:v1.id},criteriaVersion:1,verdict:"revise",findings:["补充风险"],sourceRefs:[]}}]));
  const revision=await next(writer,"execute"),turn=c.read().turns.at(-1)!;
  const body=c.store.readBlob(c.roomId,c.read().contextSnapshots.find(s=>s.id===turn.contextSnapshotId)!.bodyRef).toString();
  assert.ok(body.includes("补充风险"));
  await c.finish(revision,envelope([{id:"v2",action:{type:"artifact.submit",taskId,artifactId:v1.artifactId,baseVersion:v1.id,title:"报告",format:"md",body:"建议及风险正文",sourceRefs:[]}}]));
  const v2=c.read().artifactVersions.at(-1)!;
  await c.finish(await next(reviewer,"review"),envelope([{id:"review",action:{type:"review.submit",taskId,target:{kind:"artifact",artifactVersionId:v2.id},criteriaVersion:1,verdict:"pass",findings:[],sourceRefs:[]}}]));
  assert.equal(c.read().tasks[0].state,"done");
  await c.finish(await next(c.members[0].id,"coordinate"),envelope([{id:"complete",action:{type:"goal.propose_completion",deliveryVersionIds:[v2.id]}}],{message:"团队已完成研究与复核，请采纳报告"}));
  assert.equal(c.read().goals[0].state,"ready_for_user");assert.equal(await scheduler.claimNext(c.roomId),null);
  const goal=c.read().goals[0];await c.send({type:"artifact.accept",goalId:goal.id,deliveryId:"report",versionId:v2.id,expectedRevision:goal.revision});
  assert.equal(c.read().goals[0].state,"completed");
});

test("unknown wait references reject the envelope before any actions and release the turn",async t=>{
  const c=await setup(t),actor=await c.scheduler().claimNext(c.roomId);assert.ok(actor);
  const result=await c.finish(actor,envelope([{id:"task",action:{type:"task.propose",title:"must not execute",criteria:["clear"],dependsOn:[]}}],{disposition:"wait",waitingOn:[{kind:"decision",id:"missing"}]}));
  assert.equal(result.category,"rejected");assert.equal(result.repairEligible,false);
  assert.equal(c.read().tasks.length,0);assert.equal(c.read().turns[0].state,"failed");
  assert.ok(c.read().receipts.some(r=>r.reason.includes("等待对象")));
});

async function userDraft(c:Awaited<ReturnType<typeof setup>>,title:string) {
  const result=await c.send({type:"task.propose",title,ownerId:c.members[1].id,criteria:["清晰"],dependsOn:[]});
  const taskId=result.receipt.entityId!;
  const artifact=await c.send({type:"artifact.submit",taskId,title,format:"md",body:title,sourceRefs:[]});
  await c.send({type:"task.accept",taskId,expectedRevision:c.read().tasks.find(t=>t.id===taskId)!.revision,evidence:[{kind:"artifact",id:artifact.receipt.entityId}]});
  return artifact.receipt.entityId!;
}

test("an old completion proposal cannot roll back acceptance of another valid version",async t=>{
  const c=await setup(t);
  await c.mutate(s=>{s.goals[0].deliveries[0].reviewRequired=false;});
  const a=await userDraft(c,"第一份报告"),b=await userDraft(c,"另一份报告");
  const host=await c.scheduler().claimNext(c.roomId);assert.ok(host);
  await c.finish(host,envelope([{id:"complete",action:{type:"goal.propose_completion",deliveryVersionIds:[a]}}]));
  await c.send({type:"artifact.accept",goalId:c.read().goals[0].id,deliveryId:"report",versionId:b,expectedRevision:c.read().goals[0].revision});
  assert.equal(c.read().goals[0].deliveries[0].acceptedVersionId,b);
  assert.notEqual(c.read().goals[0].state,"completed");
});

test("a completion proposal cannot claim review-required delivery is ready without a review",async t=>{
  const c=await setup(t),id=await userDraft(c,"未经独立复核的报告");
  const host=await c.scheduler().claimNext(c.roomId);assert.ok(host);
  await c.finish(host,envelope([{id:"complete",action:{type:"goal.propose_completion",deliveryVersionIds:[id]}}]));
  assert.equal(c.read().goals[0].state,"active");
  assert.equal(c.read().goals[0].deliveries[0].state,"draft");
});

test("goal wall time counts active time once and excludes paused time and clock reversal",async t=>{
  let now=Date.now();const c=await setup(t,true,()=>now),goalId=c.read().goals[0].id;
  now+=100;await c.send({type:"view_cursor.update",sequence:0});
  assert.equal(c.read().goals[0].budget.activeElapsedMs,100);
  await c.send({type:"goal.pause",goalId});now+=10000;
  await c.send({type:"goal.resume",goalId});now+=50;
  await c.send({type:"view_cursor.update",sequence:0});
  assert.equal(c.read().goals[0].budget.activeElapsedMs,150);
  now-=25;await c.send({type:"view_cursor.update",sequence:0});
  now+=50;await c.send({type:"view_cursor.update",sequence:0});
  assert.equal(c.read().goals[0].budget.activeElapsedMs,175);
});

test("reserved closing calls summarize once, cannot perform actions, and budget extension preserves usage",async t=>{
  const c=await setup(t),scheduler=c.scheduler();
  await c.mutate(s=>{s.goals[0].budget.maxCalls=3;s.goals[0].budget.reservedClosingCalls=1;});
  const host=await scheduler.claimNext(c.roomId);await c.finish(host,envelope([{id:"task",action:{type:"task.propose",title:"研究",ownerId:c.members[1].id,criteria:["清晰"],dependsOn:[]}}]));
  const writer=await scheduler.claimNext(c.roomId);await c.finish(writer,envelope([],{disposition:"continue",nextStep:"继续研究"}));
  const close=await scheduler.claimNext(c.roomId);assert.ok(close);assert.equal(close.memberId,c.members[0].id);
  assert.equal(c.read().turns.at(-1)!.purpose,"summarize");
  await c.finish(close,envelope([{id:"extra",action:{type:"task.propose",title:"不能执行",criteria:["清晰"],dependsOn:[]}}],{message:"额度耗尽，已有研究如下"}));
  assert.equal(c.read().tasks.length,1);assert.equal(c.read().goals[0].state,"waiting_user");
  assert.equal(c.read().goals[0].budget.chargedCalls,3);assert.equal(await scheduler.claimNext(c.roomId),null);
  const goal=c.read().goals[0];
  await c.send({type:"budget.update",goalId:goal.id,expectedRevision:goal.revision,maxCalls:6,activeDurationMs:goal.budget.activeDurationMs,maxConcurrency:4});
  assert.equal(c.read().goals[0].budget.chargedCalls,3);
  await c.send({type:"goal.resume",goalId:goal.id});assert.ok(await scheduler.claimNext(c.roomId));
  const event=c.store.readEvents(c.roomId,0,1000).events.find(e=>e.type==="budget.changed"&&e.message.includes("authorizedBy"));assert.ok(event);
});

test("expired wall budget stops active turns and waits for the user instead of scheduling more",async t=>{
  let now=Date.now();const c=await setup(t,true,()=>now),scheduler=c.scheduler();
  await c.mutate(s=>{s.goals[0].budget.activeDurationMs=100;});
  const actor=await scheduler.claimNext(c.roomId);assert.ok(actor);now+=101;
  assert.equal(await scheduler.claimNext(c.roomId),null);
  assert.equal(c.read().turns[0].state,"stopping");
  await c.service.confirmTurnStopped(c.roomId,{turnId:actor.turnId,epoch:actor.epoch,outcome:"clean",evidence:"活动时长到限，已确认停止"});
  assert.equal(c.read().goals[0].state,"waiting_user");
});

test("a coordinator resumes when its exact goal-level decision has been answered",async t=>{
  const c=await setup(t),scheduler=c.scheduler();
  const request=await c.send({type:"decision.request",question:"选哪种方向",options:["研究"],blockedTaskIds:[]});
  const actor=await scheduler.claimNext(c.roomId);assert.ok(actor);
  await c.finish(actor,envelope([],{disposition:"wait",nextStep:"等选定方向后分工",waitingOn:[{kind:"decision",id:request.receipt.entityId}]}));
  assert.equal(await scheduler.claimNext(c.roomId),null);
  await c.send({type:"decision.respond",decisionId:request.receipt.entityId,expectedRevision:0,resolution:"研究"});
  const resumed=await scheduler.claimNext(c.roomId);assert.ok(resumed);assert.equal(resumed.memberId,c.members[0].id);
});

test("new user input resumes a waiting task without bypassing suspension",async t=>{
  const c=await setup(t),scheduler=c.scheduler(),writer=c.members[1].id;
  await c.finish(await scheduler.claimNext(c.roomId),envelope([{id:"task",action:{type:"task.propose",title:"写作",ownerId:writer,criteria:["清晰"],dependsOn:[]}}]));
  const actor=await scheduler.claimNext(c.roomId);await c.finish(actor,envelope());
  const task=c.read().tasks[0];assert.equal(task.state,"waiting_user");
  await c.send({type:"task.pause",taskId:task.id});
  await c.send({type:"message.send",taskId:task.id,to:writer,body:"按三段结构继续"});
  assert.equal(await scheduler.claimNext(c.roomId),null);
  await c.send({type:"task.resume",taskId:task.id});
  const next=await scheduler.claimNext(c.roomId);assert.ok(next);assert.equal(next.memberId,writer);
  assert.equal(c.read().turns.at(-1)!.purpose,"execute");
});

test("resumed task context contains the user's exact resolved decision",async t=>{
  const c=await setup(t),scheduler=c.scheduler(),writer=c.members[1].id;
  await c.finish(await scheduler.claimNext(c.roomId),envelope([{id:"task",action:{type:"task.propose",title:"研究",ownerId:writer,criteria:["清晰"],dependsOn:[]}}]));
  const actor=await scheduler.claimNext(c.roomId),taskId=c.read().tasks[0].id;
  await c.finish(actor,envelope([{id:"decision",action:{type:"decision.request",question:"采用哪个方案",options:["EXACT_CHOICE_17"],blockedTaskIds:[taskId]}}]));
  const decision=c.read().decisions[0];
  await c.send({type:"decision.respond",decisionId:decision.id,expectedRevision:decision.revision,resolution:"EXACT_CHOICE_17"});
  const next=await scheduler.claimNext(c.roomId);assert.ok(next);
  const turn=c.read().turns.find(t=>t.id===next.turnId)!;
  const body=c.store.readBlob(c.roomId,c.read().contextSnapshots.find(s=>s.id===turn.contextSnapshotId)!.bodyRef).toString();
  assert.ok(body.includes('"resolution":"EXACT_CHOICE_17"'));
});

test("review continuation preserves its exact artifact and obsolete review work is cancelled",async t=>{
  const c=await setup(t),scheduler=c.scheduler();
  await c.finish(await scheduler.claimNext(c.roomId),envelope());
  const task=await c.send({type:"task.propose",title:"报告",ownerId:c.members[1].id,criteria:["清晰"],dependsOn:[]});
  const taskId=task.receipt.entityId!;
  await c.send({type:"task.assign",taskId,ownerId:c.members[1].id,reviewerId:c.members[2].id,expectedRevision:c.read().tasks[0].revision});
  await c.finish(await scheduler.claimNext(c.roomId),envelope([{id:"draft",action:{type:"artifact.submit",taskId,title:"报告",format:"md",body:"正文",sourceRefs:[]}}]));
  const version=c.read().artifactVersions[0];
  await c.finish(await scheduler.claimNext(c.roomId),envelope([],{disposition:"continue",nextStep:"继续核查第二项"}));
  const review=await scheduler.claimNext(c.roomId);assert.ok(review);assert.equal(review.memberId,c.members[2].id);
  const result=await c.finish(review,envelope([{id:"review",action:{type:"review.submit",taskId,target:{kind:"artifact",artifactVersionId:version.id},criteriaVersion:1,verdict:"pass",findings:[],sourceRefs:[]}}]));
  assert.equal(result.category,null);assert.equal(c.read().tasks[0].state,"done");
});

test("a successful one-shot repair settles the original message delivery",async t=>{
  const c=await setup(t),scheduler=c.scheduler();
  await c.finish(await scheduler.claimNext(c.roomId),envelope());
  const sent=await c.send({type:"message.send",to:c.members[1].id,body:"简短解释"});
  const actor=await scheduler.claimNext(c.roomId);assert.ok(actor);
  await c.finish(actor,"malformed");
  const repair=await runtime.reserveRoomRepair(c.service,c.roomId,actor.turnId);assert.ok(repair);
  await c.finish(repair,envelope());
  assert.equal(c.read().messages.find(m=>m.id===sent.receipt.entityId)!.deliveryState,"responded");
  assert.equal(c.read().outbox.find(o=>o.objectId===sent.receipt.entityId)!.state,"responded");
  assert.equal(c.read().turns.find(t=>t.id===actor.turnId)!.state,"failed");
});

test("newer work supersedes an old continuation and compatible coordinator work is merged",async t=>{
  const c=await setup(t),scheduler=c.scheduler();
  await c.finish(await scheduler.claimNext(c.roomId),envelope([],{disposition:"continue",nextStep:"旧的下一步"}));
  await c.send({type:"message.send",to:c.members[0].id,body:"先回答新的问题"});
  await c.finish(await scheduler.claimNext(c.roomId),envelope());
  assert.equal(await scheduler.claimNext(c.roomId),null);
  const a=await c.send({type:"task.propose",title:"A",criteria:["清晰"],dependsOn:[]});
  await c.send({type:"task.edit",taskId:a.receipt.entityId,expectedRevision:0,title:"A2",criteria:["清晰"],priority:0});
  await c.send({type:"task.propose",title:"B",criteria:["清晰"],dependsOn:[]});
  const actor=await scheduler.claimNext(c.roomId);assert.ok(actor);
  assert.equal(c.read().outbox.filter(o=>o.turnId===actor.turnId).length,2);
  await c.finish(actor,envelope());assert.equal(await scheduler.claimNext(c.roomId),null);
});

for (const operation of ["task.pause", "task.assign"] as const) test(`disabling rooms stops all work with a pending ${operation} and preserves reconciliation`,async t=>{
  const c=await setup(t),scheduler=c.scheduler();
  await c.finish(await scheduler.claimNext(c.roomId),envelope());
  for(const member of c.members.slice(1))await c.send({type:"task.propose",title:member.name,ownerId:member.id,criteria:["清晰"],dependsOn:[]});
  let enabled=true;
  const actors:any[]=[],stops=new Set<string>(),resolves:Array<()=>void>=[];
  const supervisor=new runtime.RoomSupervisor(c.service,{pollIntervalMs:0,enabled:()=>enabled,runner:{startTurn:async(_roomId,actor)=>{
    actors.push(actor);
    await c.mutate(s=>{s.turns.find((t:any)=>t.id===actor.turnId).state="running";});
    return {result:new Promise<void>(resolve=>resolves.push(resolve)),stop:()=>{stops.add(actor.turnId);}};
  }}});
  c.cleanup.push(async()=>{resolves.forEach(resolve=>resolve());await supervisor.close();});
  await supervisor.start(c.roomId);await supervisor.tick();
  const [a,b]=c.read().tasks;
  const actorA=actors.find(actor=>c.read().turns.find(t=>t.id===actor.turnId)?.taskId===a.id);
  const actorB=actors.find(actor=>c.read().turns.find(t=>t.id===actor.turnId)?.taskId===b.id);
  assert.ok(actorA);assert.ok(actorB);
  await c.send(operation==="task.pause"?{type:operation,taskId:a.id}:{type:operation,taskId:a.id,expectedRevision:a.revision,ownerId:c.members[0].id});
  const control=c.read().controlRequests[0];assert.equal(control.state,"waiting_stop");
  const queuedId=randomUUID();
  await c.mutate(s=>{s.turns.push({...s.turns[0],id:queuedId,attemptId:randomUUID(),state:"queued",reconciliation:null});});
  enabled=false;await supervisor.tick();
  assert.ok(stops.has(actorB.turnId),"global disable must also stop the unrelated running task");
  assert.ok(stops.has(actorA.turnId));
  assert.equal(c.read().turns.find(t=>t.id===queuedId)!.state,"cancelled");
  assert.equal(c.read().controlRequests.find(r=>r.operation.type==="goal.pause")?.state,"waiting_stop");
  assert.equal(c.read().controlRequests[0].id,control.id);assert.equal(c.read().controlRequests[0].state,"waiting_stop");
  const late=await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:b.goalId,goalGeneration:1,command:{type:"message.send",to:c.members[0].id,body:"late output"}},{kind:"member",...actorB});
  assert.equal(late.receipt.status,"rejected");
  const revision=c.read().room.revision;await supervisor.tick();assert.equal(c.read().room.revision,revision,"repeated disabled ticks must not create new controls");
  for(const actor of actors)await c.service.confirmTurnStopped(c.roomId,{turnId:actor.turnId,epoch:actor.epoch,outcome:actor===actorA?"unknown":"clean",evidence:"合成进程退出证据"});
  assert.equal(c.read().controlRequests[0].state,"waiting_reconcile");
  await c.send({type:"turn.reconcile",turnId:actorA.turnId,resolution:"abandon",evidence:"已核对旧回合，放弃未确定结果"});
  assert.equal(c.read().controlRequests[0].state,"applied");
  assert.equal(c.read().goals[0].state,"paused");
  if(operation==="task.pause")assert.equal(c.read().tasks[0].suspended,true);
  else assert.equal(c.read().tasks[0].ownerId,c.members[0].id);
  enabled=true;assert.equal(await supervisor.tick(),0,"re-enabling config does not silently resume a paused goal");
});

test("one supervisor owns a room and drives follow-up work without duplicate starts",async t=>{
  const c=await setup(t),Ctor=Reflect.get(runtime,"RoomSupervisor");assert.equal(typeof Ctor,"function");
  const started:string[]=[];
  const runner={startTurn:async(roomId:string,actor:any)=>{
    started.push(actor.turnId);
    return {stop:()=>{},result:c.finish(actor,actor.memberId===c.members[0].id?envelope([{id:"task",action:{type:"task.propose",title:"撰写",ownerId:c.members[1].id,criteria:["清晰"],dependsOn:[]}}]):envelope())};
  }};
  const first=new Ctor(c.service,{runner,pollIntervalMs:0}),second=new Ctor(c.service,{runner,pollIntervalMs:0});
  c.cleanup.push(async()=>{await first.close();await second.close();});
  assert.equal(await first.start(c.roomId),true);assert.equal(await second.start(c.roomId),false);
  await Promise.all([first.tick(),first.tick(),second.tick()]);
  for(let i=0;i<10&&c.read().tasks[0]?.state!=="waiting_user";i++){await new Promise(resolve=>setTimeout(resolve,20));await first.tick();}
  assert.equal(c.read().tasks[0].state,"waiting_user");assert.equal(new Set(started).size,2);assert.equal(started.length,2);
  await first.close();assert.equal(await second.start(c.roomId),true);
});

for(const code of ["io_busy","io_timeout","io_closed","io_failed"]) test(`temporary config observation ${code} does not pause work or stop an active turn`,async t=>{
  const c=await setup(t);let failure=false,reads=0,stops=0;const resolves:Array<()=>void>=[];
  const supervisor=new runtime.RoomSupervisor(c.service,{pollIntervalMs:0,enabled:async()=>{reads++;if(failure)throw Object.assign(new Error("temporary observer failure"),{code});return true;},runner:{startTurn:async(_roomId,actor)=>{
    await c.mutate(s=>{s.turns.find((turn:any)=>turn.id===actor.turnId).state="running";});
    return{result:new Promise<void>(resolve=>resolves.push(resolve)),stop:()=>{stops++;}};
  }}});
  c.cleanup.push(async()=>{resolves.forEach(resolve=>resolve());await supervisor.close();});
  await supervisor.start(c.roomId);await supervisor.tick();
  const state=c.read();assert.equal(state.turns[0].state,"running");
  const readsBeforeFailure=reads;failure=true;await supervisor.tick();
  assert.equal(c.read().goals[0].state,"active");assert.equal(c.read().turns[0].state,"running");
  assert.equal(c.read().controlRequests.length,0);assert.equal(stops,0);
  assert.equal(reads-readsBeforeFailure,1,"a transient observation must end the pump without repeated worker creation");
});

test("closing a supervisor during a config read does not persist a config-disable control",async t=>{
  const c=await setup(t);let reject!: (error:Error)=>void;
  const supervisor=new runtime.RoomSupervisor(c.service,{pollIntervalMs:0,enabled:()=>new Promise<boolean>((_resolve,fail)=>{reject=fail;})});
  c.cleanup.push(()=>supervisor.close());await supervisor.start(c.roomId);
  const tick=supervisor.tick();
  const close=supervisor.close();
  reject(Object.assign(new Error("discovery closed"),{code:"io_closed"}));
  await Promise.all([tick,close]);
  assert.equal(c.read().goals[0].state,"active");assert.equal(c.read().controlRequests.length,0);
});

test("disabling execution during the first dispatch prevents the second member from starting in that pump",async t=>{
  const c=await setup(t,false);for(const member of c.members.slice(0,2))await c.send({type:'message.send',to:member.id,body:'one reply'});
  let enabled=true;const starts:string[]=[],resolves:Array<()=>void>=[];
  const supervisor=new runtime.RoomSupervisor(c.service,{pollIntervalMs:0,enabled:async()=>enabled,runner:{startTurn:async(_roomId,actor)=>{
    starts.push(actor.turnId);enabled=false;await Promise.resolve();
    return{result:new Promise<void>(resolve=>resolves.push(resolve)),stop:()=>{}};
  }}});
  c.cleanup.push(async()=>{resolves.forEach(resolve=>resolve());await supervisor.close();});
  await supervisor.start(c.roomId);await supervisor.tick();assert.equal(starts.length,1);
  assert.equal(c.read().turns.length,1);assert.equal(c.read().messages[1].deliveryState,'queued');
});
