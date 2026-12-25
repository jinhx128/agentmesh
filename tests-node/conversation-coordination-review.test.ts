import assert from "node:assert/strict";
import { testExecutionBudget } from "./helpers/execution-budget.js";
import test from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { coordinationFixture } from "./fixtures/coordination.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { freezeConversationTurn } from "../packages/runtime/src/conversations/lifecycle.js";
import { closeConversationRequest, requestCloseStatus } from "../packages/runtime/src/conversations/request-close.js";
import { primaryChangeStatus } from "../packages/runtime/src/conversations/primary-idle.js";
import { assertDelegationWaitGraph } from "../packages/runtime/src/conversations/wait-graph.js";
import { memberRemovalImpact } from "../packages/runtime/src/conversations/lifecycle.js";
import { ConversationIntentDispatch } from "../packages/runtime/src/conversations/intent-dispatch.js";
import { conversationContext } from "../packages/runtime/src/conversations/context.js";
import { suspendMessageExecutions } from "../packages/runtime/src/conversations/message-executions.js";

const done = (text: string, actions: any[] = []) => ({ state: "succeeded" as const, text, code: null, unspawned: false, startedAt: null, endedAt: null, workOutput: { text, disposition: "done" as const, actions } });
const delegate = (id: string) => ({ kind: "task.delegate", id, ownerParticipantId: id, title: id, request: id, dependsOn: [] });
const send = (f: Parameters<Parameters<typeof coordinationFixture>[0]>[0]) => f.client.send(f.value.workspaceId, f.value.id, "coordinate", "root", ["b", "c"], { routingVersion: 1, expectedPrimaryRevision: 0 });

test("exited child evidence cannot close a turn while runtime post-processing is still starting or running", () => coordinationFixture(async f => {
  const sent = await send(f), v = f.api.store.read(f.value.workspaceId, f.value.id), turn = freezeConversationTurn(v, sent.messageId!, "a");
  const dir = path.join(f.root, "client-v1/activity", v.workspaceId, "conversation-invocations"); mkdirSync(dir, { recursive: true });
  const child = spawnSync(process.execPath, ["-e", ""]);
  writeFileSync(path.join(dir, `${turn.id}.json`), JSON.stringify({ schemaVersion: 1, conversationId: v.id, participantId: "a", epoch: turn.epoch, host: os.hostname(), pid: child.pid, spawned: true, settledAt: new Date().toISOString() }));
  for (const state of ["starting", "running"] as const) { turn.state = state; assert.equal(requestCloseStatus(v, { executionId: turn.executionId }, path.join(f.root, "client-v1")).allowed, false); }
  turn.state = "unknown"; assert.equal(requestCloseStatus(v, { executionId: turn.executionId }, path.join(f.root, "client-v1")).allowed, true);
}));

test("a waiting coordinator receives an explicit reply in its original root before any later request", () => coordinationFixture(async f => {
  const sent = await send(f), calls: any[] = [];
  const executor = new ConversationExecutor(f.api, { async run(input) {
    calls.push(input);
    if (input.turn.messageId === sent.messageId) return { ...done("which colour?"), workOutput: { text: "which colour?", disposition: "wait", actions: [] } };
    return done("received reply");
  } });
  try {
    await executor.tick(); await executor.idle();
    await f.client.send(f.value.workspaceId, f.value.id, "future must stay hidden", "future", ["a"]);
    let v = await f.client.show(f.value.workspaceId, f.value.id), e = v.executions![0];
    const command = { kind: "execution.control", executionId: e.id, action: "resume", expectedExecutionRevision: e.revision, text: "use violet" } as const;
    const receipt = await f.client.command(v.workspaceId, v.id, command, "answer", v.revision);
    assert.deepEqual(await f.client.command(v.workspaceId, v.id, command, "answer", v.revision), receipt);
    await executor.tick(); await executor.idle();
    assert.equal(calls.length, 2); assert.equal(calls[1].turn.executionId, e.id);
    assert.ok(calls[1].context.messages.some((m: any) => m.text.includes("use violet")));
    assert.ok(!calls[1].context.messages.some((m: any) => m.text.includes("future must stay hidden")));
    // Now that the user has clarified the request, the selected members receive it before the next root.
    for (let i = 0; i < 6 && f.api.store.read(v.workspaceId, v.id).executions![0].state === "active"; i++) { await executor.tick(); await executor.idle(); }
    assert.deepEqual(calls.slice(2, 4).map(call => call.turn.participantId).sort(), ["b", "c"]);
    for (const call of calls.slice(2, 4)) {
      assert.ok(call.context.messages.some((m: any) => m.text === "use violet"));
      assert.ok(!call.context.messages.some((m: any) => m.text === "future must stay hidden"));
    }
    assert.equal(calls[4].turn.participantId, "a"); assert.equal(calls[4].turn.executionId, e.id);
    v = await f.client.show(v.workspaceId, v.id); assert.equal(v.executions![0].state, "completed");
    assert.equal(v.transport!.messages.filter(m => m.text === "use violet" && !m.internal && m.executionId === e.id).length, 1);
  } finally { await executor.stop(); }
}));

