import assert from "node:assert/strict";
import { prepareFailureDetail, prepareFailureMessage } from "../packages/runtime/src/conversations/prepare-failure.js";
import { testExecutionBudget } from "./helpers/execution-budget.js";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConversationCommandSchema, ConversationExecutionSchema, ConversationSchema, type Conversation } from "@agentmesh/core";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor, type ConversationTurnRunner } from "../packages/runtime/src/conversations/executor.js";
import { conversationPrompt } from "../packages/runtime/src/conversations/prompt.js";
import { controlMessageExecution, resumeMessageExecutions, assertMessageExecutionTurn, durationForTurn, requestRemainingMs } from "../packages/runtime/src/conversations/message-executions.js";
import { queueCoordinatedRetry } from "../packages/runtime/src/conversations/coordinated-retry.js";
import { conversationMessageEvidence } from "../packages/runtime/src/conversations/evidence.js";
import { freezeConversationTurn, requestConversationControl, unfreezeResolvedUnknownQueue } from "../packages/runtime/src/conversations/lifecycle.js";
import { workspaceFileService } from "../packages/runtime/src/workspaces/file-api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { NativeConversationRunner } from "../packages/runtime/src/conversations/native-runner.js";
import { allowFixtureWrites } from "../packages/runtime/src/conversations/native/boundary.js";
import { executionBucketHasCapacity, expandExecutionCallBucket, memberBucket, reserveExecutionCall, settleExecutionCall } from "../packages/runtime/src/conversations/execution-budget.js";
// Fake CLIs record their calls in fixture directories under the system temporary directory.
allowFixtureWrites(os.tmpdir());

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
test("a frozen turn records when it was claimed so running calls are charged to the request", () => fixture(async (api, v) => {
  add(v, "hello"); await api.store.save(v);
  const turn = freezeConversationTurn(v, "hello", "a");
  const attempt = v.transport!.messages[0].attempts!.find(item => item.id === turn.id)!;
  assert.match(attempt.claimedAt ?? "", /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(attempt.startedAt, null, "the provider has not started yet");
}));

test("a running call's uncharged time is taken from the next call's budget", () => {
  const claimedAt = new Date(Date.now() - 10 * 60_000).toISOString();
  const value: any = { turns: [{ id: "live", executionId: "x", state: "running" }], transport: { messages: [
    { id: "root", routing: { mode: "coordinated" }, attempts: [{ id: "live", state: "running", unspawned: false, startedAt: null, claimedAt }] },
  ] } };
  const execution: any = { id: "x", rootMessageId: "root", budget: testExecutionBudget(1, 8, 0, 1_800_000) };
  // One clock reading for all three calls: separate Date.now() reads can drift 1ms and break strict equality.
  const now = Date.now();
  const remaining = requestRemainingMs(value, execution, now);
  assert.ok(remaining > 19.5 * 60_000 && remaining < 20.5 * 60_000, String(remaining));
  // A delegated call still leaves the summary its share of what is left.
  assert.equal(durationForTurn(value, execution, { delegationId: "d" }, now), Math.max(0, remaining - 120_000));
  assert.equal(durationForTurn(value, execution, { delegationId: undefined }, now), remaining);
});
test("an unknown call is settled as failed after ten minutes once its process is gone", () => fixture(async (api, v) => {
  add(v, "hello");
  const turn = freezeConversationTurn(v, "hello", "a"), old = new Date(Date.now() - 11 * 60_000).toISOString();
  const message = v.transport!.messages[0], attempt = message.attempts!.find(item => item.id === turn.id)!;
  turn.state = "unknown"; attempt.state = "unknown"; attempt.unspawned = false; attempt.claimedAt = old; attempt.startedAt = old;
  message.deliveries = [{ participantId: "a", turnId: turn.id, state: "unknown", outputMessageId: null }]; message.status = "unknown";
  const directory = path.join(api.store.root, "activity", v.workspaceId, "conversation-invocations");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(directory, `${turn.id}.json`), JSON.stringify({ schemaVersion: 1, conversationId: v.id, participantId: "a",
    epoch: turn.epoch, host: os.hostname(), spawned: true, pid: 999_999, settledAt: new Date().toISOString() }), { mode: 0o600 });
  await api.store.save(v);
  const executor = new ConversationExecutor(api, { async run() { throw new Error("must not run"); } });
  try {
    await executor.tick(); await executor.idle();
    const current = api.store.read(v.workspaceId, v.id), settled = current.turns!.find(item => item.id === turn.id)!;
    assert.equal(settled.state, "failed");
    assert.equal(current.transport!.messages[0].attempts!.find(item => item.id === turn.id)!.code, "RESULT_UNCONFIRMED");
    assert.equal(current.transport!.messages[0].status, "failed");
  } finally { await executor.stop(); }
}));

