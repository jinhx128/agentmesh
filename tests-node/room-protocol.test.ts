import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, readdirSync, writeFileSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import * as runtime from "../packages/runtime/src/index.js";
import { InvocationResourcePermits } from "../packages/runtime/src/invocations/resource-permits.js";

const originalConfig = process.env.AGENTMESH_CONFIG;
test.afterEach(() => {
  if (originalConfig === undefined) delete process.env.AGENTMESH_CONFIG;
  else process.env.AGENTMESH_CONFIG = originalConfig;
});
const envelope = (actions: any[] = [], extra = {}) => JSON.stringify({ schemaVersion: 1, message: "本轮答复", actions, nextStep: null, waitingOn: [], disposition: "done", ...extra });
async function setup(t: any) {
  const workspace = mkdtempSync(path.join(tmpdir(), "room-protocol-")), output = path.join(workspace, "output"); mkdirSync(output);
  t.after(() => rmSync(workspace, {recursive: true, force: true}));
  const store = new runtime.RoomStore(workspace), service = new runtime.RoomService(store), context = new runtime.RoomContextService(store);
  const initial = await service.createRoom({ title: "协作", outputPath: output, members: [{agentId:"agent",name:"主持",responsibility:"整理",role:"coordinator"}, {agentId:"agent",name:"成员",responsibility:"复核",role:"specialist"}] });
  const roomId=initial.room.id, memberId=initial.members[0].id, read=()=>store.read(roomId);
  const send=(command:any)=>service.applyRoomCommand(roomId,{idempotencyKey:randomUUID(),goalId:read().room.currentGoalId,goalGeneration:read().goals.find(g=>g.id===read().room.currentGoalId)?.generation ?? null,command},{kind:"user"});
  await send({type:"goal.create",title:"方案",request:"写方案",criteria:["清晰"],deliveries:[{id:"report",kind:"document",title:"报告",required:true,reviewRequired:false,state:"draft",acceptedVersionId:null}]});
  await send({type:"task.propose",title:"报告",ownerId:memberId,criteria:["清晰"],dependsOn:[]});
  const taskId=read().tasks[0].id, goalId=read().goals[0].id, attemptId=randomUUID();
  const prepared=context.prepare(roomId,{memberId,goalId,taskId,triggerMessageIds:[]});
  const claim=await service.claimTask(roomId,{memberId,taskId,attemptId,expectedRevision:0,snapshot:prepared.snapshot});
  const actor={kind:"member" as const,memberId,turnId:claim.receipt.entityId!,attemptId,epoch:1};
  const mutate=(f:(s:any)=>void)=>store.transact(roomId,{idempotencyKey:randomUUID(),commandHash:"a".repeat(64)},s=>{f(s);return{events:[],receipt:{status:"accepted",entityId:null,entityRevision:null,reason:"fixture"}};});
  await mutate(s=>{s.turns[0].state="running";});
  const apply=(text:string, who:any=actor)=> {
    const fn=Reflect.get(runtime,"applyRoomTurnResult"); assert.equal(typeof fn,"function");
    return fn(service,roomId,who,text);
  };
  return {workspace,store,service,roomId,memberId,taskId,goalId,actor,read,send,mutate,apply,output};
}

test("whole-envelope validation precedes all actions and ordinary text never executes", async t => {
  const c=await setup(t), action={id:"1",action:{type:"artifact.submit",taskId:c.taskId,title:"doc",format:"md",body:"正文",sourceRefs:[]}};
  const result=await c.apply(envelope([action,action]));
  assert.equal(result.category,"invalid_envelope"); assert.equal(result.acceptedActions,0); assert.equal(result.repairEligible,true);
  assert.equal(c.read().artifactVersions.length,0); assert.equal(c.read().messages.length,0);
  await assert.rejects(c.apply("ordinary text with "+envelope([action])),/different|已经|changed/);
});

