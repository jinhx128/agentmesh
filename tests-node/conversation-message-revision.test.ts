import assert from "node:assert/strict";
import { test } from "node:test";
import { coordinationFixture } from "./fixtures/coordination.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { canDispatchMessage } from "../packages/runtime/src/conversations/dispatch-grants.js";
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
  await pauseForEdit(f, "pause-cli");
  const current = await f.client.show(f.value.workspaceId, f.value.id), file = path.join(f.root, "revise.json");
  writeFileSync(file, JSON.stringify({ kind: "message.revise", messageId: sent.messageId, expectedMessageRevision: 0, text: "CLI correction", participantIds: ["b"], attachmentIds: [], routingVersion: 1, expectedPrimaryRevision: current.primaryRevision }));
  const args = [path.join(process.cwd(), "dist-node/packages/cli/src/cli.js"), "conversations", "command", f.value.id, "--workspace-id", f.value.workspaceId, "--file", file, "--expected-revision", String(current.revision), "--request-id", "cli-revise", "--json"];
  const options = { cwd: path.join(f.root, "workspace"), env: { ...process.env, AGENTMESH_HOME: path.join(f.root, "home"), AGENTMESH_RUNTIME_DIRECTORY: path.join(f.root, "runtime") } };
  const first = await promisify(execFile)(process.execPath, args, options), replay = await promisify(execFile)(process.execPath, args, options);
  assert.deepEqual(JSON.parse(first.stdout), JSON.parse(replay.stdout));
  assert.equal(f.api.store.read(f.value.workspaceId, f.value.id).transport!.messages[0].text, "CLI correction");
}));
const revise = async (f: Parameters<Parameters<typeof coordinationFixture>[0]>[0], messageId: string, text: string, participantIds = ["a"], requestId = "revision", expectedMessageRevision = 0) => {
  const v = await f.client.show(f.value.workspaceId, f.value.id);
  return f.client.command(f.value.workspaceId, f.value.id, { kind: "message.revise", messageId, text, participantIds, attachmentIds: [], routingVersion: 1, expectedPrimaryRevision: v.primaryRevision, expectedMessageRevision } as any, requestId, v.revision);
};
const pauseForEdit = async (f: Parameters<Parameters<typeof coordinationFixture>[0]>[0], requestId = "pause-for-edit") => {
  const v = await f.client.show(f.value.workspaceId, f.value.id);
  return f.client.command(f.value.workspaceId, f.value.id, { kind: "pause" } as any, requestId, v.revision);
};

test("queued last-user revision preserves FIFO and complete prior version, with idempotent HTTP receipt", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "original", "send", ["a"]);
  await pauseForEdit(f, "pause-last");
  const before = await f.client.show(f.value.workspaceId, f.value.id);
  assert.equal(before.messageRevisionStatus?.editable?.impact.consumed, false);
  const command = { kind: "message.revise", messageId: sent.messageId!, text: "corrected", participantIds: ["b"], attachmentIds: [], routingVersion: 1, expectedPrimaryRevision: 0, expectedMessageRevision: 0 } as any;
  const receipt = await f.client.command(f.value.workspaceId, f.value.id, command, "edit", before.revision);
  assert.deepEqual(await f.client.command(f.value.workspaceId, f.value.id, command, "edit", before.revision), receipt);
  assert.equal(receipt.messageId, sent.messageId);
  assert.equal((await f.client.show(f.value.workspaceId, f.value.id)).messageRevisionStatus?.editable?.impact.consumed, false, "the first in-place edit remains unconsumed");
  const v = f.api.store.read(f.value.workspaceId, f.value.id), m = v.transport!.messages[0] as any;
  assert.equal(m.sequence, 1); assert.equal(m.text, "corrected"); assert.deepEqual(m.addressedParticipantIds, ["b"]);
  assert.equal(m.messageRevision, 1); assert.equal(m.previousVersions[0].text, "original");
  assert.deepEqual(m.previousVersions[0].addressedParticipantIds, ["a"]);
  assert.equal((await f.client.show(f.value.workspaceId, f.value.id) as any).lastUserMessageId, m.id);
  assert.equal((visibleConversationMessages(v, "b")[0] as any).previousVersions, undefined);
}));

