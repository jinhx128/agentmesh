import assert from "node:assert/strict";
import { test } from "node:test";
import { coordinationFixture } from "./fixtures/coordination.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { freezeConversationTurn } from "../packages/runtime/src/conversations/lifecycle.js";
import { conversationContext, visibleConversationMessages } from "../packages/runtime/src/conversations/context.js";
import { conversationTimeline } from "../packages/runtime/src/conversations/activity.js";
import { messageRevisionStatus } from "../packages/runtime/src/conversations/message-revisions.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFileSync } from "node:fs";
import path from "node:path";

const done = (text: string) => ({ state: "succeeded" as const, text, code: null, unspawned: false, startedAt: null, endedAt: null, workOutput: { text, disposition: "done" as const, actions: [] } });

test("CLI generic command submits and replays a revision against an isolated runtime", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "before", "cli-send");
  const current = await f.client.show(f.value.workspaceId, f.value.id), file = path.join(f.root, "revise.json");
  writeFileSync(file, JSON.stringify({ kind: "message.revise", messageId: sent.messageId, expectedMessageRevision: 0, text: "CLI correction", participantIds: ["b"], attachmentIds: [], routingVersion: 1, expectedPrimaryRevision: current.primaryRevision }));
  const args = [path.join(process.cwd(), "dist-node/packages/cli/src/cli.js"), "conversations", "command", f.value.id, "--workspace-id", f.value.workspaceId, "--file", file, "--expected-revision", String(current.revision), "--request-id", "cli-revise", "--json"];
  const options = { cwd: path.join(f.root, "workspace"), env: { ...process.env, AGENTMESH_HOME: path.join(f.root, "home"), AGENTMESH_RUNTIME_DIRECTORY: path.join(f.root, "runtime") } };
  const first = await promisify(execFile)(process.execPath, args, options), replay = await promisify(execFile)(process.execPath, args, options);
  assert.deepEqual(JSON.parse(first.stdout), JSON.parse(replay.stdout));
  assert.equal(f.api.store.read(f.value.workspaceId, f.value.id).transport!.messages[0].text, "CLI correction");
}));
const revise = async (f: Parameters<Parameters<typeof coordinationFixture>[0]>[0], messageId: string, text: string, participantIds = ["a"], requestId = "revision") => {
  const v = await f.client.show(f.value.workspaceId, f.value.id);
  return f.client.command(f.value.workspaceId, f.value.id, { kind: "message.revise", messageId, text, participantIds, attachmentIds: [], routingVersion: 1, expectedPrimaryRevision: v.primaryRevision, expectedMessageRevision: 0 } as any, requestId, v.revision);
};

test("queued last-user revision preserves FIFO and complete prior version, with idempotent HTTP receipt", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "original", "send", ["a"]);
  const before = await f.client.show(f.value.workspaceId, f.value.id);
  const command = { kind: "message.revise", messageId: sent.messageId!, text: "corrected", participantIds: ["b"], attachmentIds: [], routingVersion: 1, expectedPrimaryRevision: 0, expectedMessageRevision: 0 } as any;
  const receipt = await f.client.command(f.value.workspaceId, f.value.id, command, "edit", before.revision);
  assert.deepEqual(await f.client.command(f.value.workspaceId, f.value.id, command, "edit", before.revision), receipt);
  assert.equal(receipt.messageId, sent.messageId);
  const v = f.api.store.read(f.value.workspaceId, f.value.id), m = v.transport!.messages[0] as any;
  assert.equal(m.sequence, 1); assert.equal(m.text, "corrected"); assert.deepEqual(m.addressedParticipantIds, ["b"]);
  assert.equal(m.messageRevision, 1); assert.equal(m.previousVersions[0].text, "original");
  assert.deepEqual(m.previousVersions[0].addressedParticipantIds, ["a"]);
  assert.equal((await f.client.show(f.value.workspaceId, f.value.id) as any).lastUserMessageId, m.id);
  assert.equal((visibleConversationMessages(v, "b")[0] as any).previousVersions, undefined);
}));

