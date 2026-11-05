import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { RoomService } from "../packages/runtime/src/rooms/service.js";
import { RoomStore } from "../packages/runtime/src/rooms/store.js";
import { RoomExecutionService } from "../packages/runtime/src/rooms/executions.js";
import { RoomWorkflowService } from "../packages/runtime/src/rooms/workflows.js";
import { createFlowRun, dispatchFlowStage, attachStageArtifact } from "../packages/runtime/src/flow/index.js";
import { loadStatus, saveStatus } from "../packages/runtime/src/packet/io.js";
import type { RoomState } from "@agentmesh/core";

async function fixture(t: TestContext, assignments: Record<string, string[]> = { plan: ["writer"], execute: ["writer"] }, script = "process.stdout.write('complete');") {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "room-workflow-")));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true })); t.mock.method(os, "homedir", () => workspace);
  fs.mkdirSync(path.join(workspace, "output"));
  const provider = path.join(workspace, "provider.mjs"), configPath = path.join(workspace, "config.toml");
  fs.writeFileSync(provider, script);
  fs.writeFileSync(configPath, `schema_version=1\n${["writer", "fallback"].map(name => `[agents.${name}]\nadapter="command"\ncommand=${JSON.stringify(process.execPath)}\nargs=[${JSON.stringify(provider)},${JSON.stringify(name)}]\nprompt_file_arg="--prompt"\ncapabilities=["plan","execute","review"]\n`).join("")}`);
  const service = new RoomService(new RoomStore(workspace)), created = await service.createRoom({ title: "workflow", outputPath: path.join(workspace, "output"), members: [{ agentId: "writer", name: "owner", role: "coordinator", responsibility: "work" }] });
  const roomId = created.room.id, read = () => service.store.read(roomId);
  const send = async (command: any) => { const state = read(), goal = state.goals.find(g => g.id === state.room.currentGoalId); return service.applyRoomCommand(roomId, { idempotencyKey: randomUUID(), goalId: goal?.id ?? null, goalGeneration: goal?.generation ?? null, command }, { kind: "user" }); };
  await send({ type: "goal.create", title: "deliver", request: "work", criteria: ["done"], deliveries: [{ id: "document", title: "document", kind: "document", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null }] });
  await send({ type: "task.propose", title: "task", ownerId: created.members[0].id, criteria: ["done"], dependsOn: [] });
  const runDir = await createFlowRun({ plan: null, execute: null, review: [], decide: null, stages: Object.keys(assignments), stageAssignments: assignments, task: "test", runId: "linked" }, workspace);
  const executions = new RoomExecutionService(service), ref = await executions.link(roomId, { taskId: read().tasks[0].id, kind: "workflow", referenceId: "linked", idempotencyKey: randomUUID() });
  const mutate = (change: (state: RoomState) => void) => service.store.transact(roomId, { idempotencyKey: randomUUID(), commandHash: "a".repeat(64) }, state => { change(state); return { events: [], receipt: { status: "accepted", entityId: null, entityRevision: null, reason: "fixture" } }; });
  const grant = (object = "linked", maxUses = 1) => send({ type: "grant.create", goalId: read().goals[0].id, capability: "workflow.dispatch", object, memberId: created.members[0].id, maxUses, expiresAt: null });
  const manager = (dispatch = dispatchFlowStage) => { const value = new RoomWorkflowService(service, { dispatch }); t.after(() => value.close()); return value; };
  const input = () => ({ executionId: ref.id, idempotencyKey: randomUUID(), timeoutMs: 5000, configPath });
  const finished = async (m: RoomWorkflowService) => { const deadline = Date.now() + 6000; while (m.ownedIds().length && Date.now() < deadline) await delay(10); assert.deepEqual(m.ownedIds(), []); return read().executions[0]; };
  return { workspace, runDir, service, roomId, read, send, ref, mutate, grant, manager, input, finished, executions };
}