test("only the latest public root is revisable and stale message versions cannot overwrite", () => coordinationFixture(async f => {
  const first = await f.client.send(f.value.workspaceId, f.value.id, "first", "first");
  const last = await f.client.send(f.value.workspaceId, f.value.id, "last", "last");
  await pauseForEdit(f, "pause-public");
  const beforeOldTarget = structuredClone(f.api.store.read(f.value.workspaceId, f.value.id));
  await assert.rejects(revise(f, first.messageId!, "first corrected", ["a"], "first-edit"), /MESSAGE_NOT_LATEST/);
  assert.deepEqual(f.api.store.read(f.value.workspaceId, f.value.id), beforeOldTarget, "an old-target rejection is atomic");
  await revise(f, last.messageId!, "last corrected", ["a"], "last-edit");
  const messages = f.api.store.read(f.value.workspaceId, f.value.id).transport!.messages;
  assert.equal(messages.find(message => message.id === first.messageId)!.text, "first");
  assert.equal(messages.find(message => message.id === last.messageId)!.text, "last corrected");
  await assert.rejects(revise(f, last.messageId!, "stale", ["a"], "stale"), /MESSAGE_REVISION_CONFLICT/);
}));

test("final replies remain revisable while the original stays visible for audit", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "old", "send");
  const executor = new ConversationExecutor(f.api, { async run() { return done("member reply"); } });
  try {
    await executor.tick(); await executor.idle();
    const before = f.api.store.read(f.value.workspaceId, f.value.id);
    assert.ok(before.transport!.messages.some(m => m.text === "member reply"));
    const projected: any = await f.client.show(f.value.workspaceId, f.value.id);
    assert.equal(projected.messageRevisionStatus?.editable?.messageId ?? null, sent.messageId);
    assert.equal("editableMessageId" in projected, false, "the old plural-era top-level projection is removed");
    assert.equal("messageRevisionImpacts" in projected, false);
    assert.equal(projected.messageRevisionStatus.editable.impact.consumed, true);
    const replacement = await revise(f, sent.messageId!, "new");
    assert.notEqual(replacement.messageId, sent.messageId);
    const after = f.api.store.read(f.value.workspaceId, f.value.id);
    assert.equal(after.transport!.messages.find(message => message.id === sent.messageId)!.supersededBy, replacement.messageId);
    assert.ok(after.transport!.messages.some(message => message.text === "member reply"));
  } finally { await executor.stop(); }
}));

test("a member claim wins the edit race before any response and does not stop the original", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "old", "send");
  assert.equal((await f.client.show(f.value.workspaceId, f.value.id) as any).messageRevisionStatus?.editable?.messageId ?? null, null, "active queued work is hidden until pause succeeds");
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
    assert.equal((await f.client.show(f.value.workspaceId, f.value.id) as any).messageRevisionStatus?.editable?.messageId ?? null, null);
    await assert.rejects(revise(f, sent.messageId!, "new", ["b"]), /MESSAGE_REVISION_LOCKED/);
    release(); await executor.idle();
    const after = f.api.store.read(f.value.workspaceId, f.value.id);
    assert.deepEqual(after.transport!.messages.map(m => m.text), ["old", "original reply"]);
  } finally { release(); await executor.stop(); }
}));

test("a revision attempted while the request is being claimed is rejected and the original continues", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "before", "send", ["a"]);
  const update = f.api.update;
  let revisionError: unknown;
  f.api.update = async (workspaceId, conversationId, operation, kind, payload) => {
    if (kind === "turn.prepared" && !revisionError) {
      try { await revise(f, sent.messageId!, "after", ["b"]); } catch (error) { revisionError = error; }
    }
    return update(workspaceId, conversationId, operation, kind, payload);
  };
  const calls: Array<[string, string | undefined]> = [];
  const executor = new ConversationExecutor(f.api, { async run({ turn, context }) {
    calls.push([turn.participantId, context.messages.find(m => m.id === sent.messageId)?.text]);
    return done("ok");
  } });
  try { await executor.tick(); await executor.idle(); assert.match(String(revisionError), /MESSAGE_REVISION_LOCKED/); assert.deepEqual(calls, [["a", "before"]]); }
  finally { await executor.stop(); }
}, { primaryCoordination: false }));

