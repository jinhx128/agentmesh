import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as runtime from "../packages/runtime/src/index.js";
import type { RoomState } from "../packages/core/src/rooms.js";

function makeStore(workspace: string, options: any = {}): any {
  const Store = Reflect.get(runtime, "RoomStore");
  assert.equal(typeof Store, "function", "RoomStore must be exported");
  return new Store(workspace, options);
}
function seed(id = "room-test"): RoomState {
  const fixture = JSON.parse(readFileSync("tests-node/fixtures/rooms/general-team.json", "utf8")).state;
  return {
    ...fixture, room: { ...fixture.room, id, revision: 0, sequence: 0, viewSequence: 0 },
    goals: [{ ...fixture.goals[0], revision: 0 }],
    tasks: fixture.tasks.map((t: any) => ({ ...t, revision: 0, dependsOn: [], waitingOn: [], state: "ready" })),
    turns: [], messages: [], contextEntries: [], contextSnapshots: [], artifactVersions: [], reviews: [],
    decisions: [], recordedDecisions: [], grants: [], materialRequests: [], materialVersions: [], outbox: [], receipts: [],
  };
}
function request(key: string, expected?: unknown): any {
  return { idempotencyKey: key, commandHash: createHash("sha256").update(key).digest("hex"), expected };
}
function change(state: RoomState): any {
  state.room.title = "更新后的群";
  return { events: [{ id: "event-change", type: "task.changed", actorId: "user", entityId: "compare", goalId: "goal-1", message: "更新" }], receipt: { status: "accepted", entityId: "compare", entityRevision: 1, reason: "" } };
}
function sandbox(t: any): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "room-store-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
function child(script: string, args: string[] = [], env?: NodeJS.ProcessEnv): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const process = spawn(globalThis.process.execPath, ["--input-type=module", "-e", script, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = ""; process.stderr.on("data", (chunk) => { stderr += chunk; });
    process.on("error", reject); process.on("close", (code) => code === 0 || code === 75 ? resolve(code) : reject(new Error(stderr || `child exit ${code}`)));
  });
}
const storeModule = new URL("../packages/runtime/src/index.js", import.meta.url).href;
const transactionModule = new URL("../packages/runtime/src/fs/transactions.js", import.meta.url).href;

test("pre-control v1 room indexes load with empty added collections and remain writable", async(t)=>{
  const workspace=sandbox(t),store=makeStore(workspace);await store.create(seed());
  const root=path.join(workspace,".agentmesh","rooms","room-test"),pointerFile=path.join(root,"CURRENT.json"),pointer=JSON.parse(readFileSync(pointerFile,"utf8"));
  const batch=path.join(root,"transactions",pointer.transactionId),indexFile=path.join(batch,"state.json"),index=JSON.parse(readFileSync(indexFile,"utf8"));
  delete index.collections.controlRequests;delete index.collections.actionRequests;writeFileSync(indexFile,`${JSON.stringify(index)}\n`);
  pointer.checksum=createHash("sha256").update(Buffer.concat(["state.json","events.json","outbox.json","manifest.json"].flatMap(name=>[readFileSync(path.join(batch,name)),Buffer.from([0])]))).digest("hex");
  writeFileSync(pointerFile,`${JSON.stringify(pointer)}\n`);
  assert.deepEqual(store.read("room-test").controlRequests,[]);assert.deepEqual(store.read("room-test").actionRequests,[]);
  await store.transact("room-test",request("upgrade"),change);assert.equal(store.read("room-test").room.title,"更新后的群");
});

test("room transaction atomically commits state, events, receipt and outbox with idempotent replay", async (t) => {
  const workspace = sandbox(t), store = makeStore(workspace);
  await store.create(seed());
  const result = await store.transact("room-test", request("command-1"), (state: RoomState) => {
    const result = change(state);
    state.outbox.push({ id: "wake-1", eventId: "event-change", goalId: "goal-1", goalGeneration: 1, memberId: "researcher", taskId: "compare", objectId: "compare", objectVersion: "1", cause: "task.ready", state: "queued" });
    return result;
  });
  assert.equal(result.replayed, false);
  assert.equal(result.receipt.revision, 2);
  const reloaded = makeStore(workspace).read("room-test");
  assert.equal(reloaded.room.title, "更新后的群");
  assert.equal(reloaded.outbox.length, 1); assert.equal(reloaded.receipts.length, 1);
  assert.equal(store.readEvents("room-test", 0, 10).events.length, 2);
  const replay = await store.transact("room-test", request("command-1"), () => assert.fail("replay must not execute twice"));
  assert.equal(replay.replayed, true); assert.deepEqual(replay.receipt, result.receipt);
  await assert.rejects(store.transact("room-test", { ...request("command-1"), commandHash: "a".repeat(64) }, change), /idempotency/i);
  assert.equal(store.read("room-test").room.revision, 2);
});