test("an unknown call younger than ten minutes is left for the person to reconcile", () => fixture(async (api, v) => {
  add(v, "hello");
  const turn = freezeConversationTurn(v, "hello", "a"), message = v.transport!.messages[0], attempt = message.attempts!.find(item => item.id === turn.id)!;
  turn.state = "unknown"; attempt.state = "unknown"; attempt.unspawned = true; attempt.startedAt = null;
  message.deliveries = [{ participantId: "a", turnId: turn.id, state: "unknown", outputMessageId: null }]; message.status = "unknown";
  await api.store.save(v);
  const executor = new ConversationExecutor(api, { async run() { throw new Error("must not run"); } });
  try {
    await executor.tick(); await executor.idle();
    assert.equal(api.store.read(v.workspaceId, v.id).turns!.find(item => item.id === turn.id)!.state, "unknown");
  } finally { await executor.stop().catch(() => undefined); }
}));
test("a restart-recovered unknown call settles once its process group is gone", () => fixture(async (api, v) => {
  add(v, "hello");
  const turn = freezeConversationTurn(v, "hello", "a"), message = v.transport!.messages[0], attempt = message.attempts!.find(item => item.id === turn.id)!;
  turn.state = "unknown"; attempt.state = "unknown"; attempt.code = "SERVICE_RESTART"; attempt.unspawned = true; attempt.startedAt = null;
  message.deliveries = [{ participantId: "a", turnId: turn.id, state: "unknown", outputMessageId: null }]; message.status = "unknown";
  const directory = path.join(api.store.root, "activity", v.workspaceId, "conversation-invocations");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(directory, `${turn.id}.json`), JSON.stringify({ schemaVersion: 1, conversationId: v.id, participantId: "a",
    epoch: turn.epoch, host: os.hostname(), spawned: true, pid: 999_999, settledAt: new Date().toISOString() }), { mode: 0o600 });
  await api.store.save(v);
  const executor = new ConversationExecutor(api, { async run() { throw new Error("must not run"); } });
  try {
    await executor.tick(); await executor.idle();
    const current = api.store.read(v.workspaceId, v.id);
    assert.equal(current.turns!.find(item => item.id === turn.id)!.state, "failed");
    assert.equal(current.transport!.messages[0].attempts!.find(item => item.id === turn.id)!.code, "RESULT_UNCONFIRMED");
    assert.equal(current.transport!.messages[0].status, "failed");
  } finally { await executor.stop(); }
}));
test("a cancelled interruption refunds its call budget and resumes with explicit wording", () => fixture(async (api, v) => {
  add(v, "hello"); await api.store.save(v);
  const calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    calls.push(turn.messageId);
    if (calls.length === 1) return { state: "cancelled" as const, code: "CANCELLED_SESSION_REUSABLE", text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString() };
    return done("ok");
  } });
  try {
    await executor.tick(); await executor.idle();
    let current = api.store.read(v.workspaceId, v.id), execution = current.executions![0];
    assert.equal(execution.state, "paused");
    assert.equal(execution.budget.calls, 0);
    const continuation = current.transport!.messages.find(message => message.internal && message.text.includes("恢复后的继续调用"));
    assert.ok(continuation);
    assert.match(continuation.text, /只有确实缺少用户提供的信息时才返回 wait/);
    await api.update(v.workspaceId, v.id, value => controlMessageExecution(value, execution.id, "resume", execution.revision), "fixture.resume");
    await executor.tick(); await executor.idle();
    current = api.store.read(v.workspaceId, v.id); execution = current.executions![0];
    assert.equal(execution.state, "completed");
    assert.equal(execution.budget.calls, 1);
    assert.equal(calls.length, 2);
  } finally { await executor.stop(); }
}));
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