for (const unspawned of [true, false]) test("prelaunch failure edit eligibility: unspawned=" + unspawned, () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "before", "send");
  const executor = new ConversationExecutor(f.api, { async run() {
    return { ...done(""), state: "failed", code: "TEST_FAILURE", unspawned, startedAt: unspawned ? null : new Date().toISOString() };
  } });
  try {
    await executor.tick(); await executor.idle();
    assert.equal((await f.client.show(f.value.workspaceId, f.value.id) as any).messageRevisionStatus?.editable?.messageId ?? null, sent.messageId);
    const replacement = await revise(f, sent.messageId!, "after");
    assert.equal(replacement.messageId === sent.messageId, unspawned, "only a call that never reached a model is edited in place");
    const current = f.api.store.read(f.value.workspaceId, f.value.id);
    assert.equal(current.transport!.messages.at(-1)?.text, "after");
    assert.equal(current.historyRecoveries?.length ?? 0, unspawned ? 0 : 1);
    if (unspawned) {
      await pauseForEdit(f, "pause-second-in-place");
      const second = await revise(f, sent.messageId!, "after again", ["a"], "second-in-place", 1);
      assert.equal(second.messageId, sent.messageId, "the retained audit turn does not turn a prepared failure into consumed history");
      assert.equal(f.api.store.read(f.value.workspaceId, f.value.id).historyRecoveries?.length ?? 0, 0);
    }
  } finally { await executor.stop(); }
}));

test("unknown execution rejects resend atomically, while conversation pause and restart freeze remain intact", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "old", "send");
  await f.api.update(f.value.workspaceId, f.value.id, v => { const t = freezeConversationTurn(v, sent.messageId!, "a"); t.state = "unknown"; }, "fixture.unknown");
  const before = f.api.store.read(f.value.workspaceId, f.value.id);
  await assert.rejects(revise(f, sent.messageId!, "new"), /WAITING_RECONCILE/);
  assert.deepEqual(f.api.store.read(f.value.workspaceId, f.value.id), before);
  for (const reason of ["user", "service_restart"] as const) {
    await f.api.update(f.value.workspaceId, f.value.id, v => { v.turns![0].state = "cancelled"; v.transport!.messages[0].deliveries![0].state = "cancelled"; v.transport!.messages[0].attempts![0].state = "cancelled"; v.transport!.messages[0].attempts![0].unspawned = false; v.transport!.messages[0].attempts![0].startedAt = new Date().toISOString(); v.transport!.messages[0].status = "cancelled"; v.executions![0].state = "cancelled"; v.state = "paused"; v.transport!.queue.frozen = true; v.transport!.queue.reason = reason; }, "fixture.pause");
    const current = f.api.store.read(f.value.workspaceId, f.value.id).transport!.messages.filter(m => !m.internal && !m.senderParticipantId).at(-1)!;
    await revise(f, current.id, "new", ["a"], reason);
    const v = f.api.store.read(f.value.workspaceId, f.value.id); assert.equal(v.state, "paused"); assert.equal(v.transport!.queue.frozen, true); assert.equal(v.transport!.queue.reason, reason);
  }
}));

test("readdressing an old queued message never grants a newly joined member unselected history", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "secret old", "send");
  await pauseForEdit(f, "pause-readdress");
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
  await pauseForEdit(f, "pause-legacy");
  await assert.rejects(revise(f, sent.messageId!, "outdated"), /MESSAGE_REVISION_CONFLICT/);
}));

test("revision event updates the old source even when only the newest timeline page is loaded", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "old", "send");
  const executor = new ConversationExecutor(f.api, { async run() { return done("member reply"); } });
  try {
    await executor.tick(); await executor.idle();
    await revise(f, sent.messageId!, "new");
    const page = conversationTimeline(f.api.store.read(f.value.workspaceId, f.value.id), Infinity, 1);
    assert.ok(page.updates.some(m => m.id === sent.messageId && m.supersededBy));
  } finally { await executor.stop(); }
}));


