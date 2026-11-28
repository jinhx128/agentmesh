import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import * as module from "../packages/runtime/src/rooms/member-session.js";

function fixture(t: any) {
  const root = mkdtempSync(path.join(tmpdir(), "member-session-")), workspace = path.join(root, "workspace"), directory = path.join(root, "private");
  mkdirSync(workspace); mkdirSync(directory,{mode:0o700}); t.after(() => rmSync(root, { recursive: true, force: true }));
  const Store = Reflect.get(module, "RoomMemberSessionStore"); assert.equal(typeof Store, "function");
  return { root, workspace, directory, store: new Store(workspace, { directory }), identity: "a".repeat(64) };
}
test("member session survives a new store and isolates room/member even for same agent", async t => {
  const f = fixture(t), first = await f.store.open("room", "one", "agent", false);
  const pending = await f.store.claim(first, "attempt-1", f.identity);
  assert.equal(pending.mode, "fresh"); await f.store.settle(pending, "ready");
  const Store = Reflect.get(module, "RoomMemberSessionStore"), restarted = new Store(f.workspace, { directory: f.directory });
  const next = await restarted.claim(await restarted.open("room", "one", "agent", true), "attempt-2", f.identity);
  assert.equal(next.mode, "resume"); assert.equal(next.sessionId, first.sessionId); assert.equal(next.cwd, first.cwd);
  const otherMember = await restarted.open("room", "two", "agent", false), otherRoom = await restarted.open("another", "one", "agent", false);
  assert.equal(new Set([next.sessionId, otherMember.sessionId, otherRoom.sessionId]).size, 3);
  await restarted.settle(next, "ready");
});

test("provider-owned IDs are adopted after fresh launch and pinned on resume", async t => {
  const f = fixture(t), binding = await f.store.open("room", "provider", "opencode-cli", false);
  const fresh = await f.store.claim(binding, "attempt-1", f.identity);
  const adopted = await f.store.bindProviderSessionId(fresh, "ses_provider_owned_123");
  assert.equal(adopted.sessionId, "ses_provider_owned_123");
  await f.store.settle(adopted, "ready");

  const reopened = await f.store.open("room", "provider", "opencode-cli", true);
  assert.equal(reopened.sessionId, "ses_provider_owned_123");
  const resumed = await f.store.claim(reopened, "attempt-2", f.identity);
  assert.equal(resumed.mode, "resume");
  await assert.rejects(f.store.bindProviderSessionId(resumed, "ses_foreign_owned_456"), /身份/);
  const pinned = await f.store.bindProviderSessionId(resumed, "ses_provider_owned_123");
  await f.store.settle(pinned, "ready");
});
test("pending ownership fences concurrent callers, unknown outcomes and changed config", async t => {
  const f = fixture(t), binding = await f.store.open("room", "one", "agent", false);
  const pending = await f.store.claim(binding, "attempt-1", f.identity);
  await assert.rejects(f.store.claim(binding, "attempt-1", f.identity), /占用|未确认/);
  await assert.rejects(f.store.claim(binding, "attempt-2", f.identity), /占用|未确认/);
  await f.store.settle(pending, "unspawned");
  const retry = await f.store.claim(binding, "attempt-2", f.identity); assert.equal(retry.mode, "fresh");
  await f.store.settle(retry, "ready");
  await assert.rejects(f.store.claim(binding, "attempt-3", "b".repeat(64)), /配置/);
  const resume = await f.store.claim(binding, "attempt-3", f.identity); await f.store.settle(resume, "blocked");
  await assert.rejects(f.store.claim(binding, "attempt-4", f.identity), /核对|重置/);
});
test("lost or foreign bindings fail without creating replacement native IDs", async t => {
  const f = fixture(t);
  await assert.rejects(f.store.open("room", "one", "agent", true), /丢失/);
  const b = await f.store.open("room", "one", "agent", false);
  await assert.rejects(f.store.open("room", "one", "different", false), /配置|Agent/);
  const record = JSON.parse(readFileSync(path.join(b.directory, "binding.json"), "utf8"));
  assert.equal(record.sessionId, b.sessionId);
});

