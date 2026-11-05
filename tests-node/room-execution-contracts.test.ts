import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { z } from "zod";
import * as core from "../packages/core/src/index.js";
import { RoomStore } from "../packages/runtime/src/rooms/store.js";
import { acceptRoomTask, canAutoAcceptRoomTask } from "../packages/runtime/src/rooms/tasks.js";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const now = "2026-11-04T00:00:00.000Z";
function execution(overrides: Record<string, unknown> = {}) {
  return { id: "execution-1", goalId: "goal-1", taskId: "compare", memberId: "researcher", kind: "restricted", referenceId: null,
    targetPath: "src/example.ts", state: "reserved", beforeCheckpointId: null, afterCheckpointId: null, resultRef: null,
    createdAt: now, endedAt: null, ...overrides };
}
function schema(): z.ZodType {
  const value = Reflect.get(core, "RoomExecutionRefSchema");
  assert.ok(value instanceof z.ZodType, "RoomExecutionRefSchema must be exported");
  return value;
}
function seed(): any {
  const fixture = JSON.parse(readFileSync("tests-node/fixtures/rooms/general-team.json", "utf8")).state;
  return { ...fixture, room: { ...fixture.room, id: "execution-room", revision: 0, sequence: 0, viewSequence: 0 },
    goals: [{ ...fixture.goals[0], revision: 0 }],
    tasks: fixture.tasks.map((task: any) => ({ ...task, revision: 0, dependsOn: [], waitingOn: [], state: "ready" })),
    turns: [], messages: [], contextEntries: [], contextSnapshots: [], artifactVersions: [], reviews: [],
    decisions: [], recordedDecisions: [], grants: [], materialRequests: [], materialVersions: [], outbox: [], receipts: [] };
}
function mutation() {
  return { events: [{ id: "execution-event", type: "execution.changed" as const, actorId: "researcher", entityId: "execution-1", goalId: "goal-1", message: "Reserved" }],
    receipt: { status: "accepted" as const, entityId: "execution-1", entityRevision: null, reason: "" } };
}
function workspace(t: { after(fn: () => void): void }): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "room-execution-contract-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("execution references validate reserved and existing references without adding acceptance", () => {
  assert.deepEqual(schema().parse(execution()), execution());
  for (const kind of ["workflow", "run", "call"]) {
    assert.equal(schema().safeParse(execution({ kind, referenceId: "existing-1", targetPath: null })).success, true);
    assert.equal(schema().safeParse(execution({ kind, targetPath: null })).success, false);
  }
  for (const state of ["running", "awaiting_current", "succeeded"]) assert.equal(schema().safeParse(execution({ state })).success, false);
  assert.equal(schema().safeParse(execution({ targetPath: null })).success, false);
  const succeeded = execution({ referenceId: "restricted-1", state: "succeeded", beforeCheckpointId: "a".repeat(64), afterCheckpointId: "b".repeat(64), resultRef: "c".repeat(64), endedAt: now });
  assert.equal(schema().safeParse(succeeded).success, true);
  for (const field of ["beforeCheckpointId", "afterCheckpointId", "resultRef", "endedAt"]) assert.equal(schema().safeParse({ ...succeeded, [field]: null }).success, false, field);
  assert.equal(schema().safeParse(execution({ endedAt: now })).success, false);
  assert.equal(schema().safeParse({ ...succeeded, endedAt: "2026-11-03T00:00:00.000Z" }).success, false);
  const state = seed(); state.executions = [succeeded];
  assert.equal(core.RoomStateSchema.safeParse(state).success, true);
  state.tasks[0].state = "done";
  assert.equal(core.RoomStateSchema.safeParse(state).success, false, "execution success alone cannot accept a task");
});

test("execution scope requires room members and matching task goals while retaining disabled history", () => {
  for (const overrides of [{ memberId: "foreign-member" }, { goalId: "foreign-goal" }, { taskId: "foreign-task" }]) {
    const state = seed(); state.executions = [execution(overrides)];
    assert.equal(core.RoomStateSchema.safeParse(state).success, false);
  }
  const state = seed(); state.goals.push({ ...state.goals[0], id: "goal-2", state: "queued" });
  state.executions = [execution({ goalId: "goal-2" })];
  assert.equal(core.RoomStateSchema.safeParse(state).success, false);
  state.executions = [execution()]; state.members.find((member: any) => member.id === "researcher").enabled = false;
  assert.equal(core.RoomStateSchema.safeParse(state).success, true);
  state.executions.push(execution());
  assert.equal(core.RoomStateSchema.safeParse(state).success, false, "execution IDs must be unique");
});

