import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import * as runtime from "../packages/runtime/src/index.js";
import { decodeRoomReferences, RoomReferenceEncoder } from "../packages/runtime/src/rooms/references.js";

async function setup(t: any) {
  const workspace = mkdtempSync(path.join(tmpdir(), "room-references-"));
  const output = path.join(workspace, "output"); mkdirSync(output);
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const store = new runtime.RoomStore(workspace), service = new runtime.RoomService(store);
  const state = await service.createRoom({ title: "短引用", outputPath: output, members: [
    { agentId: "agent", name: "主持", responsibility: "协调", role: "coordinator" },
    { agentId: "agent", name: "作者", responsibility: "写作", role: "specialist" },
    { agentId: "agent", name: "复核", responsibility: "独立核对", role: "specialist" },
  ] });
  const roomId = state.room.id, read = () => store.read(roomId);
  const send = (command: any) => service.applyRoomCommand(roomId, { idempotencyKey: randomUUID(), goalId: read().room.currentGoalId, goalGeneration: read().goals[0]?.generation ?? null, command }, { kind: "user" });
  await send({ type: "goal.create", title: "方案", request: "写方案", criteria: ["可追溯"], deliveries: [{ id: "doc", kind: "document", title: "方案", required: true, reviewRequired: true, state: "draft", acceptedVersionId: null }] });
  await send({ type: "context.add", goalId: read().room.currentGoalId, kind: "material", body: "原始资料", sourceRefs: [], hardConstraint: false });
  await send({ type: "task.propose", title: "写方案", ownerId: state.members[1].id, criteria: ["可追溯"], dependsOn: [] });
  const taskId = read().tasks[0].id, memberId = state.members[1].id, goalId = read().goals[0].id;
  const context = new runtime.RoomContextService(store), input = { memberId, taskId, goalId, triggerMessageIds: [] };
  const prepared = context.prepare(roomId, input), attemptId = randomUUID();
  const claim = await service.claimTask(roomId, { memberId, taskId, expectedRevision: 0, attemptId, snapshot: prepared.snapshot });
  const mutate = (fn: (s: any) => void) => store.transact(roomId, { idempotencyKey: randomUUID(), commandHash: "a".repeat(64) }, s => {
    fn(s); return { events: [], receipt: { status: "accepted", entityId: null, entityRevision: null, reason: "fixture" } };
  });
  await mutate(s => { s.turns[0].state = "running"; });
  const actor = { kind: "member" as const, memberId, turnId: claim.receipt.entityId!, attemptId, epoch: 1 };
  const snapshot: any = read().contextSnapshots[0];
  const blocks = store.readBlob(roomId, snapshot.bodyRef).toString().trim().split("\n").map(line => JSON.parse(line));
  const refs = () => { assert.ok(snapshot.referenceEncoding, "the frozen snapshot must bind its model reference map"); return snapshot.referenceEncoding; };
  const ref = (kind: string, id: string) => refs().entities.find((r: any) => r.kind === kind && r.id === id)?.ref;
  const apply = (actions: any[], extra = {}) => runtime.applyRoomTurnResult(service, roomId, actor, JSON.stringify({ schemaVersion: 1, message: "完成", actions, disposition: "done", nextStep: null, waitingOn: [], ...extra }));
  return { store, service, roomId, read, send, mutate, actor, snapshot, prepared, refs, ref, apply, blocks, taskId, memberId };
}

test("frozen short references route a question and waiting member without copying UUIDs", async t => {
  const c = await setup(t), reviewer = c.read().members[2], target = c.ref("member", reviewer.id);
  assert.match(target, /^m[1-9][0-9]*\.[1-9][0-9]*$/);
  const result = await c.apply([{ id: "m-free-action-id", action: { type: "message.send", to: target, body: "正文保留 " + target } }], { disposition: "wait", nextStep: "等答复", waitingOn: [{ kind: "member", id: target }] });
  assert.equal(result.category, null); assert.equal(result.acceptedActions, 1);
  assert.equal(c.read().messages.at(-1)!.to, reviewer.id);
  assert.equal(c.read().messages.at(-1)!.taskId, c.taskId);
  assert.equal(c.read().messages.at(-1)!.body, "正文保留 " + target);
  assert.equal(result.envelope!.waitingOn[0].id, reviewer.id);
  assert.equal(result.actions[0].actionId, "m-free-action-id");
});

