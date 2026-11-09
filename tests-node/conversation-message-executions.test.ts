import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, readFileSync, writeFileSync, lstatSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConversationSchema, type Conversation } from "@agentmesh/core";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor, type ConversationTurnRunner } from "../packages/runtime/src/conversations/executor.js";
import { conversationPrompt } from "../packages/runtime/src/conversations/prompt.js";
import { controlMessageExecution, assertMessageExecutionTurn } from "../packages/runtime/src/conversations/message-executions.js";
import { requestConversationControl } from "../packages/runtime/src/conversations/lifecycle.js";
import { executeConversationFileActions } from "../packages/runtime/src/conversations/file-actions.js";
import { assertFileCompletion } from "../packages/runtime/src/conversations/file-completion.js";
import { workspaceFileService } from "../packages/runtime/src/workspaces/file-api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { NativeConversationRunner } from "../packages/runtime/src/conversations/native-runner.js";

const done = (text: string, actions: any[] = []) => ({ state: "succeeded" as const, text, code: null, unspawned: false, startedAt: null, endedAt: null, workOutput: { text, disposition: "done" as const, actions } });
const held = () => { let release!: () => void; const promise = new Promise<void>(r => { release = r; }); return { promise, release }; };
const add = (v: Conversation, id: string, recipient = "a") => v.transport!.messages.push({ id, sequence: v.transport!.messages.length + 1, text: id, addressedParticipantIds: [recipient], primaryRevision: v.primaryRevision, status: "queued" });
async function fixture(run: (api: ReturnType<typeof createConversationApi>, v: Conversation) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-message-executions-"))); mkdirSync(path.join(root, "workspace"));
  const api = createConversationApi({ root: path.join(root, "client-v1") }); await api.store.initialize();
  const ws = await api.store.openWorkspace(path.join(root, "workspace"));
  const v = ConversationSchema.parse({ schemaVersion: 1, id: "c", workspaceId: ws.id, title: "direct", state: "active", primaryParticipantId: "a", primaryRevision: 0,
    participants: ["a", "b", "c"].map(id => ({ id, name: id, profileId: "p", responsibility: "work", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, configRevision: 0, configHash: "a".repeat(64), toolId: "claude-code-cli", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } })),
    historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0, transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "owner" }, messages: [], events: [], receipts: [] } });
  try { await run(api, v); } finally { await api.stop(); rmSync(root, { recursive: true, force: true }); }
}
test("a direct request uses a bounded execution receipt without a goal, deliverable or task", () => fixture(async (api, v) => {
  add(v, "hello"); await api.store.save(v);
  const calls: Parameters<ConversationTurnRunner["run"]>[0][] = [];
  const executor = new ConversationExecutor(api, { async run(input) { calls.push(input); return done("hello back"); } });
  try {
    await executor.tick(); await executor.idle();
    const current = api.store.read(v.workspaceId, v.id), execution = (current as any).executions?.[0];
    assert.ok(execution); assert.equal(execution.rootMessageId, "hello"); assert.equal(execution.ownerParticipantId, "a");
    assert.equal(execution.state, "completed"); assert.equal(execution.budget.calls, 1);
    assert.equal(current.work?.length ?? 0, 0); assert.equal(execution.goal, undefined); assert.equal(execution.tasks, undefined);
    assert.match(conversationPrompt(calls[0].conversation, calls[0].turn, calls[0].context), /actions/);
  } finally { await executor.stop(); }
}));