test("the first coordinator answer replaces an automatic title once and later answers leave it alone", () => fixture(async (api, v) => {
  v.titleAuto = true; v.title = "a much longer generated first-line title"; add(v, "hello"); await api.store.save(v);
  const prompts: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ conversation, turn, context }) {
    prompts.push(conversationPrompt(conversation, turn, context));
    return { ...done("hello back"), workOutput: { text: "hello back", disposition: "done" as const, actions: [], title: "「问候与需求总结」。" } };
  } });
  try {
    await executor.tick(); await executor.idle();
    let current = api.store.read(v.workspaceId, v.id);
    assert.equal(current.title, "问候与需求总结"); assert.equal(current.titleAuto, false);
    assert.match(prompts[0], /"title"/);
    await api.update(v.workspaceId, v.id, value => add(value, "second"), "test.auto-title");
    await executor.tick(); await executor.idle();
    current = api.store.read(v.workspaceId, v.id);
    assert.equal(current.title, "问候与需求总结");
    assert.doesNotMatch(prompts[1], /a short conversation name/);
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
    assert.equal(current.transport!.messages.filter(m => m.internal && m.status === "queued").length, 0, "pause records a checkpoint without materializing a hidden instruction");
    assert.ok(current.executions![0].pauseCheckpoints?.[0]?.inputMessageIds.length);
    await executor.tick(); await executor.idle(); assert.equal(members.length, 2);
    await api.update(v.workspaceId, v.id, value => {
      if (scope === "execution") controlMessageExecution(value, value.executions![0].id, "resume", value.executions![0].revision);
      else { value.state = "active"; value.transport!.queue.frozen = false; resumeMessageExecutions(value); }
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
    await api.update(v.workspaceId, v.id, value => controlMessageExecution(value, execution.id, "resume", execution.revision,
      { calls: 2, durationMs: 1000, target: { kind: "member", participantId: "a" } }), "fixture.allowance");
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
    await assert.rejects(client.command(v.workspaceId, v.id, { kind: "member.remove", participantId: "a", replacementParticipantId: "b", pendingMessages: { kind: "cancel" } }, "remove", current.revision), /PRIMARY_CHANGE_BUSY/);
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

function addAutoRoot(v: Conversation, auto: boolean, addressed: string[]) {
  (v.transport!.messages as any[]).push({ id: "auto-root", sequence: 1, text: "hello", addressedParticipantIds: addressed, effectiveParticipantIds: ["a"], recipientSource: "explicit", primaryRevision: 0,
    routing: { version: 2, mode: "coordinated", coordinatorParticipantId: "a", coordinatorSource: "primary", ...(auto ? { coordinatorAutoParticipation: true } : {}), primaryRevision: 0 }, status: "queued" });
}

for (const auto of [true, false]) test(`auto participation ${auto ? "lets the coordinator answer alone" : "keeps assigning every selected member"}`, () => fixture(async (api, v) => {
  addAutoRoot(v, auto, ["b", "c"]); await api.store.save(v);
  const members: string[] = [], prompts: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ conversation, turn, context }) { members.push(turn.participantId); prompts.push(conversationPrompt(conversation, turn, context)); return done("ok"); } });
  try {
    for (let i = 0; i < 5; i++) { await executor.tick(); await executor.idle(); }
    const current = api.store.read(v.workspaceId, v.id), execution = current.executions![0];
    assert.equal(execution.state, "completed");
    assert.equal(members[0], "a");
    assert.equal(members.at(-1), "a");
    assert.deepEqual([...new Set(members.slice(1, -1))].sort(), auto ? [] : ["b", "c"]);
    assert.equal(execution.delegations.length, auto ? 0 : 2);
    assert.equal(execution.nonParticipation?.length ?? 0, auto ? 2 : 0);
    if (auto) assert.match(execution.nonParticipation![0].reason, /协调者判断该成员无需参与/);
    assert.match(prompts[0], auto ? /Candidate participants/ : /Selected participants/);
    assert.match(prompts[0], auto ? /default to involving at least one independent contributor/ : /Give each other selected member an assignment/);
    if (auto) assert.match(prompts[0], /Before answering alone, re-check the default delegation guidance/);
  } finally { await executor.stop(); }
}));