test("unauthorized attachments reject a queued revision without changing the original", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "old", "send");
  await pauseForEdit(f, "pause-attachment");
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

test("the latest unknown root never falls back to an earlier editable message", () => coordinationFixture(async f => {
  const first = await f.client.send(f.value.workspaceId, f.value.id, "first", "first", ["a"]);
  const executor = new ConversationExecutor(f.api, { async run() { return done("first reply"); } });
  try {
    await executor.tick(); await executor.idle();
    const second = await f.client.send(f.value.workspaceId, f.value.id, "second", "second", ["a"]);
    await f.api.update(f.value.workspaceId, f.value.id, value => { const turn = freezeConversationTurn(value, second.messageId!, "a"); turn.state = "unknown"; }, "fixture.latest-unknown");
    assert.equal((await f.client.show(f.value.workspaceId, f.value.id) as any).messageRevisionStatus?.editable ?? null, null);
    await assert.rejects(revise(f, first.messageId!, "old fallback", ["a"], "old-fallback"), /MESSAGE_NOT_LATEST/);
    await assert.rejects(revise(f, second.messageId!, "unknown fallback", ["a"], "unknown-fallback"), /WAITING_RECONCILE/);
  } finally { await assert.rejects(executor.stop(), /WAITING_RECONCILE/); }
}));

test("sequence selects the newest valid root even when the persisted array is out of order", () => coordinationFixture(async f => {
  const first = await f.client.send(f.value.workspaceId, f.value.id, "first", "first", ["a"]);
  const executor = new ConversationExecutor(f.api, { async run() { return done("reply"); } });
  try {
    await executor.tick(); await executor.idle();
    const second = await f.client.send(f.value.workspaceId, f.value.id, "second", "second", ["a"]);
    await executor.tick(); await executor.idle();
    await f.api.update(f.value.workspaceId, f.value.id, value => { value.transport!.messages.reverse(); }, "fixture.array-order");
    const shown: any = await f.client.show(f.value.workspaceId, f.value.id);
    assert.notEqual(first.messageId, second.messageId);
    assert.equal(shown.messageRevisionStatus.editable?.messageId, second.messageId);
    await assert.rejects(revise(f, first.messageId!, "old", ["a"], "array-old"), /MESSAGE_NOT_LATEST/);
  } finally { await executor.stop(); }
}));

test("runtime coordinated retry messages never replace the user root as the edit candidate", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "root", "root", ["a"]);
  const executor = new ConversationExecutor(f.api, { async run() { return done("reply"); } });
  try {
    await executor.tick(); await executor.idle();
    await f.api.update(f.value.workspaceId, f.value.id, value => {
      const original = value.transport!.messages.find(message => message.id === sent.messageId)!;
      const execution = value.executions!.find(item => item.rootMessageId === sent.messageId)!;
      const retry = structuredClone(original);
      retry.id = "coordinated-retry"; retry.sequence = value.transport!.messages.reduce((max, message) => Math.max(max, message.sequence), 0) + 1;
      retry.text = "请重试第 1 条请求"; retry.retryOfExecutionId = execution.id; retry.status = "succeeded";
      delete retry.executionId; delete retry.deliveries; delete retry.routing;
      retry.addressedParticipantIds = ["a"];
      retry.attempts = [{ ...original.attempts![0]!, id: "coordinated-retry-attempt" }];
      value.transport!.messages.push(retry);
    }, "fixture.coordinated-retry");
    const shown: any = await f.client.show(f.value.workspaceId, f.value.id);
    assert.equal(shown.messageRevisionStatus.editable?.messageId, sent.messageId);
    assert.equal(shown.lastUserMessageId, sent.messageId);
    assert.deepEqual(shown.messageRevisionStatus.editable.impact.laterUserInputIds, [], "runtime retry messages are not subsequent user input");
  } finally { await executor.stop(); }
}));