test("public execution replies retain incremental context after more than one hundred prior messages", () => coordinationFixture(async f => {
  await f.api.update(f.value.workspaceId, f.value.id, value => {
    value.transport!.messages = Array.from({ length: 110 }, (_, i) => ({ id: `history-${i}`, sequence: i + 1, text: `old-${i}`, addressedParticipantIds: ["a"], primaryRevision: 0, status: "succeeded" }));
  }, "fixture.history");
  await send(f);
  const executor = new ConversationExecutor(f.api, { async run() { return { ...done("which colour?"), workOutput: { text: "which colour?", disposition: "wait", actions: [] } }; } });
  try {
    await executor.tick(); await executor.idle();
    const before = f.api.store.read(f.value.workspaceId, f.value.id), e = before.executions![0];
    const known = new Set(before.transport!.messages.map(m => m.id));
    await f.client.command(before.workspaceId, before.id, { kind: "execution.control", executionId: e.id, action: "resume", expectedExecutionRevision: e.revision, text: "use violet" }, "answer-long", before.revision);
    const after = f.api.store.read(before.workspaceId, before.id), reply = after.transport!.messages.at(-1)!;
    assert.equal(reply.internal, false);
    const context = conversationContext(after, "a", 128 * 1024, reply.id, known);
    assert.deepEqual(context.messages.map(m => m.text), ["use violet"], "acknowledged ancestors must not be expanded or resent");
    await executor.tick(); await executor.idle();
    assert.equal(f.api.store.read(before.workspaceId, before.id).executions![0].state, "waiting");
  } finally { await executor.stop(); }
}));

test("execution replies cannot be separately edited or cancelled while queued", () => coordinationFixture(async f => {
  await send(f);
  const executor = new ConversationExecutor(f.api, { async run() { return { ...done("which colour?"), workOutput: { text: "which colour?", disposition: "wait", actions: [] } }; } });
  try {
    await executor.tick(); await executor.idle();
    let v = f.api.store.read(f.value.workspaceId, f.value.id), e = v.executions![0];
    await f.client.command(v.workspaceId, v.id, { kind: "execution.control", executionId: e.id, action: "resume", expectedExecutionRevision: e.revision, text: "use violet" }, "answer-guard", v.revision);
    v = f.api.store.read(v.workspaceId, v.id); const reply = v.transport!.messages.at(-1)!;
    for (const kind of ["message.edit", "message.cancel"] as const) await assert.rejects(f.client.command(v.workspaceId, v.id, { kind, messageId: reply.id, ...(kind === "message.edit" ? { text: "changed" } : {}) } as any, kind, v.revision), /MESSAGE_ALREADY_STARTED/);
    const after = f.api.store.read(v.workspaceId, v.id);
    assert.equal(after.transport!.messages.at(-1)!.status, "queued"); assert.equal(after.transport!.messages.at(-1)!.text, "use violet");
  } finally { await executor.stop(); }
}));