test("cancelled recovery preserves identity and refuses pending ownership, config drift and incomplete first launch", async t => {
  const f = fixture(t), binding = await f.store.open("room", "one", "agent", false);
  const verify = () => true;
  const recover = (identity = f.identity) => f.store.recoverVerifiedStopped("room", "one", "agent", identity, undefined, verify);
  const fresh = await f.store.claim(binding, "first", f.identity);
  assert.equal(await recover(), false);
  await f.store.settle(fresh, "blocked");
  assert.equal(await recover(), false, "first launch has no verified provider identity");
  const second = await f.store.open("room", "two", "agent", false);
  await f.store.settle(await f.store.claim(second, "success", f.identity), "ready");
  const pending = await f.store.claim(second, "cancel", f.identity);
  await f.store.settle(pending, "blocked");
  assert.equal(await f.store.recoverVerifiedStopped("room", "two", "agent", "b".repeat(64), undefined, verify), false);
  assert.equal(await f.store.recoverVerifiedStopped("room", "two", "other", f.identity, undefined, verify), false);
  assert.equal(await f.store.recoverVerifiedStopped("room", "two", "agent", f.identity, undefined, () => false), false);
  assert.equal(await f.store.recoverVerifiedStopped("room", "two", "agent", f.identity, undefined, (attempt: string, current: any) => {
    assert.equal(attempt, "cancel"); assert.equal(current.sessionId, second.sessionId); return true;
  }), true);
  const reopened = await f.store.open("room", "two", "agent", true);
  assert.equal(reopened.sessionId, second.sessionId); assert.equal(reopened.epoch, second.epoch);
  assert.equal((await f.store.claim(reopened, "next", f.identity)).mode, "resume");
});

test("persistent profile pins explicit session identity and cannot use legacy evidence", async () => {
  const capability = await import("../packages/runtime/src/adapters/room-capabilities.js");
  const agent = { id: "a", adapter: "claude-code-cli", command: "claude", args: ["-p"], env: [], model: "test" };
  const sid = "11111111-1111-4111-8111-111111111111";
  const prepare = capability.prepareRoomInvocation as (...args: any[]) => any;
  const fresh = prepare(agent, { prompt: "hi" }, { mode: "fresh", sessionId: sid });
  const resume = prepare(agent, { prompt: "next" }, { mode: "resume", sessionId: sid });
  assert.ok(fresh.command.includes("--session-id")); assert.ok(resume.command.includes("--resume"));
  assert.equal(fresh.command.includes("--no-session-persistence"), false);
  assert.equal(resume.command.includes("--session-id"), false);
  const identity = { adapter: "claude-code-cli", cliVersion: "test", platform: process.platform, profileVersion: 3, configHash: "a".repeat(64) };
  assert.equal(capability.assessRoomCapabilities(identity as any, { identity, observations: { sessionContinuity: true } }).eligible, false);
  const output = { exitCode: 0, stderr: "", stdout: [
    { type: "system", subtype: "init", session_id: "foreign", cwd: "/stable", tools: [], mcp_servers: [], plugins: [], model: "test" },
    { type: "result", subtype: "success", session_id: "foreign", is_error: false, result: "{}" },
  ].map(v => JSON.stringify(v)).join("\n") };
  assert.throws(() => capability.readRoomProviderFinal("claude-code-cli", output, { cwd: "/stable", ...{ expectedSessionId: sid } }), /session identity/);
});