test("direct file read, write and check commit bounded receipts and reject unauthorized delegated access", () => fixture(async (api, v) => {
  const workspace = api.store.listClientWorkspaces()[0], stat = lstatSync(workspace.path);
  v.executionRootId = `source:${workspace.id}`;
  v.executionRoot = { id: v.executionRootId, workspaceId: workspace.id, path: workspace.path, dev: stat.dev, ino: stat.ino, kind: "source" };
  v.fileScope = { revision: 1, grants: [{ participantId: "a", path: "", kind: "directory", access: "edit", epoch: 1 }] };
  writeFileSync(path.join(workspace.path, "note.txt"), "before"); add(v, "edit"); await api.store.save(v);
  let calls = 0, hash = "";
  const executor = new ConversationExecutor(api, { async run({ conversation, turn }) {
    calls++; assert.equal(turn.channel, "execution");
    const actions = calls === 1 ? [{ operation: "read" as const, path: "note.txt" }]
      : calls === 2 ? [{ operation: "write" as const, path: "note.txt", content: "after", expectedHash: hash }]
      : calls === 3 ? [{ operation: "check" as const, path: "note.txt", contains: "after" }] : [];
    if (!actions.length) {
      assertFileCompletion(conversation, turn.executionId!, workspaceFileService(api.store, conversation)); return done("verified");
    }
    const result = await executeConversationFileActions(api, conversation, turn.id, actions);
    assert.ok(!(result.results[0] as any).error); hash = result.sources[0].hash;
    if (calls === 2) assert.throws(() => assertFileCompletion(api.store.read(v.workspaceId, v.id), turn.executionId!, workspaceFileService(api.store, conversation)), /FILE_CHECK_REQUIRED/);
    return { ...done("tool result"), toolResults: result.results, fileSources: result.sources };
  } });
  try {
    for (let i = 0; i < 6; i++) { await executor.tick(); await executor.idle(); }
    const current = api.store.read(v.workspaceId, v.id);
    assert.equal(calls, 4); assert.equal(current.executions![0].state, "completed"); assert.equal(current.work?.length ?? 0, 0);
    assert.deepEqual(current.executions![0].files!.evidence.map(e => e.operation), ["read", "write", "check"]);
    assert.equal(readFileSync(path.join(workspace.path, "note.txt"), "utf8"), "after");
    writeFileSync(path.join(workspace.path, "note.txt"), "changed externally");
    assert.throws(() => assertFileCompletion(current, current.executions![0].id, workspaceFileService(api.store, current)), /FILE_DELIVERY_CHANGED/);
    // The root's file permission cannot authorize a different participant.
    await api.update(v.workspaceId, v.id, value => { add(value, "read-secret", "b"); }, "fixture");
    const other = new ConversationExecutor(api, { async run({ conversation, turn }) {
      assert.equal(turn.channel, "control"); await assert.rejects(executeConversationFileActions(api, conversation, turn.id, [{ operation: "read", path: "note.txt" }]), /FILE_EXECUTION_NOT_AUTHORIZED/); return done("no access");
    } });
    try { await other.tick(); await other.idle(); } finally { await other.stop(); }
  } finally { await executor.stop(); }
}));

for (const scope of ["execution", "conversation"] as const) test(`${scope} pause preserves a delegated tool receipt and resumes its owner`, () => fixture(async (api, v) => {
  add(v, "root"); await api.store.save(v); const members: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ conversation, turn, context }) {
    members.push(turn.participantId);
    if (members.length === 1) return done("delegate", [{ kind: "task.delegate", id: "b-work", ownerParticipantId: "b", title: "B", request: "edit and check", dependsOn: [] }]);
    if (members.length === 2) {
      await api.update(v.workspaceId, v.id, value => {
        if (scope === "execution") controlMessageExecution(value, turn.executionId!, "pause", value.executions![0].revision);
        else requestConversationControl(value, "pause", "pause-request");
      }, "fixture.pause");
      return { ...done("confirmed read"), toolResults: [{ content: "receipt saved" }] };
    }
    if (members.length === 3) assert.ok(context.messages.some(m => m.text.includes("receipt saved")));
    return done("finished");
  } });
  try {
    await executor.tick(); await executor.idle(); await executor.tick(); await executor.idle();
    let current = api.store.read(v.workspaceId, v.id); assert.equal(current.executions![0].state, "paused");
    assert.equal(current.transport!.messages.filter(m => m.internal && m.status === "queued").length, 1);
    await executor.tick(); await executor.idle(); assert.equal(members.length, 2);
    await api.update(v.workspaceId, v.id, value => {
      if (scope === "execution") controlMessageExecution(value, value.executions![0].id, "resume", value.executions![0].revision);
      else { value.state = "active"; value.transport!.queue.frozen = false; const e = value.executions![0]; e.state = e.suspendedState!; delete e.suspendedState; e.revision++; }
    }, "fixture.resume");
    for (let i = 0; i < 4; i++) { await executor.tick(); await executor.idle(); }
    current = api.store.read(v.workspaceId, v.id); assert.deepEqual(members, ["a", "b", "b", "a"]); assert.equal(current.executions![0].state, "completed");
  } finally { await executor.stop(); }
}));