test("auto participation never skips the only addressed member", () => fixture(async (api, v) => {
  addAutoRoot(v, true, ["b"]); await api.store.save(v);
  const members: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) { members.push(turn.participantId); return done("ok"); } });
  try {
    for (let i = 0; i < 5; i++) { await executor.tick(); await executor.idle(); }
    assert.deepEqual(members, ["a", "b", "a"]);
    const execution = api.store.read(v.workspaceId, v.id).executions![0];
    assert.equal(execution.delegations.length, 1);
    assert.equal(execution.state, "completed");
  } finally { await executor.stop(); }
}));

test("layered execution budgets separate coordinator and member calls and keep the final summary reserved", () => fixture(async (api, v) => {
  (v.transport!.messages as any[]).push({ id: "budget-root", sequence: 1, text: "work", addressedParticipantIds: ["a", "b"], effectiveParticipantIds: ["a"], recipientSource: "explicit", primaryRevision: 0,
    routing: { version: 2, mode: "coordinated", coordinatorParticipantId: "a", coordinatorSource: "primary", primaryRevision: 0 }, status: "queued" });
  await api.store.save(v);
  const calls: string[] = [], prompts: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ conversation, turn, context }) {
    calls.push(turn.participantId);
    prompts.push(conversationPrompt(conversation, turn, context));
    if (calls.length === 1) return done("plan", [{ kind: "task.delegate", id: "b-work", ownerParticipantId: "b", title: "B", request: "do B", dependsOn: [] }]);
    return done("ok");
  } });
  try {
    for (let i = 0; i < 6; i++) { await executor.tick(); await executor.idle(); }
    const current = api.store.read(v.workspaceId, v.id), execution = current.executions![0];
    assert.deepEqual(calls, ["a", "b", "a"]);
    assert.equal(execution.state, "completed");
    assert.equal(execution.budget.calls, 3);
    assert.equal(execution.budget.maxCalls, 10, "two participants get coordinator 6 plus two member buckets of 2");
    assert.equal(execution.budget.coordinator?.charged, 2, "initial coordination and final summary share the coordinator role bucket");
    assert.equal(execution.budget.coordinator?.reserved, 0);
    assert.equal(execution.budget.members?.find(bucket => bucket.participantId === "b")?.charged, 1);
    assert.equal(execution.budget.members?.find(bucket => bucket.participantId === "a")?.charged, 0, "taking coordination turns does not charge the member bucket");
    assert.match(prompts[0], /Remaining coordinator calls: 5; reserve one final summary call/);
    assert.match(prompts[1], /Remaining calls for this member: 1/);
  } finally { await executor.stop(); }
}));

