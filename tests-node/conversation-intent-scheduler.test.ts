import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConversationSchema, type Conversation, type ConversationIntentProposal } from "@agentmesh/core";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { ConversationIntentDispatch } from "../packages/runtime/src/conversations/intent-dispatch.js";
import { requestConversationControl } from "../packages/runtime/src/conversations/lifecycle.js";
const proposed = (value: Conversation, messageId: string, text: string): ConversationIntentProposal => ({ messageId, kind: "chat", participantIds: [value.primaryParticipantId], targetWorkItemId: null, title: "chat", request: text, explanation: "discussion", ambiguity: "none", proposedSteps: [] });
async function setup(run: (api: ReturnType<typeof createConversationApi>, add: (id: string, text?: string) => Promise<Conversation>) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-classify-schedule-"))); mkdirSync(path.join(root, "workspace"));
  const api = createConversationApi({ root: path.join(root, "client-v1") }); await api.store.initialize(); const workspace = await api.store.openWorkspace(path.join(root, "workspace"));
  const add = async (id: string, text = "hello") => { const value = ConversationSchema.parse({ schemaVersion: 1, id, workspaceId: workspace.id, title: id, state: "active", primaryParticipantId: "a", primaryRevision: 0,
    participants: [{ id: "a", profileId: "p", name: "A", responsibility: "work", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, configHash: "a".repeat(64), toolId: "claude-code-cli", configRevision: 0, profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } }], historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0,
    transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "owner" }, messages: [{ id: `${id}-m`, sequence: 1, text, addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued", intentStatus: "pending", createdAt: new Date().toISOString() }], events: [], receipts: [] } }); await api.store.save(value); return value; };
  try { await run(api, add); } finally { await api.stop(); rmSync(root, { recursive: true, force: true }); }
}

test("a slow classifier leaves work dispatch available", () => setup(async (api, add) => {
  await add("classify"); const work = await add("work"); work.transport!.messages[0].intentStatus = "classified"; work.revision++; await api.store.save(work, 0);
  let release!: () => void; const waiting = new Promise<void>(resolve => { release = resolve; }); let classified = false, started = 0;
  const executor = new ConversationExecutor(api, { async run() { started++; return { state: "succeeded", text: "answer", code: null, unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() }; } }, { async classify(value, id, text) { classified = true; await waiting; return proposed(value, id, text); } });
  try { await executor.tick(); assert.equal(classified, true); assert.equal(started, 1); assert.equal(api.store.read(work.workspaceId, "classify").transport!.messages[0].intentStatus, "classifying"); await assert.rejects(api.store.backup(path.join(path.dirname(api.store.root),"active-backup")),/requires reconciliation/); }
  finally { release(); await executor.idle(); await executor.stop(); }
}));

test("both occupied work slots can be paused while the independent classifier remains running", () => setup(async (api, add) => {
  await add("classify"); for (const id of ["work1", "work2"]) { const work = await add(id); work.transport!.messages[0].intentStatus = "classified"; work.revision++; await api.store.save(work, 0); }
  let release!: () => void; const waiting = new Promise<void>(resolve => { release = resolve; }); let started = 0, aborted = 0;
  const executor = new ConversationExecutor(api, { run({ signal }) { started++; return new Promise(resolve => { const stop = () => { aborted++; resolve({ state: "cancelled", text: "", code: "cancelled", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() }); }; if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true }); }); } }, { async classify(value, id, text) { await waiting; return proposed(value, id, text); } });
  try {
    await executor.tick(); await executor.tick(); assert.equal(started, 2);
    const values = await api.snapshot(); for (const value of values.filter(value => value.id.startsWith("work"))) await api.update(value.workspaceId, value.id, current => requestConversationControl(current, "pause", `pause-${value.id}`), "control");
    await executor.tick(); assert.equal(aborted, 2);
    assert.equal((await api.snapshot()).find(value => value.id === "classify")!.transport!.messages[0].intentStatus, "classifying");
  } finally { release(); await executor.idle(); await executor.stop(); }
}));

test("old creation time does not expire a newly eligible classification", () => setup(async (api, add) => {
  const value = await add("expired"); let calls = 0;
  const now = Date.now() + 20_001, scheduler = new ConversationIntentDispatch(api, { async classify(v, id, text) { calls++; return proposed(v, id, text); } }, () => now);
  await scheduler.tick(await api.snapshot()); await scheduler.idle(); const message = api.store.read(value.workspaceId, value.id).transport!.messages[0];
  assert.equal(calls, 1); assert.equal(message.intentStatus, "classified");
}));

test("actual waiting for the occupied classifier slot expires after twenty seconds", () => setup(async (api, add) => {
  await add("first"); const second = await add("second"); let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  let now = 1_000, calls = 0; const scheduler = new ConversationIntentDispatch(api, { async classify(v, id, text) { calls++; if (calls === 1) await held; return proposed(v, id, text); } }, () => now);
  try {
    await scheduler.tick(await api.snapshot()); now += 20_001; await scheduler.tick(await api.snapshot());
    const queued = api.store.read(second.workspaceId, second.id).transport!.messages[0];
    assert.equal(queued.intentStatus, "failed"); assert.equal(queued.intentFailureCode, "INTENT_CLASSIFIER_QUEUE_TIMEOUT"); assert.equal(queued.classificationAttempts?.length ?? 0, 0);
  } finally { release(); await scheduler.idle(); await scheduler.stop(); }
}));

test("time spent behind user choice and frozen queues does not consume classifier wait", () => setup(async (api, add) => {
  const value = await add("blocked"), first = value.transport!.messages[0];
  first.intentStatus = "needs_user_choice"; first.status = "needs_user_choice";
  value.transport!.messages.push({ ...first, id: "later", sequence: 2, text: "later", intentStatus: "pending", status: "queued" });
  value.revision++; await api.store.save(value, 0);
  let now = Date.now(), calls = 0; const scheduler = new ConversationIntentDispatch(api, { async classify(v, id, text) { calls++; return proposed(v, id, text); } }, () => now);
  await scheduler.tick(await api.snapshot()); now += 60_000;
  await api.update(value.workspaceId, value.id, v => { v.transport!.messages[0].status = "cancelled"; v.transport!.queue.frozen = true; }, "fixture");
  await scheduler.tick(await api.snapshot()); now += 60_000;
  await api.update(value.workspaceId, value.id, v => { v.transport!.queue.frozen = false; }, "fixture");
  await scheduler.tick(await api.snapshot()); await scheduler.idle();
  assert.equal(calls, 1); assert.equal(api.store.read(value.workspaceId, value.id).transport!.messages[1].intentStatus, "classified");
}));

test("restart freezes interrupted classification and never automatically runs it again", () => setup(async (api, add) => {
  const value = await add("restart"); value.transport!.messages[0].intentStatus = "classifying";
  value.transport!.messages[0].intentClaim = { id: "claim", revision: 0, startedAt: new Date().toISOString() };
  value.transport!.messages[0].classificationAttempts = [{ id: "claim", state: "running", code: null, startedAt: new Date().toISOString(), endedAt: null }];
  value.revision++; await api.store.save(value, 0); await api.start({ instanceId: "next-owner" });
  const restored = api.store.read(value.workspaceId, value.id); assert.equal(restored.transport!.queue.frozen, true); assert.equal(restored.transport!.messages[0].intentStatus, "failed");
  let calls = 0; const scheduler = new ConversationIntentDispatch(api, { async classify(v, id, text) { calls++; return proposed(v, id, text); } });
  await scheduler.tick([restored]); assert.equal(calls, 0);
}));

test("an available classification slot claims the oldest eligible head without timing it out first",()=>setup(async(api,add)=>{
  await add("first");const second=await add("second");let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});let now=1000,calls=0;
  const scheduler=new ConversationIntentDispatch(api,{async classify(v,id,text){calls++;if(calls===1)await held;return proposed(v,id,text);}},()=>now);
  await scheduler.tick(await api.snapshot());now+=20_001;release();await scheduler.idle();await scheduler.tick(await api.snapshot());await scheduler.idle();
  assert.equal(api.store.read(second.workspaceId,second.id).transport!.messages[0].intentStatus,"classified");assert.equal(calls,2);await scheduler.stop();
}));