test("only the actual last public user message is revisable, and stale message versions cannot overwrite", () => coordinationFixture(async f => {
  const first = await f.client.send(f.value.workspaceId, f.value.id, "first", "first");
  const last = await f.client.send(f.value.workspaceId, f.value.id, "last", "last");
  await assert.rejects(revise(f, first.messageId!, "no"), /MESSAGE_NOT_LAST_USER/);
  await revise(f, last.messageId!, "yes");
  await assert.rejects(revise(f, last.messageId!, "stale", ["a"], "stale"), /MESSAGE_REVISION_CONFLICT/);
}));

for (const state of ["completed", "failed", "cancelled", "paused", "waiting"] as const) test(`revision of ${state} request creates a new identity without replacing native epoch or resuming other requests`, () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "old", "send");
  await f.api.update(f.value.workspaceId, f.value.id, v => { const t = freezeConversationTurn(v, sent.messageId!, "a"); t.state = "succeeded"; const m = v.transport!.messages[0]; m.status = "succeeded"; m.deliveries![0].state = "succeeded"; m.attempts![0].state = "succeeded"; v.executions![0].state = state; }, "fixture.terminal");
  const result = await revise(f, sent.messageId!, "new");
  assert.notEqual(result.messageId, sent.messageId);
  const v = f.api.store.read(f.value.workspaceId, f.value.id), messages = v.transport!.messages as any[];
  assert.equal(messages[0].text, "old"); assert.equal(messages[0].supersededBy, result.messageId);
  assert.equal(messages[1].revisionOf, sent.messageId); assert.equal(messages[1].text, "new");
  assert.equal(v.participants[0].sessionEpoch, 1);
  if (state === "paused" || state === "waiting") assert.equal(v.executions![0].state, "cancelled");
}));

test("running revision waits for the old process even when addressed to an idle member, and fences late actions", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "old", "send");
  let release!: () => void; const held = new Promise<void>(r => release = r); const calls: string[] = [];
  const executor = new ConversationExecutor(f.api, { async run({ turn, signal }) {
    calls.push(turn.participantId);
    if (turn.messageId === sent.messageId) { await held; assert.equal(signal.aborted, true); return { ...done("late"), workOutput: { text: "late", disposition: "done", actions: [{ kind: "task.delegate", id: "late", ownerParticipantId: "c", title: "late", request: "late", dependsOn: [] }] } }; }
    return done("new reply");
  } });
  try {
    await executor.tick(); const result = await revise(f, sent.messageId!, "new", ["b"]);
    await executor.tick(); assert.deepEqual(calls, ["a"]);
    const waiting = await f.client.show(f.value.workspaceId, f.value.id) as any;
    assert.deepEqual(waiting.messageRevisionStatus.waitingMessageIds, [result.messageId]);
    assert.ok(waiting.messageRevisionStatus.supersededMessageIds.includes(sent.messageId));
    const snapshot = f.api.store.read(f.value.workspaceId, f.value.id);
    assert.throws(() => freezeConversationTurn(snapshot, result.messageId!, "b"), /MESSAGE_REVISION_WAITING/);
    const cancelledCopy = structuredClone(snapshot);
    cancelledCopy.transport!.messages.find(m => m.id === result.messageId)!.status = "cancelled";
    assert.deepEqual(messageRevisionStatus(cancelledCopy).waitingMessageIds, [], "a cancelled replacement no longer advertises pending delivery");
    release(); await executor.idle(); await executor.tick(); await executor.idle();
    assert.deepEqual(calls, ["a", "b"]);
    assert.deepEqual((await f.client.show(f.value.workspaceId, f.value.id) as any).messageRevisionStatus.waitingMessageIds, []);
    const v = f.api.store.read(f.value.workspaceId, f.value.id);
    assert.equal(v.executions![0].delegations.length, 0); assert.equal(v.executions![0].state, "cancelled");
  } finally { release(); await executor.stop(); }
}, { primaryCoordination: false }));