test("a provider preflight failure releases its layered call reservation", () => fixture(async (api, v) => {
  (v.transport!.messages as any[]).push({ id: "preflight-root", sequence: 1, text: "work", addressedParticipantIds: ["a", "b"], effectiveParticipantIds: ["a"], recipientSource: "explicit", primaryRevision: 0,
    routing: { version: 2, mode: "coordinated", coordinatorParticipantId: "a", coordinatorSource: "primary", primaryRevision: 0 }, status: "queued" });
  await api.store.save(v);
  const executor = new ConversationExecutor(api, { async run() { return { state: "failed" as const, code: "PROVIDER_PREPARE_FAILED", text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString() }; } });
  try {
    await executor.tick(); await executor.idle();
    const execution = api.store.read(v.workspaceId, v.id).executions![0];
    assert.equal(execution.state, "failed");
    assert.equal(execution.budget.calls, 0);
    assert.deepEqual(execution.budget.coordinator, { limit: 6, charged: 0, reserved: 0 });
  } finally { await executor.stop(); }
}));

test("member buckets block independently and an allowance expands only the requested bucket", () => {
  const execution: any = { budget: { calls: 0, maxCalls: 4, elapsedMs: 0, maxDurationMs: 1000,
    coordinator: { limit: 2, charged: 0, reserved: 0 }, members: [{ participantId: "b", limit: 1, charged: 0, reserved: 0 }] } };
  const turn: any = { participantId: "b" };
  assert.equal(executionBucketHasCapacity(execution, memberBucket("b"), false), true);
  reserveExecutionCall(execution, turn, memberBucket("b"));
  settleExecutionCall(execution, turn, true);
  assert.equal(executionBucketHasCapacity(execution, memberBucket("b"), false), false);
  assert.equal(executionBucketHasCapacity(execution, { kind: "coordinator" }, false), true, "one full member never consumes the coordinator bucket");
  assert.equal(expandExecutionCallBucket(execution, 2, memberBucket("b")), "expanded");
  assert.equal(execution.budget.members[0].limit, 3);
  assert.equal(execution.budget.maxCalls, 6);
  assert.equal(executionBucketHasCapacity(execution, memberBucket("b"), false), true);
});

test("layered execution budgets reject aggregate counters that disagree with their buckets", () => {
  const base = { id: "x", rootMessageId: "m", ownerParticipantId: "a", revision: 0, state: "active", delegations: [], resultMessageId: null, closingMessageId: null };
  const budget = { calls: 1, maxCalls: 4, elapsedMs: 0, maxDurationMs: 1000,
    coordinator: { limit: 2, charged: 0, reserved: 0 }, members: [{ participantId: "a", limit: 2, charged: 1, reserved: 0 }] };
  assert.equal(ConversationExecutionSchema.safeParse({ ...base, budget }).success, true);
  assert.equal(ConversationExecutionSchema.safeParse({ ...base, budget: { calls: 0, maxCalls: 8, elapsedMs: 0, maxDurationMs: 1000 } }).success, false, "old global budgets are no longer accepted");
  assert.equal(ConversationExecutionSchema.safeParse({ ...base, budget: { ...budget, calls: 2 } }).success, false);
  assert.equal(ConversationExecutionSchema.safeParse({ ...base, budget: { ...budget, maxCalls: 5 } }).success, false);
});

test("an allowance for a member without a bucket grants exactly the requested calls", () => {
  const execution: any = { budget: { calls: 3, maxCalls: 3, elapsedMs: 0, maxDurationMs: 1000,
    coordinator: { limit: 1, charged: 1, reserved: 0 },
    members: [{ participantId: "a", limit: 1, charged: 1, reserved: 0 }, { participantId: "b", limit: 1, charged: 1, reserved: 0 }] } };
  assert.equal(expandExecutionCallBucket(execution, 1, memberBucket("c")), "expanded");
  assert.equal(execution.budget.members.find((bucket: any) => bucket.participantId === "c").limit, 1);
  assert.equal(execution.budget.maxCalls, 4, "the global cap grows only by the requested call");
  assert.equal(execution.budget.maxCalls, 1 + execution.budget.members.reduce((sum: number, bucket: any) => sum + bucket.limit, 0));
});

