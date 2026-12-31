import assert from "node:assert/strict";
import { testExecutionBudget } from "./helpers/execution-budget.js";
import { test } from "node:test";
import { coordinationFixture } from "./fixtures/coordination.js";
import { ConversationExecutor, type ConversationTurnRunner } from "../packages/runtime/src/conversations/executor.js";
import { controlMessageExecution, rejectMessageExecutionActions, retryMessageExecution } from "../packages/runtime/src/conversations/message-executions.js";
import { readConversationWorkOutput } from "../packages/runtime/src/conversations/output.js";
import { DEFAULT_REQUEST_DURATION_MS } from "../packages/core/src/conversations.js";
import { groupedScenarios } from "./helpers/grouped-tests.js";

const done = (text: string, actions: any[] = []) => ({ state: "succeeded" as const, text, code: null, unspawned: false, startedAt: null, endedAt: null, workOutput: { text, disposition: "done" as const, actions } });
const delegate = (id: string, ownerParticipantId = id, dependsOn: string[] = []) => ({ kind: "task.delegate", id, ownerParticipantId, title: id, request: `work-${id}`, dependsOn });
const held = () => { let release!: () => void; const promise = new Promise<void>(resolve => release = resolve); return { promise, release }; };
const send = (client: Parameters<Parameters<typeof coordinationFixture>[0]>[0]["client"], workspace: string, members = ["b", "c"]) => client.send(workspace, "conversation", "coordinate", "root", members, { routingVersion: 1, expectedPrimaryRevision: 0 });

test("conversation coordination execution scenarios (part 1)", groupedScenarios([
  ["a coordinator's blank progress line still dispatches both greetings and returns to the coordinator once", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId), calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    calls.push(turn.participantId);
    if (turn.messageId !== root.messageId) return done(`reply-${turn.participantId}`);
    const workOutput = readConversationWorkOutput(JSON.stringify({ text: "", disposition: "continue", actions: [delegate("b"), delegate("c")] }), false);
    return { ...done(workOutput.text), workOutput };
  } });
  try {
    for (let i = 0; i < 6; i++) { await executor.tick(); await executor.idle(); }
    assert.deepEqual(calls, ["a", "b", "c", "a"]);
    assert.equal(api.store.read(value.workspaceId, value.id).executions![0].state, "completed");
  } finally { await executor.stop(); }
})],
  ["one coordinated root runs B/C concurrently, reserves A's FIFO through waiting, then summarizes before the later A request", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId), wait = held(), calls: Parameters<ConversationTurnRunner["run"]>[0][] = [];
  const executor = new ConversationExecutor(api, { async run(input) {
    calls.push(input);
    if (input.turn.messageId === root.messageId) {
      const actions = [delegate("b"), delegate("c")].map(({ dependsOn: _empty, ...action }) => action);
      const workOutput = readConversationWorkOutput(JSON.stringify({ text: "plan", disposition: "done", actions }), true);
      return { ...done(workOutput.text), workOutput };
    }
    if (input.turn.delegationId) await wait.promise;
    return done(`reply-${input.turn.participantId}`);
  } });
  try {
    await executor.tick(); await executor.idle();
    await client.send(value.workspaceId, value.id, "later-a", "later", ["a"]);
    await executor.tick(); await executor.tick(); await executor.tick();
    assert.deepEqual(calls.map(c => c.turn.participantId), ["a", "b", "c"]);
    assert.equal(api.store.read(value.workspaceId, value.id).executions!.length, 1);
    wait.release(); await executor.idle();
    for (let i = 0; i < 5; i++) { await executor.tick(); await executor.idle(); }
    assert.deepEqual(calls.map(c => c.turn.participantId), ["a", "b", "c", "a", "a"]);
    assert.ok(!calls[3].context.messages.some(m => m.text === "later-a"));
    const current = api.store.read(value.workspaceId, value.id); assert.equal(current.executions![0].state, "completed"); assert.equal(current.executions![0].budget.calls, 4);
  } finally { wait.release(); await executor.stop(); }
})],
]));

for (const target of ["a", "d"]) test(`coordinator rejects delegation outside the selected children (${target}) atomically`, () => coordinationFixture(async ({ api, value, client }) => {
  await send(client, value.workspaceId); let calls = 0;
  const executor = new ConversationExecutor(api, { async run() { calls++; return done("bad", [delegate("valid", "b"), delegate("invalid", target)]); } });
  try { await executor.tick(); await executor.idle(); const e = api.store.read(value.workspaceId, value.id).executions![0]; assert.equal(e.delegations.length, 0); assert.equal(e.state, "failed"); assert.equal(calls, 1); }
  finally { await executor.stop(); }
}));