test("an in-place correction does not retain hidden source references that its new recipient cannot read", () => coordinationFixture(async f => {
  const secret = await f.client.send(f.value.workspaceId, f.value.id, "private old source", "source");
  await f.api.update(f.value.workspaceId, f.value.id, v => { v.participants.find(p => p.id === "b")!.joinedSequence = 1; v.transport!.messages[0].status = "cancelled"; }, "fixture.join");
  const before = await f.client.show(f.value.workspaceId, f.value.id);
  const sent = await f.client.command(f.value.workspaceId, f.value.id, { kind: "send", text: "original", participantIds: ["a"], inputMessageIds: [secret.messageId!], routingVersion: 1, expectedPrimaryRevision: before.primaryRevision }, "with-source", before.revision);
  const result = await revise(f, sent.messageId!, "replacement text", ["b"]);
  assert.equal(result.messageId, sent.messageId);
  const value = f.api.store.read(f.value.workspaceId, f.value.id), replacement = value.transport!.messages.find(m => m.id === result.messageId)!;
  assert.equal(replacement.inputMessageIds, undefined);
  assert.deepEqual(conversationContext(value, "b", undefined, replacement.id).messages.map(m => m.text), ["replacement text"]);
}));

test("unknown execution rejects resend atomically, while conversation pause and restart freeze remain intact", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "old", "send");
  await f.api.update(f.value.workspaceId, f.value.id, v => { const t = freezeConversationTurn(v, sent.messageId!, "a"); t.state = "unknown"; }, "fixture.unknown");
  const before = f.api.store.read(f.value.workspaceId, f.value.id);
  await assert.rejects(revise(f, sent.messageId!, "new"), /WAITING_RECONCILE/);
  assert.deepEqual(f.api.store.read(f.value.workspaceId, f.value.id), before);
  for (const reason of ["user", "service_restart"] as const) {
    await f.api.update(f.value.workspaceId, f.value.id, v => { v.turns![0].state = "cancelled"; v.transport!.messages[0].deliveries![0].state = "cancelled"; v.transport!.messages[0].attempts![0].state = "cancelled"; v.transport!.messages[0].status = "cancelled"; v.executions![0].state = "cancelled"; v.state = "paused"; v.transport!.queue.frozen = true; v.transport!.queue.reason = reason; }, "fixture.pause");
    const current = f.api.store.read(f.value.workspaceId, f.value.id).transport!.messages.filter(m => !m.internal && !m.senderParticipantId).at(-1)!;
    await revise(f, current.id, "new", ["a"], reason);
    const v = f.api.store.read(f.value.workspaceId, f.value.id); assert.equal(v.state, "paused"); assert.equal(v.transport!.queue.frozen, true); assert.equal(v.transport!.queue.reason, reason);
  }
}));

test("readdressing an old queued message never grants a newly joined member unselected history", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "secret old", "send");
  await f.api.update(f.value.workspaceId, f.value.id, v => { v.participants.find(p => p.id === "d")!.joinedSequence = 1; }, "fixture.join");
  const result = await revise(f, sent.messageId!, "new public", ["d"]);
  assert.notEqual(result.messageId, sent.messageId);
  const visible = visibleConversationMessages(f.api.store.read(f.value.workspaceId, f.value.id), "d");
  assert.deepEqual(visible.map(m => m.text), ["new public"]); assert.equal((visible[0] as any).revisionOf, undefined);
}));