test("budget exhaustion preserves continuation, requires an explicit allowance, and unknown cannot resume", () => fixture(async (api, v) => {
  add(v, "budget"); await api.store.save(v); let calls = 0;
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    if (++calls === 1) { await api.update(v.workspaceId, v.id, value => { value.executions![0].budget.maxCalls = 1; }, "fixture.budget"); return { ...done("read"), toolResults: [{ ok: true }] }; }
    return done("finished");
  } });
  try {
    await executor.tick(); await executor.idle(); await executor.tick();
    const current = api.store.read(v.workspaceId, v.id), execution = current.executions![0];
    assert.equal(execution.state, "waiting"); assert.equal(execution.waitingReason, "budget"); assert.equal(calls, 1);
    assert.throws(() => controlMessageExecution(structuredClone(current), execution.id, "resume", execution.revision), /EXECUTION_BUDGET_EXHAUSTED/);
    await api.update(v.workspaceId, v.id, value => controlMessageExecution(value, execution.id, "resume", execution.revision, { calls: 2, durationMs: 1000 }), "fixture.allowance");
    await executor.tick(); await executor.idle(); assert.equal(calls, 2);
    const unknown = structuredClone(current); unknown.turns![0].state = "unknown";
    assert.throws(() => controlMessageExecution(unknown, execution.id, "resume", execution.revision), /WAITING_RECONCILE/);
    const wrong = structuredClone(current.turns![0]); wrong.delegationId = "missing";
    assert.throws(() => assertMessageExecutionTurn(current, wrong), /EXECUTION_AUTHORITY_CONFLICT/);
  } finally { await executor.stop(); }
}));

test("nested A to B to C returns to B then A without creating user tasks", () => fixture(async (api, v) => {
  add(v, "nested"); await api.store.save(v); const members: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    members.push(turn.participantId);
    if (members.length < 3) { const target = members.length === 1 ? "b" : "c"; return done("delegate", [{ kind: "task.delegate", id: `to-${target}`, ownerParticipantId: target, title: target, request: target, dependsOn: [] }]); }
    return done("finished");
  } });
  try { for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    assert.deepEqual(members, ["a", "b", "c", "b", "a"]); const current = api.store.read(v.workspaceId, v.id);
    assert.equal(current.executions![0].state, "completed"); assert.equal(current.work?.length ?? 0, 0);
  } finally { await executor.stop(); }
}));