test("targeted resume allowance expands an existing member bucket without growing another member", () => {
  const command = ConversationCommandSchema.parse({ kind: "execution.control", executionId: "x", action: "resume", expectedExecutionRevision: 0,
    allowance: { calls: 2, durationMs: 0, target: { kind: "member", participantId: "b" } } });
  assert.deepEqual(command.kind === "execution.control" && command.allowance?.target, { kind: "member", participantId: "b" });
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", revision: 0, state: "waiting", waitingReason: "budget",
    budget: { calls: 3, maxCalls: 3, elapsedMs: 0, maxDurationMs: 300000, coordinator: { limit: 1, charged: 1, reserved: 0 },
      members: [{ participantId: "a", limit: 1, charged: 0, reserved: 0 }, { participantId: "b", limit: 1, charged: 1, reserved: 0 }] },
    delegations: [], resultMessageId: null, closingMessageId: null };
  const value: any = { executions: [execution], participants: [{ id: "a", name: "A" }, { id: "b", name: "B" }], turns: [], transport: { messages: [] } };
  controlMessageExecution(value, "x", "resume", 0, { calls: 2, durationMs: 0, target: { kind: "member", participantId: "b" } });
  assert.equal(execution.budget.maxCalls, 5);
  assert.equal(execution.budget.coordinator.limit, 1, "the coordinator bucket is unchanged");
  assert.equal(execution.budget.members.find((bucket: any) => bucket.participantId === "a").limit, 1);
  assert.equal(execution.budget.members.find((bucket: any) => bucket.participantId === "b").limit, 3);
});

test("targeted resume allowance for a participant without a bucket grants only the requested calls", () => {
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", revision: 0, state: "waiting", waitingReason: "budget",
    budget: { calls: 3, maxCalls: 3, elapsedMs: 0, maxDurationMs: 300000, coordinator: { limit: 1, charged: 1, reserved: 0 },
      members: [{ participantId: "a", limit: 1, charged: 1, reserved: 0 }, { participantId: "b", limit: 1, charged: 1, reserved: 0 }] },
    delegations: [], resultMessageId: null, closingMessageId: null };
  const value: any = { executions: [execution], participants: [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "C" }], turns: [], transport: { messages: [] } };
  controlMessageExecution(value, "x", "resume", 0, { calls: 1, durationMs: 0, target: { kind: "member", participantId: "c" } });
  assert.equal(execution.budget.maxCalls, 4, "one requested call adds one global call, not the default bucket allowance");
  assert.equal(execution.budget.members.find((bucket: any) => bucket.participantId === "c").limit, 1);
  assert.equal(execution.budget.members.find((bucket: any) => bucket.participantId === "a").limit, 1);
  assert.equal(execution.budget.members.find((bucket: any) => bucket.participantId === "b").limit, 1);
});

test("prepare failures keep only sanitized classification and mark only transient system errors retryable", () => {
  const busy: any = Object.assign(new Error("token=secret /private/path"), { code: "EMFILE" });
  const transient = prepareFailureDetail(busy);
  assert.deepEqual(transient, { name: "Error", category: "resource", systemCode: "EMFILE", retryable: true });
  assert.match(prepareFailureMessage(transient), /系统资源暂时不足（EMFILE）/);
  assert.doesNotMatch(prepareFailureMessage(transient), /secret|private/);
  const missing: any = Object.assign(new Error("ENOENT /secret"), { code: "ENOENT" });
  assert.deepEqual(prepareFailureDetail(missing), { name: "Error", category: "launch", systemCode: "ENOENT", retryable: false });
  const generic = prepareFailureDetail(new Error("模型输出 token=abc 不应保存"));
  assert.deepEqual(generic, { name: "Error", category: "prepare", retryable: false });
  assert.doesNotMatch(prepareFailureMessage(generic), /token|abc/);
  assert.equal(prepareFailureDetail({ cause: Object.assign(new Error("x"), { code: "EAGAIN" }) }).retryable, true);
});