test("conversation coordination execution scenarios (part 2)", groupedScenarios([
  ["a coordinated child cannot delegate, while an independent sibling completes and A reports the partial failure", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId); const calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    calls.push(turn.participantId);
    if (turn.messageId === root.messageId) return done("plan", [delegate("b"), delegate("c")]);
    if (turn.participantId === "b") return done("bad child", [delegate("nested", "c")]);
    return done("result");
  } });
  try { for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    const e = api.store.read(value.workspaceId, value.id).executions![0];
    // The failed step comes back to A once, then the round closes: plan, two members, disposition, closing.
    assert.deepEqual(calls, ["a", "b", "c", "a", "a"]); assert.equal(e.state, "failed"); assert.deepEqual(e.delegations.map(d => d.state), ["failed", "done"]);
    const current = api.store.read(value.workspaceId, value.id);
    const disposition = current.transport!.messages.find(m => m.id === e.dispositionMessageId)!;
    assert.match(disposition.text, /以下步骤失败/); assert.match(disposition.text, /b/); assert.deepEqual(disposition.addressedParticipantIds, ["a"]);
  } finally { await executor.stop(); }
})],
  ["a failed child only cancels dependent branches, and the reserved last call summarizes actual outcomes", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId, ["b", "c", "d"]), calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    calls.push(turn.participantId);
    if (turn.messageId === root.messageId) return done("plan", [delegate("b"), delegate("c"), delegate("d", "d", ["b"])]);
    if (turn.participantId === "b") return { ...done(""), state: "failed", code: "PROVIDER_FAILED" };
    return done("result");
  } });
  try { for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    const e = api.store.read(value.workspaceId, value.id).executions![0];
    // The disposition call sits between the members and the reserved closing summary.
    assert.deepEqual(calls, ["a", "b", "c", "a", "a"]); assert.equal(e.state, "failed"); assert.deepEqual(e.delegations.map(d => d.state), ["failed", "done", "cancelled"]);
    assert.match(api.store.read(value.workspaceId, value.id).transport!.messages.find(m => m.id === e.dispositionMessageId)!.text, /PROVIDER_FAILED/);
    // The dependent member never ran, so the round must list them as skipped with the real reason.
    const reasons = new Map(e.nonParticipation?.map(entry => [entry.participantId, entry.reason]));
    assert.match(reasons.get("d") ?? "", /所依赖的委派未执行/);
    assert.equal(e.nonParticipation?.some(entry => entry.participantId === "c") ?? false, false);
  } finally { await executor.stop(); }
})],
  ["cross-root waiting cycles are rejected before the new delegation batch starts", () => coordinationFixture(async ({ api, value, client }) => {
  // Simulate an existing snapshot with two frozen coordinators. Both started
  // before either issued its delegation; changing primary now will be guarded in P10.4.
  const root = await send(client, value.workspaceId), wait = held(), bWait = held(); let aCalls = 0, bCalls = 0;
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    if (turn.messageId === root.messageId) { aCalls++; await wait.promise; return done("plan", [delegate("to-b", "b")]); }
    if (turn.participantId === "b") { bCalls++; await bWait.promise; return done("need-a", [delegate("to-a", "a")]); }
    return done("result");
  } });
  try {
    await executor.tick();
    await api.update(value.workspaceId, value.id, v => { v.primaryParticipantId = "b"; v.primaryRevision = 1; }, "fixture.old-primary-change");
    await client.send(value.workspaceId, value.id, "independent-b", "independent", ["a", "d"], { routingVersion: 1, expectedPrimaryRevision: 1 }); await executor.tick();
    bWait.release(); await new Promise(resolve => setTimeout(resolve, 50)); wait.release(); await executor.idle();
    const current = api.store.read(value.workspaceId, value.id);
    assert.ok(current.transport!.messages.flatMap(m => m.attempts ?? []).some(a => a.code === "DELEGATION_WAIT_CYCLE"));
    assert.equal(aCalls, 1); assert.equal(bCalls, 1);
  } finally { wait.release(); bWait.release(); await executor.stop(); }
})],
  ["a rejected delegation plan gets one direct-answer retry and never loops", () => {
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", revision: 1, state: "active",
    budget: testExecutionBudget(1, 8, 0, 1000), delegations: [], resultMessageId: null, closingMessageId: null };
  const value: any = { primaryRevision: 0, participants: [{ id: "a", name: "A", enabled: true }], turns: [],
    executions: [execution], transport: { messages: [
      { id: "root", sequence: 1, text: "question", addressedParticipantIds: ["a", "b"], routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "a" },
        primaryRevision: 0, status: "succeeded", createdAt: new Date().toISOString() },
      { id: "first", sequence: 2, text: "I will delegate", internal: true, executionId: "x", addressedParticipantIds: ["a"], status: "failed", createdAt: new Date().toISOString() },
    ] } };
  const turn = (messageId: string) => ({ id: `turn-${messageId}`, messageId, participantId: "a", state: "failed" as const, executionId: "x", executionRevision: 1 });

  rejectMessageExecutionActions(value, turn("first") as any, "DELEGATION_WAIT_CYCLE", "first");
  assert.equal(value.transport.messages.find((message: any) => message.id === "first").internal, true, "a rejected plan is not exposed as a final reply");
  assert.equal(value.transport.messages.filter((message: any) => message.text.startsWith("Runtime拒绝本次分工：")).length, 1);
  assert.equal(execution.state, "active", "the coordinator gets one recovery call");

  value.transport.messages.push({ id: "second", sequence: 4, text: "direct answer", senderParticipantId: "a", executionId: "x",
    addressedParticipantIds: ["a"], status: "succeeded", createdAt: new Date().toISOString() });
  rejectMessageExecutionActions(value, turn("recovery") as any, "DELEGATION_WAIT_CYCLE", "second");
  assert.equal(value.transport.messages.filter((message: any) => message.text.startsWith("Runtime拒绝本次分工：")).length, 1, "the second rejection ends the round without another retry");
  assert.equal(execution.state, "failed");
  assert.equal(value.transport.messages.find((message: any) => message.id === "second").internal, undefined, "the best available answer remains visible");
}],
  ["paused and budget-waiting coordinated roots retain A's queue until explicit cancellation", () => coordinationFixture(async ({ api, value, client }) => {
  await send(client, value.workspaceId); let calls = 0;
  const executor = new ConversationExecutor(api, { async run() { calls++; return { ...done("needs user"), workOutput: { text: "needs user", disposition: "wait", actions: [] } }; } });
  try {
    await executor.tick(); await executor.idle();
    await client.send(value.workspaceId, value.id, "future", "future", ["a"]);
    await executor.tick(); await executor.idle(); assert.equal(calls, 1);
    await api.update(value.workspaceId, value.id, v => controlMessageExecution(v, v.executions![0].id, "cancel", v.executions![0].revision), "fixture.cancel");
    await executor.tick(); await executor.idle(); assert.equal(calls, 2);
  } finally { await executor.stop(); }
})],
  ["reserved summary budget waits without failing undispatched children and resumes only after an explicit allowance", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId); const calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    calls.push(turn.participantId);
    if (turn.messageId === root.messageId) { await api.update(value.workspaceId, value.id, v => { v.executions![0].budget.maxCalls = 3; }, "fixture.budget"); return done("plan", [delegate("b"), delegate("c")]); }
    return done("result");
  } });
  try {
    for (let i = 0; i < 5; i++) { await executor.tick(); await executor.idle(); }
    let e = api.store.read(value.workspaceId, value.id).executions![0];
    assert.deepEqual(calls, ["a", "b"]); assert.equal(e.state, "waiting"); assert.equal(e.waitingReason, "budget"); assert.equal(e.delegations[1].state, "queued");
    await api.update(value.workspaceId, value.id, v => controlMessageExecution(v, e.id, "resume", e.revision,
      { calls: 1, durationMs: 1000, target: { kind: "coordinator" } }), "fixture.allowance");
    for (let i = 0; i < 4; i++) { await executor.tick(); await executor.idle(); }
    e = api.store.read(value.workspaceId, value.id).executions![0]; assert.deepEqual(calls, ["a", "b", "c", "a"]); assert.equal(e.state, "completed"); assert.equal(e.budget.calls, 4);
  } finally { await executor.stop(); }
})],
  ["cancel waits for all child exits, preserves unknown, and never accepts a late delegation", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId), wait = held();
  const executor = new ConversationExecutor(api, { async run({ turn, signal }) {
    if (turn.messageId === root.messageId) return done("plan", [delegate("b"), delegate("c")]);
    await wait.promise;
    assert.equal(signal.aborted, true);
    return turn.participantId === "b" ? { ...done(""), state: "unknown", code: "EXIT_UNCONFIRMED" } : done("late", [delegate("forbidden", "b")]);
  } });
  try {
    await executor.tick(); await executor.idle(); await executor.tick(); await executor.tick();
    await api.update(value.workspaceId, value.id, v => controlMessageExecution(v, v.executions![0].id, "cancel", v.executions![0].revision), "fixture.cancel");
    await executor.tick(); let e = api.store.read(value.workspaceId, value.id).executions![0]; assert.equal(e.pendingControl, "cancel"); assert.equal(e.state, "active");
    wait.release(); await executor.idle();
    const current = api.store.read(value.workspaceId, value.id); e = current.executions![0];
    assert.equal(e.pendingControl, "cancel"); assert.notEqual(e.state, "completed"); assert.equal(e.delegations.length, 2); assert.equal(current.turns!.filter(t => t.state === "unknown").length, 1); assert.equal(current.transport!.queue.frozen, true);
  } finally { wait.release(); await assert.rejects(executor.stop(), /WAITING_RECONCILE/); }
})],
  ['two unstarted child steps can retry after an unstarted summary without replaying the coordinator plan', () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId);
  let repaired = false, plans = 0;
  const replies: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    if (turn.messageId === root.messageId) { plans++; return done('plan', [delegate('b'), delegate('c')]); }
    if (!repaired) return { state: 'failed', code: 'preflight', text: '', unspawned: true, startedAt: null, endedAt: new Date().toISOString() };
    replies.push(turn.participantId); return done('result');
  } });
  try {
    for (let i = 0; i < 6; i++) { await executor.tick(); await executor.idle(); }
    const previous = api.store.read(value.workspaceId, value.id).executions![0];
    assert.equal(previous.state, 'failed');
    repaired = true;
    for (const edge of previous.delegations) await client.command(value.workspaceId, value.id, { kind: 'retry', messageId: edge.dispatchMessageId! }, undefined, api.store.read(value.workspaceId, value.id).revision);
    for (let i = 0; i < 6; i++) { await executor.tick(); await executor.idle(); }
    const after = api.store.read(value.workspaceId, value.id).executions![0];
    assert.equal(after.state, 'completed'); assert.notEqual(after.closingMessageId, previous.closingMessageId);
    assert.equal(plans, 1); assert.deepEqual(replies.sort(), ['a', 'b', 'c']);
  } finally { await executor.stop(); }
})],
  ["with coordination off B and C receive the same message concurrently even after the switch is turned back on", () => coordinationFixture(async ({ api, value, client }) => {
  const command = (enabled: boolean, revision: number) => client.command(value.workspaceId, value.id, { kind: "coordination.set", enabled }, `set-${enabled}`, revision);
  const off = await command(false, value.revision);
  const root = await client.send(value.workspaceId, value.id, "answer independently", "both", ["b", "c"], { routingVersion: 1, expectedPrimaryRevision: 0, expectedPrimaryCoordination: false });
  await command(true, root.revision);
  assert.equal((await client.show(value.workspaceId, value.id)).primaryCoordination, true);
  await assert.rejects(client.send(value.workspaceId, value.id, "stale preview", "stale", ["b"], { expectedPrimaryCoordination: false }), /COORDINATION_SETTING_CHANGED/);
  assert.ok(off.revision < root.revision);
  const barrier = held(), calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) { calls.push(turn.participantId); await barrier.promise; return done(`reply-${turn.participantId}`); } });
  try {
    await executor.tick(); await executor.tick();
    assert.deepEqual([...calls].sort(), ["b", "c"]);
    barrier.release(); await executor.idle(); await executor.tick(); await executor.idle();
    const stored = api.store.read(value.workspaceId, value.id);
    const message = stored.transport!.messages.find(item => item.id === root.messageId)!;
    assert.equal(message.routing?.mode, "direct");
    assert.equal(message.status, "succeeded");
    assert.deepEqual(message.effectiveParticipantIds, ["b", "c"]);
    assert.deepEqual(stored.transport!.messages.filter(item => item.senderParticipantId).map(item => item.text).sort(), ["reply-b", "reply-c"]);
    assert.deepEqual(stored.executions!.map(item => [item.ownerParticipantId, item.state]).sort(), [["b", "completed"], ["c", "completed"]]);
  } finally { barrier.release(); await executor.stop(); }
})],
  ["with coordination on a single @B is answered directly by B", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId, ["b"]), calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    calls.push(turn.participantId);
    return done(`reply-${turn.participantId}`);
  } });
  try {
    for (let i = 0; i < 3; i++) { await executor.tick(); await executor.idle(); }
    assert.deepEqual(calls, ["b"]);
    const stored = api.store.read(value.workspaceId, value.id);
    assert.deepEqual(stored.transport!.messages[0].addressedParticipantIds, ["b"]);
    assert.equal(stored.transport!.messages[0].routing?.mode, "direct");
    assert.deepEqual(stored.executions!.map(item => [item.ownerParticipantId, item.state]), [["b", "completed"]]);
  } finally { await executor.stop(); }
})],
  ["removing B from a queued direct message cancels only its B delivery", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId, ["b", "c"]);
  await client.command(value.workspaceId, value.id, { kind: "member.remove", participantId: "b", pendingMessages: { kind: "cancel" } }, "remove", root.revision);
  const calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) { calls.push(turn.participantId); return done("reply C"); } });
  try {
    await executor.tick(); await executor.idle();
    assert.deepEqual(calls, ["c"]);
    assert.deepEqual(api.store.read(value.workspaceId, value.id).transport!.messages[0].deliveries!.map(d => [d.participantId, d.state]), [["b", "cancelled"], ["c", "succeeded"]]);
  } finally { await executor.stop(); }
}, { primaryCoordination: false })],
  ["retry of a partially summarized round goes to the current primary once and only missing work can be delegated", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId);
  const read = () => api.store.read(value.workspaceId, value.id);
  const recipients: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn, context }) {
    recipients.push(turn.participantId);
    if (turn.messageId === root.messageId) return done("plan", [delegate("b"), delegate("c")]);
    if (turn.participantId === "c") return { ...done(""), state: "failed", code: "timeout" };
    if (turn.participantId === "d") {
      assert.ok(context.messages.some(m => m.text === "b's finding"));
      assert.ok(context.messages.some(m => m.text === "partial answer"));
    }
    return done(turn.participantId === "b" ? "b's finding" : "partial answer");
  } });
  try {
    for (let i = 0; i < 7; i++) { await executor.tick(); await executor.idle(); }
    const prior = read().executions![0]; assert.equal(prior.state, "failed");
    await api.update(value.workspaceId, value.id, v => { v.primaryParticipantId = "d"; v.primaryRevision++; v.primaryCoordination = false; }, "fixture.primary");
    const retry = (key: string) => client.command(value.workspaceId, value.id, { kind: "execution.retryCoordinated", executionId: prior.id }, key, read().revision);
    const first = await retry("again"); assert.equal((await retry("double-click")).messageId, first.messageId);
    const msg = read().transport!.messages.find(m => m.id === first.messageId)!;
    assert.deepEqual(msg.effectiveParticipantIds, ["d"]); assert.deepEqual(msg.addressedParticipantIds, ["d", "c"]);
    recipients.length = 0; await executor.tick(); await executor.idle(); assert.deepEqual(recipients, ["d"]);
    assert.equal(read().executions![0].resultMessageId, prior.resultMessageId);
  } finally { await executor.stop(); }
})],
  ["if the missing contributor has since left, the primary can complete the retry alone", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId, ["c", "d"]);
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    if (turn.messageId === root.messageId) return done("plan", [delegate("c"), delegate("d")]);
    return turn.participantId === "c" ? { ...done(""), state: "failed", code: "timeout" } : done("answer");
  } });
  try {
    for (let i = 0; i < 5; i++) { await executor.tick(); await executor.idle(); }
    const read = () => api.store.read(value.workspaceId, value.id);
    const removed = read().executions![0].id;
    await client.command(value.workspaceId, value.id, { kind: "member.remove", participantId: "c", pendingMessages: { kind: "cancel" } }, "remove-c", read().revision);
    const retry = await client.command(value.workspaceId, value.id, { kind: "execution.retryCoordinated", executionId: removed }, "retry", read().revision);
    await executor.tick(); await executor.idle();
    const e = read().executions!.find(e => e.rootMessageId === retry.messageId)!;
    assert.equal(e.ownerParticipantId, "a"); assert.equal(e.state, "completed");
  } finally { await executor.stop(); }
})],
  ["a peer coordinates its own round, delegates and summarizes, then keeps the retry after settings change", () => coordinationFixture(async ({ api, value, client }) => {
  const read = () => api.store.read(value.workspaceId, value.id);
  const root = await client.send(value.workspaceId, value.id, "compare", "peer", ["b", "c"], { routingVersion: 2, coordinatorParticipantId: "c", expectedPrimaryRevision: 0 });
  const calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    calls.push(turn.participantId);
    if (turn.messageId === root.messageId) return done("my analysis", [delegate("b")]);
    if (turn.participantId === "b") return { ...done(""), state: "failed", code: "timeout" };
    return done("my conclusion");
  } });
  try {
    for (let i = 0; i < 5; i++) { await executor.tick(); await executor.idle(); }
    assert.deepEqual(calls, ["c", "b", "c", "c"]);
    const execution = read().executions![0]; assert.equal(execution.state, "failed");
    await client.command(value.workspaceId, value.id, { kind: "coordination.set", enabled: true }, "switch", read().revision);
    const retry = await client.command(value.workspaceId, value.id, { kind: "execution.retryCoordinated", executionId: execution.id }, "retry", read().revision);
    const msg = read().transport!.messages.find(m => m.id === retry.messageId)!;
    assert.deepEqual(msg.addressedParticipantIds, ["c", "b"]); assert.deepEqual(msg.effectiveParticipantIds, ["c"]);
    assert.deepEqual(msg.routing, read().transport!.messages[0].routing);
    await executor.tick(); await executor.idle(); assert.deepEqual(calls, ["c", "b", "c", "c", "c"]);
  } finally { await executor.stop(); }
}, { primaryCoordination: false })],
  ["a failed child is handed back once and the coordinator can take the step over in the same round", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId), calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn, context }) {
    calls.push(`${turn.participantId}:${turn.delegationId ?? "root"}`);
    if (turn.messageId === root.messageId) return done("plan", [delegate("b")]);
    const text = context.messages.find(m => m.id === turn.messageId)?.text ?? "";
    if (text.startsWith("以下步骤失败")) return done("taking over", [{ kind: "task.rework", taskId: "b", request: "do it myself", ownerParticipantId: "a", expectedTaskRevision: 1 }]);
    if (turn.participantId === "b") return { ...done(""), state: "failed", code: "timeout" };
    return done("result");
  } });
  try {
    for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    const execution = api.store.read(value.workspaceId, value.id).executions![0];
    assert.deepEqual(calls.filter(call => call.startsWith("a:")), ["a:root", "a:root", "a:b", "a:root"], "A plans, disposes, runs the taken-over step and closes");
    assert.equal(execution.delegations.find(d => d.id === "b")!.ownerParticipantId, "a");
    assert.equal(execution.delegations.find(d => d.id === "b")!.state, "done");
    assert.equal(execution.state, "completed");
  } finally { await executor.stop(); }
})],
]));