test("object revisions allow unrelated changes while rejecting a stale update to the same task", async (t) => {
  const store = makeStore(sandbox(t)); await store.create(seed());
  for (const [index, id] of ["compare", "verify"].entries()) {
    await store.transact("room-test", request(`edit-${id}`, { collection: "tasks", id, revision: 0 }), (state: RoomState) => {
      state.tasks.find((task) => task.id === id)!.revision++;
      const result = change(state); result.events[0].id = `edit-event-${index}`; return result;
    });
  }
  await assert.rejects(store.transact("room-test", request("stale", { collection: "tasks", id: "compare", revision: 0 }), change), (error: any) => error.code === "REVISION_CONFLICT" && error.currentRevision === 1);
  assert.equal(store.read("room-test").room.revision, 3);
});

for (const point of ["after_blob", "after_state", "after_events", "after_outbox", "after_manifest", "after_transaction_publish", "after_current_write", "after_current_publish"]) {
  test(`crash at ${point} exposes only a complete committed transaction and retry is safe`, async (t) => {
    const workspace = sandbox(t), store = makeStore(workspace); await store.create(seed());
    const script = `import {RoomStore} from ${JSON.stringify(storeModule)};
      const store=new RoomStore(process.argv[1],{fault(point){if(point===process.argv[2])process.exit(75)}});
      await store.transact('room-test',${JSON.stringify(request("crash-command"))},state=>{state.room.title='crash title';return {events:[{id:'crash-event',type:'task.changed',actorId:'user',entityId:'compare',goalId:'goal-1',message:'crash'}],receipt:{status:'accepted',entityId:null,entityRevision:null,reason:''}}});`;
    assert.equal(await child(script, [workspace, point]), 75);
    const current = makeStore(workspace).read("room-test");
    const committed = point === "after_current_publish";
    assert.equal(current.room.revision, committed ? 2 : 1);
    assert.equal(current.receipts.length, committed ? 1 : 0);
    const retried = await store.transact("room-test", request("crash-command"), change);
    assert.equal(retried.replayed, committed);
    assert.equal(store.read("room-test").room.revision, 2);
    assert.equal(store.readEvents("room-test", 0, 10).events.length, 2);
  });
}

test("independent processes serialize short room transactions without losing accepted updates", async (t) => {
  const workspace = sandbox(t), store = makeStore(workspace); await store.create(seed());
  const script = `import {RoomStore} from ${JSON.stringify(storeModule)};import{createHash}from'node:crypto';
    const store=new RoomStore(process.argv[1],{lockTimeoutMs:10000});
    for(let i=0;i<4;i++){const key=process.argv[2]+'-'+i;await store.transact('room-test',{idempotencyKey:key,commandHash:createHash('sha256').update(key).digest('hex')},state=>{state.tasks[0].revision++;return{events:[{id:key,type:'task.changed',actorId:'user',entityId:'compare',goalId:'goal-1',message:key}],receipt:{status:'accepted',entityId:'compare',entityRevision:state.tasks[0].revision,reason:''}}})}`;
  await Promise.all([child(script, [workspace, "first"]), child(script, [workspace, "second"])]);
  const state = store.read("room-test");
  assert.equal(state.room.revision, 9); assert.equal(state.tasks[0].revision, 8); assert.equal(state.receipts.length, 8);
  const events=store.readEvents("room-test",0,100).events;
  assert.deepEqual(events.map((e:any)=>e.sequence),Array.from({length:state.room.sequence},(_,i)=>i+1));
  assert.equal(events.filter((e:any)=>e.type==="task.changed").length,8);
});

test("content addressed bodies are room scoped, verified, deduplicated and loaded on demand", async (t) => {
  const workspace = sandbox(t), store = makeStore(workspace);
  const state = seed();
  state.messages.push({id:"message-large",sequence:0,goalId:"goal-1",taskId:null,authorId:"user",to:"host",body:"内容".repeat(50000),kind:"message",inReplyTo:null,turnId:null,contextSnapshotId:null,deliveryState:"responded",goalGeneration:1});
  await store.create(state); await store.create(seed("room-other"));
  const hash = store.putBlob("room-test", "文档正文");
  assert.equal(store.putBlob("room-test", "文档正文"), hash); assert.equal(store.readBlob("room-test", hash).toString(), "文档正文");
  assert.throws(() => store.readBlob("room-other", hash), /ENOENT|missing/i);
  const index = store.readIndex("room-test");
  assert.ok(JSON.stringify(index).length < 10000);
  assert.equal(store.readCollection("room-test", index, "messages")[0].body, state.messages[0].body);
  const files = () => readdirSync(path.join(workspace, ".agentmesh/rooms/room-test/blobs"));
  const before = files().length;
  await store.transact("room-test", request("title"), change);
  assert.ok(files().length - before <= 2, "unchanged entity bodies must not be duplicated in each revision");
  writeFileSync(path.join(workspace, ".agentmesh/rooms/room-test/blobs", hash), "tampered");
  assert.throws(() => store.readBlob("room-test", hash), /hash|integrity/i);
});