test("a paused user reply routes to the waiting member instead of another member's checkpoint", () => {
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", revision: 1, state: "waiting", waitingReason: "user",
    budget: testExecutionBudget(4, 8, 0, 1800000), resultMessageId: null, closingMessageId: null,
    delegations: [
      { id: "db", ownerParticipantId: "b", reviewerParticipantId: null, state: "queued", dependsOn: [], dispatchMessageId: null, resultMessageId: "rb", reviewMessageId: null, inputMessageIds: ["root"], revision: 1 },
      { id: "dc", ownerParticipantId: "c", reviewerParticipantId: null, state: "queued", dependsOn: [], dispatchMessageId: "old-c", resultMessageId: null, reviewMessageId: null, inputMessageIds: ["root"], revision: 1 },
    ],
    pauseCheckpoints: [{ turnId: "tc", participantId: "c", inputMessageIds: ["root"], delegationId: "dc" }] };
  const value: any = { id: "c", state: "active", participants: ["a", "b", "c"].map(id => ({ id, name: id, enabled: true })),
    executions: [execution], turns: [], transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "owner" },
      messages: [{ id: "root", sequence: 1, text: "work", addressedParticipantIds: ["a", "b", "c"], primaryRevision: 0, status: "running" }] } };
  controlMessageExecution(value, "x", "resume", execution.revision, undefined, "B 的补充回答");
  const b = value.transport.messages.find((message: any) => message.addressedParticipantIds[0] === "b");
  const c = value.transport.messages.find((message: any) => message.addressedParticipantIds[0] === "c");
  assert.equal(b.text, "B 的补充回答");
  assert.equal(b.internal, false, "the waiting member receives the user's reply as a user message");
  assert.equal(c.text.includes("B 的补充回答"), false, "the running member's checkpoint only receives a generic continuation");
  assert.match(c.text, /用户已明确继续/);
  assert.equal(c.internal, true);
});

test("unconfirmed results cannot be replayed through retry, coordinated retry or a paused grant resume", () => {
  const at = new Date().toISOString();
  const root: any = { id: "root", sequence: 1, text: "danger", addressedParticipantIds: ["a", "b"], effectiveParticipantIds: ["a"], primaryRevision: 0,
    status: "failed", routing: { version: 2, mode: "coordinated", coordinatorParticipantId: "a", primaryRevision: 0 },
    attempts: [{ id: "t", epoch: 1, state: "failed", code: "RESULT_UNCONFIRMED", unspawned: false, startedAt: at, endedAt: at }],
    deliveries: [{ participantId: "a", turnId: "t", state: "failed", outputMessageId: null }] };
  const execution: any = { id: "e", rootMessageId: "root", ownerParticipantId: "a", revision: 0, state: "failed", delegations: [], resultMessageId: null, closingMessageId: null,
    budget: testExecutionBudget(1, 8, 1000, 1800000) };
  const value: any = { id: "c", state: "active", participants: [{ id: "a", name: "a", enabled: true }, { id: "b", name: "b", enabled: true }],
    executions: [execution], turns: [{ id: "t", messageId: "root", participantId: "a", executionId: "e", state: "failed" }],
    transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "owner" }, messages: [root], events: [], receipts: [] } };
  assert.equal(conversationMessageEvidence(value, root).canRetry, false);
  assert.throws(() => queueCoordinatedRetry(value, "e"), /EXECUTION_RETRY_UNSAFE/);
  assert.throws(() => controlMessageExecution(value, "e", "resume", 0), /WAITING_RECONCILE/);
});