test("v1 states and indexes without executions stay readable and writable", async (t) => {
  const initial = seed();
  assert.deepEqual(Reflect.get(core.RoomStateSchema.parse(initial), "executions"), []);
  const root = workspace(t), store = new RoomStore(root);
  await store.create(initial);
  const roomRoot = path.join(root, ".agentmesh", "rooms", initial.room.id), pointerFile = path.join(roomRoot, "CURRENT.json");
  const pointer = JSON.parse(readFileSync(pointerFile, "utf8")), batch = path.join(roomRoot, "transactions", pointer.transactionId);
  const indexFile = path.join(batch, "state.json"), index = JSON.parse(readFileSync(indexFile, "utf8"));
  delete index.collections.executions; writeFileSync(indexFile, `${JSON.stringify(index)}\n`);
  pointer.checksum = digest(Buffer.concat(["state.json", "events.json", "outbox.json", "manifest.json"].flatMap(name => [readFileSync(path.join(batch, name)), Buffer.from([0])])));
  writeFileSync(pointerFile, `${JSON.stringify(pointer)}\n`);
  assert.deepEqual(Reflect.get(store.read(initial.room.id), "executions"), []);
  await store.transact(initial.room.id, { idempotencyKey: "reserve", commandHash: digest("reserve") }, (state) => {
    state.executions.push(core.RoomExecutionRefSchema.parse(execution())); return mutation();
  });
  assert.deepEqual(Reflect.get(store.read(initial.room.id), "executions"), [execution()]);
  assert.equal(store.readEvents(initial.room.id).events.at(-1)?.type, "execution.changed");
});

test("execution result blobs must exist in the same room before commit", async (t) => {
  const root = workspace(t), store = new RoomStore(root), initial = seed();
  await store.create(initial);
  const foreign = { ...seed(), room: { ...seed().room, id: "foreign-room" } }; await store.create(foreign);
  const resultRef = store.putBlob(foreign.room.id, "execution result");
  const add = (state: core.RoomState) => { state.executions.push(core.RoomExecutionRefSchema.parse(execution({ resultRef }))); return mutation(); };
  const request = { idempotencyKey: "result", commandHash: digest("result") };
  await assert.rejects(store.transact(initial.room.id, request, add));
  assert.deepEqual(Reflect.get(store.read(initial.room.id), "executions"), []);
  assert.equal(store.putBlob(initial.room.id, "execution result"), resultRef);
  await store.transact(initial.room.id, request, add);
  assert.equal(Reflect.get(store.read(initial.room.id), "executions")[0].resultRef, resultRef);
  await assert.rejects(store.transact(initial.room.id, { ...request, authorize: () => { throw new Error("authorization revoked"); } }, () => assert.fail("replay must authorize first")), /authorization revoked/);
});

test("unresolved executions block scheduling and acceptance until explicitly resolved", () => {
  const state = core.RoomStateSchema.parse(seed()), task = state.tasks.find(task => task.id === "compare")!;
  assert.equal(core.roomTaskIsRunnable(state, task.id), true);
  assert.equal(canAutoAcceptRoomTask(state, task), true);
  for (const status of ["reserved", "running", "awaiting_current", "interrupted"]) {
    Reflect.set(state, "executions", [execution({ state: status, referenceId: "restricted-1", endedAt: status === "interrupted" ? now : null })]);
    assert.equal(core.RoomStateSchema.safeParse(state).success, true);
    assert.equal(core.roomTaskIsRunnable(state, task.id), false, status);
    assert.equal(canAutoAcceptRoomTask(state, task), false, status);
    assert.throws(() => acceptRoomTask(state, task, "user", [], 0), /执行尚未结束或核对/);
    assert.ok(core.roomGoalCompletionIssues(state, task.goalId).includes("active or unreconciled executions remain"));
    const closed = structuredClone(state);
    closed.room.currentGoalId = null;
    closed.goals[0].state = "completed";
    closed.goals[0].deliveries.forEach(delivery => { delivery.required = false; });
    closed.tasks.forEach(task => { task.required = false; });
    closed.goals[0].completion = { acceptedBy: "user", criteriaVersion: 1, deliveryVersionIds: [], reviewIds: [], taskIds: [], decisionIds: [], sequence: 0 };
    assert.equal(core.RoomStateSchema.safeParse(closed).success, false, "completed goals cannot retain unresolved execution");
    Reflect.set(closed, "executions", []);
    assert.equal(core.RoomStateSchema.safeParse(closed).success, true);
  }
  for (const status of ["failed", "cancelled"]) {
    Reflect.set(state, "executions", [execution({ state: status, endedAt: now })]);
    assert.equal(core.roomTaskIsRunnable(state, task.id), true);
    assert.equal(canAutoAcceptRoomTask(state, task), true);
    assert.ok(!core.roomGoalCompletionIssues(state, task.goalId).includes("active or unreconciled executions remain"));
  }
});