test("review changes return to the owner for explicit rework before the final summary", () => fixture(async (api, v) => {
  add(v, "review"); await api.store.save(v); let calls = 0, reviews = 0;
  const executor = new ConversationExecutor(api, { async run({ turn, context }) {
    calls++;
    if (calls === 1) return done("delegate", [{ kind: "task.delegate", id: "step", ownerParticipantId: "b", reviewerParticipantId: "c", title: "B", request: "contribute", dependsOn: [] }]);
    if (turn.reviewTask) return { ...done("review evidence"), workOutput: { text: "review evidence", disposition: "done" as const, actions: [], review: ++reviews === 1 ? "changes_requested" as const : "pass" as const } };
    if (calls === 4) { assert.ok(context.messages.some(m => m.text === "review evidence")); return done("rework", [{ kind: "task.rework", taskId: "step", request: "address review" }]); }
    return done("finished");
  } });
  try { for (let i = 0; i < 10; i++) { await executor.tick(); await executor.idle(); }
    const e = api.store.read(v.workspaceId, v.id).executions![0]; assert.equal(calls, 7); assert.equal(reviews, 2); assert.equal(e.state, "completed"); assert.equal(e.delegations[0].state, "done");
  } finally { await executor.stop(); }
}));
test("tool continuations stay with their originating message ahead of a later same-member request", () => fixture(async (api, v) => {
  add(v, "first"); add(v, "second"); await api.store.save(v);
  const calls: Parameters<ConversationTurnRunner["run"]>[0][] = [];
  const executor = new ConversationExecutor(api, { async run(input) { calls.push(input); return calls.length === 1 ? { ...done("reading"), toolResults: [{ path: "x", text: "contents" }] } : done("finished"); } });
  try {
    for (let i = 0; i < 5; i++) { await executor.tick(); await executor.idle(); }
    assert.equal(calls.length, 3);
    assert.equal((calls[0].turn as any).executionId, (calls[1].turn as any).executionId);
    assert.notEqual((calls[1].turn as any).executionId, (calls[2].turn as any).executionId);
    assert.equal(calls[2].turn.messageId, "second"); assert.ok(!calls[1].context.messages.some(m => m.id === "second"));
    const current = api.store.read(v.workspaceId, v.id); assert.ok((current as any).executions.every((e: any) => e.state === "completed"));
  } finally { await executor.stop(); }
}));
test("parallel B and C delegations return to A while C's independent message remains a separate request", () => fixture(async (api, v) => {
  add(v, "report"); await api.store.save(v);
  const waiting = held(), calls: Parameters<ConversationTurnRunner["run"]>[0][] = [];
  const executor = new ConversationExecutor(api, { async run(input) {
    calls.push(input);
    if (calls.length === 1) return done("delegating", ["b", "c"].map(id => ({ kind: "task.delegate", id: `edge-${id}`, ownerParticipantId: id, title: id, request: `contribute-${id}`, dependsOn: [] })));
    if ((input.turn as any).delegationId) await waiting.promise;
    return done(`answer-${input.turn.participantId}`);
  } });
  try {
    await executor.tick(); await executor.idle(); await executor.tick(); await executor.tick();
    assert.deepEqual(calls.map(c => c.turn.participantId), ["a", "b", "c"]);
    await api.update(v.workspaceId, v.id, current => { add(current, "separate-c", "c"); }, "fixture");
    await executor.tick(); assert.equal(calls.length, 3);
    waiting.release(); await executor.idle();
    for (let i = 0; i < 4; i++) { await executor.tick(); await executor.idle(); }
    const current = api.store.read(v.workspaceId, v.id), executions = (current as any).executions;
    assert.equal(calls.length, 5); assert.equal(current.work?.length ?? 0, 0);
    const report = executions.find((e: any) => e.rootMessageId === "report"), separate = executions.find((e: any) => e.rootMessageId === "separate-c");
    assert.equal(report.state, "completed"); assert.equal(report.budget.calls, 4); assert.equal(separate.budget.calls, 1);
    assert.ok(report.delegations.every((e: any) => e.state === "done" && e.resultMessageId));
    const summary = calls.find(c => c.turn.participantId === "a" && c.turn.messageId !== "report")!;
    assert.ok(summary.context.messages.some(m => m.text === "answer-b")); assert.ok(summary.context.messages.some(m => m.text === "answer-c"));
    assert.ok(!summary.context.messages.some(m => m.id === "separate-c"));
  } finally { waiting.release(); await executor.stop(); }
}));