test("legacy queue edit also advances the message version so a newer correction cannot overwrite it", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "old", "send");
  const v = await f.client.show(f.value.workspaceId, f.value.id);
  await f.client.command(f.value.workspaceId, f.value.id, { kind: "message.edit", messageId: sent.messageId!, text: "legacy change" }, "legacy", v.revision);
  await assert.rejects(revise(f, sent.messageId!, "outdated"), /MESSAGE_REVISION_CONFLICT/);
}));

test("revision event updates the old source even when only the newest timeline page is loaded", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "old", "send");
  await f.api.update(f.value.workspaceId, f.value.id, v => { v.transport!.messages[0].status = "cancelled"; }, "fixture.cancelled");
  await revise(f, sent.messageId!, "new");
  const page = conversationTimeline(f.api.store.read(f.value.workspaceId, f.value.id), Infinity, 1);
  assert.ok(page.updates.some(m => m.id === sent.messageId && m.supersededBy));
}));

test("unauthorized attachments reject revision without stopping the old request", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "old", "send");
  await f.api.update(f.value.workspaceId, f.value.id, v => { freezeConversationTurn(v, sent.messageId!, "a"); }, "fixture.running");
  const v = await f.client.show(f.value.workspaceId, f.value.id);
  await assert.rejects(f.client.command(f.value.workspaceId, f.value.id, { kind: "message.revise", messageId: sent.messageId!, expectedMessageRevision: 0, text: "new", participantIds: ["a"], attachmentIds: ["missing"], routingVersion: 1, expectedPrimaryRevision: 0 }, "attachment", v.revision), /ATTACHMENT_SCOPE_DENIED/);
  assert.equal(f.api.store.read(f.value.workspaceId, f.value.id).executions![0].pendingControl, undefined);
}));

test("revision waits for every child, preserves an unrelated paused root, and remains blocked by an unknown exit", () => coordinationFixture(async f => {
  const other = await f.client.send(f.value.workspaceId, f.value.id, "unrelated", "unrelated", ["d"]);
  await f.api.update(f.value.workspaceId, f.value.id, v => { const t = freezeConversationTurn(v, other.messageId!, "d"); t.state = "cancelled"; const m = v.transport!.messages[0]; m.status = "cancelled"; m.deliveries![0].state = "cancelled"; m.attempts![0].state = "cancelled"; v.executions![0].state = "paused"; }, "fixture.unrelated");
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "old team", "team", ["a", "b", "c"], { routingVersion: 1, expectedPrimaryRevision: 0 });
  let releaseB!: () => void, releaseC!: () => void;
  const b = new Promise<void>(r => releaseB = r), c = new Promise<void>(r => releaseC = r); const calls: string[] = [];
  const executor = new ConversationExecutor(f.api, { async run({ turn }) {
    calls.push(turn.participantId);
    if (turn.messageId === sent.messageId) return { ...done("plan"), workOutput: { text: "plan", disposition: "done", actions: ["b", "c"].map(id => ({ kind: "task.delegate", id, ownerParticipantId: id, title: id, request: id, dependsOn: [] })) } };
    await (turn.participantId === "b" ? b : c);
    return turn.participantId === "c" ? { ...done(""), state: "unknown", code: "EXIT_UNCONFIRMED" } : { ...done(""), state: "cancelled" };
  } });
  try {
    await executor.tick(); await executor.idle(); await executor.tick(); await executor.tick();
    await revise(f, sent.messageId!, "new", ["a"]); await executor.tick();
    releaseB(); await new Promise(r => setTimeout(r, 30)); await executor.tick(); assert.deepEqual(calls, ["a", "b", "c"]);
    releaseC(); await executor.idle(); await executor.tick();
    const v = f.api.store.read(f.value.workspaceId, f.value.id);
    assert.equal(v.executions![0].state, "paused"); assert.equal(v.transport!.queue.frozen, true);
    assert.deepEqual(calls, ["a", "b", "c"]);
  } finally { releaseB(); releaseC(); await assert.rejects(executor.stop(), /WAITING_RECONCILE/); }
}, { primaryCoordination: false }));