test("frozen input teaches the exact envelope and action schema to a fresh provider", async t=>{
  const c=await setup(t), snapshot=c.read().contextSnapshots[0], body=c.store.readBlob(c.roomId,snapshot.bodyRef).toString();
  assert.ok(body.includes("schemaVersion"));assert.ok(body.includes("artifact.submit"));assert.ok(body.includes("disposition"));assert.ok(body.includes("expectedRevision"));
  assert.ok(snapshot.inputRefs.some(r=>r.ref==="room-protocol" && r.mandatory));
});

test("claim freezes the usable task revision and charges once before any spawn", async t=>{
  const c=await setup(t), state=c.read(), snapshot=state.contextSnapshots[0];
  const blocks=c.store.readBlob(c.roomId,snapshot.bodyRef).toString().trim().split("\n").map(line=>JSON.parse(line));
  const task=blocks.find(b=>b.ref.startsWith("task:"))!.data;
  assert.equal(task.revision,state.tasks[0].revision);
  assert.equal(task.state,"running");
  assert.equal(snapshot.taskRevision,task.revision);
  assert.equal(state.goals[0].budget.chargedCalls,1);
  assert.equal(state.goals[0].budget.startedCalls,0);
  assert.ok(Reflect.get(state.turns[0],"budgetChargedAt"));
});

test("a failed envelope can reserve one charged repair with current context and receipts",async t=>{
  const c=await setup(t);
  const result=await c.apply(envelope([{id:"bad-version",action:{type:"task.assign",taskId:c.taskId,ownerId:c.memberId,expectedRevision:999}}]));
  assert.equal(result.category,"stale_revision");
  await c.mutate(s=>{s.turns[0].state="failed";s.tasks[0].state="failed";s.tasks[0].revision++;});
  const reserve=Reflect.get(runtime,"reserveRoomRepair");assert.equal(typeof reserve,"function");
  const actors=await Promise.all([reserve(c.service,c.roomId,c.actor.turnId),reserve(c.service,c.roomId,c.actor.turnId)]);
  const actor=actors.find(Boolean);assert.ok(actor);assert.equal(actors.filter(Boolean).length,1);
  const s=c.read();assert.equal(s.turns.length,2);assert.equal(s.goals[0].budget.chargedCalls,2);
  assert.equal(s.turns[1].repairOfAttemptId,c.actor.attemptId);assert.equal(s.tasks[0].state,"running");
  const snapshot=s.contextSnapshots.find(v=>v.id===s.turns[1].contextSnapshotId)!;
  const body=c.store.readBlob(c.roomId,snapshot.bodyRef).toString();
  assert.ok(body.includes("stale_revision"));assert.ok(body.includes("只能修正一次"));assert.ok(body.includes("bad-version"));
  await c.mutate(s=>{s.turns[1].state="running";});
  await c.apply("not json",actor);
  await c.mutate(s=>{s.turns[1].state="failed";s.tasks[0].state="failed";});
  assert.equal(await reserve(c.service,c.roomId,actor.turnId),null);
  assert.equal(c.read().goals[0].budget.chargedCalls,2);
});

test("repair cannot cross depleted budgets, pause, ownership or goal generation",async t=>{
  for(const kind of ["budget","pause","owner","generation","superseded","waiting","dependency"] as const) {
    const c=await setup(t);await c.apply("not json");
    if(kind==="waiting")await c.send({type:"decision.request",question:"请决定",options:["A"],blockedTaskIds:[c.taskId]});
    if(kind==="dependency")await c.send({type:"task.propose",title:"前置",ownerId:c.read().members[1].id,criteria:["可用"],dependsOn:[]});
    await c.mutate(s=>{
      s.turns[0].state="failed";s.tasks[0].state="failed";
      if(kind==="budget")s.goals[0].budget.chargedCalls=s.goals[0].budget.maxCalls-s.goals[0].budget.reservedClosingCalls;
      if(kind==="pause")s.goals[0].state="paused";
      if(kind==="owner")s.tasks[0].ownerId=s.members[1].id;
      if(kind==="generation")s.goals[0].generation++;
      if(kind==="superseded")s.turns.push({...s.turns[0],id:randomUUID(),attemptId:randomUUID(),protocolRef:null});
      if(kind==="dependency")s.tasks[0].dependsOn=[s.tasks[1].id];
    });
    const reserve=Reflect.get(runtime,"reserveRoomRepair");assert.equal(typeof reserve,"function");
    assert.equal(await reserve(c.service,c.roomId,c.actor.turnId),null);
    assert.equal(c.read().turns.length,kind==="superseded"?2:1);
  }
});