test("HTTP execution controls retain CAS and idempotency; restart freezes queued continuations until explicit resume", () => fixture(async (api, v) => {
  const directory = path.join(path.dirname(api.store.root), "runtime"), service = await runRuntimeService({ directory, handler: api.handle, onStart: api.start, onStop: api.stop });
  const client = new ConversationClient(service.endpoint); v.transport!.queue.ownerInstanceId = service.endpoint.instanceId;
  add(v, "http-control"); await api.store.save(v); let calls = 0;
  const executor = new ConversationExecutor(api, { async run() { calls++; return { ...done("tool"), toolResults: [{ confirmed: true }] }; } });
  try {
    await executor.tick(); await executor.idle(); let current = api.store.read(v.workspaceId, v.id), execution = current.executions![0];
    const command = { kind: "execution.control" as const, executionId: execution.id, action: "pause" as const, expectedExecutionRevision: execution.revision };
    const receipt = await client.command(v.workspaceId, v.id, command, "pause-once", current.revision);
    assert.deepEqual(await client.command(v.workspaceId, v.id, command, "pause-once", current.revision), receipt);
    current = api.store.read(v.workspaceId, v.id);
    await assert.rejects(client.command(v.workspaceId, v.id, { ...command, action: "resume" }, "stale", current.revision), /EXECUTION_REVISION_CONFLICT/);
    await assert.rejects(client.command(v.workspaceId, v.id, { kind: "member.remove", participantId: "a", replacementParticipantId: "b", pendingMessages: { kind: "cancel" } }, "remove", current.revision), /MEMBER_EXECUTION_ACTIVE/);
    execution = current.executions![0];
    await client.command(v.workspaceId, v.id, { ...command, action: "resume", expectedExecutionRevision: execution.revision }, "resume-once", current.revision);
    await executor.stop(); await service.close();
    const next = createConversationApi({ root: api.store.root });
    const restarted = await runRuntimeService({ directory, handler: next.handle, onStart: next.start, onStop: next.stop });
    const nextClient = new ConversationClient(restarted.endpoint), nextExecutor = new ConversationExecutor(next, { async run() { calls++; return done("done"); } });
    try {
      await nextExecutor.tick(); await nextExecutor.idle(); assert.equal(calls, 1);
      current = next.store.read(v.workspaceId, v.id); assert.equal(current.transport!.queue.reason, "service_restart");
      await nextClient.command(v.workspaceId, v.id, { kind: "resume" }, "resume-after-restart", current.revision);
      await nextExecutor.tick(); await nextExecutor.idle(); assert.equal(calls, 2); assert.equal(next.store.read(v.workspaceId, v.id).executions![0].state, "completed");
    } finally { await nextExecutor.stop(); await restarted.close(); }
  } finally { await executor.stop(); await service.close(); }
}));

test("cyclic delegation is atomic and confirmed cancellation ignores late actions", () => fixture(async (api, v) => {
  add(v, "cycle"); await api.store.save(v);
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    if (turn.messageId === "cycle") return done("bad graph", ["b", "c"].map(id => ({ kind: "task.delegate", id, ownerParticipantId: id, title: id, request: id, dependsOn: [id === "b" ? "c" : "b"] })));
    await api.update(v.workspaceId, v.id, value => controlMessageExecution(value, turn.executionId!, "cancel", value.executions!.find(e => e.id === turn.executionId)!.revision), "fixture.cancel");
    return done("late", [{ kind: "task.delegate", id: "late", ownerParticipantId: "b", title: "B", request: "late", dependsOn: [] }]);
  } });
  try {
    await executor.tick(); await executor.idle(); let current = api.store.read(v.workspaceId, v.id);
    assert.equal(current.executions![0].state, "failed"); assert.equal(current.executions![0].delegations.length, 0);
    await api.update(v.workspaceId, v.id, value => { add(value, "cancel"); }, "fixture");
    await executor.tick(); await executor.idle(); await executor.tick(); await executor.idle();
    current = api.store.read(v.workspaceId, v.id); assert.equal(current.executions![1].state, "cancelled"); assert.equal(current.executions![1].delegations.length, 0);
  } finally { await executor.stop(); }
}));