test("revision candidate uses persisted sequence and ignores a newer never-started cancellation tombstone", () => coordinationFixture(async f => {
  const first = await f.client.send(f.value.workspaceId, f.value.id, "first", "first", ["a"]);
  const executor = new ConversationExecutor(f.api, { async run() { return done("first reply"); } });
  try {
    await executor.tick(); await executor.idle();
    const second = await f.client.send(f.value.workspaceId, f.value.id, "second", "second", ["a"]);
    await f.api.update(f.value.workspaceId, f.value.id, value => {
      const target = value.transport!.messages.find(message => message.id === second.messageId)!;
      target.status = "cancelled"; target.intentStatus = "pending";
      value.transport!.messages.reverse();
      value.transport!.queue.frozen = true;
      value.state = "paused";
    }, "fixture.tombstone");
    const shown: any = await f.client.show(f.value.workspaceId, f.value.id);
    assert.equal(shown.messageRevisionStatus.editable?.messageId, first.messageId, "array order and a never-started tombstone do not change the candidate");
    assert.equal(shown.lastUserMessageId, first.messageId);
  } finally { await executor.stop(); }
}));

test("the default message page pins an editable root even when many replies follow it", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "root", "root", ["a"]);
  const executor = new ConversationExecutor(f.api, { async run() { return done("root reply"); } });
  try {
    await executor.tick(); await executor.idle();
    await f.api.update(f.value.workspaceId, f.value.id, value => {
      const root = value.transport!.messages[0]!, template = value.transport!.messages.find(message => message.senderParticipantId)!;
      for (let index = 0; index < 30; index++) {
        const reply = structuredClone(template);
        reply.id = `reply-${index}`; reply.sequence = root.sequence + index + 1; reply.text = `reply ${index}`;
        value.transport!.messages.push(reply);
      }
    }, "fixture.long-replies");
    const shown: any = await f.client.show(f.value.workspaceId, f.value.id);
    assert.equal(shown.messageRevisionStatus.editable?.messageId, sent.messageId);
    assert.ok(shown.transport.messages.some((message: any) => message.id === sent.messageId), "the editable target remains in the default page");
    assert.ok(shown.transport.messages.length <= 20);
    const timeline = conversationTimeline(f.api.store.read(f.value.workspaceId, f.value.id), Number.MAX_SAFE_INTEGER, 20, sent.messageId);
    assert.ok(timeline.entries.some(entry => entry.type === "message" && entry.message.id === sent.messageId), "the real timeline page pins the same editable target");
    assert.equal(conversationTimeline(f.api.store.read(f.value.workspaceId, f.value.id), Number.MAX_SAFE_INTEGER, 1, sent.messageId).entries.length, 1, "pinning never exceeds the requested page limit");
  } finally { await executor.stop(); }
}));

test("direct revision cannot bypass a conversation-wide active lock", () => coordinationFixture(async f => {
  const first = await f.client.send(f.value.workspaceId, f.value.id, "first", "first", ["a"]);
  const executor = new ConversationExecutor(f.api, { async run() { return done("reply"); } });
  try {
    await executor.tick(); await executor.idle();
    const second = await f.client.send(f.value.workspaceId, f.value.id, "second", "second", ["a"]);
    await executor.tick(); await executor.idle();
    await f.api.update(f.value.workspaceId, f.value.id, value => { value.executions!.find(item => item.rootMessageId === first.messageId)!.state = "active"; }, "fixture.global-active");
    assert.equal((await f.client.show(f.value.workspaceId, f.value.id) as any).messageRevisionStatus.editable, null);
    const before = structuredClone(f.api.store.read(f.value.workspaceId, f.value.id));
    await assert.rejects(revise(f, second.messageId!, "bypass", ["a"], "bypass"), /MESSAGE_REVISION_LOCKED/);
    assert.deepEqual(f.api.store.read(f.value.workspaceId, f.value.id), before);
  } finally { await executor.stop(); }
}));

test("paused multi-recipient revision keeps its grant until every addressed member is delivered", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "team", "team", ["a"]);
  await pauseForEdit(f, "pause-fanout");
  await revise(f, sent.messageId!, "team corrected", ["b", "c"], "fanout-revision");
  const calls: string[] = [];
  const executor = new ConversationExecutor(f.api, { async run({ turn }) { calls.push(turn.participantId); return done(`${turn.participantId} done`); } });
  try {
    for (let index = 0; index < 6; index++) { await executor.tick(); await executor.idle(); }
    assert.deepEqual([...calls].sort(), ["b", "c"]);
  } finally { await executor.stop(); }
}, { primaryCoordination: false }));

