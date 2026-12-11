import assert from "node:assert/strict";
import { test } from "node:test";
import { coordinationFixture } from "./fixtures/coordination.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { freezeConversationTurn } from "../packages/runtime/src/conversations/lifecycle.js";
import { conversationContext, visibleConversationMessages } from "../packages/runtime/src/conversations/context.js";
import { conversationTimeline } from "../packages/runtime/src/conversations/activity.js";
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

test("final replies lock the original message and stay visible", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "old", "send");
  const executor = new ConversationExecutor(f.api, { async run() { return done("member reply"); } });
  try {
    await executor.tick(); await executor.idle();
    const before = f.api.store.read(f.value.workspaceId, f.value.id);
    assert.ok(before.transport!.messages.some(m => m.text === "member reply"));
    assert.equal((await f.client.show(f.value.workspaceId, f.value.id) as any).editableMessageId, null);
    await assert.rejects(revise(f, sent.messageId!, "new"), /MESSAGE_REVISION_LOCKED/);
    assert.deepEqual(f.api.store.read(f.value.workspaceId, f.value.id), before);
  } finally { await executor.stop(); }
}));

test("a member claim wins the edit race before any response and does not stop the original", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "old", "send");
  assert.equal((await f.client.show(f.value.workspaceId, f.value.id) as any).editableMessageId, sent.messageId);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const executor = new ConversationExecutor(f.api, { async run({ context, signal }) {
    assert.ok(context.messages.some(message => message.text === "old"));
    await held;
    assert.equal(signal.aborted, false);
    return done("original reply");
  } });
  try {
    await executor.tick();
    assert.equal((await f.client.show(f.value.workspaceId, f.value.id) as any).editableMessageId, null);
    await assert.rejects(revise(f, sent.messageId!, "new", ["b"]), /MESSAGE_REVISION_LOCKED/);
    release(); await executor.idle();
    const after = f.api.store.read(f.value.workspaceId, f.value.id);
    assert.deepEqual(after.transport!.messages.map(m => m.text), ["old", "original reply"]);
  } finally { release(); await executor.stop(); }
}));

test("when a queued revision wins the race, the old recipient does not claim it", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "before", "send", ["a"]);
  const update = f.api.update;
  let edited = false;
  f.api.update = async (workspaceId, conversationId, operation, kind, payload) => {
    if (kind === "turn.prepared" && !edited) {
      edited = true;
      await revise(f, sent.messageId!, "after", ["b"]);
    }
    return update(workspaceId, conversationId, operation, kind, payload);
  };
  const calls: Array<[string, string | undefined]> = [];
  const executor = new ConversationExecutor(f.api, { async run({ turn, context }) {
    calls.push([turn.participantId, context.messages.find(m => m.id === sent.messageId)?.text]);
    return done("ok");
  } });
  try {
    await executor.tick();
    assert.deepEqual(calls, []);
    const message = f.api.store.read(f.value.workspaceId, f.value.id).transport!.messages[0];
    assert.equal(message.status, "queued");
    assert.equal(message.attempts, undefined);
    await executor.tick(); await executor.idle();
    assert.deepEqual(calls, [["b", "after"]]);
  } finally { await executor.stop(); }
}, { primaryCoordination: false }));

for (const unspawned of [true, false]) test("prelaunch failure edit eligibility: unspawned=" + unspawned, () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "before", "send");
  const executor = new ConversationExecutor(f.api, { async run() {
    return { ...done(""), state: "failed", code: "TEST_FAILURE", unspawned, startedAt: unspawned ? null : new Date().toISOString() };
  } });
  try {
    await executor.tick(); await executor.idle();
    assert.equal((await f.client.show(f.value.workspaceId, f.value.id) as any).editableMessageId, unspawned ? sent.messageId : null);
    if (unspawned) {
      const replacement = await revise(f, sent.messageId!, "after");
      assert.notEqual(replacement.messageId, sent.messageId);
      assert.equal(f.api.store.read(f.value.workspaceId, f.value.id).transport!.messages.at(-1)?.text, "after");
    } else await assert.rejects(revise(f, sent.messageId!, "after"), /MESSAGE_REVISION_LOCKED/);
  } finally { await executor.stop(); }
}));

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
  await assert.rejects(revise(f, sent.messageId!, "new"), /MESSAGE_REVISION_LOCKED/);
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

test("unauthorized attachments reject a queued revision without changing the original", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "old", "send");
  const v = await f.client.show(f.value.workspaceId, f.value.id);
  await assert.rejects(f.client.command(f.value.workspaceId, f.value.id, { kind: "message.revise", messageId: sent.messageId!, expectedMessageRevision: 0, text: "new", participantIds: ["a"], attachmentIds: ["missing"], routingVersion: 1, expectedPrimaryRevision: 0 }, "attachment", v.revision), /ATTACHMENT_SCOPE_DENIED/);
  assert.equal(f.api.store.read(f.value.workspaceId, f.value.id).transport!.messages[0].text, "old");
}));

test("a coordinated request with child calls rejects revision without cancelling either child", () => coordinationFixture(async f => {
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
    await assert.rejects(revise(f, sent.messageId!, "new", ["a"]), /MESSAGE_REVISION_LOCKED/); await executor.tick();
    releaseB(); await new Promise(r => setTimeout(r, 30)); await executor.tick(); assert.deepEqual(calls, ["a", "b", "c"]);
    releaseC(); await executor.idle(); await executor.tick();
    const v = f.api.store.read(f.value.workspaceId, f.value.id);
    assert.equal(v.executions![0].state, "paused"); assert.equal(v.transport!.queue.frozen, true);
    assert.deepEqual(calls, ["a", "b", "c"]);
  } finally { releaseB(); releaseC(); await assert.rejects(executor.stop(), /WAITING_RECONCILE/); }
}, { primaryCoordination: false }));

test("revising a last-user message refreezes the current auto participation setting", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "original", "send", ["a"]);
  let current = await f.client.show(f.value.workspaceId, f.value.id);
  await f.client.command(f.value.workspaceId, f.value.id, { kind: "participation.set", enabled: true }, "auto", current.revision);
  current = await f.client.show(f.value.workspaceId, f.value.id);
  const command = { kind: "message.revise", messageId: sent.messageId!, text: "better", participantIds: ["b", "c"], attachmentIds: [], routingVersion: 2,
    expectedPrimaryRevision: 0, expectedMessageRevision: 0, expectedPrimaryCoordination: true, expectedCoordinatorAutoParticipation: true } as any;
  await assert.rejects(f.client.command(f.value.workspaceId, f.value.id, { ...command, expectedCoordinatorAutoParticipation: false }, "stale", current.revision), /COORDINATION_SETTING_CHANGED/);
  await f.client.command(f.value.workspaceId, f.value.id, command, "revise", current.revision);
  const message = f.api.store.read(f.value.workspaceId, f.value.id).transport!.messages[0] as any;
  assert.deepEqual(message.routing, { version: 2, mode: "coordinated", coordinatorParticipantId: "a", coordinatorSource: "primary", coordinatorAutoParticipation: true, primaryRevision: 0 });
}));