async function runnerFixture(t: any) {
  const { RoomStore } = await import("../packages/runtime/src/rooms/store.js");
  const { RoomService } = await import("../packages/runtime/src/rooms/service.js");
  const { RoomScheduler } = await import("../packages/runtime/src/rooms/scheduler.js");
  const { RoomInvocationRunner } = await import("../packages/runtime/src/invocations/room.js");
  const { prepareRegisteredRoomInvocation } = await import("../packages/runtime/src/adapters.js");
  const { InvocationResourcePermits } = await import("../packages/runtime/src/invocations/resource-permits.js");
  const { writeFileSync } = await import("node:fs"), { randomUUID } = await import("node:crypto");
  const f = fixture(t), output = path.join(f.workspace,"output"), permitsDir=path.join(f.root,"permits"); mkdirSync(output);mkdirSync(permitsDir);
  const permits = new InvocationResourcePermits({directory:permitsDir}), script=path.join(f.root,"fake.cjs"), configPath=path.join(f.root,"config.toml"), mode=path.join(f.root,"mode");
  writeFileSync(script, `#!${process.execPath}\nconst fs=require('fs');if(process.argv.includes('--version')){console.log('session-fixture');process.exit(0)}
let prompt='';process.stdin.on('data',d=>prompt+=d);process.stdin.on('end',()=>{const resume=process.argv.includes('--resume'),flag=resume?'--resume':'--session-id',sid=process.argv[process.argv.indexOf(flag)+1];
const mode=fs.existsSync(${JSON.stringify(mode)})?fs.readFileSync(${JSON.stringify(mode)},'utf8'):'';
if(resume&&!fs.existsSync('memory'))process.exit(2);if(!resume)fs.writeFileSync('memory',sid);if(fs.readFileSync('memory','utf8')!==sid)process.exit(3);
fs.appendFileSync(${JSON.stringify(path.join(f.root,"calls"))},JSON.stringify({resume,sid,cwd:process.cwd()})+'\\n');const actual=mode==='foreign'?'foreign':sid;
console.log(JSON.stringify({type:'system',subtype:'init',session_id:actual,cwd:process.cwd(),tools:[],mcp_servers:[],plugins:[],model:'actual'}));
if(mode==='auth'){console.error('401 Unauthorized');process.exit(1);}
if(mode==='connection'){console.error('ECONNREFUSED');process.exit(1);}
if(mode==='cancel'){setInterval(()=>{},1000);return;}
console.log(JSON.stringify({type:'result',subtype:'success',session_id:actual,is_error:false,result:mode==='malformed'?'bad':JSON.stringify({schemaVersion:1,message:resume?'remembered':'first',actions:[],disposition:'done',nextStep:null,waitingOn:[]})}));});`,{mode:0o700});
  writeFileSync(configPath,`schema_version=1\n[agents.agent]\nadapter="claude-code-cli"\ncommand=${JSON.stringify(script)}\nargs=["-p"]\nmodel="actual"\n`);
  const store=new RoomStore(f.workspace),service=new RoomService(store),created=await service.createRoom({title:"Team",outputPath:output,members:[{agentId:"agent",name:"A",role:"coordinator",responsibility:"work"},{agentId:"agent",name:"B",role:"specialist",responsibility:"review"}]});
  const roomId=created.room.id, memberId=created.members[0].id;
  const prepared=await prepareRegisteredRoomInvocation({workspace:f.workspace,executionCwd:output,agentId:"agent",prompt:"probe",configPath,permitDirectory:permitsDir,persistentMemberSession:true});
  const probeDir=path.join(f.workspace,".agentmesh","room-capability-probes","probe-session");mkdirSync(probeDir,{recursive:true});
  writeFileSync(path.join(probeDir,"capability.json"),JSON.stringify({identity:prepared.identity,probeId:"probe-session",probedAt:new Date().toISOString(),observations:{independentMembers:3,toolsEmpty:true,mcpEmpty:true,canaryUnchanged:true,toolEvents:0,strictEnvelope:true,cwdMatched:true,exitCode:0,cancelExitConfirmed:true,cancelPhase:"request_active",cancelTrigger:"assistant",cancelFinalObserved:false,cancelSignal:"SIGTERM",cancelEscalated:false,processGroupGone:true,finalChannel:"claude-result",textStreaming:false,models:["actual"],plugins:[],pluginsConsistent:true,hookEvents:0,sessionContinuity:true,sessionIsolation:true,explicitSessionIdentity:true,resumeCancellation:true}}));
  const options={configPath,permits,persistentMemberSessions:true,memberSessionDirectory:f.directory};
  const next=async (id=memberId)=>{await service.applyRoomCommand(roomId,{idempotencyKey:randomUUID(),goalId:null,goalGeneration:null,command:{type:"message.send",to:id,body:"hello"}},{kind:"user"});const actor=await new RoomScheduler(service).claimNext(roomId);assert.ok(actor);return actor!;};
  return {...f,sessionStore:f.store,store,service,roomId,memberId,other:created.members[1].id,next,mode,options,Runner:RoomInvocationRunner};
}

