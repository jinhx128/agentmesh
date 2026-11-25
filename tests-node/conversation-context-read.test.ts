import assert from "node:assert/strict";
import test from "node:test";
import { coordinationFixture } from "./fixtures/coordination.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { conversationContext } from "../packages/runtime/src/conversations/context.js";
import { readConversationWorkOutput } from "../packages/runtime/src/conversations/output.js";
import { ConversationContextReader } from "../packages/runtime/src/conversations/context-read.js";
import { freezeConversationTurn } from "../packages/runtime/src/conversations/lifecycle.js";
import { NativeConversationRunner } from "../packages/runtime/src/conversations/native-runner.js";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";

test("context.read is a bounded read-only action and cannot combine delegation or file effects", () => {
  const parsed = readConversationWorkOutput(JSON.stringify({ text: "read", disposition: "continue", actions: [], contextRead: { messageIds: ["old"] } }), true) as any;
  assert.deepEqual(parsed.contextRead, { messageIds: ["old"] });
  assert.throws(() => readConversationWorkOutput(JSON.stringify({ text: "read", disposition: "continue", actions: [], contextRead: { messageIds: Array.from({ length: 51 }, (_, i) => `m${i}`) } }), true));
  assert.throws(() => readConversationWorkOutput(JSON.stringify({ text: "read", disposition: "continue", actions: [{ kind: "task.rework", taskId: "x", request: "effect" }], contextRead: { latest: true } }), true), /CONTEXT_READ_ACTION_CONFLICT/);
});

test("state projection uses sources and the request's causal boundary rather than the latest execution state", () => coordinationFixture(async ({ api, value, client }) => {
  await client.send(value.workspaceId, value.id, "B first", "b", ["b"]);
  const executor = new ConversationExecutor(api, { async run() { return { state: "succeeded", text: "B result", code: null, unspawned: false, startedAt: null, endedAt: null }; } });
  try {
    await executor.tick(); await executor.idle();
    const root = await client.send(value.workspaceId, value.id, "A followup", "a", ["a"]);
    let current = api.store.read(value.workspaceId, value.id);
    const ctx = conversationContext(current, "a", 128 * 1024, root.messageId) as any;
    assert.equal(ctx.requestStates[0].state, "completed"); assert.ok(ctx.requestStates[0].sourceMessageIds.length >= 2);
    await api.update(value.workspaceId, value.id, v => { v.executions![0].state = "paused"; v.executions![0].revision++; }, "fixture.future-control");
    current = api.store.read(value.workspaceId, value.id);
    const old = conversationContext(current, "a", 128 * 1024, root.messageId) as any;
    assert.notEqual(old.requestStates[0].state, "paused");
  } finally { await executor.stop(); }
}));

test("native history reads deliver authorized text on the same session continuation and retain provenance", () => coordinationFixture(async ({ api, value, client, root }) => {
  const bin = path.join(root, "bin"), capture = path.join(root, "prompts.jsonl"), previousPath = process.env.PATH; mkdirSync(bin);
  writeFileSync(path.join(bin, "claude"), `#!${process.execPath}
const fs=require('node:fs'),args=process.argv.slice(2);
if(args.includes('--version')) console.log('fixture 1');
else if(args.includes('--help')) console.log('--bare auto-memory --safe-mode --tools --session-id --resume');
else { let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{const id=args[args.indexOf(args.includes('--resume')?'--resume':'--session-id')+1];const prior=fs.existsSync(${JSON.stringify(capture)})?fs.readFileSync(${JSON.stringify(capture)},'utf8').trim().split('\\n').length:0;fs.appendFileSync(${JSON.stringify(capture)},JSON.stringify({id,input})+'\\n');console.log(JSON.stringify({type:'system',subtype:'init',cwd:process.cwd(),tools:[],mcp_servers:[],session_id:id}));console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:id,result:JSON.stringify(prior?{text:'read verified',disposition:'done',actions:[]}:{text:'need old',disposition:'continue',actions:[],contextRead:{messageIds:['m0']}})}));});}`, { mode: 0o700 });
  process.env.PATH = bin + path.delimiter + previousPath;
  await api.update(value.workspaceId, value.id, v => { for (let i = 0; i < 20; i++) v.transport!.messages.push({ id: `m${i}`, text: `OLD_CONTENT_${i}`, sequence: i + 1, primaryRevision: 0, addressedParticipantIds: ["a"], status: "succeeded" }); }, "fixture");
  await client.send(value.workspaceId, value.id, "read m0", "read");
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    for (let i = 0; i < 3; i++) { await executor.tick(); await executor.idle(); }
    const prompts = readFileSync(capture, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(prompts.length, 2); assert.equal(prompts[0].id, prompts[1].id); assert.match(prompts[1].input, /OLD_CONTENT_0/);
    const current = api.store.read(value.workspaceId, value.id); assert.equal(current.executions![0].state, "completed"); assert.ok(current.turns![0].inputMessageIds!.includes("m0"));
  } finally { await executor.stop(); process.env.PATH = previousPath; }
}));