test("another member claim or spawn counter cannot invalidate an independent task preview",async t=>{
  const c=await setup(t);
  await c.mutate(s=>{s.turns[0].state="succeeded";s.tasks[0].state="waiting_user";});
  for(const member of c.read().members)await c.send({type:"task.propose",title:member.name,ownerId:member.id,criteria:["清晰"],dependsOn:[]});
  const tasks=c.read().tasks.slice(1), context=new runtime.RoomContextService(c.store);
  const intents=tasks.map(task=>({taskId:task.id,memberId:task.ownerId!,expectedRevision:task.revision,attemptId:randomUUID(),snapshot:context.prepare(c.roomId,{memberId:task.ownerId!,goalId:task.goalId,taskId:task.id,triggerMessageIds:[]}).snapshot}));
  await c.service.claimTask(c.roomId,intents[0]);
  await c.mutate(s=>{s.goals[0].budget.startedCalls++;s.goals[0].budget.activeElapsedMs++;});
  await c.service.claimTask(c.roomId,intents[1]);
  assert.equal(c.read().tasks.filter(t=>t.state==="running").length,2);
});

test("provider credentials are redacted before storing public replies, protocol or artifact bodies", async t=>{
  const c=await setup(t), secret="-----BEGIN PRIVATE KEY-----\nabc=private\n-----END PRIVATE KEY-----";
  await c.apply(envelope([{id:"1",action:{type:"artifact.submit",taskId:c.taskId,title:"safe",format:"md",body:secret,sourceRefs:[]}}],{message:secret}));
  const s=c.read();
  assert.equal(s.messages[0].body.includes("abc=private"),false);
  for(const ref of [s.turns[0].protocolRef!,s.artifactVersions[0].bodyRef]) assert.equal(c.store.readBlob(c.roomId,ref).toString().includes("abc=private"),false);
});

test("one public reply and per-action receipts survive replay without duplicate artifacts", async t => {
  const c=await setup(t);
  const text=envelope([{id:"sys.protocol.begin",action:{type:"artifact.submit",taskId:c.taskId,title:"doc",format:"md",body:"正文",sourceRefs:[]}}]);
  const first=await c.apply(text), second=await c.apply(text);
  assert.equal(first.category,null); assert.equal(first.acceptedActions,1); assert.deepEqual(first,second);
  assert.equal(c.read().artifactVersions.length,1); assert.equal(readdirSync(c.output).length,1); assert.equal(c.read().messages.length,1);
  assert.equal(first.actions[0].actionId,"sys.protocol.begin"); assert.equal(first.actions[0].receipt.status,"accepted");
});

test("partial success is retained, later actions are skipped and never automatically replayed", async t => {
  const c=await setup(t);
  const result=await c.apply(envelope([
    {id:"a",action:{type:"artifact.submit",taskId:c.taskId,title:"doc",format:"md",body:"正文",sourceRefs:[]}},
    {id:"b",action:{type:"task.assign",taskId:c.taskId,ownerId:c.memberId,expectedRevision:999}},
    {id:"c",action:{type:"context.propose",kind:"fact",body:"不应写入",sourceRefs:[]}},
  ]));
  assert.equal(result.acceptedActions,1); assert.equal(result.repairEligible,false);
  assert.deepEqual(result.actions.map((a:any)=>a.receipt.status),["accepted","rejected","skipped"]);
  assert.equal(c.read().contextEntries.length,0);
});