test("the native provider protocol executes ordinary-message file tools and resumes to a verified reply", () => fixture(async (api, v) => {
  const { createHash } = await import("node:crypto");
  const workspace = api.store.listClientWorkspaces()[0], stat = lstatSync(workspace.path), root = path.dirname(api.store.root), bin = path.join(root, "bin"), originalPath = process.env.PATH;
  mkdirSync(bin); writeFileSync(path.join(workspace.path, "note.txt"), "before");
  v.executionRootId = `source:${workspace.id}`; v.executionRoot = { id: v.executionRootId, workspaceId: workspace.id, path: workspace.path, dev: stat.dev, ino: stat.ino, kind: "source" };
  v.fileScope = { revision: 1, grants: [{ participantId: "a", path: "", kind: "directory", access: "edit", epoch: 1 }] };
  const outputs = [
    { text: "read", disposition: "continue", actions: [], fileActions: [{ operation: "read", path: "note.txt" }] },
    { text: "write", disposition: "continue", actions: [], fileActions: [{ operation: "write", path: "note.txt", content: "after", expectedHash: createHash("sha256").update("before").digest("hex") }] },
    { text: "check", disposition: "continue", actions: [], fileActions: [{ operation: "check", path: "note.txt", contains: "after" }] },
    { text: "verified reply", disposition: "done", actions: [] },
  ];
  const counter = path.join(root, "provider-count");
  writeFileSync(path.join(bin, "claude"), `#!${process.execPath}\nimport fs from 'node:fs';const args=process.argv.slice(2);if(args.includes('--version'))console.log('fixture 1');else if(args.includes('--help'))console.log('--bare auto-memory --safe-mode --tools --session-id --resume');else{process.stdin.resume();process.stdin.on('end',()=>{const key=args.includes('--resume')?'--resume':'--session-id',id=args[args.indexOf(key)+1],file=${JSON.stringify(counter)},n=fs.existsSync(file)?Number(fs.readFileSync(file,'utf8')):0;fs.writeFileSync(file,String(n+1));console.log(JSON.stringify({type:'system',subtype:'init',cwd:process.cwd(),tools:[],mcp_servers:[],session_id:id}));console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:id,result:JSON.stringify(${JSON.stringify(outputs)}[n])}));});}`, { mode: 0o700 });
  process.env.PATH = bin + path.delimiter + originalPath; add(v, "native-edit"); await api.store.save(v);
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    for (let i = 0; i < 6; i++) { await executor.tick(); await executor.idle(); }
    const current = api.store.read(v.workspaceId, v.id);
    assert.equal(current.executions![0].state, "completed"); assert.equal(current.executions![0].budget.calls, 4);
    assert.equal(current.work?.length ?? 0, 0); assert.equal(current.transport!.messages.at(-1)!.text, "verified reply");
    assert.equal(readFileSync(path.join(workspace.path, "note.txt"), "utf8"), "after");
  } finally { await executor.stop(); process.env.PATH = originalPath; }
}));

test("a pause between selection and claim preserves the queue; a changed execution root settles a preflight failure", () => fixture(async (api, v) => {
  add(v, "preflight"); await api.store.save(v); let calls = 0;
  const executor = new ConversationExecutor(api, { async run() { calls++; return { ...done("tools"), toolResults: [{ ok: true }] }; } });
  const original = api.update;
  try {
    await executor.tick(); await executor.idle();
    (api as any).update = async (...args: any[]) => {
      if (args[3] === "turn.prepared") { (api as any).update = original; await original(v.workspaceId, v.id, value => controlMessageExecution(value, value.executions![0].id, "pause", value.executions![0].revision), "fixture.race"); }
      return (original as any)(...args);
    };
    await executor.tick(); await executor.idle(); let current = api.store.read(v.workspaceId, v.id);
    assert.equal(calls, 1); assert.equal(current.executions![0].state, "paused"); assert.equal(current.transport!.messages.at(-1)!.status, "queued");
    await original(v.workspaceId, v.id, value => {
      const e = value.executions![0]; controlMessageExecution(value, e.id, "resume", e.revision);
      e.files = { rootId: "old-root", scopeRevision: 0, evidence: [] }; value.executionRootId = "new-root";
    }, "fixture.root");
    await executor.tick(); await executor.idle(); current = api.store.read(v.workspaceId, v.id);
    assert.equal(current.executions![0].state, "failed"); assert.equal(current.transport!.messages.at(-1)!.status, "failed"); assert.equal(calls, 1);
  } finally { api.update = original; await executor.stop(); }
}));