for (const partial of [false, true]) test(`selected members each contribute once when a v2 coordinator ${partial ? "assigns only one member" : "answers hello without assignments"}`, () => coordinationFixture(async ({ api, value, client }) => {
  const selected = partial ? ["a", "b", "c"] : ["a", "b", "c", "d"];
  const root = await client.send(value.workspaceId, value.id, "hello", "group-hello", selected, { routingVersion: 2, expectedPrimaryRevision: 0 });
  const calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn, context }) {
    calls.push(turn.participantId);
    if (turn.messageId === root.messageId) return done("Hello!", partial ? [delegate("custom", "b")] : []);
    if (turn.delegationId) {
      assert.ok(context.messages.some(m => m.id === root.messageId && m.text === "hello"));
      return done(`reply-${turn.participantId}`);
    }
    for (const id of selected.slice(1)) assert.ok(context.messages.some(m => m.text === `reply-${id}`));
    return done("summary");
  } });
  try {
    for (let i = 0; i < 5; i++) { await executor.tick(); await executor.idle(); }
    const execution = api.store.read(value.workspaceId, value.id).executions![0];
    assert.deepEqual(calls.slice(1, -1).sort(), selected.slice(1));
    assert.deepEqual([calls[0], calls.at(-1)], ["a", "a"]);
    assert.equal(execution.state, "completed"); assert.ok(execution.closingMessageId);
    assert.deepEqual(execution.nonParticipation, []);
    if (partial) assert.equal(execution.delegations.find(d => d.ownerParticipantId === "b")?.request, "work-custom");
  } finally { await executor.stop(); }
}));