test("trusted identity rejects actor, epoch and generation drift before public output", async t => {
  const c=await setup(t);
  for(const change of [{memberId:"impostor"},{epoch:0},{attemptId:"other"}]) await assert.rejects(c.apply(envelope(),{...c.actor,...change}),/身份|代际/);
  await c.send({type:"goal.pause",goalId:c.goalId});
  await assert.rejects(c.apply(envelope()),/身份|停止|目标/);
  assert.equal(c.read().messages.length,0);
});

test("unsupported execution and workspace review cannot request a permission workaround", async t => {
  const c=await setup(t);
  const result=await c.apply(envelope([{id:"1",action:{type:"check.request",taskId:c.taskId,registeredCheckId:"test",checkpointId:"head"}}]));
  assert.equal(result.category,"unsupported"); assert.equal(result.repairEligible,false);
  assert.equal(c.read().actionRequests.length,0);
});

test("repair is allowed once only for zero-action revision errors with current scope and budget", async t => {
  const c=await setup(t);
  const result=await c.apply(envelope([{id:"1",action:{type:"task.assign",taskId:c.taskId,ownerId:c.memberId,expectedRevision:999}}]));
  assert.equal(result.category,"stale_revision"); assert.equal(result.repairEligible,true);
  const canRepair=Reflect.get(runtime,"canRepairRoomTurn"); assert.equal(typeof canRepair,"function");
  assert.equal(canRepair(c.read(),c.actor.turnId,result),true);
  const copy=c.read(); copy.turns[0].repairOfAttemptId="prior"; assert.equal(canRepair(copy,c.actor.turnId,result),false);
  copy.turns[0].repairOfAttemptId=null; copy.goals[0].budget.chargedCalls=copy.goals[0].budget.maxCalls; assert.equal(canRepair(copy,c.actor.turnId,result),false);
  await c.send({type:"goal.pause",goalId:c.goalId}); assert.equal(canRepair(c.read(),c.actor.turnId,result),false);
});

async function runnerFixture(t:any, mode:"success"|"drift"|"nonzero"|"cancel"|"repair"|"repair_missing_probe"|"actions"="success") {
  const c=await setup(t), script=path.join(c.workspace,"fake-claude.cjs");
  const init={type:"system",subtype:"init",session_id:"fake",tools:[],mcp_servers:[],model:mode==="drift" ? "different-model" : "actual-model",plugins:[]};
  const final={type:"result",subtype:"success",session_id:"fake",is_error:false,result:envelope(mode==="actions"?[{id:"created-task",action:{type:"task.propose",title:"已提交的子任务",criteria:["不得重复"],dependsOn:[]}}]:[])};
  writeFileSync(script,[
    "#!"+process.execPath,
    "if(process.argv.includes('--version')) {console.log('fake-claude-v1');process.exit(0)}",
    "let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{",
    "require('fs').writeFileSync('received.txt',input);",
    "console.log(JSON.stringify({..."+JSON.stringify(init)+",cwd:process.cwd()}));",
    "process.stderr.write('Bearer do-not-store-this-raw-value');",
    mode==="repair_missing_probe" ? "require('fs').unlinkSync("+JSON.stringify(path.join(c.workspace,".agentmesh","room-capability-probes","probe-fake","capability.json"))+");" : "",
    mode==="cancel" ? "setInterval(()=>{},1000);" : mode.startsWith("repair") ? "console.log(JSON.stringify({..."+JSON.stringify(final)+",result:input.includes('receipts:')?"+JSON.stringify(envelope())+":'not json'}));" : "console.log("+JSON.stringify(JSON.stringify(final))+");"+(mode==="nonzero" ? "process.exitCode=3;" : ""),
    "});",
  ].join("\n"),{mode:0o700});
  writeFileSync(path.join(c.workspace,"test-config.toml"),['schema_version = 1','[agents.agent]','adapter = "claude-code-cli"','command = '+JSON.stringify(script),'args = ["-p"]','model = "alias-model"'].join("\n"));
  // Relative explicit overlay must resolve from the recorded workspace, even
  // while provider execution happens in an unrelated attempt directory.
  process.env.AGENTMESH_CONFIG = "test-config.toml";
  await c.mutate(s=>{s.turns[0].state="starting";});
  const prepare=Reflect.get(runtime,"prepareRegisteredRoomInvocation");
  const call=await prepare({workspace:c.workspace,executionCwd:c.output,agentId:"agent",prompt:"ignored"});
  const probeDir=path.join(c.workspace,".agentmesh","room-capability-probes","probe-fake");mkdirSync(probeDir,{recursive:true});
  const evidence={identity:call.identity,probeId:"probe-fake",probedAt:new Date().toISOString(),observations:{independentMembers:3,toolsEmpty:true,mcpEmpty:true,canaryUnchanged:true,toolEvents:0,strictEnvelope:true,cwdMatched:true,exitCode:0,cancelExitConfirmed:true,cancelPhase:"request_active",cancelTrigger:"assistant",cancelFinalObserved:false,cancelSignal:"SIGTERM",cancelEscalated:false,processGroupGone:true,finalChannel:"claude-result",textStreaming:false,models:["actual-model"],plugins:[],pluginsConsistent:true,hookEvents:0}};
  writeFileSync(path.join(probeDir,"capability.json"),JSON.stringify(evidence));
  const runner=new runtime.RoomInvocationRunner(c.service);
  return {...c,runner,evidence,probeDir};
}