test("dispatch requires an exact single-use member grant and atomically replays admission", async t => {
  const c = await fixture(t), m = c.manager();
  await assert.rejects(m.dispatch(c.roomId, c.input()), /单次/);
  await c.grant("other"); await c.grant("linked", 2);
  await assert.rejects(m.dispatch(c.roomId, c.input()), /单次/);
  assert.equal(c.read().goals[0].budget.chargedCalls, 0);
  await c.grant(); const input = c.input();
  const [first, second] = await Promise.all([m.dispatch(c.roomId, input), m.dispatch(c.roomId, input)]);
  assert.equal(first.dispatchId, second.dispatchId);
  assert.equal((await c.finished(m)).state, "succeeded");
  assert.equal(c.read().goals[0].budget.chargedCalls, 2); assert.equal(c.read().goals[0].budget.startedCalls, 0);
  assert.notEqual(c.read().tasks[0].state, "done"); assert.equal(c.read().artifactVersions.length, 0);
  await m.dispatch(c.roomId, input); assert.deepEqual(m.ownedIds(), []);
});

test("every stage and fallback reserves its own call and exhaustion cannot bypass admission", async t => {
  const c = await fixture(t, { plan: ["writer"] }, "import fs from 'node:fs';fs.appendFileSync('attempts',process.argv[2]+'\\n');if(process.argv[2]==='writer')process.exit(9);process.stdout.write('done');");
  const raw = loadStatus(c.runDir); raw.stage_failure_policies.plan = { mode: "allow" }; raw.stage_fallbacks.plan = { agents: [{ agent: "fallback", timeout_seconds: 3 }], max_attempts_per_agent: 1 } as typeof raw.stage_fallbacks.plan; saveStatus(c.runDir, raw);
  await c.mutate(s => { s.goals[0].budget.maxCalls = 2; s.goals[0].budget.reservedClosingCalls = 1; }); await c.grant();
  const m = c.manager(); await m.dispatch(c.roomId, c.input()); assert.equal((await c.finished(m)).state, "interrupted");
  assert.equal(fs.readFileSync(path.join(c.workspace, "attempts"), "utf8"), "writer\n");
  assert.equal(c.read().goals[0].budget.chargedCalls, 1);
  await c.executions.refresh(c.roomId, c.ref.id); assert.equal(c.read().executions[0].state, "interrupted");
  await assert.rejects(m.dispatch(c.roomId, c.input()), /未知/);
});

test("current waits without provider invocation, host attach requires fresh dispatch authorization", async t => {
  const c = await fixture(t, { plan: ["current"], execute: ["writer"] }), m = c.manager(); await c.grant();
  await m.dispatch(c.roomId, c.input()); assert.equal((await c.finished(m)).state, "awaiting_current");
  assert.equal(c.read().goals[0].budget.startedCalls, 0); assert.equal(c.read().goals[0].budget.chargedCalls, 1);
  await assert.rejects(m.dispatch(c.roomId, c.input()), /单次/);
  const attachment = path.join(c.workspace, "host.txt"); fs.writeFileSync(attachment, "host approved plan");
  attachStageArtifact("linked", "plan", fs.readFileSync(attachment, "utf8"), "current", c.workspace);
  await c.grant(); await m.dispatch(c.roomId, c.input()); assert.equal((await c.finished(m)).state, "succeeded");
  assert.equal(c.read().grants.reduce((sum, g) => sum + g.used, 0), 2);
});

test("owned stop drains the child and does not stop an unrelated run", { timeout: 12000 }, async t => {
  const c = await fixture(t, { plan: ["writer"] }, "import fs from 'node:fs';fs.writeFileSync('child',String(process.pid));setTimeout(()=>process.stdout.write('done'),2000);");
  await c.grant(); const m = c.manager(); await m.dispatch(c.roomId, c.input());
  while (!fs.existsSync(path.join(c.workspace, "child"))) await delay(10);
  const other = c.manager(); await assert.rejects(other.stop(c.ref.id), /不属于/);
  await m.stop(c.ref.id); assert.equal((await c.finished(m)).state, "interrupted");
  assert.throws(() => process.kill(Number(fs.readFileSync(path.join(c.workspace, "child"), "utf8")), 0), (e: NodeJS.ErrnoException) => e.code === "ESRCH");
});

test("close during admission cannot start a provider and restart cannot replay the job", async t => {
  const c = await fixture(t); await c.grant(); let calls = 0;
  const m = c.manager(async (...args) => { calls++; return dispatchFlowStage(...args); });
  const input = c.input(), pending = m.dispatch(c.roomId, input), close = m.close();
  await Promise.allSettled([pending, close]); assert.equal(calls, 0);
  const restarted = c.manager();
  if (c.read().executions[0].dispatchId) { await restarted.dispatch(c.roomId, input); assert.deepEqual(restarted.ownedIds(), []); }
});