test("real subprocess member runner resumes after restart and other member stays independent", async t=>{
  const f=await runnerFixture(t);let runner=new f.Runner(f.service,f.options);
  await (await runner.startTurn(f.roomId,await f.next(),{timeoutMs:5000})).result;
  runner=new f.Runner(f.service,f.options);
  await (await runner.startTurn(f.roomId,await f.next(),{timeoutMs:5000})).result;
  await (await runner.startTurn(f.roomId,await f.next(f.other),{timeoutMs:5000})).result;
  const calls=readFileSync(path.join(f.root,"calls"),'utf8').trim().split('\n').map(s=>JSON.parse(s));
  assert.deepEqual(calls.map(c=>c.resume),[false,true,false]);assert.equal(calls[0].sid,calls[1].sid);assert.equal(calls[0].cwd,calls[1].cwd);assert.notEqual(calls[0].sid,calls[2].sid);
  const state=f.store.read(f.roomId);assert.equal(state.turns.every(t=>t.state==='succeeded'),true);
  assert.equal(JSON.stringify(state).includes(calls[0].sid),false);
  for(const turn of state.turns)assert.equal(f.store.readBlob(f.roomId,turn.invocationRef!).toString().includes(calls[0].sid),false);
});

for(const mode of ['foreign','malformed'])test(`successful provider with ${mode} result blocks persistent session instead of starting fresh`,async t=>{
  const f=await runnerFixture(t),{writeFileSync}=await import('node:fs');writeFileSync(f.mode,mode);
  const runner=new f.Runner(f.service,f.options);await(await runner.startTurn(f.roomId,await f.next(),{timeoutMs:5000})).result;
  assert.equal(f.store.read(f.roomId).turns[0].state,'failed');
  await assert.rejects(f.sessionStore.open(f.roomId,f.memberId,'agent',true),/核对|阻塞/);
  assert.equal(readFileSync(path.join(f.root,'calls'),'utf8').trim().split('\n').length,1);
});

test("pending session gate leaves next directed message queued until durable settlement", async t=>{
  const f=await runnerFixture(t),{RoomScheduler}=await import('../packages/runtime/src/rooms/scheduler.js'),{randomUUID}=await import('node:crypto');
  const binding=await f.sessionStore.open(f.roomId,f.memberId,'agent',false),claim=await f.sessionStore.claim(binding,'pending',f.identity);
  await f.service.applyRoomCommand(f.roomId,{idempotencyKey:randomUUID(),goalId:null,goalGeneration:null,command:{type:'message.send',to:f.memberId,body:'queued'}},{kind:'user'});
  const scheduler=new RoomScheduler(f.service,id=>f.sessionStore.available(f.roomId,id));
  assert.equal(await scheduler.claimNext(f.roomId),null);assert.equal(f.store.read(f.roomId).messages[0].deliveryState,'queued');
  await f.sessionStore.settle(claim,'unspawned');assert.ok(await scheduler.claimNext(f.roomId));
});

test("replaced stable cwd and insecure private directory cannot reuse session",async t=>{
  const f=fixture(t),{renameSync,chmodSync}=await import('node:fs');
  const binding=await f.store.open('room','one','agent',false),claim=await f.store.claim(binding,'first',f.identity);await f.store.settle(claim,'ready');
  renameSync(binding.cwd,binding.cwd+'-old');mkdirSync(binding.cwd,{mode:0o700});
  await assert.rejects(f.store.open('room','one','agent',true),/身份/);
  chmodSync(f.directory,0o755);const Store=Reflect.get(module,'RoomMemberSessionStore');assert.throws(()=>new Store(f.workspace,{directory:f.directory}),/权限/);
});

test("cancelled resumed provider blocks binding while known preflight failure retains ready session",async t=>{
  const f=await runnerFixture(t),{writeFileSync,renameSync}=await import('node:fs');let runner=new f.Runner(f.service,f.options);
  await(await runner.startTurn(f.roomId,await f.next(),{timeoutMs:5000})).result;
  const probe=path.join(f.workspace,'.agentmesh','room-capability-probes','probe-session','capability.json');renameSync(probe,probe+'.saved');
  await assert.rejects(runner.startTurn(f.roomId,await f.next(),{timeoutMs:5000}),/探针/);
  assert.equal(f.sessionStore.available(f.roomId,f.memberId),true);renameSync(probe+'.saved',probe);
  writeFileSync(f.mode,'cancel');const handle=await runner.startTurn(f.roomId,await f.next(),{timeoutMs:5000});
  const deadline=Date.now()+4000;while(readFileSync(path.join(f.root,'calls'),'utf8').trim().split('\n').length<2&&Date.now()<deadline)await new Promise(r=>setTimeout(r,10));
  handle.stop();await handle.result;assert.equal(f.sessionStore.available(f.roomId,f.memberId),false);
  const calls=readFileSync(path.join(f.root,'calls'),'utf8').trim().split('\n').map(s=>JSON.parse(s));assert.deepEqual(calls.map(c=>c.resume),[false,true]);
});