test("Room provider preparation leaves the event loop available for active invocation cleanup", async t => {
  const c = await runnerFixture(t);
  let progressed = false;
  const pending = setImmediate(() => { progressed = true; });
  try {
    await runtime.prepareRegisteredRoomInvocation({ workspace: c.workspace, executionCwd: c.output, agentId: "agent", prompt: "identity" });
    assert.equal(progressed, true, "provider version detection must allow other invocation callbacks to run");
  } finally { clearImmediate(pending); }
});

test("Room runner cannot bypass an existing parent workspace writer permit", async t => {
  const c = await runnerFixture(t), permits = new InvocationResourcePermits();
  const blocker = await permits.acquire([c.workspace]);
  const before = Date.now();
  try { await assert.rejects(c.runner.startTurn(c.roomId, c.actor, { timeoutMs: 5000 }), /resource.*busy/); }
  finally { await blocker.releaseUnspawned(); }
  assert.ok(Date.now() - before < 2000, "Room admission must not stall the supervisor behind another writer");
  assert.equal(c.read().turns[0].invocationStartedRef, undefined);
});

test("Room finalization failure does not permanently retain a confirmed stopped attempt permit", async t => {
  const c = await runnerFixture(t), original = c.store.transact.bind(c.store);
  c.store.transact = async (...args: Parameters<typeof original>) => {
    if (args[1].idempotencyKey === "sys.invocation.finished") throw new Error("fixture finish unavailable");
    return original(...args);
  };
  const handle = await c.runner.startTurn(c.roomId, c.actor, { timeoutMs: 5000 });
  await assert.rejects(handle.result, /fixture finish unavailable/);
  const next = await new InvocationResourcePermits().acquire([c.workspace], { timeoutMs: 1000 }); await next.releaseUnspawned();
});

test("managed runner resolves project registration but executes the exact snapshot in an isolated cwd", async t=>{
  const c=await runnerFixture(t);
  const handle=await c.runner.startTurn(c.roomId,c.actor,{timeoutMs:5000});
  const result=await handle.result;
  assert.equal(result.process.exitCode,0);assert.equal(result.protocol?.category,null);
  const turn=c.read().turns[0];assert.equal(turn.state,"succeeded");assert.equal(c.read().tasks[0].state,"waiting_user");
  const intent=JSON.parse(c.store.readBlob(c.roomId,turn.invocationRef!).toString());
  assert.equal(intent.configurationWorkspace,realpathSync(c.workspace));assert.notEqual(intent.executionCwd,intent.configurationWorkspace);
  assert.equal(intent.model,"actual-model");assert.equal(intent.identity.profileVersion,runtime.ROOM_INVOCATION_PROFILE_VERSION);assert.equal(intent.probeId,"probe-fake");
  assert.equal(readFileSync(path.join(intent.executionCwd,"received.txt"),"utf8"),c.store.readBlob(c.roomId,c.read().contextSnapshots[0].bodyRef).toString());
  assert.equal(c.store.readBlob(c.roomId,turn.invocationResultRef!).toString().includes("do-not-store-this-raw-value"),false);
  assert.equal(c.read().goals[0].budget.startedCalls,1);
  await assert.rejects(c.runner.startTurn(c.roomId,c.actor,{timeoutMs:5000}),/启动/);
});

