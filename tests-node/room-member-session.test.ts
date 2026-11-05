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