test("single execution resume restores a suspended user wait before accepting its reply", () => coordinationFixture(async f => {
  await send(f);
  const executor = new ConversationExecutor(f.api, { async run() { return { ...done("which colour?"), workOutput: { text: "which colour?", disposition: "wait", actions: [] } }; } });
  try {
    await executor.tick(); await executor.idle();
    await f.api.update(f.value.workspaceId, f.value.id, v => suspendMessageExecutions(v, "pause"), "fixture.runtime-stop");
    let v = f.api.store.read(f.value.workspaceId, f.value.id), e = v.executions![0];
    assert.equal(e.state, "paused"); assert.equal(e.suspendedState, "waiting");
    await f.client.command(v.workspaceId, v.id, { kind: "execution.control", executionId: e.id, action: "resume", expectedExecutionRevision: e.revision }, "restore-wait", v.revision);
    v = f.api.store.read(v.workspaceId, v.id); e = v.executions![0];
    assert.equal(e.state, "waiting"); assert.equal(e.waitingReason, "user");
    await f.client.command(v.workspaceId, v.id, { kind: "execution.control", executionId: e.id, action: "resume", expectedExecutionRevision: e.revision, text: "use violet" }, "restored-answer", v.revision);
    assert.equal(f.api.store.read(v.workspaceId, v.id).transport!.messages.at(-1)!.text, "use violet");
  } finally { await executor.stop(); }
}));

for (const coordinated of [false, true]) test(`runtime stop pauses and preserves interrupted ${coordinated ? "coordinated children" : "direct work"} for explicit resume`, () => coordinationFixture(async f => {
  const sent = coordinated ? await send(f) : await f.client.send(f.value.workspaceId, f.value.id, "direct", "root", ["b"]);
  const executor = new ConversationExecutor(f.api, { async run({ turn, signal }) {
    if (coordinated && turn.messageId === sent.messageId) return done("plan", [delegate("b"), delegate("c")]);
    await new Promise<void>(resolve => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); });
    return { ...done(""), state: "cancelled", code: "CANCELLED_SESSION_REUSABLE" };
  } });
  await executor.tick(); if (coordinated) { await executor.idle(); await executor.tick(); }
  await executor.stop();
  let v = await f.client.show(f.value.workspaceId, f.value.id), e = v.executions![0];
  assert.equal(e.state, "paused"); assert.ok(e.delegations.every(d => d.state !== "failed"));
  assert.ok(v.transport!.messages.some(m => m.executionId === e.id && m.status === "queued"));
  if (coordinated) await f.client.command(v.workspaceId, v.id, { kind: "resume" }, "resume", v.revision);
  else await f.client.command(v.workspaceId, v.id, { kind: "execution.control", executionId: e.id, action: "resume", expectedExecutionRevision: e.revision }, "resume", v.revision);
  const resumed = new ConversationExecutor(f.api, { async run() { return done("actual result"); } });
  try { for (let i = 0; i < 5; i++) { await resumed.tick(); await resumed.idle(); } assert.equal((await f.client.show(v.workspaceId, v.id)).executions![0].state, "completed"); }
  finally { await resumed.stop(); }
}));

test("two hundred FIFO requests do not exhaust the delegation graph edge limit", () => coordinationFixture(async f => {
  const v = f.api.store.read(f.value.workspaceId, f.value.id);
  v.transport!.messages = Array.from({ length: 200 }, (_, i) => ({ id: `q-${i}`, sequence: i + 1, text: "queued", addressedParticipantIds: ["b"], primaryRevision: 0, status: "queued" }));
  assert.doesNotThrow(() => assertDelegationWaitGraph(v));
}));