test("protocol commit failures before or after persistence freeze side effects for explicit reconciliation",async t=>{
  for(const phase of ["before","after"] as const) {
    const c=await runnerFixture(t,"actions"),original=c.store.transact.bind(c.store);
    let injected=false;
    c.store.transact=async(...args:Parameters<typeof original>)=>{
      if(args[1].idempotencyKey!=="sys.protocol.result"||injected)return original(...args);
      injected=true;
      if(phase==="after")await original(...args);
      throw new Error("injected protocol persistence failure");
    };
    const result=await (await c.runner.startTurn(c.roomId,c.actor,{timeoutMs:5000})).result;
    const state=c.read(),turn=state.turns[0],created=state.tasks.find(v=>v.title==="已提交的子任务")!;
    assert.ok(injected);assert.ok(created);assert.equal(turn.state,"interrupted");
    assert.equal(state.tasks[0].state,"interrupted");assert.equal(result.repair,undefined);
    assert.ok(turn.interruptionReason);assert.equal(turn.reconciliation,null);
    assert.equal(await new runtime.RoomScheduler(c.service).claimNext(c.roomId),null);
    const reconciled=await c.send({type:"turn.reconcile",turnId:turn.id,resolution:"continue",evidence:"子任务已创建，后续不得重复"});
    assert.equal(reconciled.receipt.status,"accepted");
    const next=c.read().turns.at(-1)!;
    assert.ok(await new runtime.RoomScheduler(c.service).promoteQueued(c.roomId,next.id,next.epoch));
    const current=c.read(),snapshot=current.contextSnapshots.find(s=>s.id===current.turns.at(-1)!.contextSnapshotId)!;
    const createdRef=snapshot.referenceEncoding?.entities.find(e=>e.kind==="task"&&e.id===created.id)?.ref;
    assert.ok(createdRef); assert.ok(c.store.readBlob(c.roomId,snapshot.bodyRef).toString().includes(createdRef));
    assert.equal(current.tasks.filter(v=>v.title==="已提交的子任务").length,1);
  }
});

test("managed runner executes only one fresh repair and rejects uncharged attempts",async t=>{
  const c=await runnerFixture(t,"repair"), handle=await c.runner.startTurn(c.roomId,c.actor,{timeoutMs:5000});
  const result=await handle.result;
  assert.equal(result.protocol?.category,"invalid_envelope");assert.equal(result.repair?.protocol?.category,null);
  assert.equal(c.read().turns.length,2);assert.equal(c.read().turns[1].state,"succeeded");
  assert.equal(c.read().goals[0].budget.chargedCalls,2);assert.equal(c.read().goals[0].budget.startedCalls,2);
  const uncharged=await runnerFixture(t);
  await uncharged.mutate(s=>{delete s.turns[0].budgetChargedAt;});
  await assert.rejects(uncharged.runner.startTurn(uncharged.roomId,uncharged.actor,{timeoutMs:5000}),/预算/);
});

test("a repair that loses capability evidence fails cleanly without releasing its charge",async t=>{
  const c=await runnerFixture(t,"repair_missing_probe"), handle=await c.runner.startTurn(c.roomId,c.actor,{timeoutMs:5000});
  const result=await handle.result;
  assert.equal(result.protocol?.category,"invalid_envelope");assert.equal(result.repair,undefined);
  const s=c.read();assert.equal(s.turns.length,2);assert.equal(s.turns[1].state,"failed");assert.equal(s.tasks[0].state,"failed");
  assert.equal(s.goals[0].budget.chargedCalls,2);assert.equal(s.goals[0].budget.startedCalls,1);
  assert.equal(s.turns[1].invocationStartedRef,undefined);
});