test("conversation coordination execution scenarios (part 3)", groupedScenarios([
  ["parallel members each get the remaining duration and leave time for the coordinator's summary", () => coordinationFixture(async ({ api, value, client }) => {
  // A short request, so the summary's share decides the members' limit.
  await client.command(value.workspaceId, value.id, { kind: "request.duration.set", durationMs: 300000 }, "short", api.store.read(value.workspaceId, value.id).revision);
  const root = await send(client, value.workspaceId), gate = held();
  const members: Array<{ id: string; limit: number }> = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    if (turn.messageId === root.messageId) return { ...done("plan", [delegate("b"), delegate("c")]), startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:13Z" };
    if (turn.delegationId) {
      members.push({ id: turn.participantId, limit: turn.durationLimitMs! });
      await gate.promise;
    }
    return done("result");
  } });
  try {
    await executor.tick(); await executor.idle();
    await executor.tick(); await executor.tick();
    assert.deepEqual(members.map(m => m.id), ["b", "c"]);
    // Members run side by side, so each may use the rest of the request's time, minus the summary's share.
    // The second claim happens a little later, so it also gives up the first call's running milliseconds.
    assert.ok(members[1].limit <= members[0].limit);
    assert.ok(members[0].limit - members[1].limit < 2000, `${members[0].limit} vs ${members[1].limit}`);
    assert.ok(members[0].limit > 140000 && members[0].limit <= 287000 - 45000, String(members[0].limit));
  } finally { gate.release(); await executor.stop(); }
})],
  ["granting more time after children settle dispatches only the actual summary", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId), calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    calls.push(turn.messageId);
    if (turn.messageId === root.messageId) return done("plan", [delegate("b"), delegate("c")]);
    if (turn.participantId === "c") await api.update(value.workspaceId, value.id, v => { v.executions![0].budget.elapsedMs = DEFAULT_REQUEST_DURATION_MS; }, "fixture.exhausted");
    return done("result");
  } });
  try {
    for (let i = 0; i < 5; i++) { await executor.tick(); await executor.idle(); }
    const waiting = api.store.read(value.workspaceId, value.id).executions![0];
    assert.equal(waiting.waitingReason, "budget");
    await api.update(value.workspaceId, value.id, v => controlMessageExecution(v, waiting.id, "resume", waiting.revision, { calls: 0, durationMs: 300000 }), "fixture.allowance");
    for (let i = 0; i < 3; i++) { await executor.tick(); await executor.idle(); }
    const result = api.store.read(value.workspaceId, value.id).executions![0];
    assert.equal(result.state, "completed");
    assert.deepEqual(calls.slice(3), [result.closingMessageId]);
  } finally { await executor.stop(); }
})],
  ["calls running side by side are charged once against the request's time", async () => {
  const { settleMessageExecution } = await import("../packages/runtime/src/conversations/message-executions.js");
  const at = (s: number) => new Date(Date.UTC(2026, 10, 30, 6, 0, s)).toISOString();
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", revision: 1, state: "failed", budget: testExecutionBudget(0, 8, 0, 300000), delegations: [] };
  const value: any = { executions: [execution], turns: [], transport: { messages: [] } };
  const settle = (start: number, end: number) => settleMessageExecution(value, { executionId: "x" } as any, "succeeded", null, undefined, undefined, (end - start) * 1000, { startedAt: at(start), endedAt: at(end) });
  settle(0, 57);                 // coordinator opening
  settle(58, 90); settle(58, 97); settle(58, 119);   // three members in parallel
  assert.equal(execution.budget.elapsedMs, (57 + 61) * 1000, "wall-clock time, not the sum of the three members");
  settle(120, 188);              // summary
  assert.equal(execution.budget.elapsedMs, (57 + 61 + 68) * 1000);
  // A call without timestamps is charged its own duration, as before.
  settleMessageExecution(value, { executionId: "x" } as any, "succeeded", null, undefined, undefined, 5000);
  assert.equal(execution.budget.elapsedMs, (57 + 61 + 68 + 5) * 1000);
}],
  ["requests run up to 30 minutes by default, a new setting applies to later requests, and each call may use the request's remaining time", () => coordinationFixture(async ({ api, value, client }) => {
  assert.equal(api.store.read(value.workspaceId, value.id).requestDurationMs, undefined, "nothing chosen: the default applies");
  const root = await send(client, value.workspaceId), limits: number[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    limits.push(turn.durationLimitMs!);
    return turn.messageId === root.messageId ? done("plan", [delegate("b")]) : done("result");
  } });
  try {
    await executor.tick(); await executor.idle(); await executor.tick(); await executor.idle();
    const execution = api.store.read(value.workspaceId, value.id).executions![0];
    assert.equal(execution.budget.maxDurationMs, 1800000);
    assert.deepEqual(limits.slice(0, 2), [1800000, 1680000], "a call may use the request's remaining time; the summary keeps its share");
    // Changing the setting does not touch a request that already started.
    await client.command(value.workspaceId, value.id, { kind: "request.duration.set", durationMs: 300000 }, "shorter", api.store.read(value.workspaceId, value.id).revision);
    assert.equal(api.store.read(value.workspaceId, value.id).executions![0].budget.maxDurationMs, 1800000);
    assert.equal(api.store.read(value.workspaceId, value.id).requestDurationMs, 300000);
    await client.command(value.workspaceId, value.id, { kind: "request.duration.set", durationMs: 1800000 }, "reset", api.store.read(value.workspaceId, value.id).revision);
    assert.equal(api.store.read(value.workspaceId, value.id).requestDurationMs, undefined, "back to the default");
  } finally { await executor.stop(); }
})],
  ["when no member step can get time after the summary's share, the request waits for more time instead of hanging", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId, ["b", "c"]), calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    calls.push(turn.participantId);
    if (turn.messageId === root.messageId) {
      await api.update(value.workspaceId, value.id, v => { v.executions![0].budget.elapsedMs = DEFAULT_REQUEST_DURATION_MS - 40000; }, "fixture.nearly-spent");
      return done("plan", [delegate("b"), delegate("c")]);
    }
    return done("result");
  } });
  try {
    for (let i = 0; i < 3; i++) { await executor.tick(); await executor.idle(); }
    const execution = api.store.read(value.workspaceId, value.id).executions![0];
    assert.deepEqual(calls, ["a"]);
    assert.equal(execution.state, "waiting"); assert.equal(execution.waitingReason, "budget");
    // Only time ran out: adding time alone is accepted; adding nothing is not.
    await assert.rejects(client.command(value.workspaceId, value.id, { kind: "execution.control", executionId: execution.id, action: "resume", expectedExecutionRevision: execution.revision, allowance: { calls: 0, durationMs: 0 } }, "nothing", api.store.read(value.workspaceId, value.id).revision));
    await client.command(value.workspaceId, value.id, { kind: "execution.control", executionId: execution.id, action: "resume", expectedExecutionRevision: execution.revision, allowance: { calls: 0, durationMs: 300000 } }, "time", api.store.read(value.workspaceId, value.id).revision);
    for (let i = 0; i < 5; i++) { await executor.tick(); await executor.idle(); }
    const resumed = api.store.read(value.workspaceId, value.id).executions![0];
    assert.equal(resumed.budget.maxCalls, 12); assert.equal(resumed.budget.maxDurationMs, DEFAULT_REQUEST_DURATION_MS + 300000);
    assert.deepEqual(calls, ["a", "b", "c", "a"]); assert.equal(resumed.state, "completed");
  } finally { await executor.stop(); }
})],
  ["a step dropped with its dependency reports that reason instead of the coordinator's choice", () => coordinationFixture(async ({ api, value, client }) => {
  await api.update(value.workspaceId, value.id, (v: any) => {
    for (const id of ["e", "f", "g"]) v.participants.push({ ...structuredClone(v.participants[1]), id, name: id });
  }, "fixture.dependent-members");
  await client.command(value.workspaceId, value.id, { kind: "participation.set", enabled: true }, "auto", (await client.show(value.workspaceId, value.id)).revision);
  const root = await client.command(value.workspaceId, value.id, { kind: "send", text: "compare", participantIds: ["b", "c", "d", "e", "f", "g"], routingVersion: 2, expectedPrimaryRevision: 0, expectedPrimaryCoordination: true, expectedCoordinatorAutoParticipation: true } as any, "dependent-root");
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    if (turn.messageId === root.messageId) return done("plan", [
      ...["b", "c", "d", "e"].map(id => delegate(id)), delegate("f"), delegate("g", "g", ["f"]),
    ]);
    return done(`reply-${turn.participantId}`);
  } });
  try {
    for (let i = 0; i < 10; i++) { await executor.tick(); await executor.idle(); }
    const execution = api.store.read(value.workspaceId, value.id).executions![0];
    const reasons = new Map(execution.nonParticipation?.map(entry => [entry.participantId, entry.reason]));
    assert.match(reasons.get("f") ?? "", /上限/);
    assert.match(reasons.get("g") ?? "", /所依赖的委派未执行/);
  } finally { await executor.stop(); }
})],
  ["an assigned reviewer that never ran is reported as an unexecuted review", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await client.command(value.workspaceId, value.id, { kind: "send", text: "compare", participantIds: ["b", "c"], routingVersion: 1, expectedPrimaryRevision: 0, expectedPrimaryCoordination: true } as any, "review-root");
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    if (turn.messageId === root.messageId) return done("plan", [{ ...delegate("b"), reviewerParticipantId: "c" }]);
    if (turn.delegationId === "b") return { ...done("failed"), state: "failed" as const, code: "timeout" };
    return done(`reply-${turn.participantId}`);
  } });
  try {
    for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    const execution = api.store.read(value.workspaceId, value.id).executions![0];
    const reviewer = execution.nonParticipation?.find(entry => entry.participantId === "c");
    assert.match(reviewer?.reason ?? "", /复核未执行/);
  } finally { await executor.stop(); }
})],
  ["auto participation caps a round at four distinct members and records the dropped candidate", () => coordinationFixture(async ({ api, value, client }) => {
  await api.update(value.workspaceId, value.id, (v: any) => {
    for (const id of ["e", "f"]) v.participants.push({ ...structuredClone(v.participants[1]), id, name: id });
  }, "fixture.more-members");
  await client.command(value.workspaceId, value.id, { kind: "participation.set", enabled: true }, "auto", (await client.show(value.workspaceId, value.id)).revision);
  const root = await client.command(value.workspaceId, value.id, { kind: "send", text: "compare", participantIds: ["b", "c", "d", "e", "f"], routingVersion: 2, expectedPrimaryRevision: 0, expectedPrimaryCoordination: true, expectedCoordinatorAutoParticipation: true } as any, "cap-root");
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    if (turn.messageId === root.messageId) return done("plan", ["b", "c", "d", "e", "f"].map(id => delegate(id)));
    return done(`reply-${turn.participantId}`);
  } });
  try {
    for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    const execution = api.store.read(value.workspaceId, value.id).executions![0];
    assert.deepEqual(execution.delegations.map(d => d.ownerParticipantId), ["b", "c", "d", "e"]);
    assert.equal(execution.state, "completed");
    assert.deepEqual(execution.nonParticipation?.map(p => p.participantId), ["f"]);
    assert.match(execution.nonParticipation![0].reason, /上限/);
  } finally { await executor.stop(); }
})],
  ["a waiting child can be continued while a sibling call is still running", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId), release = held(), calls: Parameters<ConversationTurnRunner["run"]>[0][] = [];
  let bCalls = 0, cStarted!: () => void;
  const siblingStarted = new Promise<void>(resolve => cStarted = resolve);
  const executor = new ConversationExecutor(api, { async run(input) {
    calls.push(input);
    if (input.turn.messageId === root.messageId) {
      const actions = [delegate("b"), delegate("c")].map(({ dependsOn: _empty, ...action }) => action);
      const workOutput = readConversationWorkOutput(JSON.stringify({ text: "plan", disposition: "done", actions }), true);
      return { ...done(workOutput.text), workOutput };
    }
    if (input.turn.delegationId === "b") {
      bCalls++;
      if (bCalls === 1) await siblingStarted;
      return bCalls === 1 ? { ...done("need info"), workOutput: { text: "need info", disposition: "wait" as const, actions: [] } } : done("b resumed");
    }
    cStarted(); await release.promise; return done("c done");
  } });
  try {
    await executor.tick(); await executor.idle();
    for (let i = 0; i < 6; i++) { await executor.tick(); await new Promise(resolve => setTimeout(resolve, 15)); }
    let current = api.store.read(value.workspaceId, value.id), execution = current.executions![0];
    assert.equal(execution.state, "waiting"); assert.equal(execution.waitingReason, "user");
    const waitingEdge = execution.delegations.find(edge => edge.id === "b")!;
    assert.ok(waitingEdge.resultMessageId); assert.equal(waitingEdge.dispatchMessageId, null);
    assert.ok((current.turns ?? []).some(turn => turn.delegationId === "c" && ["starting", "running"].includes(turn.state)));
    await client.command(value.workspaceId, value.id, { kind: "execution.control", executionId: execution.id, action: "resume", expectedExecutionRevision: execution.revision, text: "b answer" }, "continue-b", current.revision);
    current = api.store.read(value.workspaceId, value.id); execution = current.executions![0];
    assert.equal(execution.state, "active");
    assert.ok(execution.delegations.find(edge => edge.id === "b")!.dispatchMessageId);
    assert.ok((current.turns ?? []).some(turn => turn.delegationId === "c" && ["starting", "running"].includes(turn.state)));
    for (let i = 0; i < 4; i++) { await executor.tick(); await new Promise(resolve => setTimeout(resolve, 15)); }
    const resumed = calls.filter(call => call.turn.delegationId === "b")[1];
    assert.ok(resumed); assert.ok(resumed.context.messages.some(message => message.text === "b answer"));
    release.release(); await executor.idle();
    for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    assert.equal(api.store.read(value.workspaceId, value.id).executions![0].state, "completed");
  } finally { release.release(); await executor.stop(); }
})],
  ["a wait before planning cannot freeze generic reasons over the round's real cap and dependency", () => coordinationFixture(async ({ api, value, client }) => {
  await api.update(value.workspaceId, value.id, (v: any) => {
    for (const id of ["e", "f", "g"]) v.participants.push({ ...structuredClone(v.participants[1]), id, name: id });
  }, "fixture.wait-members");
  await client.command(value.workspaceId, value.id, { kind: "participation.set", enabled: true }, "auto", (await client.show(value.workspaceId, value.id)).revision);
  await client.command(value.workspaceId, value.id, { kind: "send", text: "compare", participantIds: ["b", "c", "d", "e", "f", "g"], routingVersion: 2, expectedPrimaryRevision: 0, expectedPrimaryCoordination: true, expectedCoordinatorAutoParticipation: true } as any, "wait-root");
  let plans = 0;
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    if (turn.participantId === "a" && !turn.delegationId) {
      if (!plans++) return { ...done("needs more"), workOutput: { text: "needs more", disposition: "wait" as const, actions: [] } };
      return done("plan", [...["b", "c", "d", "e"].map(id => delegate(id)), delegate("f"), delegate("g", "g", ["f"])]);
    }
    return done(`reply-${turn.participantId}`);
  } });
  try {
    await executor.tick(); await executor.idle();
    const waiting = api.store.read(value.workspaceId, value.id).executions![0];
    assert.equal(waiting.state, "waiting");
    await client.command(value.workspaceId, value.id, { kind: "execution.control", executionId: waiting.id, action: "resume", expectedExecutionRevision: waiting.revision, text: "补充：按比较的方式处理" }, "supplement", (await client.show(value.workspaceId, value.id)).revision);
    for (let i = 0; i < 12; i++) { await executor.tick(); await executor.idle(); }
    const execution = api.store.read(value.workspaceId, value.id).executions![0];
    const reasons = new Map(execution.nonParticipation?.map(entry => [entry.participantId, entry.reason]));
    assert.match(reasons.get("f") ?? "", /上限/);
    assert.match(reasons.get("g") ?? "", /所依赖的委派未执行/);
    assert.doesNotMatch(reasons.get("f") ?? "", /无需参与/);
    assert.ok(["completed", "failed"].includes(execution.state));
  } finally { await executor.stop(); }
})],
  ["a reviewer that started and failed is not recorded as never having run", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await client.command(value.workspaceId, value.id, { kind: "send", text: "compare", participantIds: ["b", "c"], routingVersion: 1, expectedPrimaryRevision: 0, expectedPrimaryCoordination: true } as any, "review-fail-root");
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    if (turn.messageId === root.messageId) return done("plan", [{ ...delegate("b"), reviewerParticipantId: "c" }]);
    if (turn.delegationId === "b" && !turn.reviewTask) return done("result-b");
    return { ...done(""), state: "failed" as const, code: "PROVIDER_FAILED", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
  } });
  try {
    for (let i = 0; i < 10; i++) { await executor.tick(); await executor.idle(); }
    const execution = api.store.read(value.workspaceId, value.id).executions![0];
    assert.equal(execution.delegations[0].state, "failed");
    assert.equal(execution.nonParticipation?.some(entry => entry.participantId === "c") ?? false, false);
    assert.equal(execution.state, "failed");
  } finally { await executor.stop(); }
})],
  ["a cancelled delegated step resumes without inheriting cancelled history from the member session", () => coordinationFixture(async ({ api, value, client }) => {
  await api.update(value.workspaceId, value.id, v => {
    v.transport!.messages.push(
      { id: "old-step", sequence: v.transport!.messages.length + 1, text: "old step", addressedParticipantIds: ["b"], primaryRevision: 0, status: "cancelled", internal: true },
      { id: "old-other", sequence: v.transport!.messages.length + 1, text: "old other", addressedParticipantIds: ["c"], primaryRevision: 0, status: "cancelled", internal: true });
    (v.turns ??= []).push({ id: "old-turn", messageId: "old-step", participantId: "b", workItemId: null, channel: "control", epoch: 1, configRevision: 0,
      profileHash: "a".repeat(64), profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" }, state: "cancelled", inputMessageIds: ["old-other"] });
  }, "fixture.stale-history");
  await client.command(value.workspaceId, value.id, { kind: "participation.set", enabled: true }, "auto", (await client.show(value.workspaceId, value.id)).revision);
  const root = await client.command(value.workspaceId, value.id, { kind: "send", text: "plan teams", participantIds: ["b", "c"], routingVersion: 2, expectedPrimaryRevision: 0, expectedPrimaryCoordination: true, expectedCoordinatorAutoParticipation: true } as any, "auto-recovery-root");
  let bCalls = 0, recoveryId = "";
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    if (turn.messageId === root.messageId) return done("plan", [delegate("b-step", "b")]);
    if (turn.participantId === "b" && turn.delegationId === "b-step") {
      bCalls++;
      if (bCalls === 1) return { state: "cancelled" as const, code: "CANCELLED_SESSION_REUSABLE", text: "", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
      recoveryId = turn.messageId;
      return done("b result");
    }
    return done("summary");
  } });
  try {
    for (let i = 0; i < 6; i++) { await executor.tick(); await executor.idle(); }
    let current = api.store.read(value.workspaceId, value.id), execution = current.executions![0];
    assert.equal(execution.state, "paused");
    const recovery = current.transport!.messages.find(m => m.executionId === execution.id && m.text.includes("恢复后的继续调用"))!;
    assert.ok(recovery);
    assert.equal(recovery.inputMessageIds?.includes("old-other") ?? false, false, "resumed call inputs exclude cancelled history from earlier executions");
    await api.update(value.workspaceId, value.id, v => controlMessageExecution(v, v.executions![0].id, "resume", v.executions![0].revision), "fixture.resume");
    for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    current = api.store.read(value.workspaceId, value.id); execution = current.executions![0];
    assert.equal(bCalls, 2, "the resumed member call starts instead of failing HISTORY_SCOPE_DENIED");
    assert.equal(execution.state, "completed");
    assert.equal(current.transport!.messages.find(m => m.id === recoveryId)!.attempts?.at(-1)?.code ?? null, null);
  } finally { await executor.stop(); }
})],
  ["repeated cancellations and resumes keep the original delegation assignment in context", () => coordinationFixture(async ({ api, value, client }) => {
  await client.command(value.workspaceId, value.id, { kind: "participation.set", enabled: true }, "auto", (await client.show(value.workspaceId, value.id)).revision);
  const root = await client.command(value.workspaceId, value.id, { kind: "send", text: "plan teams", participantIds: ["b", "c"], routingVersion: 2, expectedPrimaryRevision: 0, expectedPrimaryCoordination: true, expectedCoordinatorAutoParticipation: true } as any, "double-resume-root");
  const dispatches: string[] = [], contexts: string[][] = [];
  const executor = new ConversationExecutor(api, { async run({ turn, context }) {
    if (turn.messageId === root.messageId) return done("plan", [delegate("b-step", "b")]);
    if (turn.participantId === "b" && turn.delegationId === "b-step") {
      dispatches.push(turn.messageId);
      contexts.push((context?.messages ?? []).map(message => message.text));
      if (dispatches.length <= 2) return { state: "cancelled" as const, code: "CANCELLED_SESSION_REUSABLE", text: "", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
      return done("b result");
    }
    return done("summary");
  } });
  try {
    for (let i = 0; i < 6; i++) { await executor.tick(); await executor.idle(); }
    let current = api.store.read(value.workspaceId, value.id), execution = current.executions![0];
    assert.equal(execution.state, "paused");
    await api.update(value.workspaceId, value.id, v => controlMessageExecution(v, v.executions![0].id, "resume", v.executions![0].revision), "fixture.resume-double-1");
    for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    current = api.store.read(value.workspaceId, value.id); execution = current.executions![0];
    assert.equal(execution.state, "paused");
    const recoveries = current.transport!.messages.filter(message => message.executionId === execution.id && message.text.includes("恢复后的继续调用"));
    assert.equal(recoveries.length, 2);
    assert.ok(recoveries[1]!.inputMessageIds?.includes(dispatches[0]!), "second recovery retains the first cancelled dispatch");
    await api.update(value.workspaceId, value.id, v => controlMessageExecution(v, v.executions![0].id, "resume", v.executions![0].revision), "fixture.resume-double-2");
    for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    current = api.store.read(value.workspaceId, value.id); execution = current.executions![0];
    assert.equal(execution.state, "waiting"); assert.equal(execution.waitingReason, "budget");
    await api.update(value.workspaceId, value.id, v => controlMessageExecution(v, v.executions![0].id, "resume", v.executions![0].revision,
      { calls: 2, durationMs: 0, target: { kind: "member", participantId: "b" } }), "fixture.resume-budget");
    for (let i = 0; i < 4; i++) { await executor.tick(); await executor.idle(); }
    current = api.store.read(value.workspaceId, value.id); execution = current.executions![0];
    assert.equal(dispatches.length, 3);
    assert.equal(execution.state, "completed");
    assert.ok(contexts[2]!.includes("work-b-step"), "the second resumed call still sees the original delegation request");
  } finally { await executor.stop(); }
})],
  ["a member whose started step is taken over stays recorded as having taken part", () => coordinationFixture(async ({ api, value, client }) => {
  await client.command(value.workspaceId, value.id, { kind: "participation.set", enabled: true }, "auto", (await client.show(value.workspaceId, value.id)).revision);
  const root = await client.command(value.workspaceId, value.id, { kind: "send", text: "compare", participantIds: ["b", "c"], routingVersion: 2, expectedPrimaryRevision: 0, expectedPrimaryCoordination: true, expectedCoordinatorAutoParticipation: true } as any, "takeover-root");
  const executor = new ConversationExecutor(api, { async run({ conversation, turn }) {
    if (turn.messageId === root.messageId) return done("plan", [delegate("b-step", "b")]);
    if (turn.participantId === "b") return { state: "failed" as const, code: "PROVIDER_FAILED", text: "", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
    const text = conversation.transport?.messages.find(m => m.id === turn.messageId)?.text ?? "";
    if (!turn.delegationId && text.startsWith("以下步骤失败")) return done("taking over", [{ kind: "task.rework", taskId: "b-step", request: "do it myself", ownerParticipantId: "a", expectedTaskRevision: 1 }]);
    return turn.delegationId ? done("taken over result") : done("summary");
  } });
  try {
    for (let i = 0; i < 12; i++) { await executor.tick(); await executor.idle(); }
    const execution = api.store.read(value.workspaceId, value.id).executions![0];
    assert.equal(execution.state, "completed");
    assert.equal(execution.delegations[0].takenOverBy, "a");
    assert.equal(execution.nonParticipation?.some(entry => entry.participantId === "b") ?? false, false, "an actually started member is never listed as skipped");
    assert.match(execution.nonParticipation?.find(entry => entry.participantId === "c")?.reason ?? "", /协调者判断该成员无需参与/);
  } finally { await executor.stop(); }
})],
  ["a completed round retries a member whose unstarted dispatch was taken over", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId);
  const read = () => api.store.read(value.workspaceId, value.id);
  let bCalls = 0;
  const executor = new ConversationExecutor(api, { async run({ turn, context }) {
    const text = context.messages.find(m => m.id === turn.messageId)?.text ?? "";
    if (turn.messageId === root.messageId) return done("plan", [delegate("b")]);
    if (turn.participantId === "b") {
      bCalls++;
      return bCalls === 1 ? { ...done(""), state: "failed" as const, code: "PROVIDER_PREPARE_FAILED", unspawned: true, startedAt: null } : done("b result");
    }
    if (text.startsWith("以下步骤失败")) return done("taking over", [{ kind: "task.rework", taskId: "b", request: "do it myself", ownerParticipantId: "a", expectedTaskRevision: 1 }]);
    if (text.startsWith("请本轮协调成员重试未启动的成员分工")) return done("retry plan", [delegate("b")]);
    if (turn.delegationId === "b") return done("taken over result");
    return done("final summary");
  } });
  try {
    for (let i = 0; i < 10; i++) { await executor.tick(); await executor.idle(); }
    const completed = read().executions![0];
    assert.equal(completed.state, "completed");
    assert.equal(completed.delegations.find(edge => edge.id === "b")!.takenOverBy, "a");
    assert.equal(completed.nonParticipation?.find(entry => entry.participantId === "b")?.kind, "not-started");
    const retry = await client.command(value.workspaceId, value.id, { kind: "execution.retryCoordinated", executionId: completed.id }, "retry-partial", read().revision);
    const retryMessage = read().transport!.messages.find(message => message.id === retry.messageId)!;
    assert.match(retryMessage.text, /重试未启动的成员分工（b）/);
    assert.deepEqual(retryMessage.addressedParticipantIds, ["a", "b"]);
    assert.deepEqual(retryMessage.effectiveParticipantIds, ["a"]);
    for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    const after = read();
    assert.equal(after.executions!.find(execution => execution.id === completed.id)!.retryMessageId, retry.messageId);
    assert.equal(after.executions!.find(execution => execution.rootMessageId === retry.messageId)!.state, "completed");
    assert.equal(bCalls, 2);
  } finally { await executor.stop(); }
})],
  ["rework cannot reach a member omitted by the auto-participation cap", () => coordinationFixture(async ({ api, value, client }) => {
  await api.update(value.workspaceId, value.id, v => { for (const id of ["e", "f"]) v.participants.push({ ...v.participants[1], id, name: id }); }, "fixture.more-members");
  await client.command(value.workspaceId, value.id, { kind: "participation.set", enabled: true }, "auto", (await client.show(value.workspaceId, value.id)).revision);
  const root = await client.command(value.workspaceId, value.id, { kind: "send", text: "compare", participantIds: ["b", "c", "d", "e", "f"], routingVersion: 2, expectedPrimaryRevision: 0, expectedPrimaryCoordination: true, expectedCoordinatorAutoParticipation: true } as any, "cap-rework-root");
  const executor = new ConversationExecutor(api, { async run({ conversation, turn }) {
    if (turn.messageId === root.messageId) return done("plan", [delegate("b-step", "b"), delegate("c-step", "c"), delegate("d-step", "d"), delegate("e-step", "e"), delegate("f-step", "f")]);
    if (turn.participantId === "b") return { ...done(""), state: "failed", code: "PROVIDER_FAILED" };
    const text = conversation.transport?.messages.find(m => m.id === turn.messageId)?.text ?? "";
    if (!turn.delegationId && text.startsWith("以下步骤失败")) return done("reassign", [{ kind: "task.rework", taskId: "b-step", request: "retry elsewhere", ownerParticipantId: "f", expectedTaskRevision: 1 }]);
    return done("done");
  } });
  try {
    for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    const current = api.store.read(value.workspaceId, value.id);
    const execution = current.executions![0];
    assert.equal(execution.delegations.find(d => d.id === "b-step")!.ownerParticipantId, "b");
    assert.ok(execution.delegations.every(d => d.ownerParticipantId !== "f"));
    assert.ok(current.transport!.messages.flatMap(m => m.attempts ?? []).some(a => a.code === "DELEGATION_PARTICIPANT_SCOPE"));
  } finally { await executor.stop(); }
})],
  ["a coordinator-only failure can be retried as a fresh coordinated request", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId), calls: string[] = [];
  let retryId = "";
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    calls.push(turn.participantId === "a" && !turn.delegationId ? "a" : turn.delegationId ? `child:${turn.delegationId}` : turn.participantId);
    if (turn.messageId === root.messageId) return { ...done(""), state: "failed", code: "PROVIDER_FAILED", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
    if (turn.messageId === retryId) return done("retry plan", [delegate("b")]);
    return done("result");
  } });
  try {
    await executor.tick(); await executor.idle();
    const failed = api.store.read(value.workspaceId, value.id).executions![0];
    assert.equal(failed.state, "failed"); assert.equal(failed.delegations.length, 0);
    const retry = await client.command(value.workspaceId, value.id, { kind: "execution.retryCoordinated", executionId: failed.id }, "retry-coordinator", api.store.read(value.workspaceId, value.id).revision);
    retryId = retry.messageId!;
    const message = api.store.read(value.workspaceId, value.id).transport!.messages.find(m => m.id === retryId)!;
    assert.equal(message.retryOfExecutionId, failed.id);
    assert.deepEqual([...message.addressedParticipantIds].sort(), ["a", "b", "c"]);
    assert.deepEqual(message.effectiveParticipantIds, ["a"]);
    for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    const current = api.store.read(value.workspaceId, value.id);
    assert.equal(current.executions![0].retryMessageId, retryId);
    assert.equal(current.executions!.find(e => e.rootMessageId === retryId)!.state, "completed");
    assert.ok(calls.includes("child:b"), "the retried coordinator can still delegate");
  } finally { await executor.stop(); }
})],
  ["a coordinated retry blocks plain retry of the original execution and keeps the original request across consecutive retries", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId);
  const read = () => api.store.read(value.workspaceId, value.id);
  const executor = new ConversationExecutor(api, { async run() {
    return { state: "failed", code: "preflight", text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString() };
  } });
  try {
    await executor.tick(); await executor.idle();
    const failed = read().executions![0];
    assert.equal(failed.state, "failed");
    assert.equal((await client.messageEvidence(value.workspaceId, value.id, root.messageId!)).canRetry, true);
    const first = await client.command(value.workspaceId, value.id, { kind: "execution.retryCoordinated", executionId: failed.id }, "retry-1", read().revision);
    const firstMessage = read().transport!.messages.find(m => m.id === first.messageId)!;
    assert.match(firstMessage.text, new RegExp(root.messageId!));
    assert.match(firstMessage.text, /第 1 条请求/);
    assert.ok(firstMessage.inputMessageIds?.includes(root.messageId!), "the retry carries the original request");
    assert.equal((await client.messageEvidence(value.workspaceId, value.id, root.messageId!)).canRetry, false, "the old execution cannot be retried as a plain message");
    const stored = read();
    await assert.rejects(client.command(value.workspaceId, value.id, { kind: "retry", messageId: root.messageId! }, "plain-retry", stored.revision), /RETRY_REQUIRES_UNSPAWNED/);
    assert.throws(() => retryMessageExecution(stored, stored.transport!.messages.find(m => m.id === root.messageId!)!), /EXECUTION_RETRY_UNSAFE/);
    await executor.tick(); await executor.idle();
    const secondExecution = read().executions!.find(execution => execution.rootMessageId === first.messageId)!;
    assert.equal(secondExecution.state, "failed");
    const second = await client.command(value.workspaceId, value.id, { kind: "execution.retryCoordinated", executionId: secondExecution.id }, "retry-2", read().revision);
    const secondMessage = read().transport!.messages.find(m => m.id === second.messageId)!;
    assert.match(secondMessage.text, new RegExp(root.messageId!));
    assert.ok(secondMessage.inputMessageIds?.includes(root.messageId!), "a consecutive retry still includes the original request");
    assert.ok(secondMessage.inputMessageIds?.includes(first.messageId!), "a consecutive retry also includes the previous retry request");
  } finally { await executor.stop(); }
})],
  ["coordinator retry does not keep addressing members who already left", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId);
  const read = () => api.store.read(value.workspaceId, value.id);
  const executor = new ConversationExecutor(api, { async run() {
    return { state: "failed", code: "PROVIDER_FAILED", text: "", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
  } });
  try {
    await executor.tick(); await executor.idle();
    const failed = read().executions![0];
    const before = await client.show(value.workspaceId, value.id);
    await client.command(value.workspaceId, value.id, { kind: "member.remove", participantId: "c", pendingMessages: { kind: "cancel" } }, "remove-c", before.revision);
    const retry = await client.command(value.workspaceId, value.id, { kind: "execution.retryCoordinated", executionId: failed.id }, "retry", read().revision);
    const message = read().transport!.messages.find(m => m.id === retry.messageId)!;
    assert.ok(message.addressedParticipantIds.includes("a"));
    assert.ok(message.addressedParticipantIds.includes("b"));
    assert.ok(!message.addressedParticipantIds.includes("c"), "departed members must not stay addressed on the retry");
  } finally { await executor.stop(); }
})],
]));

