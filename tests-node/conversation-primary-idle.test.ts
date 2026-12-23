import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { coordinationFixture } from "./fixtures/coordination.js";
import { freezeConversationTurn, applyMemberControl } from "../packages/runtime/src/conversations/lifecycle.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { primaryChangeStatus } from "../packages/runtime/src/conversations/primary-idle.js";
import { commitConversationIntent } from "../packages/runtime/src/conversations/intent-routing.js";
import { ConversationIntentDispatch } from "../packages/runtime/src/conversations/intent-dispatch.js";
import { coordinatedQueueHolders } from "../packages/runtime/src/conversations/member-queue.js";
import { spawn } from "node:child_process";

for (const state of ["queued", "running", "needs_user_choice", "unknown"]) test(`primary change refuses unfinished ${state} requests in the same transaction`, () => coordinationFixture(async ({ api, value, client }) => {
  await api.update(value.workspaceId, value.id, v => { v.transport!.messages.push({ id: "pending", text: "pending", sequence: 1, addressedParticipantIds: ["b"], primaryRevision: 0, status: state as any }); }, "fixture");
  const current = await client.show(value.workspaceId, value.id);
  await assert.rejects(client.command(value.workspaceId, value.id, { kind: "primary.set", targetParticipantId: "b", expectedPrimaryRevision: 0 }, "switch", current.revision), /PRIMARY_CHANGE_BUSY/);
  assert.equal(api.store.read(value.workspaceId, value.id).primaryParticipantId, "a");
  assert.equal((await client.show(value.workspaceId, value.id) as any).primaryChange.allowed, false);
}));

test("manual close rejects orphan execution evidence and supports a stopped legacy request with CAS and audit", () => coordinationFixture(async ({ api, value, client }) => {
  await client.command(value.workspaceId, value.id, { kind: "work.create", text: "legacy request" }, "legacy", 0);
  let current = api.store.read(value.workspaceId, value.id); const workId = current.work![0].goal.id;
  await api.update(value.workspaceId, value.id, v => {
    v.transport!.messages[0].status = "unknown";
    v.transport!.messages[0].attempts = [{ id: "orphan", epoch: 1, state: "unknown", code: "lost", unspawned: false, startedAt: new Date().toISOString(), endedAt: null }];
  }, "fixture.orphan");
  current = api.store.read(value.workspaceId, value.id);
  const cmd = { kind: "request.close", workItemId: workId, expectedRequestRevision: current.work![0].goal.revision } as const;
  await assert.rejects(client.command(value.workspaceId, value.id, cmd, "close", current.revision), /REQUEST_EXIT_UNCONFIRMED/);
  await api.update(value.workspaceId, value.id, v => { v.transport!.messages[0].status = "queued"; v.transport!.messages[0].attempts = []; }, "fixture.stopped");
  current = api.store.read(value.workspaceId, value.id);
  await assert.rejects(client.command(value.workspaceId, value.id, { ...cmd, expectedRequestRevision: 99 }, "stale", current.revision), /REQUEST_REVISION_CONFLICT/);
  const result = await client.command(value.workspaceId, value.id, cmd, "close", current.revision);
  assert.deepEqual(await client.command(value.workspaceId, value.id, cmd, "close", current.revision), result);
  const after = api.store.read(value.workspaceId, value.id);
  assert.equal(after.work![0].goal.state, "cancelled"); assert.ok(after.work![0].manualClose);
  assert.equal(primaryChangeStatus(after).allowed, true);
  assert.equal(after.transport!.events.filter(e => e.kind === "conversation.request.close").length, 1);
}));