test("future schema refuses reads and writes without modifying stored evidence", async (t) => {
  const workspace = sandbox(t), store = makeStore(workspace); await store.create(seed());
  const current = path.join(workspace, ".agentmesh/rooms/room-test/CURRENT.json");
  const payload = JSON.parse(readFileSync(current, "utf8")); payload.schemaVersion = 999;
  writeFileSync(current, JSON.stringify(payload)); const before = readFileSync(current, "utf8");
  assert.throws(() => store.read("room-test"), /schema/i);
  await assert.rejects(store.transact("room-test", request("future"), change), /schema/i);
  assert.equal(readFileSync(current, "utf8"), before);
});

test("path traversal, symlinked room/blob and cross-room indexes cannot access foreign files", async (t) => {
  const workspace = sandbox(t), outside = sandbox(t), store = makeStore(workspace); await store.create(seed());
  assert.throws(() => store.read("../outside"), /invalid|path/i);
  symlinkSync(outside, path.join(workspace, ".agentmesh/rooms/foreign"));
  assert.throws(() => store.read("foreign"), /symlink|directory/i);
  const hash = "a".repeat(64); writeFileSync(path.join(outside,"secret"), "secret");
  symlinkSync(path.join(outside,"secret"),path.join(workspace,".agentmesh/rooms/room-test/blobs",hash));
  assert.throws(() => store.readBlob("room-test", hash), /symlink|ELOOP|regular/i);
  await store.create(seed("room-other"));
  assert.throws(() => store.readCollection("room-other", store.readIndex("room-test"), "members"), /room|scope/i);
  assert.equal(readFileSync(path.join(outside,"secret"),"utf8"),"secret");
});

test("invalid state and uncommitted orphan files cannot appear in current state or event history", async (t) => {
  const workspace = sandbox(t), store = makeStore(workspace); await store.create(seed());
  await assert.rejects(store.transact("room-test", request("cross-room-owner"), (state: RoomState) => {state.tasks[0].ownerId="foreign-member";return change(state)}));
  const root = path.join(workspace,".agentmesh/rooms/room-test");
  writeFileSync(path.join(root,"CURRENT.partial"), '{"schemaVersion":');
  writeFileSync(path.join(root,"blobs", "b".repeat(64)), "orphan");
  assert.equal(store.read("room-test").room.revision,1);
  assert.equal(store.readEvents("room-test",0,10).events.length,1);
});

test("a different timezone cannot evict a live macOS room owner", { skip: process.platform !== "darwin" }, async (t) => {
  const workspace = sandbox(t);
  const owner = child(`import{withStorageTransaction}from ${JSON.stringify(transactionModule)};import{writeFileSync}from'node:fs';
    await withStorageTransaction(process.argv[1],()=>{writeFileSync(process.argv[1]+'/held','yes');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1500)});`, [workspace], { ...process.env, TZ: "UTC" });
  const deadline = Date.now() + 5000;
  while (!existsSync(path.join(workspace,"held")) && Date.now() < deadline) await delay(10);
  assert.ok(existsSync(path.join(workspace,"held")));
  const contender = child(`import{withStorageTransaction}from ${JSON.stringify(transactionModule)};
    try{await withStorageTransaction(process.argv[1],()=>{},30);process.exitCode=75}catch(error){if(!error.message.includes('busy'))throw error}`, [workspace], { ...process.env, TZ: "America/Los_Angeles" });
  const result = await contender; await owner;
  assert.equal(result, 0, "a live owner must remain exclusive across TZ settings");
});