test("a round whose members all finished but closing summary failed retries only the coordinator summary", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId, ["a", "b"]);
  const read = () => api.store.read(value.workspaceId, value.id);
  const calls: string[] = [];
  let closingFailed = false;
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    calls.push(turn.participantId);
    if (turn.messageId === root.messageId) return done("plan", [delegate("b")]);
    if (turn.delegationId) return done("b finding");
    if (!closingFailed) {
      closingFailed = true;
      return { ...done(""), state: "failed", code: "PROVIDER_RESPONSE_INVALID" };
    }
    return done("final summary");
  } });
  try {
    for (let i = 0; i < 6; i++) { await executor.tick(); await executor.idle(); }
    const failed = read().executions![0];
    assert.equal(failed.state, "failed");
    assert.deepEqual(failed.delegations.map(d => d.state), ["done"]);
    const closing = read().transport!.messages.find(m => m.id === failed.closingMessageId)!;
    assert.equal(closing.status, "failed");
    assert.deepEqual(calls, ["a", "b", "a"]);
    const retry = await client.command(value.workspaceId, value.id, { kind: "execution.retryCoordinated", executionId: failed.id }, "retry-summary", read().revision);
    const message = read().transport!.messages.find(m => m.id === retry.messageId)!;
    assert.match(message.text, /重新生成最终汇总/);
    assert.deepEqual(message.addressedParticipantIds, ["a"]);
    assert.deepEqual(message.effectiveParticipantIds, ["a"]);
    for (let i = 0; i < 4; i++) { await executor.tick(); await executor.idle(); }
    assert.deepEqual(calls, ["a", "b", "a", "a"], "only the coordinator runs again; finished members are not re-run");
    const completed = read().executions!.find(e => e.rootMessageId === retry.messageId)!;
    assert.equal(completed.state, "completed");
    assert.equal(read().transport!.messages.find(m => m.id === completed.resultMessageId)!.text, "final summary");
  } finally { await executor.stop(); }
}));