test("a service-restart freeze blocks ordinary entries and residual target grants", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "queued", "queued", ["a"]);
  await pauseForEdit(f, "pause-grant");
  await revise(f, sent.messageId!, "corrected", ["a"], "granted");
  await f.api.update(f.value.workspaceId, f.value.id, value => { value.transport!.queue.reason = "service_restart"; }, "fixture.restart-reason");
  let value = f.api.store.read(f.value.workspaceId, f.value.id), message = value.transport!.messages.find(item => item.id === sent.messageId)!;
  assert.equal(canDispatchMessage(value, message), false, "a restart freeze blocks an old pause-time grant");
  const calls: string[] = [];
  const executor = new ConversationExecutor(f.api, { async run({ turn }) { calls.push(turn.participantId); return done("must not run across restart freeze"); } });
  try { await executor.tick(); await executor.idle(); assert.deepEqual(calls, []); }
  finally { await executor.stop(); }
  value = structuredClone(value); value.transport!.queue.reason = "deleted";
  assert.equal(canDispatchMessage(value, message), false);
  value.transport!.queue.frozen = true; value.transport!.queue.reason = "user"; value.turns = [{ state: "unknown" } as any];
  assert.equal(canDispatchMessage(value, message), false, "an unresolved unknown still fences residual grants");
}));


test("a paused needs-user-choice item uses queue editing and never historical revision", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "choice", "choice", ["a"]);
  await pauseForEdit(f, "pause-choice");
  await f.api.update(f.value.workspaceId, f.value.id, value => { const message = value.transport!.messages[0]!; message.status = "needs_user_choice"; message.intentStatus = "needs_user_choice"; }, "fixture.choice");
  assert.equal((await f.client.show(f.value.workspaceId, f.value.id) as any).messageRevisionStatus.editable, null);
  await assert.rejects(revise(f, sent.messageId!, "not historical", ["a"], "choice-revise"), /MESSAGE_NOT_EDITABLE/);
  const shown: any = await f.client.show(f.value.workspaceId, f.value.id);
  await f.client.command(f.value.workspaceId, f.value.id, { kind: "message.edit", messageId: sent.messageId!, text: "queue corrected" }, "choice-edit", shown.revision);
  const edited = f.api.store.read(f.value.workspaceId, f.value.id);
  assert.equal(edited.transport!.messages[0]!.text, "queue corrected");
  assert.ok(edited.dispatchGrants?.some(grant => grant.rootMessageId === sent.messageId && grant.state === "active"));
}));

test("revising a last-user message refreezes the current auto participation setting", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "original", "send", ["a"]);
  let current = await f.client.show(f.value.workspaceId, f.value.id);
  await f.client.command(f.value.workspaceId, f.value.id, { kind: "participation.set", enabled: true }, "auto", current.revision);
  await pauseForEdit(f, "pause-auto");
  current = await f.client.show(f.value.workspaceId, f.value.id);
  const command = { kind: "message.revise", messageId: sent.messageId!, text: "better", participantIds: ["b", "c"], attachmentIds: [], routingVersion: 2,
    expectedPrimaryRevision: 0, expectedMessageRevision: 0, expectedPrimaryCoordination: true, expectedCoordinatorAutoParticipation: true } as any;
  await assert.rejects(f.client.command(f.value.workspaceId, f.value.id, { ...command, expectedCoordinatorAutoParticipation: false }, "stale", current.revision), /COORDINATION_SETTING_CHANGED/);
  await f.client.command(f.value.workspaceId, f.value.id, command, "revise", current.revision);
  const message = f.api.store.read(f.value.workspaceId, f.value.id).transport!.messages[0] as any;
  assert.deepEqual(message.routing, { version: 2, mode: "coordinated", coordinatorParticipantId: "a", coordinatorSource: "primary", coordinatorAutoParticipation: true, primaryRevision: 0 });
}));