test("a failure after claim publication leaves no claim belonging to a live process", async (t) => {
  const workspace = sandbox(t);
  await child(`import fs from'node:fs';import{syncBuiltinESMExports}from'node:module';
    import{withStorageTransaction}from ${JSON.stringify(transactionModule)};
    fs.mkdirSync(process.argv[1]+'/locks');let injected=false;const original=fs.fsyncSync;
    fs.fsyncSync=fd=>{if(!injected&&fs.fstatSync(fd).isDirectory()){injected=true;throw new Error('injected directory sync failure')}return original(fd)};syncBuiltinESMExports();
    try{await withStorageTransaction(process.argv[1],()=>{});throw new Error('fault was not reached')}catch(error){if(!error.message.includes('injected'))throw error}
    fs.fsyncSync=original;syncBuiltinESMExports();
    const claims=fs.readdirSync(process.argv[1]+'/locks').filter(x=>x.endsWith('.choosing')||x.endsWith('.candidate'));
    if(claims.length)throw new Error('published claim leaked after failure');
    await withStorageTransaction(process.argv[1],()=>{});`, [workspace]);
});

test("lock acquisition timeout includes claim publication and never starts a late transaction", async (t) => {
  const workspace = sandbox(t);
  await child(`import fs from'node:fs';import{syncBuiltinESMExports}from'node:module';
    import{withStorageTransaction}from ${JSON.stringify(transactionModule)};
    fs.mkdirSync(process.argv[1]+'/locks');const original=fs.fsyncSync;
    fs.fsyncSync=fd=>{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30);return original(fd)};syncBuiltinESMExports();
    let entered=false,caught=false;
    try{await withStorageTransaction(process.argv[1],()=>{entered=true},10)}catch(error){if(!error.message.includes('busy'))throw error;caught=true}
    if(entered||!caught)throw new Error('transaction entered after acquisition deadline');
    fs.fsyncSync=original;syncBuiltinESMExports();await withStorageTransaction(process.argv[1],()=>{});`, [workspace]);
});

test("member action deduplication is scoped to attempt while user command keys remain room scoped", async (t) => {
  const store = makeStore(sandbox(t)); await store.create(seed());
  let calls = 0;
  const mutate = (state: RoomState) => { calls++; const result = change(state); result.events[0].id = `event-attempt-${calls}`; return result; };
  const first = await store.transact("room-test", { ...request("action-1"), attemptId: "attempt-1" }, mutate);
  const second = await store.transact("room-test", { ...request("action-1"), attemptId: "attempt-2" }, mutate);
  assert.equal(calls, 2); assert.equal(second.replayed, false); assert.equal(second.receipt.attemptId, "attempt-2");
  const replay = await store.transact("room-test", { ...request("action-1"), attemptId: "attempt-1" }, () => assert.fail("attempt action must deduplicate"));
  assert.deepEqual(replay.receipt, first.receipt);
});

test("blob writes also reject a future committed transaction format", async (t) => {
  const workspace = sandbox(t), store = makeStore(workspace); await store.create(seed());
  const root = path.join(workspace,".agentmesh/rooms/room-test"), current = path.join(root,"CURRENT.json");
  const pointer = JSON.parse(readFileSync(current,"utf8"));
  const directory = path.join(root,"transactions",pointer.transactionId), stateFile = path.join(directory,"state.json");
  const state = JSON.parse(readFileSync(stateFile,"utf8")); state.schemaVersion = 999; writeFileSync(stateFile,JSON.stringify(state));
  const files = ["state.json","events.json","outbox.json","manifest.json"].map((name)=>readFileSync(path.join(directory,name)));
  pointer.checksum = createHash("sha256").update(Buffer.concat(files.flatMap((b)=>[b,Buffer.from([0])]))).digest("hex"); writeFileSync(current,JSON.stringify(pointer));
  const before = readdirSync(path.join(root,"blobs"));
  assert.throws(()=>store.putBlob("room-test","future-schema-write"),/schema/i);
  assert.deepEqual(readdirSync(path.join(root,"blobs")),before);
});

test("a small history page seeks committed sequence without scanning the entire history", async (t) => {
  const workspace = sandbox(t), store = makeStore(workspace); await store.create(seed());
  for(let i=0;i<63;i++) await store.transact("room-test",request(`page-${i}`),(state:RoomState)=>{const result=change(state);result.events[0].id=`page-event-${i}`;return result});
  await child(`import fs from'node:fs';import{syncBuiltinESMExports}from'node:module';import{RoomStore}from ${JSON.stringify(storeModule)};
    const original=fs.readFileSync;let reads=0;fs.readFileSync=(...args)=>{reads++;return original(...args)};syncBuiltinESMExports();
    const page=new RoomStore(process.argv[1]).readEvents('room-test',0,1);
    if(page.events.length!==1||page.cursor!==1||!page.hasMore)throw new Error('wrong history page');
    if(reads>40)throw new Error('small page scanned entire history: '+reads);`, [workspace]);
  const page = store.readEvents("room-test",60,3); assert.deepEqual(page.events.map((e:any)=>e.sequence),[61,62,63]); assert.equal(page.hasMore,true);
});