test("a separate runtime process reopens the committed session instead of minting a new ID",async t=>{
  const f=fixture(t),binding=await f.store.open('room','one','agent',false),claim=await f.store.claim(binding,'first',f.identity);await f.store.settle(claim,'ready');
  const {execFile}=await import('node:child_process'),{promisify}=await import('node:util');
  const moduleUrl=new URL('../packages/runtime/src/rooms/member-session.js',import.meta.url).href;
  const script=`import {RoomMemberSessionStore} from ${JSON.stringify(moduleUrl)};const s=new RoomMemberSessionStore(${JSON.stringify(f.workspace)},{directory:${JSON.stringify(f.directory)}});const b=await s.open('room','one','agent',true);const c=await s.claim(b,'second',${JSON.stringify(f.identity)});await s.settle(c,'unspawned');console.log(JSON.stringify({sessionId:c.sessionId,mode:c.mode,cwd:c.cwd}));`;
  const result=await promisify(execFile)(process.execPath,['--input-type=module','-e',script]);const next=JSON.parse(result.stdout);
  assert.equal(next.mode,'resume');assert.equal(next.sessionId,binding.sessionId);assert.equal(next.cwd,binding.cwd);
});

test("a late stop after durable successful finish preserves the same session for restart resume",async t=>{
  const f=await runnerFixture(t),runner=new f.Runner(f.service,f.options),actor=await f.next();
  const transact=f.store.transact.bind(f.store);let lateStop=false;
  const mock=t.mock.method(f.store,'transact',async(...args:Parameters<typeof transact>)=>{
    const result=await transact(...args);
    if(args[1].idempotencyKey==='sys.invocation.finished') {
      assert.equal(result.state.turns.find(turn=>turn.id===actor.turnId)?.state,'succeeded');
      lateStop=true;runner.stopTurn(f.roomId,actor.turnId);
    }
    return result;
  });
  const completion=await(await runner.startTurn(f.roomId,actor,{timeoutMs:5000})).result;
  mock.mock.restore();assert.equal(lateStop,true);assert.equal(completion.process.cancelled,false);
  assert.equal(f.sessionStore.available(f.roomId,f.memberId),true);
  await(await new f.Runner(f.service,f.options).startTurn(f.roomId,await f.next(),{timeoutMs:5000})).result;
  const calls=readFileSync(path.join(f.root,'calls'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(calls.map(call=>call.resume),[false,true]);assert.equal(calls[0].sid,calls[1].sid);
});

test("blocked member replacement preserves old evidence and uses a new epoch/cwd with idempotent replay",async t=>{
  const f=fixture(t),binding=await f.store.open('room','one','agent',false),claim=await f.store.claim(binding,'attempt',f.identity);
  await f.store.settle(claim,'blocked');
  assert.equal(typeof (f.store as any).inspectRecovery,'function');assert.equal(typeof (f.store as any).replaceBlocked,'function');
  const view=(f.store as any).inspectRecovery('room','one');assert.equal(view.state,'blocked');assert.equal(JSON.stringify(view).includes(binding.sessionId),false);
  const input={expectedHash:view.hash,requestId:crypto.randomUUID(),evidence:'confirmed process exit; approved public history'};
  let validations=0;
  const replacement=await (f.store as any).replaceBlocked('room','one',input,()=>{validations++;});
  assert.equal(replacement.epoch,2);assert.equal(validations,1);
  const next=await f.store.open('room','one','agent',true);assert.notEqual(next.sessionId,binding.sessionId);assert.notEqual(next.cwd,binding.cwd);
  assert.deepEqual(await (f.store as any).replaceBlocked('room','one',input,()=>{throw Error('must replay');}),replacement);
  await assert.rejects((f.store as any).replaceBlocked('room','one',{...input,evidence:'different'},()=>{}),/请求|request/);
  await assert.rejects(f.store.settle(claim,'ready'),/变化/);
  const retry=await f.store.claim(next,'next',f.identity);assert.equal(retry.mode,'fresh');await f.store.settle(retry,'ready');
});
test("replacement cannot override a live pending owner or failed process validation",async t=>{
  const f=fixture(t),binding=await f.store.open('room','one','agent',false),claim=await f.store.claim(binding,'attempt',f.identity);
  assert.equal(typeof (f.store as any).inspectRecovery,'function');
  let view=(f.store as any).inspectRecovery('room','one');
  await assert.rejects((f.store as any).replaceBlocked('room','one',{expectedHash:view.hash,requestId:crypto.randomUUID(),evidence:'user confirms'},()=>{}),/活动|占用/);
  await f.store.settle(claim,'blocked');view=(f.store as any).inspectRecovery('room','one');
  await assert.rejects((f.store as any).replaceBlocked('room','one',{expectedHash:view.hash,requestId:crypto.randomUUID(),evidence:'user confirms'},()=>{throw Error('process still alive');}),/still alive/);
  assert.equal((f.store as any).inspectRecovery('room','one').epoch,1);
});

test("replacement service requires real exited attempt evidence and an explicit public-history choice",async t=>{
  const f=await runnerFixture(t),{writeFileSync}=await import('node:fs');writeFileSync(f.mode,'malformed');
  await(await new f.Runner(f.service,f.options).startTurn(f.roomId,await f.next(),{timeoutMs:5000})).result;
  const recovery=await import('../packages/runtime/src/rooms/member-session.js');
  const Factory=Reflect.get(recovery,'RoomMemberRecovery');assert.equal(typeof Factory,'function');
  const manager=new Factory(f.service,{directory:f.directory}),view=manager.inspect(f.roomId,f.memberId);
  assert.equal(view.canReplace,true);assert.equal(view.attemptId,f.store.read(f.roomId).turns[0].attemptId);
  const input={expectedHash:view.hash,requestId:crypto.randomUUID(),evidence:'verified malformed result and stopped process',sharePublicHistory:true};
  await assert.rejects(manager.replace(f.roomId,f.memberId,{...input,sharePublicHistory:false}),/历史|history/);
  const replaced=await manager.replace(f.roomId,f.memberId,input);assert.equal(replaced.epoch,2);
  writeFileSync(f.mode,'');
  await(await new f.Runner(f.service,f.options).startTurn(f.roomId,await f.next(),{timeoutMs:5000})).result;
  const calls=readFileSync(path.join(f.root,'calls'),'utf8').trim().split('\n').map(s=>JSON.parse(s));
  assert.equal(calls.length,2);assert.notEqual(calls[0].sid,calls[1].sid);assert.equal(calls[1].resume,false);
});

test("replacement interrupted after journal publication keeps one new epoch on retry",async t=>{
  const f=fixture(t),binding=await f.store.open('room','one','agent',false),claim=await f.store.claim(binding,'attempt',f.identity);
  await f.store.settle(claim,'blocked');const view=(f.store as any).inspectRecovery('room','one'),input={expectedHash:view.hash,requestId:crypto.randomUUID(),evidence:'confirmed old process exit'};
  const fs=(await import('node:fs')).default,{syncBuiltinESMExports}=await import('node:module'),rename=fs.renameSync;
  fs.renameSync=((source:any,target:any)=>{if(String(target)===path.join(binding.directory,'binding.json'))throw Error('simulated pointer failure');return rename(source,target);}) as typeof fs.renameSync;syncBuiltinESMExports();
  try{await assert.rejects((f.store as any).replaceBlocked('room','one',input,()=>{}),/simulated/);}finally{fs.renameSync=rename;syncBuiltinESMExports();}
  const result=await(f.store as any).replaceBlocked('room','one',input,()=>{});assert.equal(result.epoch,2);
  assert.equal((await f.store.open('room','one','agent',true)).epoch,2);
});

test("an exited ready binding can be explicitly replaced after configuration changes",async t=>{
  const f=await runnerFixture(t);
  await(await new f.Runner(f.service,f.options).startTurn(f.roomId,await f.next(),{timeoutMs:5000})).result;
  const {RoomMemberRecovery}=await import('../packages/runtime/src/rooms/member-session.js');
  const manager=new RoomMemberRecovery(f.service,{directory:f.directory}),view=manager.inspect(f.roomId,f.memberId);
  assert.equal(view.state,'ready');assert.equal(view.canReplace,true);
  const input={expectedHash:view.hash!,requestId:crypto.randomUUID(),evidence:'provider configuration changed; choose replacement',sharePublicHistory:true};
  assert.equal((await manager.replace(f.roomId,f.memberId,input)).epoch,2);
});

for(const mode of ['auth','connection','cancel'])test(`delivery evidence reports ${mode} without offering an unspawned retry`,async t=>{
  const f=await runnerFixture(t),{writeFileSync}=await import('node:fs');writeFileSync(f.mode,mode);
  const actor=await f.next();await(await new f.Runner(f.service,f.options).startTurn(f.roomId,actor,{timeoutMs:mode==='cancel'?500:5000})).result;
  const {readMessageDeliveryEvidence}=await import('../packages/runtime/src/rooms/evidence.js');
  const state=f.store.read(f.roomId),messageId=state.contextSnapshots.find(s=>s.id===state.turns[0].contextSnapshotId)!.triggerMessageIds[0];
  const view=readMessageDeliveryEvidence(f.store,f.roomId,messageId);assert.equal(view.code,mode==='auth'?'authentication':mode==='connection'?'connection':'timeout');assert.equal(view.canRetry,false);assert.equal(view.attempts[0].attemptId,actor.attemptId);
});

test('upgraded binding resumes the original ID and receipts, then enforces its stable configuration', async t => {
  const { store, identity } = fixture(t);
  const binding = await store.open('room', 'member', 'codex-cli', false);
  const first = await store.claim(binding, 'before-upgrade', identity);
  await store.settle(first, 'ready');
  const stable = 'b'.repeat(64);
  await assert.rejects(store.claim(binding, 'wrong-config', stable, () => false), { code: 'NATIVE_BINDING_CONFIG_CHANGED' });
  const upgraded = await store.claim(binding, 'upgrade', stable, (previous: string) => previous === identity);
  assert.equal(upgraded.mode, 'resume');
  assert.equal(upgraded.sessionId, first.sessionId);
  assert.equal(upgraded.receiptConfigHash, identity);
  await store.settle(upgraded, 'blocked');
  assert.equal(await store.recoverVerifiedStopped('room', 'member', 'codex-cli', stable, undefined,
    (id: string, _binding: unknown, proofHash: string) => id === 'upgrade' && proofHash === identity), true);
  await assert.rejects(store.claim(binding, 'different', 'c'.repeat(64), () => true), { code: 'NATIVE_BINDING_CONFIG_CHANGED' });
  const later = await store.claim(binding, 'later', stable);
  assert.equal(later.sessionId, first.sessionId);
  assert.equal(later.receiptConfigHash, identity);
  await store.settle(later, 'ready');
});

test('a timed-out bridged Codex binding can resume with its verified bounded configuration and original receipt identity', async t => {
  const { store, identity } = fixture(t);
  const bounded = 'b'.repeat(64);
  const binding = await store.open('room', 'member', 'codex-cli', false);
  await store.settle(await store.claim(binding, 'seed', identity), 'ready');
  const proof = { invocationHash: identity, settingsHash: identity, effectiveHash: identity, routeHash: identity };
  const bridge = await store.claim(binding, 'summary', identity, undefined, undefined, undefined, proof, bounded);
  await store.settle(bridge, 'blocked');
  const verify = (id: string, current: typeof binding, receipt: string) =>
    id === 'summary' && current.sessionId === binding.sessionId && receipt === identity;
  const recover = (hash: string, check = verify) => store.recoverVerifiedStopped('room', 'member', 'codex-cli', hash, undefined, check);
  assert.equal(await recover('c'.repeat(64)), false);
  assert.equal(await recover(bounded, () => false), false);
  assert.equal(await recover(bounded), true);
  await assert.rejects(store.claim(binding, 'changed-route', identity, undefined, undefined, undefined, { ...proof, routeHash: bounded }, bounded), { code: 'NATIVE_BINDING_CONFIG_CHANGED' });
  const next = await store.claim(binding, 'next', identity, undefined, undefined, undefined, proof, bounded);
  assert.equal(next.mode, 'resume');
  assert.equal(next.sessionId, binding.sessionId);
});