test("a selected child cannot be removed before the coordinator creates a delegation", () => coordinationFixture(async f => {
  const sent = await send(f); let v = f.api.store.read(f.value.workspaceId, f.value.id);
  assert.deepEqual((memberRemovalImpact(v, "b") as any).coordinationMessageIds, [sent.messageId]);
  await assert.rejects(f.client.command(v.workspaceId, v.id, { kind: "member.remove", participantId: "b" }, "remove", v.revision), /MEMBER_EXECUTION_ACTIVE/);
  const executor = new ConversationExecutor(f.api, { async run() { return { ...done("needs user"), workOutput: { text: "needs user", disposition: "wait", actions: [] } }; } });
  try {
    await executor.tick(); await executor.idle(); v = f.api.store.read(v.workspaceId, v.id);
    await assert.rejects(f.client.command(v.workspaceId, v.id, { kind: "member.remove", participantId: "b" }, "remove-after-plan", v.revision), /MEMBER_EXECUTION_ACTIVE/);
  } finally { await executor.stop(); }
}));

test("confirmed failed legacy edges do not block primary changes, but orphan running edges still do", () => coordinationFixture(async f => {
  const sent = await send(f), executor = new ConversationExecutor(f.api, { async run() { return done("done"); } });
  try { await executor.tick(); await executor.idle(); } finally { await executor.stop(); }
  const v = f.api.store.read(f.value.workspaceId, f.value.id), e = v.executions![0]; e.state = "failed";
  e.delegations.push({ id: "old", parentId: null, ownerParticipantId: "b", reviewerParticipantId: null, request: "old", dependsOn: [], depth: 1, revision: 0, state: "queued", inputMessageIds: [sent.messageId!], dispatchMessageId: null, resultMessageId: null });
  assert.equal(primaryChangeStatus(v).allowed, true);
  e.delegations[0].state = "running"; assert.equal(primaryChangeStatus(v).allowed, false);
}));

test("explicitly enabled legacy classification may change a single recipient without a new-routing schema conflict", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "ask b", "legacy");
  const dispatch = new ConversationIntentDispatch(f.api, { async classify() { return { messageId: sent.messageId!, kind: "chat", participantIds: ["b"], targetWorkItemId: null, title: "chat", request: "ask b", explanation: "legacy", ambiguity: "none", proposedSteps: [] }; } });
  try { await dispatch.tick(await f.api.snapshot()); await dispatch.idle(); }
  finally { await dispatch.stop(); }
  const message = f.api.store.read(f.value.workspaceId, f.value.id).transport!.messages[0];
  assert.equal(message.routing, undefined); assert.deepEqual(message.effectiveParticipantIds, ["b"]); assert.equal(message.intentStatus, "classified");
}, { classifyMessages: true }));

test("manual close records members whose assignment never started", () => coordinationFixture(async f => {
  const sent = await send(f);
  await f.api.update(f.value.workspaceId, f.value.id, v => {
    const message = v.transport!.messages.find(m => m.id === sent.messageId)!;
    message.executionId = "x-close";
    (v as any).executions = [{ id: "x-close", rootMessageId: message.id, ownerParticipantId: "a", revision: 0, state: "active",
      budget: testExecutionBudget(1, 8, 0, 300000),
      delegations: [{ id: "step-b", parentId: null, ownerParticipantId: "b", reviewerParticipantId: null, request: "work", dependsOn: [], depth: 1, revision: 0,
        state: "queued", inputMessageIds: [], dispatchMessageId: null, resultMessageId: null }],
      resultMessageId: null, closingMessageId: null }];
  }, "fixture.close-execution");
  const current = f.api.store.read(f.value.workspaceId, f.value.id);
  closeConversationRequest(current, { kind: "request.close", executionId: "x-close", expectedRequestRevision: 0 }, "close-1", path.join(f.root, "client-v1"));
  const execution = current.executions![0];
  assert.equal(execution.state, "cancelled");
  const entry = execution.nonParticipation?.find(item => item.participantId === "b");
  assert.match(entry?.reason ?? "", /分配已取消/);
  assert.equal(execution.nonParticipation?.some(item => item.participantId === "a") ?? false, false);
}));