test("a captured source alias restores the exact citation and replay stays idempotent", async t => {
  const c = await setup(t), source = c.refs().sources.find((s: any) => s.source.kind === "context_entry");
  const action = { id: "write", action: { type: "artifact.submit", taskId: c.ref("task", c.taskId), title: "方案", format: "md", body: "正文 " + source.ref, sourceRefs: [source.ref] } };
  const first = await c.apply([action]), second = await c.apply([action]);
  assert.equal(first.category, null); assert.deepEqual(second, first);
  assert.deepEqual(c.read().artifactVersions[0].sourceRefs, [source.source]);
  assert.equal(c.read().artifactVersions.length, 1);
  assert.ok(c.store.readBlob(c.roomId, first.bodyRef).toString().includes(source.ref), "raw model reference evidence remains available");
  assert.deepEqual(new runtime.RoomStore(c.store.workspace).read(c.roomId).contextSnapshots[0], c.snapshot);
});

for (const variant of ["wrong_kind", "unknown", "other_snapshot"]) test(`invalid reference ${variant} is rejected before any action without repair`, async t => {
  const c = await setup(t);
  const value = variant === "wrong_kind" ? c.ref("task", c.taskId) : variant === "other_snapshot"
    ? (c.prepared.snapshot as any).referenceEncoding.entities.find((e: any) => e.kind === "member").ref : "m999.999";
  const result = await c.apply([{ id: "first", action: { type: "message.send", to: value, body: "不能执行" } }]);
  assert.equal(result.category, "rejected"); assert.equal(result.repairEligible, false);
  assert.equal(result.acceptedActions, 0); assert.equal(c.read().messages.length, 0);
});

test("valid aliases still enforce ownership", async t => {
  const c = await setup(t);
  const result = await c.apply([{ id: "assign", action: { type: "task.assign", taskId: c.ref("task", c.taskId), ownerId: c.ref("member", c.memberId), expectedRevision: c.read().tasks[0].revision } }]);
  assert.equal(result.category, "rejected"); assert.equal(result.repairEligible, false);
});

test("decoding preserves unknown properties for strict validation and detects mixed duplicate references", async t => {
  const c = await setup(t);
  const action = { type: "task.propose", title: "新任务", criteria: ["明确"], dependsOn: [c.taskId, c.ref("task", c.taskId)] };
  const result = await c.apply([{ id: "duplicates", action }]);
  assert.equal(result.category, "invalid_envelope"); assert.equal(result.acceptedActions, 0);
  const decoded = JSON.parse(decodeRoomReferences(JSON.stringify({ actions: [{ id: "keep", extra: true, action: { type: "message.send", to: c.ref("member", c.memberId), body: "text", unknown: true } }] }), c.snapshot.referenceEncoding));
  assert.equal(decoded.actions[0].extra, true); assert.equal(decoded.actions[0].action.unknown, true);
});

test("short sources restore exact hashes while free text and new request IDs remain unchanged", async t => {
  const c = await setup(t), source = { kind: "material" as const, materialId: "request", versionId: "version", contentHash: "b".repeat(64) };
  const encoding = { version: 1 as const, entities: [{ ref: "m8.1", kind: "member" as const, id: c.memberId }], sources: [{ ref: "s8.1", source }] };
  const value = { message: "m8.1 s8.1", actions: [
    { id: "m8.1", action: { type: "material.request", requestId: "s8.1", locator: "https://example.com/m8.1", purpose: "s8.1" } },
    { id: "new", action: { type: "artifact.submit", sourceRefs: ["s8.1", { kind: "self_reported", locator: "local", reportedBy: "m8.1" }] } },
  ] };
  const decoded = JSON.parse(decodeRoomReferences(JSON.stringify(value), encoding));
  assert.equal(decoded.message, value.message); assert.deepEqual(decoded.actions[0], value.actions[0]);
  assert.deepEqual(decoded.actions[1].action.sourceRefs, [source, { kind: "self_reported", locator: "local", reportedBy: c.memberId }]);
  assert.throws(() => decodeRoomReferences(JSON.stringify({ actions: [{ action: { type: "artifact.submit", sourceRefs: ["s8.2"] } }] }), encoding), /未在本回合/);
});