test("an invalid coordinator disposition reply gets one bounded correction inside the same round", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId, ["a", "b"]);
  const read = () => api.store.read(value.workspaceId, value.id);
  const calls: Array<{ participant: string; message: string; step?: string; text: string }> = [];
  let reworkRequested = false;
  const executor = new ConversationExecutor(api, { async run({ turn, context }) {
    const text = context.messages.find(m => m.id === turn.messageId)?.text ?? "";
    calls.push({ participant: turn.participantId, message: turn.messageId, ...(turn.delegationId ? { step: turn.delegationId } : {}), text });
    if (turn.messageId === root.messageId) return done("plan", [delegate("b")]);
    if (turn.delegationId) return reworkRequested ? done("redo result") : { ...done(""), state: "failed" as const, code: "PROVIDER_PREPARE_FAILED", unspawned: true, startedAt: null };
    if (text.startsWith("以下步骤失败")) return { ...done(""), state: "failed" as const, code: "PROVIDER_RESPONSE_INVALID" };
    if (text.includes("上一条处置回复未通过格式校验")) {
      reworkRequested = true;
      return done("rework", [{ kind: "task.rework", taskId: "b", ownerParticipantId: "b", request: "redo", expectedTaskRevision: 1 }]);
    }
    return done("final summary");
  } });
  try {
    for (let i = 0; i < 12; i++) { await executor.tick(); await executor.idle(); }
    const stored = read(), execution = stored.executions![0];
    assert.equal(execution.state, "completed");
    assert.equal(execution.dispositionCorrectionUsed, true);
    const correction = stored.transport!.messages.find(m => m.id === execution.dispositionMessageId)!;
    assert.match(correction.text, /上一条处置回复未通过格式校验/);
    assert.match(correction.text, /task\.rework 只接受/);
    assert.deepEqual(correction.addressedParticipantIds, ["a"]);
    assert.equal(stored.transport!.messages.find(m => m.text.startsWith("以下步骤失败"))!.status, "failed");
    const coordinatorCalls = calls.filter(call => call.participant === "a").map(call => call.text);
    assert.equal(coordinatorCalls.filter(text => text.startsWith("以下步骤失败")).length, 1);
    assert.equal(coordinatorCalls.filter(text => text.includes("上一条处置回复未通过格式校验")).length, 1);
    assert.equal(coordinatorCalls.filter(text => text.startsWith("根据这条请求")).length, 1);
    assert.equal(stored.transport!.messages.find(m => m.id === execution.resultMessageId)!.text, "final summary");
  } finally { await executor.stop(); }
}));