test("history cursors bind member, native identity, epoch, root and causal range and revalidate grants", () => coordinationFixture(async ({ api, value, client }) => {
  await api.update(value.workspaceId, value.id, v => {
    for (let i = 0; i < 120; i++) v.transport!.messages.push({ id: `m${i}`, text: `history-${i}`, sequence: i + 1, addressedParticipantIds: ["b"], primaryRevision: 0, status: "succeeded" });
    v.participants[0].joinedSequence = 10;
  }, "fixture");
  const receipt = await client.send(value.workspaceId, value.id, "current", "current", ["a"]);
  const stored = api.store.read(value.workspaceId, value.id), turn = freezeConversationTurn(stored, receipt.messageId!, "a");
  const reader = new ConversationContextReader(), claim = { key: "owned-session", epoch: 1, sessionId: "actual-native" };
  const context = { messages: [stored.transport!.messages.at(-1)!], inputMessageIds: [receipt.messageId!], bytes: 300, omittedCount: 0, requestStates: [], omittedStateCount: 0 };
  const page = reader.read(stored, turn, claim, { latest: true }, context);
  assert.equal(page.messages.length, 50); assert.equal(page.hasMore, true); assert.ok(page.cursor); assert.ok(!page.messages.some(m => m.id === "m0"));
  assert.throws(() => reader.read(stored, turn, claim, { messageIds: ["m0"] }, context), /HISTORY_SCOPE_DENIED/);
  const reread = reader.read(stored, turn, claim, { messageIds: ["m30"] }, context); assert.equal(reread.messages[0].text, "history-30");
  for (const changed of [{ ...claim, key: "other" }, { ...claim, epoch: 2 }, { ...claim, sessionId: "new-native" }]) assert.throws(() => reader.read(stored, turn, changed, { cursor: page.cursor }, context), /CONTEXT_CURSOR_INVALID/);
  assert.throws(() => reader.read(stored, turn, claim, { cursor: page.cursor!.slice(0, -4) + "xxxx" }, context), /CONTEXT_CURSOR_INVALID/);
  const future = structuredClone(stored); future.transport!.messages.push({ id: "future", text: "not yet", sequence: future.transport!.messages.length + 1, addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued" });
  assert.throws(() => reader.read(future, turn, claim, { messageIds: ["future"] }, context), /HISTORY_SCOPE_DENIED/);
  const revoked = structuredClone(stored); revoked.participants[0].joinedSequence = 100;
  assert.throws(() => reader.read(revoked, turn, claim, { messageIds: ["m30"] }, context), /HISTORY_SCOPE_DENIED/);
  assert.throws(() => reader.read(stored, turn, claim, { messageIds: ["m30"] }, { ...context, bytes: 128 * 1024 }), /CONTEXT_READ_LIMIT/);
  const overflow = structuredClone(stored); overflow.turns![0].inputMessageIds = Array.from({ length: 1000 }, (_, i) => `already-${i}`);
  assert.throws(() => reader.read(overflow, turn, claim, { messageIds: ["m30"] }, context), /CONTEXT_LIMIT_REQUIRES_NEW_EPOCH/);
}));

test("incremental state material shares the 100-record/128KiB budget and source visibility", () => coordinationFixture(async ({ api, value, client }) => {
  await client.send(value.workspaceId, value.id, "B only", "b", ["b"]);
  const executor = new ConversationExecutor(api, { async run() { return { state: "succeeded", text: "public B answer", code: null, unspawned: false, startedAt: null, endedAt: null }; } });
  try {
    await executor.tick(); await executor.idle(); const receipt = await client.send(value.workspaceId, value.id, "ask primary", "a");
    const current = api.store.read(value.workspaceId, value.id), first = conversationContext(current, "a", 128 * 1024, receipt.messageId);
    assert.ok(first.messages.some(m => m.text === "public B answer")); assert.equal(current.turns!.length, 1, "single @B did not wake A");
    const known = new Set(first.inputMessageIds), states = new Set(first.requestStates.map(s => `${s.executionId}:${s.stateRevision}`));
    const incremental = conversationContext(current, "a", 128 * 1024, receipt.messageId, known, states);
    assert.equal(incremental.messages.length, 1); assert.equal(incremental.requestStates.length, 0);
    assert.ok(first.messages.length + first.requestStates.length <= 100); assert.ok(first.bytes <= 128 * 1024);
    const hidden = structuredClone(current); hidden.participants[0].joinedSequence = 2;
    const denied = conversationContext(hidden, "a", 128 * 1024, receipt.messageId);
    assert.equal(denied.requestStates.length, 0); assert.equal(denied.omittedCount, 0);
  } finally { await executor.stop(); }
}));

test('a delegated revision retains provenance but never reinserts replaced text into the prompt', () => coordinationFixture(async ({ value }) => {
  const message = (id: string, sequence: number) => ({ id, text: id, sequence, primaryRevision: 0, addressedParticipantIds: ['b'], status: 'queued' as const, createdAt: new Date().toISOString() });
  const old = { ...message('old', 1), supersededBy: 'current' };
  const current = { ...message('current', 2), revisionOf: 'old' };
  const job = { ...message('delegation', 3), internal: true, inputMessageIds: ['old', 'current'] };
  value.transport!.messages = [old, current, job];
  const ctx = conversationContext(value, 'b', 128 * 1024, job.id);
  assert.deepEqual(ctx.messages.map(m => m.id), ['current', 'delegation']);
  value.participants.find(p => p.id === 'b')!.joinedSequence = 1;
  assert.throws(() => conversationContext(value, 'b', 128 * 1024, job.id), /HISTORY_SCOPE_DENIED/);
}));