test("a paused user-freeze conversation offers retry for a confirmed-unstarted failure", () => {
  const at = new Date().toISOString();
  const root: any = { id: "root", sequence: 1, text: "retry me", addressedParticipantIds: ["a"], effectiveParticipantIds: ["a"], primaryRevision: 0,
    status: "failed", attempts: [{ id: "t", epoch: 1, state: "failed", code: "PROVIDER_PREPARE_FAILED", unspawned: true, startedAt: null, endedAt: at }],
    deliveries: [{ participantId: "a", turnId: "t", state: "failed", outputMessageId: null }] };
  const value: any = { id: "c", state: "paused", participants: [{ id: "a", name: "a", enabled: true }], turns: [],
    transport: { queue: { frozen: true, reason: "user", ownerInstanceId: "owner" }, messages: [root], events: [], receipts: [] } };
  assert.equal(conversationMessageEvidence(value, root).canRetry, true);
  value.transport.queue = { ...value.transport.queue, reason: "service_restart" };
  assert.equal(conversationMessageEvidence(value, root).canRetry, false, "a restart freeze does not admit a paused retry");
  value.transport.queue = { ...value.transport.queue, reason: "user" };
  value.transport.messages.push({ id: "other", sequence: 2, text: "unknown", addressedParticipantIds: ["a"], primaryRevision: 0, status: "unknown", senderParticipantId: "a" });
  assert.equal(conversationMessageEvidence(value, root).canRetry, false, "an unresolved unknown blocks paused grants");
});

test("a settled unconfirmed result keeps the user queue frozen until manually closed", () => {
  const value: any = { state: "active", transport: { queue: { frozen: true, reason: "user", ownerInstanceId: "o" }, messages: [{ id: "bad", sequence: 1, text: "x",
    addressedParticipantIds: ["a"], primaryRevision: 0, status: "failed", senderParticipantId: "a",
    attempts: [{ id: "t", state: "failed", code: "RESULT_UNCONFIRMED", unspawned: false, startedAt: null, endedAt: null }] }] },
    turns: [{ id: "t", messageId: "bad", executionId: "e", state: "failed", failureCode: "RESULT_UNCONFIRMED" }],
    executions: [{ id: "e", rootMessageId: "bad", manualClose: undefined }] };
  unfreezeResolvedUnknownQueue(value);
  assert.equal(value.transport.queue.frozen, true);
  value.executions[0].manualClose = { requestId: "r", closedAt: "x", resultUnverified: true, turnProofs: [{ turnId: "t", evidenceHash: "h" }] };
  unfreezeResolvedUnknownQueue(value);
  assert.equal(value.transport.queue.frozen, false);
});

test("coordinated retry is blocked while any request has an unresolved unknown", () => {
  const root: any = { id: "root", sequence: 1, text: "x", status: "failed", addressedParticipantIds: ["a", "b"], primaryRevision: 0,
    routing: { version: 2, mode: "coordinated", coordinatorParticipantId: "a", primaryRevision: 0 } };
  const execution: any = { id: "e", rootMessageId: "root", ownerParticipantId: "a", revision: 0, state: "failed",
    delegations: [{ id: "d", ownerParticipantId: "b", state: "failed", dispatchMessageId: "dispatch", resultMessageId: null }],
    resultMessageId: null, closingMessageId: null, budget: testExecutionBudget(2, 8, 0, 1000) };
  const unknown: any = { id: "u", sequence: 2, text: "y", status: "unknown", senderParticipantId: "b", addressedParticipantIds: ["b"], primaryRevision: 0,
    attempts: [{ id: "tu", epoch: 1, state: "unknown", code: null, unspawned: false, startedAt: null, endedAt: null }] };
  const value: any = { state: "active", participants: [{ id: "a", name: "a", enabled: true }, { id: "b", name: "b", enabled: true }],
    transport: { queue: { frozen: false, reason: "none" }, messages: [root, unknown] }, executions: [execution], turns: [] };
  assert.throws(() => queueCoordinatedRetry(value, "e"), /EXECUTION_RETRY_UNSAFE/);
  value.state = "paused"; value.transport.queue = { frozen: true, reason: "user" };
  assert.throws(() => queueCoordinatedRetry(value, "e"), /CONVERSATION_NOT_ACTIVE/);
});