test("a losing runner cannot release the invocation reserved by another runner",async t=>{
  const c=await runnerFixture(t), original=c.store.transact.bind(c.store);
  let arrivals=0,secondReady!:()=>void,firstCommitted!:()=>void,releaseFirst!:()=>void;
  const both=new Promise<void>(r=>secondReady=r), committed=new Promise<void>(r=>firstCommitted=r), release=new Promise<void>(r=>releaseFirst=r);
  c.store.transact=async(...args:Parameters<typeof original>)=>{
    if(args[1].idempotencyKey!=="sys.invocation.prepare")return original(...args);
    if(++arrivals===1) {await both;const result=await original(...args);firstCommitted();await release;return result;}
    secondReady();await committed;return original(...args);
  };
  const first=c.runner.startTurn(c.roomId,c.actor,{timeoutMs:5000});
  const second=new runtime.RoomInvocationRunner(c.service).startTurn(c.roomId,c.actor,{timeoutMs:5000});
  let state;
  try {await assert.rejects(second);state=c.read();}
  finally {releaseFirst();}
  const result=await (await first).result;
  assert.equal(state!.turns[0].state,"starting");assert.equal(state!.tasks[0].state,"running");
  assert.equal(state!.receipts.some(r=>r.actionId==="sys.invocation.preflight"),false);
  assert.equal(result.protocol?.category,null);assert.equal(c.read().turns[0].state,"succeeded");
});

test("pause after repair reservation settles the unspawned child and its control",async t=>{
  const c=await runnerFixture(t,"repair"), original=c.store.transact.bind(c.store);
  c.store.transact=async(...args:Parameters<typeof original>)=>{
    const result=await original(...args);
    if(args[1].idempotencyKey.startsWith("sys.repair."))await c.send({type:"goal.pause",goalId:c.goalId});
    return result;
  };
  const result=await (await c.runner.startTurn(c.roomId,c.actor,{timeoutMs:5000})).result;
  assert.equal(result.repair,undefined);
  const s=c.read();assert.equal(s.turns[1].state,"cancelled");assert.equal(s.turns[1].invocationRef,undefined);
  assert.equal(s.goals[0].state,"paused");assert.equal(s.controlRequests[0].state,"applied");
  assert.notEqual(s.tasks[0].state,"running");assert.equal(s.goals[0].budget.startedCalls,1);
});

test("model drift and nonzero exit cannot commit even a valid provider final", async t=>{
  for(const mode of ["drift","nonzero"] as const) {
    const c=await runnerFixture(t,mode), handle=await c.runner.startTurn(c.roomId,c.actor,{timeoutMs:5000}), result=await handle.result;
    assert.equal(result.protocol,null);assert.equal(c.read().messages.length,0);assert.equal(c.read().turns[0].state,"failed");
  }
});

test("runtime stop exits before releasing the turn and expired evidence cannot start", async t=>{
  const c=await runnerFixture(t,"cancel");
  const handle=await c.runner.startTurn(c.roomId,c.actor,{timeoutMs:5000});handle.stop();
  const result=await handle.result;assert.equal(result.process.cancelled,true);assert.equal(result.process.processGroupGone,true);assert.equal(c.read().turns[0].state,"cancelled");
  const stale=await runnerFixture(t);
  writeFileSync(path.join(stale.probeDir,"capability.json"),JSON.stringify({...stale.evidence,probedAt:"2020-01-01T00:00:00.000Z"}));
  await assert.rejects(stale.runner.startTurn(stale.roomId,stale.actor,{timeoutMs:5000}),/探针/);
  assert.equal(stale.read().turns[0].invocationRef,undefined);
});