test("legacy classifier consumes its own settled call before the shared primary guard", () => coordinationFixture(async ({ api, value }) => {
  await api.update(value.workspaceId, value.id, v => { v.transport!.messages.push({ id: "switch", sequence: 1, text: "switch", addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued", intentStatus: "pending" }); }, "fixture.legacy");
  const dispatch = new ConversationIntentDispatch(api, { async classify() { return { messageId: "switch", kind: "control", action: "primary.set", targetParticipantId: "b", targetWorkItemId: null, participantIds: ["a"], title: "switch", request: "switch", explanation: "explicit", ambiguity: "none", proposedSteps: [] }; } });
  try { await dispatch.tick(await api.snapshot()); await dispatch.idle(); } finally { await dispatch.stop(); }
  assert.equal(api.store.read(value.workspaceId, value.id).primaryParticipantId, "b");
}));

test("CLI ends a whole stopped request using both revisions and a durable idempotency key", () => coordinationFixture(async ({ client, value, root }) => {
  await client.command(value.workspaceId, value.id, { kind: "work.create", text: "legacy" }, "legacy", 0);
  const v = await client.show(value.workspaceId, value.id), work = v.work![0];
  const args = [path.join(process.cwd(), "dist-node/packages/cli/src/cli.js"), "conversations", "close", value.id, "--workspace-id", value.workspaceId, "--work-item-id", work.goal.id, "--request-revision", String(work.goal.revision), "--expected-revision", String(v.revision), "--request-id", "cli-close", "--json"];
  const result = await new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, AGENTMESH_RUNTIME_DIRECTORY: path.join(root, "runtime") }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = ""; child.stdout.on("data", d => out += d); child.stderr.on("data", d => err += d); child.once("error", reject); child.once("close", code => resolve({ code, out, err }));
  });
  assert.equal(result.code, 0, result.err); assert.equal((await client.show(value.workspaceId, value.id)).work![0].goal.state, "cancelled");
}));

test("idle facts cover deliveries, attempts, pending controls and legacy work, but confirmed failures do not block", () => coordinationFixture(async ({ api, value, client }) => {
  await client.send(value.workspaceId, value.id, "confirmed failure", "failed");
  const stored = api.store.read(value.workspaceId, value.id); stored.transport!.messages[0].status = "failed";
  assert.equal(primaryChangeStatus(stored).allowed, true);
  for (const key of ["deliveries", "attempts"] as const) {
    const v = structuredClone(stored);
    if (key === "deliveries") v.transport!.messages[0].deliveries = [{ participantId: "a", turnId: "orphan", state: "unknown", outputMessageId: null }];
    else v.transport!.messages[0].attempts = [{ id: "orphan", epoch: 1, state: "unknown", code: null, unspawned: false, startedAt: null, endedAt: null }];
    assert.equal(primaryChangeStatus(v).allowed, false);
  }
  const control = structuredClone(stored); control.pendingControl = { kind: "pause", requestId: "stop", requestedAt: new Date().toISOString(), state: "stopping" };
  assert.equal(primaryChangeStatus(control).allowed, false);
  const v = structuredClone(stored);
  v.transport!.messages.push({ id: "control", sequence: 2, text: "switch", addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued", intentStatus: "pending" });
  commitConversationIntent(v, { messageId: "control", kind: "control", action: "primary.set", targetParticipantId: "b", targetWorkItemId: null, participantIds: ["a"], title: "switch", request: "switch", ambiguity: "none", explanation: "explicit", proposedSteps: [] });
  assert.equal(v.primaryParticipantId, "b");
  const busy = structuredClone(stored); busy.transport!.messages[0].status = "queued"; busy.transport!.messages.push({ ...v.transport!.messages[1], intentStatus: "pending", status: "queued" });
  assert.throws(() => commitConversationIntent(busy, { messageId: "control", kind: "control", action: "primary.set", targetParticipantId: "b", targetWorkItemId: null, participantIds: ["a"], title: "switch", request: "switch", ambiguity: "none", explanation: "explicit", proposedSteps: [] }), /PRIMARY_CHANGE_BUSY/);
}));

test("same primary is a CAS checked no-op without duplicate system events, and a frozen empty queue may switch", () => coordinationFixture(async ({ api, value, client }) => {
  const first = await client.command(value.workspaceId, value.id, { kind: "primary.set", targetParticipantId: "a", expectedPrimaryRevision: 0 }, "same", 0);
  assert.deepEqual(await client.command(value.workspaceId, value.id, { kind: "primary.set", targetParticipantId: "a", expectedPrimaryRevision: 0 }, "same", 0), first);
  let current = api.store.read(value.workspaceId, value.id); assert.equal(current.primaryRevision, 0); assert.equal(current.transport!.events.filter(e => e.kind === "conversation.primary.set").length, 0);
  await api.update(value.workspaceId, value.id, v => { v.transport!.queue.frozen = true; v.transport!.queue.reason = "service_restart"; }, "fixture.freeze");
  current = api.store.read(value.workspaceId, value.id);
  await client.command(value.workspaceId, value.id, { kind: "primary.set", targetParticipantId: "b", expectedPrimaryRevision: 0 }, "switch", current.revision);
  assert.equal(api.store.read(value.workspaceId, value.id).primaryParticipantId, "b");
}));

test("paused execution, pending stop and a terminal root with a live child all block primary removal or change", () => coordinationFixture(async ({ api, value, client }) => {
  const sent = await client.send(value.workspaceId, value.id, "request", "request");
  const original = api.store.read(value.workspaceId, value.id), turn = freezeConversationTurn(original, sent.messageId!, "a");
  for (const state of ["active", "waiting", "paused", "failed"] as const) {
    const current = structuredClone(original); current.executions![0].state = state;
    assert.throws(() => applyMemberControl(current, { kind: "primary.set", targetParticipantId: "b", expectedPrimaryRevision: 0 }, "switch"), /PRIMARY_CHANGE_BUSY/);
    assert.throws(() => applyMemberControl(current, { kind: "member.remove", participantId: "a", replacementParticipantId: "b", pendingMessages: { kind: "cancel" } }, "remove"), /PRIMARY_CHANGE_BUSY/);
  }
  assert.equal(turn.state, "starting");
}));

test("manual close verifies local process exit, retains unknown facts, fences root actions and unlocks primary CAS", () => coordinationFixture(async ({ api, value, client, root }) => {
  const sent = await client.send(value.workspaceId, value.id, "unknown request", "request");
  let turnId = "", executionId = "";
  await api.update(value.workspaceId, value.id, v => {
    const t = freezeConversationTurn(v, sent.messageId!, "a"); turnId = t.id; executionId = t.executionId!; t.state = "unknown"; t.inputMessageIds = [sent.messageId!];
    const m = v.transport!.messages[0]; m.status = "unknown"; m.deliveries![0].state = "unknown"; Object.assign(m.attempts![0], { state: "unknown", unspawned: false, startedAt: new Date().toISOString() });
    v.transport!.queue.frozen = true; v.transport!.queue.reason = "user";
    v.pendingControl = { kind: "pause", requestId: "pause-unknown", requestedAt: new Date().toISOString(), state: "waiting_reconcile" };
  }, "fixture.unknown");
  let current = await client.show(value.workspaceId, value.id);
  const command = { kind: "request.close", executionId, expectedRequestRevision: current.executions![0].revision } as any;
  await assert.rejects(client.command(value.workspaceId, value.id, command, "close", current.revision), /REQUEST_EXIT_UNCONFIRMED/);
  const dir = path.join(root, "client-v1/activity", value.workspaceId, "conversation-invocations"); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const proof = { schemaVersion: 1, conversationId: value.id, participantId: "a", epoch: 1, host: os.hostname(), pid: process.pid, spawned: true, closeConfirmed: true, processGroupGone: true, settledAt: new Date().toISOString() };
  writeFileSync(path.join(dir, `${turnId}.json`), JSON.stringify(proof), { mode: 0o600 });
  await assert.rejects(client.command(value.workspaceId, value.id, command, "close", current.revision), /REQUEST_EXIT_UNCONFIRMED/);
  // A child process actually exits, giving the fixture a verifiable dead PID.
  const { spawnSync } = await import("node:child_process"); const child = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
  writeFileSync(path.join(dir, `${turnId}.json`), JSON.stringify({ ...proof, pid: child.pid, epoch: 99 }), { mode: 0o600 });
  await assert.rejects(client.command(value.workspaceId, value.id, command, "close", current.revision), /REQUEST_EXIT_UNCONFIRMED/);
  writeFileSync(path.join(dir, `${turnId}.json`), JSON.stringify({ ...proof, pid: child.pid }), { mode: 0o600 });
  const closed = await client.command(value.workspaceId, value.id, command, "close", current.revision);
  assert.deepEqual(await client.command(value.workspaceId, value.id, command, "close", current.revision), closed);
  current = await client.show(value.workspaceId, value.id);
  assert.equal((current as any).primaryChange.allowed, true); assert.equal(api.store.read(value.workspaceId, value.id).turns![0].state, "unknown");
  assert.equal(current.pendingControl, undefined, "closing the last unknown request settles the waiting pause control");
  assert.equal(current.executions![0].state, "cancelled"); assert.ok((current.executions![0] as any).manualClose);
  const closedValue = api.store.read(value.workspaceId, value.id);
  closedValue.transport!.messages[0].routing = { version: 1, mode: "coordinated", primaryRevision: 0, coordinatorParticipantId: "a" };
  assert.equal(coordinatedQueueHolders(closedValue).length, 0);
  await client.command(value.workspaceId, value.id, { kind: "primary.set", targetParticipantId: "b", expectedPrimaryRevision: 0 }, "switch", current.revision);
  const executor = new ConversationExecutor(api, { async run() { throw new Error("must not resume closed request"); } });
  try { await executor.tick(); await executor.idle(); await executor.stop(); } finally { /* no active process */ }
  const afterSwitch = await client.show(value.workspaceId, value.id);
  const revised = await client.command(value.workspaceId, value.id, { kind: "message.revise", messageId: sent.messageId!, expectedMessageRevision: 0,
    text: "corrected after close", participantIds: ["b"], attachmentIds: [], routingVersion: 1, expectedPrimaryRevision: afterSwitch.primaryRevision }, "revise-after-close", afterSwitch.revision);
  const revisedValue = api.store.read(value.workspaceId, value.id), closedExecution = revisedValue.executions!.find(item => item.id === executionId)!;
  assert.ok(closedExecution.manualClose, "manual close evidence survives revision");
  assert.equal(closedExecution.pendingControl, undefined, "revision does not turn a manually closed execution back into pending control");
  assert.equal(revisedValue.transport!.messages.find(message => message.id === sent.messageId)!.supersededBy, revised.messageId);
  const corrected = new ConversationExecutor(api, { async run() { return { state: "succeeded" as const, text: "corrected reply", code: null, unspawned: false, startedAt: null, endedAt: null, workOutput: { text: "corrected reply", disposition: "done" as const, actions: [] } }; } });
  try { await corrected.tick(); await corrected.idle(); assert.equal(api.store.read(value.workspaceId, value.id).transport!.messages.find(message => message.id === revised.messageId)!.status, "succeeded"); }
  finally { await corrected.stop(); }
}));
