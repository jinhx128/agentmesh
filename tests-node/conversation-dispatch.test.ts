import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor, type ConversationTurnRunner } from "../packages/runtime/src/conversations/executor.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";

const done = (text: string) => ({ state: "succeeded" as const, text, code: null, unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
test("ordinary send and intent aliases reach their addressed member without classification or work creation", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-direct-message-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => profile });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  let classifications = 0;
  const calls: Parameters<ConversationTurnRunner["run"]>[0][] = [];
  const executor = new ConversationExecutor(api, { async run(input) { calls.push(input); return done("answer"); } }, { async classify() { classifications++; throw Error("classifier must not run"); } });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace);
    const created = await client.create({ workspaceId: ws.id, title: "direct", mode: "team", primaryParticipantIndex: 0,
      participants: ["A", "B"].map(name => ({ profileId: "direct", name, responsibility: "work", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } })) });
    const c = created.conversationId, [a, b] = (await client.show(ws.id, c)).participants;
    const first = await client.submitIntent(ws.id, c, "你是什么模型？", "first", [a.id]);
    let current = await client.show(ws.id, c);
    await client.command(ws.id, c, { kind: "message.edit", messageId: first.messageId!, text: "修改后的问题" }, "edit", current.revision);
    await executor.tick(); await executor.idle();
    current = await client.show(ws.id, c);
    await client.command(ws.id, c, { kind: "primary.set", targetParticipantId: b.id }, "primary", current.revision);
    const second = await client.send(ws.id, c, "现在由你回复", "second");
    for (let i = 0; i < 3; i++) { await executor.tick(); await executor.idle(); }
    assert.equal(classifications, 0);
    assert.deepEqual(calls.map(x => [x.turn.messageId, x.turn.participantId]), [[first.messageId, a.id], [second.messageId, b.id]]);
    assert.equal(calls[0].context.messages.find(m => m.id === first.messageId)?.text, "修改后的问题");
    const result = api.store.read(ws.id, c);
    assert.equal(result.work?.length ?? 0, 0);
    assert.ok(result.transport!.messages.filter(m => !m.senderParticipantId).every(m => !m.intentStatus && !m.classificationAttempts));
  } finally { await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
});
test("dispatch serializes each participant, blocks a busy primary switch and permits explicit parallel recipients", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-dispatch-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => profile });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  const calls: Parameters<ConversationTurnRunner["run"]>[0][] = [];
  const executor = new ConversationExecutor(api, { async run(input) { calls.push(input); if (calls.length === 1) await held; return done(`reply ${input.turn.participantId}`); } });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), created = await client.create({ workspaceId: ws.id, title: "dispatch", mode: "team", primaryParticipantIndex: 0, primaryCoordination: false,
      participants: ["A", "B"].map(name => ({ profileId: "direct", name, responsibility: "work", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } })) });
    const c = created.conversationId, first = await client.send(ws.id, c, "A first"), second = await client.send(ws.id, c, "A queued");
    await executor.tick(); assert.equal(calls.length, 1); assert.equal(calls[0].turn.messageId, first.messageId);
    const before = await client.show(ws.id, c), [a, b] = before.participants;
    await assert.rejects(client.command(ws.id, c, { kind: "primary.set", targetParticipantId: b.id }, "switch", before.revision), /PRIMARY_CHANGE_BUSY/);
    await client.send(ws.id, c, "B new", "explicit-b", [b.id]); await executor.tick(); assert.equal(calls.length, 2); assert.equal(calls[1].turn.participantId, b.id);
    release(); await executor.idle(); await executor.tick(); await executor.idle();
    assert.equal(calls.length, 3); assert.equal(calls[2].turn.messageId, second.messageId); assert.equal(calls[2].turn.participantId, a.id);
    const value = api.store.read(ws.id, c); assert.equal(value.transport!.messages.filter(m => m.senderParticipantId).length, 3);
    assert.ok(value.turns!.every(turn => turn.inputMessageIds?.length));
    await client.command(ws.id, c, { kind: "primary.set", targetParticipantId: b.id }, "idle-switch", value.revision);
    assert.deepEqual(api.store.read(ws.id, c).transport!.messages.find(m => m.id === second.messageId)?.addressedParticipantIds, [a.id]);
  } finally { release(); await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("preflight rejection is recorded once instead of leaving a queue that spins forever", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-dispatch-preflight-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1") });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, { async run() { throw new Error("must not spawn"); } });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), created = await client.create({ workspaceId: ws.id, title: "preflight", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "p", name: "A", responsibility: "work" }] });
    await client.send(ws.id, created.conversationId, "cannot run"); await executor.tick(); await executor.tick();
    const message = api.store.read(ws.id, created.conversationId).transport!.messages[0]; assert.equal(message.status, "failed"); assert.equal(message.attempts?.length, 1);
  } finally { await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("pause bypasses occupied slots and only reports paused after active processes settle", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-dispatch-control-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => profile });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  let calls = 0;
  const executor = new ConversationExecutor(api, { run(input) { calls++; return new Promise(resolve => {
    const cancelled = () => resolve({ state: "cancelled", code: "cancelled", text: "", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
    if (input.signal.aborted) cancelled(); else input.signal.addEventListener("abort", cancelled, { once: true });
  }); } });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), created = await client.create({ workspaceId: ws.id, title: "pause", mode: "team", primaryParticipantIndex: 0, primaryCoordination: false,
      participants: ["A", "B"].map(name => ({ profileId: "direct", name, responsibility: "work", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } })) });
    const c = created.conversationId;
    const b = (await client.show(ws.id, c)).participants[1].id;
    await client.send(ws.id, c, "running"); await client.send(ws.id, c, "preserve queued"); await client.send(ws.id, c, "B running", randomUUID(), [b]); await executor.tick(); await executor.tick();
    let value = await client.show(ws.id, c);
    const accepted = await client.command(ws.id, c, { kind: "pause" }, "pause", value.revision);
    assert.equal((accepted as typeof accepted & { controlState: string }).controlState, "stopping");
    value = await client.show(ws.id, c); assert.equal(value.state, "active"); assert.equal(value.transport!.queue.frozen, true);
    await executor.tick(); await executor.idle(); value = await client.show(ws.id, c);
    assert.equal(value.state, "paused"); assert.equal(value.transport!.messages[0].status, "cancelled"); assert.equal(value.transport!.messages[1].status, "queued"); assert.equal(value.transport!.messages[2].status, "cancelled"); assert.equal(calls, 2);
    // Pause is now a safe edit point even for the request whose provider turn was interrupted.
    assert.equal(value.messageRevisionStatus?.editable?.messageId ?? null, value.transport!.messages[2].id);
    const revised = await client.command(ws.id, c, { kind: "message.revise", messageId: value.transport!.messages[2].id, expectedMessageRevision: 0, text: "changed", participantIds: [b], attachmentIds: [], routingVersion: 1, expectedPrimaryRevision: value.primaryRevision }, "paused-edit", value.revision);
    assert.notEqual(revised.messageId, value.transport!.messages[2].id);
    value = await client.show(ws.id, c);
    assert.ok(value.historyRecoveries?.some(recovery => recovery.revisionMessageId === revised.messageId));
    await client.command(ws.id, c, { kind: "delete" }, "delete", value.revision);
    await assert.rejects(client.show(ws.id, c), /NOT_FOUND/);
    await executor.tick(); assert.equal(calls, 2);
  } finally { await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("with default coordination an unstarted edit receives a pause-time grant and runs while old work stays paused", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-dispatch-default-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => profile });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  const calls: string[] = [];
  const executor = new ConversationExecutor(api, { run(input) { calls.push(input.turn.messageId); if (calls.length > 1) return Promise.resolve({
    state: "succeeded" as const, code: null, text: "corrected reply", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), workOutput: { text: "corrected reply", disposition: "done" as const, actions: [] } }); return new Promise(resolve => {
    const cancelled = () => resolve({ state: "cancelled", code: "cancelled", text: "", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
    if (input.signal.aborted) cancelled(); else input.signal.addEventListener("abort", cancelled, { once: true });
  }); } });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), created = await client.create({ workspaceId: ws.id, title: "default", mode: "team", primaryParticipantIndex: 0,
      participants: ["A", "B"].map(name => ({ profileId: "direct", name, responsibility: "work", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } })) });
    const c = created.conversationId, opened = await client.show(ws.id, c), [a, b] = opened.participants;
    const first = await client.send(ws.id, c, "A running"), both = await client.send(ws.id, c, "B waits", "a-and-b", [a.id, b.id], { routingVersion: 2, expectedPrimaryRevision: opened.primaryRevision });
    for (let i = 0; i < 3; i++) await executor.tick();
    let value = await client.show(ws.id, c);
    assert.equal(value.primaryCoordination, true);
    const waiting = value.transport!.messages.find(m => m.id === both.messageId)!;
    assert.deepEqual(calls, [first.messageId]);
    assert.deepEqual([waiting.status, waiting.addressedParticipantIds, waiting.effectiveParticipantIds, waiting.deliveries ?? []], ["queued", [a.id, b.id], [a.id], []]);
    assert.equal(value.messageRevisionStatus?.editable?.messageId ?? null, null, "active queued work stays hidden until pause settles");
    const accepted = await client.command(ws.id, c, { kind: "pause" }, "pause", value.revision);
    assert.equal((accepted as typeof accepted & { controlState: string }).controlState, "stopping");
    assert.equal((await client.show(ws.id, c)).state, "active");
    await executor.tick(); await executor.idle(); value = await client.show(ws.id, c);
    assert.equal(value.state, "paused");
    assert.equal(value.transport!.messages.find(m => m.id === first.messageId)!.status, "cancelled");
    assert.equal(value.transport!.messages.find(m => m.id === both.messageId)!.status, "queued");
    assert.equal(value.messageRevisionStatus?.editable?.messageId ?? null, both.messageId);
    await client.command(ws.id, c, { kind: "message.revise", messageId: both.messageId!, expectedMessageRevision: 0, text: "B waits, corrected", participantIds: [a.id, b.id], attachmentIds: [], routingVersion: 2, expectedPrimaryRevision: value.primaryRevision }, "paused-edit", value.revision);
    for (let i = 0; i < 2; i++) { await executor.tick(); await executor.idle(); }
    value = await client.show(ws.id, c);
    const revised = value.transport!.messages.find(m => !m.senderParticipantId && !m.internal && m.text === "B waits, corrected")!;
    assert.equal(value.state, "paused"); assert.equal(revised.status, "succeeded");
    assert.equal(calls[0], first.messageId); assert.equal(calls[1], revised.id);
    assert.ok(calls.length >= 2, "only the revised root chain gains execution authority");
    assert.equal(value.transport!.messages.find(message => message.id === first.messageId)!.status, "cancelled");
  } finally { await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a lone @B is answered directly and runs alongside a busy primary", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-dispatch-direct-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => profile });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  const calls: string[] = [];
  const executor = new ConversationExecutor(api, { run(input) { calls.push(input.turn.messageId); return new Promise(resolve => {
    const cancelled = () => resolve({ state: "cancelled", code: "cancelled", text: "", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
    if (input.signal.aborted) cancelled(); else input.signal.addEventListener("abort", cancelled, { once: true });
  }); } });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), created = await client.create({ workspaceId: ws.id, title: "direct", mode: "team", primaryParticipantIndex: 0,
      participants: ["A", "B"].map(name => ({ profileId: "direct", name, responsibility: "work", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } })) });
    const c = created.conversationId, [a, b] = (await client.show(ws.id, c)).participants;
    const first = await client.send(ws.id, c, "A running"), lone = await client.send(ws.id, c, "B answers", "lone-b", [b.id]);
    for (let i = 0; i < 3; i++) await executor.tick();
    const value = await client.show(ws.id, c), message = value.transport!.messages.find(m => m.id === lone.messageId)!;
    assert.equal(value.primaryCoordination, true);
    assert.equal(message.routing?.mode, "direct");
    assert.deepEqual([...calls].sort(), [first.messageId, lone.messageId].sort());
    assert.deepEqual([message.status, message.addressedParticipantIds, message.effectiveParticipantIds], ["running", [b.id], [b.id]]);
    assert.notEqual(value.messageRevisionStatus?.editable?.messageId ?? null, lone.messageId);
  } finally { await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
});