test("scope allocation avoids historical aliases and canonical IDs with the reserved shape", async t => {
  const c = await setup(t), state = c.read();
  state.members[2].id = "m3.1";
  const encoder = new RoomReferenceEncoder(state, "2", []);
  const ref = encoder.entity("member", "m3.1");
  assert.equal(ref, "m4.1", "scope 2 belongs to a historical snapshot and scope 3 collides with a canonical ID");
  assert.equal(encoder.entity("member", "user"), "user");
  assert.equal(JSON.parse(decodeRoomReferences(JSON.stringify({ actions: [{ action: { type: "message.send", to: ref } }] }), encoder.encoding)).actions[0].action.to, "m3.1");
  assert.equal(decodeRoomReferences('{"actions":[{"action":{"type":"message.send","to":"m3.1"}}]}'), '{"actions":[{"action":{"type":"message.send","to":"m3.1"}}]}');
});

test("decision acceptance evidence decodes both recorded decisions and resolved requests", () => {
  const encoding = { version: 1 as const, sources: [], entities: [
    { ref: "u2.1", kind: "decision_request" as const, id: "resolved-request" },
    { ref: "d2.1", kind: "decision" as const, id: "recorded-decision" },
  ] };
  const decoded = JSON.parse(decodeRoomReferences(JSON.stringify({ actions: [{ action: { type: "task.update", evidence: [{ kind: "decision", id: "u2.1" }, { kind: "decision", id: "d2.1" }] } }] }), encoding));
  assert.deepEqual(decoded.actions[0].action.evidence.map((e: any) => e.id), ["resolved-request", "recorded-decision"]);
  assert.throws(() => decodeRoomReferences(JSON.stringify({ waitingOn: [{ kind: "decision", id: "d2.1" }] }), encoding), /类型错误/);
});

test("previews during a running turn never use the next committed scope", async t => {
  const c = await setup(t), state = c.read(), context = new runtime.RoomContextService(c.store);
  const preview = context.preview(c.roomId, { memberId: c.memberId, goalId: state.goals[0].id, taskId: c.taskId, triggerMessageIds: [] });
  const scopes = preview.snapshot.referenceEncoding!.entities.map(e => Number(e.ref.slice(1).split(".")[0]));
  assert.ok(scopes.every(scope => scope % 2 === 1), "preview scopes must remain separate even while a member is running");
  state.members[2].id = "m1.1";
  const collision = new RoomReferenceEncoder(state, "1", []);
  assert.equal(Number(collision.entity("member", c.memberId).slice(1).split(".")[0]) % 2, 1, "collision avoidance must preserve the preview namespace");
});

test("snapshots without an encoding retain the original full-ID protocol", async t => {
  const c = await setup(t);
  await c.mutate(s => { delete s.contextSnapshots[0].referenceEncoding; });
  const result = await c.apply([{ id: "legacy", action: { type: "message.send", to: c.read().members[2].id, body: "旧协议" } }]);
  assert.equal(result.category, null); assert.equal(result.acceptedActions, 1);
});

test('execution requests decode the current task alias without altering free text',async t=>{const c=await setup(t),alias=c.ref('task',c.taskId);const decoded=JSON.parse(decodeRoomReferences(JSON.stringify({actions:[{id:'execute',action:{type:'execution.request',taskId:alias,prompt:'mention '+alias}}]}),c.snapshot.referenceEncoding));assert.equal(decoded.actions[0].action.taskId,c.taskId);assert.equal(decoded.actions[0].action.prompt,'mention '+alias);});