test("a second invalid disposition reply ends the round without another correction", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId, ["a", "b"]);
  const read = () => api.store.read(value.workspaceId, value.id);
  const calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn, context }) {
    const text = context.messages.find(m => m.id === turn.messageId)?.text ?? "";
    calls.push(turn.participantId);
    if (turn.messageId === root.messageId) return done("plan", [delegate("b")]);
    if (turn.delegationId) return { ...done(""), state: "failed" as const, code: "PROVIDER_PREPARE_FAILED", unspawned: true, startedAt: null };
    return { ...done(""), state: "failed" as const, code: "PROVIDER_RESPONSE_INVALID" };
  } });
  try {
    for (let i = 0; i < 10; i++) { await executor.tick(); await executor.idle(); }
    const stored = read(), execution = stored.executions![0];
    assert.equal(execution.state, "failed");
    assert.equal(execution.dispositionCorrectionUsed, true);
    assert.equal(execution.closingMessageId, null);
    const dispositions = stored.transport!.messages.filter(m => m.executionId === execution.id && !m.delegationId && m.text.startsWith("以下步骤失败") || m.text.includes("上一条处置回复未通过格式校验"));
    assert.equal(dispositions.length, 2);
    assert.ok(dispositions.every(message => message.status === "failed"));
    assert.equal(dispositions.filter(message => message.text.includes("上一条处置回复未通过格式校验")).length, 1);
    assert.deepEqual(calls, ["a", "b", "a", "a"]);
  } finally { await executor.stop(); }
}));