test("unknown classification holds the global slot until its persisted process group is confirmed gone",()=>setup(async(api,add)=>{
  const first=await add("unknown-owner");let gone=false,now=1000,calls=0;
  const classifier={async classify(v:Conversation,id:string,text:string){calls++;throw Object.assign(new Error("INTENT_CLASSIFIER_EXECUTION_UNKNOWN"),{processGroup:{pid:12345,host:os.hostname()}});}};
  const scheduler=new ConversationIntentDispatch(api,classifier,()=>now,()=>gone);
  await scheduler.tick([first]);await scheduler.idle();const second=await add("independent");
  const restarted=new ConversationIntentDispatch(api,{async classify(v,id,text){calls++;return proposed(v,id,text);}},()=>now,()=>gone);
  await restarted.tick(await api.snapshot());now+=60_000;await restarted.tick(await api.snapshot());
  assert.equal(calls,1);assert.equal(api.store.read(second.workspaceId,second.id).transport!.messages[0].intentStatus,"pending");
  gone=true;await restarted.tick(await api.snapshot());await restarted.idle();
  const recovered=api.store.read(first.workspaceId,first.id);
  assert.equal(recovered.transport!.queue.frozen,true);assert.equal(recovered.transport!.messages[0].intentStatus,"failed");
  assert.equal(recovered.transport!.messages[0].classificationAttempts![0].code,"INTENT_CLASSIFIER_STOP_CONFIRMED");
  assert.equal(api.store.read(second.workspaceId,second.id).transport!.messages[0].intentStatus,"classified");assert.equal(calls,2);await restarted.stop();
}));