test("task pause aborts an owned attempt and retains unresolved provenance", async t => {
  const c = await fixture(t, { plan: ["writer"] }); await c.grant();
  let entered!: () => void; const enteredPromise = new Promise<void>(resolve => entered = resolve);
  const m = c.manager(async (_run, _stage, options) => { await options!.beforeInvocation!(); entered(); await new Promise<void>((_resolve, reject) => options!.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true })); throw new Error("unreachable"); });
  await m.dispatch(c.roomId, c.input()); await enteredPromise;
  await c.send({ type: "task.pause", taskId: c.read().tasks[0].id });
  assert.equal(c.read().controlRequests.at(-1)?.state, "waiting_stop");
  assert.equal((await c.finished(m)).state, "interrupted");
  const fresh = c.manager(); await assert.rejects(fresh.stop(c.ref.id), /不属于/);
  assert.equal((await c.executions.refresh(c.roomId, c.ref.id)).state, "interrupted");
});

test("reconciliation of a reservation wins before a delayed dispatch can invoke a provider", async t => {
  const c = await fixture(t); await c.grant(); let release!: () => void, entered!: () => void, calls = 0;
  const gate = new Promise<void>(resolve => release = resolve), ready = new Promise<void>(resolve => entered = resolve);
  const m = c.manager(async (_run, _stage, options) => { entered(); await gate; await options!.beforeInvocation!(); calls++; throw new Error("unreachable"); });
  await m.dispatch(c.roomId, c.input()); await ready;
  const reconciled = await new RoomExecutionService(c.service).reconcile(c.roomId, { executionId: c.ref.id, evidence: "no writer exists", idempotencyKey: randomUUID() });
  assert.equal(reconciled.state, "cancelled"); release(); await c.finished(m);
  assert.equal(calls, 0); assert.equal(c.read().executions[0].state, "cancelled");
});

test("reconciliation cannot clear an active run lock or writer, but can recover an orphaned pending packet", async t => {
  const c = await fixture(t, { plan: ["writer"] }, "import fs from 'node:fs';fs.writeFileSync('child',String(process.pid));setTimeout(()=>process.stdout.write('done'),2000);");
  await c.grant(); const m = c.manager(); await m.dispatch(c.roomId, c.input());
  while (!fs.existsSync(path.join(c.workspace, "child"))) await delay(10);
  await assert.rejects(new RoomExecutionService(c.service).reconcile(c.roomId, { executionId: c.ref.id, evidence: "cannot clear active run", idempotencyKey: randomUUID() }), /locked/);
  await m.stop(c.ref.id);
  const recovered = await new RoomExecutionService(c.service).reconcile(c.roomId, { executionId: c.ref.id, evidence: "child stopped and writer absent", idempotencyKey: randomUUID() });
  assert.equal(recovered.state, "cancelled"); assert.equal((await c.executions.refresh(c.roomId, c.ref.id)).state, "cancelled");
});

test("host attaching the final current stage can safely refresh managed completion without accepting task", async t => {
  const c = await fixture(t, { plan: ["current"] }), m = c.manager(); await c.grant();
  await m.dispatch(c.roomId, c.input()); assert.equal((await c.finished(m)).state, "awaiting_current");
  attachStageArtifact("linked", "plan", "final host output", "current", c.workspace);
  assert.equal(loadStatus(c.runDir).run_status, "completed");
  const refreshed = await c.executions.refresh(c.roomId, c.ref.id);
  assert.equal(refreshed.state, "succeeded"); assert.ok(refreshed.endedAt);
  assert.notEqual(c.read().tasks[0].state, "done"); assert.equal(c.read().artifactVersions.length, 0);
});

test("a pre-existing user task pause blocks initial workflow dispatch", async t => {
  const c = await fixture(t), m = c.manager();
  // Linked packet is unresolved; temporarily remove it to reproduce an idle pause.
  await c.mutate(s => { s.executions = []; });
  await c.send({ type: "task.pause", taskId: c.read().tasks[0].id });
  assert.equal(c.read().controlRequests.at(-1)?.state, "applied");
  await c.mutate(s => { s.executions.push(c.ref); }); await c.grant();
  await assert.rejects(m.dispatch(c.roomId, c.input()), /范围/);
  assert.equal(c.read().goals[0].budget.chargedCalls, 0); assert.equal(c.read().grants[0].used, 0);
});