test("a classified transient unspawned step is reattempted once before any disposition turn", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId, ["a", "b"]);
  const read = () => api.store.read(value.workspaceId, value.id);
  const calls: string[] = [];
  let memberCalls = 0;
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    calls.push(turn.participantId);
    if (turn.messageId === root.messageId) return done("plan", [delegate("b")]);
    if (turn.delegationId) {
      memberCalls++;
      if (memberCalls === 1) return { ...done(""), state: "failed" as const, code: "PROVIDER_PREPARE_FAILED", unspawned: true, startedAt: null, retryable: true };
      return done("b result");
    }
    return done("final summary");
  } });
  try {
    for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    const stored = read(), execution = stored.executions![0];
    assert.equal(execution.state, "completed");
    assert.equal(execution.delegations[0].autoRetryUsed, true);
    assert.ok(!stored.transport!.messages.some(m => m.text.startsWith("以下步骤失败")));
    assert.deepEqual(calls, ["a", "b", "b", "a"]);
    const attempts = stored.transport!.messages.filter(m => m.delegationId === "b").flatMap(m => m.attempts ?? []);
    assert.equal(attempts[0].retryable, true);
    assert.equal(attempts[1].state, "succeeded");
  } finally { await executor.stop(); }
}));

test("a failed disposition retry reactivates the same execution without re-running finished steps", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId, ["a", "b"]);
  const read = () => api.store.read(value.workspaceId, value.id);
  const calls: string[] = [];
  let memberCalls = 0;
  const executor = new ConversationExecutor(api, { async run({ turn, context }) {
    const text = context.messages.find(m => m.id === turn.messageId)?.text ?? "";
    calls.push(turn.participantId);
    if (turn.messageId === root.messageId) return done("plan", [delegate("b")]);
    if (turn.delegationId) {
      memberCalls++;
      return memberCalls === 1 ? { ...done(""), state: "failed" as const, code: "PROVIDER_PREPARE_FAILED", unspawned: true, startedAt: null } : done("b result");
    }
    if (text.startsWith("以下步骤失败") || text.includes("上一条处置回复未通过格式校验")) return { ...done(""), state: "failed" as const, code: "PROVIDER_RESPONSE_INVALID" };
    if (text.startsWith("请重试处置")) return done("rework", [{ kind: "task.rework", taskId: "b", ownerParticipantId: "b", request: "redo", expectedTaskRevision: 1 }]);
    return done("final summary");
  } });
  try {
    for (let i = 0; i < 10; i++) { await executor.tick(); await executor.idle(); }
    const failed = read().executions![0];
    assert.equal(failed.state, "failed");
    assert.equal(failed.dispositionCorrectionUsed, true);
    const retry = await client.command(value.workspaceId, value.id, { kind: "execution.retryCoordinated", executionId: failed.id }, "retry-disposition", read().revision);
    const afterCommand = read();
    assert.equal(afterCommand.executions!.length, 1);
    assert.equal(afterCommand.executions![0].state, "active");
    assert.equal(afterCommand.executions![0].dispositionMessageId, retry.messageId);
    assert.equal(afterCommand.executions![0].retryMessageId, undefined);
    assert.equal(afterCommand.executions![0].dispositionCorrectionUsed, false);
    const retryMessage = afterCommand.transport!.messages.find(m => m.id === retry.messageId)!;
    assert.match(retryMessage.text, /请重试处置以下失败步骤/);
    assert.deepEqual(retryMessage.addressedParticipantIds, ["a"]);
    for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    const stored = read(), completed = stored.executions![0];
    assert.equal(completed.state, "completed");
    assert.equal(memberCalls, 2, "the failed member runs once more only after the disposition reworks it");
    assert.equal(calls.filter(participant => participant === "a").length, 5, "root, failed disposition, failed correction, manual retry disposition, closing");
    assert.equal(stored.transport!.messages.find(m => m.id === completed.resultMessageId)!.text, "final summary");
  } finally { await executor.stop(); }
}));

test("a review failure retry addresses the reviewer instead of the completed member", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId), read = () => api.store.read(value.workspaceId, value.id);
  let bCalls = 0, cCalls = 0, retryId = "";
  const failedTurn = { state: "failed" as const, code: "PROVIDER_FAILED", text: "", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
  const executor = new ConversationExecutor(api, { async run({ turn, context }) {
    const text = context.messages.find(message => message.id === turn.messageId)?.text ?? "";
    if (turn.messageId === root.messageId) return done("plan", [{ ...delegate("b"), reviewerParticipantId: "c" }]);
    if (turn.delegationId === "b" && turn.reviewTask) { cCalls++; return failedTurn; }
    if (turn.delegationId === "b") { bCalls++; return done("b result"); }
    if (text.startsWith("以下步骤失败")) return failedTurn;
    if (turn.messageId === retryId) return done("retry plan", [delegate("review-c", "c")]);
    if (turn.delegationId === "review-c") { cCalls++; return done("review ok"); }
    return done("final");
  } });
  try {
    for (let i = 0; i < 10; i++) { await executor.tick(); await executor.idle(); }
    const prior = read().executions![0];
    assert.equal(prior.state, "failed");
    assert.equal(prior.delegations[0].state, "failed");
    assert.equal(bCalls, 1); assert.equal(cCalls, 1);
    const retry = await client.command(value.workspaceId, value.id, { kind: "execution.retryCoordinated", executionId: prior.id }, "retry-review", read().revision);
    retryId = retry.messageId!;
    const retryMessage = read().transport!.messages.find(message => message.id === retryId)!;
    assert.ok(retryMessage.addressedParticipantIds.includes("c"), "the failed reviewer is part of the retry scope");
    assert.ok(retryMessage.addressedParticipantIds.includes("a"));
    for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    const current = read(), retried = current.executions!.find(execution => execution.rootMessageId === retryId)!;
    assert.equal(retried.state, "completed");
    assert.equal(bCalls, 1, "the completed member's work is reused, not executed again");
    assert.equal(cCalls, 2);
  } finally { await executor.stop(); }
}));

test("a completed-partial retry still delegates the missing member when the coordinator returns no actions", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await send(client, value.workspaceId), read = () => api.store.read(value.workspaceId, value.id);
  let bCalls = 0, retryId = "";
  const executor = new ConversationExecutor(api, { async run({ turn, context }) {
    const text = context.messages.find(message => message.id === turn.messageId)?.text ?? "";
    if (turn.messageId === root.messageId) return done("plan", [delegate("b")]);
    if (turn.messageId === retryId) return done("retry plan");
    if (turn.participantId === "b") {
      bCalls++;
      return bCalls === 1 ? { ...done(""), state: "failed" as const, code: "PROVIDER_PREPARE_FAILED", unspawned: true, startedAt: null } : done("b result");
    }
    if (text.startsWith("以下步骤失败")) return done("taking over", [{ kind: "task.rework", taskId: "b", request: "do it myself", ownerParticipantId: "a", expectedTaskRevision: 1 }]);
    if (turn.delegationId === "b") return done("taken over result");
    return done("final summary");
  } });
  try {
    for (let i = 0; i < 10; i++) { await executor.tick(); await executor.idle(); }
    const completed = read().executions![0];
    assert.equal(completed.state, "completed");
    assert.equal(completed.nonParticipation?.find(entry => entry.participantId === "b")?.kind, "not-started");
    const retry = await client.command(value.workspaceId, value.id, { kind: "execution.retryCoordinated", executionId: completed.id }, "retry-partial-empty", read().revision);
    retryId = retry.messageId!;
    for (let i = 0; i < 10; i++) { await executor.tick(); await executor.idle(); }
    const current = read(), retried = current.executions!.find(execution => execution.rootMessageId === retryId)!;
    assert.equal(retried.state, "completed");
    assert.equal(bCalls, 2, "the missing member is still delegated when the coordinator sends no actions");
    assert.ok(retried.delegations.some(edge => edge.ownerParticipantId === "b" && edge.state === "done"));
  } finally { await executor.stop(); }
}));