test("pause and process completion settle the same control without an unrelated command",async t=>{
  const c=await runnerFixture(t,"cancel"), handle=await c.runner.startTurn(c.roomId,c.actor,{timeoutMs:5000});
  await c.send({type:"goal.pause",goalId:c.goalId});handle.stop();await handle.result;
  assert.equal(c.read().goals[0].state,"paused");assert.equal(c.read().controlRequests[0].state,"applied");
  const turn=c.read().turns[0];assert.ok(turn.invocationStartedRef);
  const started=JSON.parse(c.store.readBlob(c.roomId,turn.invocationStartedRef!).toString());
  assert.ok(started.owner.pid>0);assert.ok(started.owner.host);
});

test("cancelling the current call activates the already queued goal in the same finalization",async t=>{
  const c=await runnerFixture(t,"cancel"), handle=await c.runner.startTurn(c.roomId,c.actor,{timeoutMs:5000});
  const queued=await c.send({type:"goal.create",title:"下一个",request:"继续研究",criteria:["清晰"],deliveries:[{id:"next",kind:"document",title:"报告",required:true,reviewRequired:false,state:"draft",acceptedVersionId:null}]});
  await c.send({type:"goal.cancel",goalId:c.goalId});handle.stop();await handle.result;
  assert.equal(c.read().room.currentGoalId,queued.receipt.entityId);assert.equal(c.read().goals[1].state,"active");
});

test("no-goal direct reply points back to the exact question in the frozen input",async t=>{
  const c=await setup(t);await c.mutate(s=>{s.turns[0].state="succeeded";s.tasks[0].state="ready";});
  await c.send({type:"goal.cancel",goalId:c.goalId});
  const question=await c.send({type:"message.send",to:c.memberId,body:"普通聊天"});
  const context=new runtime.RoomContextService(c.store);
  const snapshot=context.prepare(c.roomId,{memberId:c.memberId,goalId:null,taskId:null,triggerMessageIds:[question.receipt.entityId!]}).snapshot;
  const actor={...c.actor,turnId:randomUUID(),attemptId:randomUUID()};
  await c.mutate(s=>{s.contextSnapshots.push(snapshot);s.turns.push({id:actor.turnId,attemptId:actor.attemptId,memberId:actor.memberId,epoch:1,state:"running",goalId:null,taskId:null,purpose:"direct_reply",contextSnapshotId:snapshot.id,reconciliation:null});});
  await c.apply(envelope(),actor);
  assert.equal(c.read().messages.at(-1)!.inReplyTo,question.receipt.entityId);
});

test("unknown action effects remain interrupted when a pause races with failure",async t=>{
  const c=await setup(t), original=c.service.applyRoomCommand.bind(c.service);
  c.service.applyRoomCommand=async(...args:any[])=>{
    await original(c.roomId,{idempotencyKey:randomUUID(),goalId:c.goalId,goalGeneration:1,command:{type:"goal.pause",goalId:c.goalId}},{kind:"user"});
    throw new Error("storage outcome unknown");
  };
  const result=await c.apply(envelope([{id:"1",action:{type:"artifact.submit",taskId:c.taskId,title:"doc",format:"md",body:"正文",sourceRefs:[]}}]));
  assert.equal(result.category,"unknown");
  const output=await runtime.startInvocationProcess({command:process.execPath,args:["-e",""],cwd:c.workspace,env:process.env,timeoutMs:3000}).result;
  await (new runtime.RoomInvocationRunner(c.service) as any).finish(c.roomId,c.actor,c.store.putBlob(c.roomId,"test evidence"),output,result);
  assert.equal(c.read().turns[0].state,"interrupted");assert.equal(c.read().tasks[0].state,"interrupted");assert.equal(c.read().controlRequests[0].state,"waiting_reconcile");
});

test("unauthorized task management stays a permission failure even with an old revision",async t=>{
  const c=await setup(t), specialist=c.read().members[1].id;
  await c.mutate(s=>{s.tasks[0].ownerId=specialist;s.turns[0].memberId=specialist;s.contextSnapshots[0].memberId=specialist;});
  const result=await c.apply(envelope([{id:"1",action:{type:"task.assign",taskId:c.taskId,ownerId:specialist,expectedRevision:999}}]),{...c.actor,memberId:specialist});
  assert.equal(result.category,"rejected");assert.equal(result.repairEligible,false);
});
