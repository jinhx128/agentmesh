import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RoomExecutionRefSchema, type RoomState } from "@agentmesh/core";
import { RoomSoftwareService } from "../packages/runtime/src/rooms/software.js";
import { RoomContextService } from "../packages/runtime/src/rooms/context.js";
import { RoomService } from "../packages/runtime/src/rooms/service.js";
import { RoomStore } from "../packages/runtime/src/rooms/store.js";
import { WorkspaceCheckpointService } from "../packages/runtime/src/invocations/workspace-checkpoint.js";
import { InvocationResourcePermits } from "../packages/runtime/src/invocations/resource-permits.js";
import { type WorkspaceCheckOptions, type runWorkspaceCheck } from "../packages/runtime/src/invocations/workspace-check.js";

async function fixture(t: any, reviewer = true, deliveries: RoomState["goals"][number]["deliveries"] = [{ id: "software", title: "software", kind: "software", required: true, reviewRequired: true, state: "draft", acceptedVersionId: null }]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "room-software-"))), workspace = path.join(root, "authority"), target = path.join(root, "target"), output = path.join(root, "output"), registry = path.join(root, "permits");
  for (const directory of [workspace, target, output, registry]) fs.mkdirSync(directory);
  fs.writeFileSync(path.join(target, "hello.txt"), "Complete source text\nsecond line\n");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const permits = new InvocationResourcePermits({ directory: registry }), service = new RoomService(new RoomStore(workspace), {}, { softwareEnabled: true, permits });
  const created = await service.createRoom({ title: "software", outputPath: output, members: [
    { agentId: "fixture", name: "host", role: "coordinator", responsibility: "host" },
    { agentId: "fixture", name: "owner", role: "specialist", responsibility: "code" },
    { agentId: "fixture", name: "reviewer", role: "specialist", responsibility: "review" },
  ] });
  const roomId = created.room.id, read = () => service.store.read(roomId);
  const send = async (command: any, idempotencyKey = randomUUID()) => { const state = read(), goal = state.goals.find(g => g.id === state.room.currentGoalId); return service.applyRoomCommand(roomId, { idempotencyKey, goalId: goal?.id ?? null, goalGeneration: goal?.generation ?? null, command }, { kind: "user" }); };
  await send({ type: "goal.create", title: "deliver", request: "write", criteria: ["works"], deliveries });
  await send({ type: "task.propose", title: "work", ownerId: created.members[1].id, criteria: ["works"], dependsOn: [] });
  const taskId = read().tasks[0].id;
  if (reviewer) await send({ type: "task.assign", taskId, expectedRevision: read().tasks[0].revision, ownerId: created.members[1].id, reviewerId: created.members[2].id });
  const checkpoints = new WorkspaceCheckpointService(target, { permits, storageWorkspace: workspace }), checkpoint = await checkpoints.capture();
  const executionId = randomUUID();
  const mutate = (change: (state: RoomState) => void) => service.store.transact(roomId, { idempotencyKey: randomUUID(), commandHash: "a".repeat(64) }, state => { change(state); return { events: [], receipt: { status: "accepted", entityId: null, entityRevision: null, reason: "fixture" } }; });
  await mutate(state => { state.executions.push(RoomExecutionRefSchema.parse({ id: executionId, kind: "restricted", referenceId: randomUUID(), goalId: state.goals[0].id, taskId, memberId: created.members[1].id, targetPath: target, state: "succeeded", beforeCheckpointId: checkpoint.id, afterCheckpointId: checkpoint.id, resultRef: service.store.putBlob(roomId, JSON.stringify({ fixture: true, beforeCheckpoint: checkpoint, afterCheckpoint: checkpoint })), createdAt: new Date().toISOString(), endedAt: new Date().toISOString() })); state.tasks[0].suspended = true; });
  const grant = (object = "unit") => send({ type: "grant.create", goalId: read().goals[0].id, capability: "check.execute", object, memberId: created.members[1].id, maxUses: 1, expiresAt: null });
  const input = () => ({ executionId, registeredCheckId: "unit", idempotencyKey: randomUUID() });
  const reportInput = (id: string) => ({ executionId, checkExecutionId: id, idempotencyKey: randomUUID() });
  const fake: typeof runWorkspaceCheck = async (options: WorkspaceCheckOptions) => {
    const permit = await permits.acquire([target]);
    try {
      const beforeCheckpoint = checkpoints.assertCurrentHeld(options.checkpointId, permit);
      await options.authorize(); options.signal?.throwIfAborted();
      await permit.markWriteAttempt();
      const afterCheckpoint = checkpoints.captureHeld(permit);
      return { schemaVersion: 1, id: randomUUID(), registeredCheckId: options.registration.id, registrationHash: "a".repeat(64), requestedCheckpointId: options.checkpointId, afterCheckpointId: afterCheckpoint.id, status: "passed", exitCode: 0, processGroupGone: true, diagnostics: { stdout: { bytes: 0, hash: "a".repeat(64) }, stderr: { bytes: 0, hash: "a".repeat(64) }, error: null }, lifecycle: { spawned: true, closeConfirmed: true, timedOut: false, cancelled: false, overflow: false, observerFailed: false, stopReason: null }, failureHash: null, createdAt: new Date().toISOString(), beforeCheckpoint, afterCheckpoint };
    } finally { await permit.releaseUnspawned(); }
  };
  const manager = (runCheck = fake) => { const value = new RoomSoftwareService(service, { runCheck }); value.register({ id: "unit", command: process.execPath, args: ["--version"], timeoutMs: 1000 }); t.after(() => value.close()); return value; };
  const finished = async (id: string) => { const deadline = Date.now() + 5000; while (["reserved", "running"].includes(read().executions.find(e => e.id === id)!.state) && Date.now() < deadline) await new Promise(r => setTimeout(r, 10)); const ref = read().executions.find(e => e.id === id)!; assert.ok(!["reserved", "running"].includes(ref.state)); return ref; };
  return { root, target, workspace, permits, service, roomId, read, send, grant, input, reportInput, fake, manager, finished, mutate };
}

test("registration is immutable and unknown checks create no reservation", async t => {
  const c = await fixture(t), manager = c.manager(), registration = manager.list()[0];
  assert.deepEqual(manager.register(registration), registration);
  assert.throws(() => manager.register({ ...registration, args: ["changed"] }), /不可替换/);
  await assert.rejects(manager.check(c.roomId, { ...c.input(), registeredCheckId: "missing" }, { permits: c.permits }), /ENOENT/);
  assert.equal(c.read().executions.length, 1);
});

test("check consumes exact grant once and reports complete file content with binding and idempotency", async t => {
  const c = await fixture(t); await c.grant(); let calls = 0;
  const manager = c.manager(async options => { calls++; return c.fake(options); }), input = c.input();
  const first = await manager.check(c.roomId, input, { permits: c.permits }), repeat = await manager.check(c.roomId, input, { permits: c.permits });
  assert.equal(first.id, repeat.id); const check = await c.finished(first.id); assert.equal(check.state, "succeeded");
  assert.equal(calls, 1); assert.equal(c.read().grants[0].used, 1); assert.equal(c.read().goals[0].budget.chargedCalls, 0); assert.equal(c.read().tasks[0].suspended, true);
  const reportInput = c.reportInput(first.id), version = await manager.publishReport(c.roomId, reportInput, c.permits);
  const body = JSON.parse(c.service.store.readBlob(c.roomId, version.bodyRef).toString("utf8"));
  assert.equal(body.files[0].path, "hello.txt"); assert.equal(body.files[0].content, "Complete source text\nsecond line\n"); assert.match(body.files[0].hash, /^[a-f0-9]{64}$/);
  assert.equal(version.executionStatus, "verified_files"); assert.equal(version.executionBinding?.executionId, input.executionId); assert.equal(version.executionBinding?.checkpointId, check.afterCheckpointId); assert.equal(version.executionBinding?.checkResultRef, check.resultRef); assert.equal(version.authorId, "user"); assert.equal(version.turnId, null);
  assert.equal(c.read().tasks[0].state, "in_review"); assert.equal(c.read().tasks[0].suspended, false); assert.notEqual(c.read().goals[0].deliveries[0].state, "accepted");
  assert.equal((await manager.publishReport(c.roomId, reportInput, c.permits)).id, version.id);
  assert.equal((await manager.publishReport(c.roomId, c.reportInput(first.id), c.permits)).id, version.id); assert.equal(c.read().artifactVersions.length, 1);
});

test("wildcard or unrelated grants cannot authorize a registered check", async t => {
  const c = await fixture(t); await c.grant("other"); const manager = c.manager(), ref = await manager.check(c.roomId, c.input(), { permits: c.permits });
  assert.equal((await c.finished(ref.id)).state, "interrupted"); assert.equal(c.read().grants[0].used, 0); assert.equal(c.read().artifactVersions.length, 0);
});

test("contradictory successful lifecycle evidence never yields a passing check", async t => {
  const c = await fixture(t); await c.grant(); const manager = c.manager(async options => { const result = await c.fake(options); result.lifecycle.closeConfirmed = false; return result; });
  const ref = await manager.check(c.roomId, c.input(), { permits: c.permits }); assert.equal((await c.finished(ref.id)).state, "interrupted");
  await assert.rejects(manager.publishReport(c.roomId, c.reportInput(ref.id), c.permits), /检查点/);
});

test("changed files after the check invalidate report publication", async t => {
  const c = await fixture(t); await c.grant(); const manager = c.manager(), ref = await manager.check(c.roomId, c.input(), { permits: c.permits }); await c.finished(ref.id);
  fs.writeFileSync(path.join(c.target, "hello.txt"), "changed");
  await assert.rejects(manager.publishReport(c.roomId, c.reportInput(ref.id), c.permits), /drift/); assert.equal(c.read().artifactVersions.length, 0);
});

test("report requires independent reviewer and rejects sensitive or binary content", async t => {
  const c = await fixture(t, false); await c.grant(); const manager = c.manager(), ref = await manager.check(c.roomId, c.input(), { permits: c.permits }); await c.finished(ref.id);
  await assert.rejects(manager.publishReport(c.roomId, c.reportInput(ref.id), c.permits), /独立复核/);
  for (const content of ["password=do-not-copy", "binary\0body"]) {
    const next = await fixture(t); fs.writeFileSync(path.join(next.target, "hello.txt"), content);
    const checkpoints = new WorkspaceCheckpointService(next.target, { permits: next.permits, storageWorkspace: next.workspace }), checkpoint = await checkpoints.capture();
    await next.mutate(state => { state.executions[0].afterCheckpointId = checkpoint.id; }); await next.grant();
    const other = next.manager(), checked = await other.check(next.roomId, next.input(), { permits: next.permits }); await next.finished(checked.id);
    await assert.rejects(other.publishReport(next.roomId, next.reportInput(checked.id), next.permits), /敏感|二进制/); assert.equal(next.read().artifactVersions.length, 0);
  }
});

test("closing during admission drains reservation without late check start", async t => {
  const c = await fixture(t); let calls = 0; const manager = c.manager(async options => { calls++; return c.fake(options); });
  const pending = manager.check(c.roomId, c.input(), { permits: c.permits }); await manager.close(); const ref = await pending;
  assert.equal(calls, 0); assert.equal(c.read().executions.find(e => e.id === ref.id)!.state, "interrupted");
});

test("report refuses excluded runtime metadata introduced after check", async t => {
  const c = await fixture(t); await c.grant(); const manager = c.manager(), ref = await manager.check(c.roomId, c.input(), { permits: c.permits }); await c.finished(ref.id);
  fs.mkdirSync(path.join(c.target, ".agentmesh")); fs.writeFileSync(path.join(c.target, ".agentmesh", "hidden"), "unexpected");
  await assert.rejects(manager.publishReport(c.roomId, c.reportInput(ref.id), c.permits), /运行时元数据/); assert.equal(c.read().artifactVersions.length, 0);
});

for (const commandType of ["task.accept", "task.update"] as const) test(commandType + " rejects file drift after report and marks report stale", async t => {
  const c = await fixture(t); await c.grant(); const manager = c.manager(), ref = await manager.check(c.roomId, c.input(), { permits: c.permits }); await c.finished(ref.id);
  const version = await manager.publishReport(c.roomId, c.reportInput(ref.id), c.permits);
  fs.writeFileSync(path.join(c.target, "hello.txt"), "changed after review target created");
  const task = c.read().tasks[0], response = await c.send({ type: commandType, taskId: task.id, expectedRevision: task.revision, evidence: [{ kind: "artifact", id: version.id }], ...(commandType === "task.update" ? { state: "done", reason: "complete" } : {}) });
  assert.equal(response.receipt.status, "rejected"); assert.equal(c.read().artifactVersions.find(v => v.id === version.id)!.stale, true); assert.notEqual(c.read().tasks[0].state, "done");
});

test("pending pause aborts a check and never publishes success", async t => {
  const c = await fixture(t); await c.grant(); let authorized!: () => void;
  const ready = new Promise<void>(resolve => { authorized = resolve; });
  const manager = c.manager(async options => { await options.authorize(); authorized(); await new Promise<void>((_resolve, reject) => options.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true })); throw new Error("unreachable"); });
  const ref = await manager.check(c.roomId, c.input(), { permits: c.permits }); await ready;
  const response = await c.send({ type: "task.pause", taskId: c.read().tasks[0].id }); assert.equal(response.receipt.status, "accepted");
  assert.equal((await c.finished(ref.id)).state, "interrupted"); assert.equal(c.read().artifactVersions.length, 0);
});

test("a clean nonzero check is failed and cannot generate a report", async t => {
  const c = await fixture(t); await c.grant(); const manager = c.manager(async options => ({ ...await c.fake(options), status: "failed", exitCode: 1 }));
  const ref = await manager.check(c.roomId, c.input(), { permits: c.permits }); assert.equal((await c.finished(ref.id)).state, "failed");
  await assert.rejects(manager.publishReport(c.roomId, c.reportInput(ref.id), c.permits), /不匹配/); assert.equal(c.read().artifactVersions.length, 0);
});

test("report rejects incomplete dependencies even without waitingOn", async t => {
  const c = await fixture(t); await c.grant(); const manager = c.manager(), ref = await manager.check(c.roomId, c.input(), { permits: c.permits }); await c.finished(ref.id);
  await c.send({ type: "task.propose", title: "unfinished prerequisite", ownerId: c.read().members[0].id, criteria: ["done"], dependsOn: [] });
  await c.mutate(state => { state.tasks[0].dependsOn = [state.tasks[1].id]; });
  await assert.rejects(manager.publishReport(c.roomId, c.reportInput(ref.id), c.permits), /依赖已完成/); assert.equal(c.read().artifactVersions.length, 0);
});

test("new report supersedes prior report without making the current task stale", async t => {
  const c = await fixture(t); await c.grant(); const manager = c.manager(), first = await manager.check(c.roomId, c.input(), { permits: c.permits }); await c.finished(first.id);
  const oldVersion = await manager.publishReport(c.roomId, c.reportInput(first.id), c.permits);
  fs.writeFileSync(path.join(c.target, "hello.txt"), "revised source\n");
  const checkpoints = new WorkspaceCheckpointService(c.target, { storageWorkspace: c.workspace, permits: c.permits }), checkpoint = await checkpoints.capture(), nextExecution = randomUUID();
  await c.mutate(state => { const original = state.executions[0]; state.executions.push({ ...original, id: nextExecution, referenceId: randomUUID(), beforeCheckpointId: checkpoint.id, afterCheckpointId: checkpoint.id }); state.tasks[0].suspended = true; });
  await c.grant(); const second = await manager.check(c.roomId, { ...c.input(), executionId: nextExecution }, { permits: c.permits }); assert.equal((await c.finished(second.id)).state, "succeeded");
  const newVersion = await manager.publishReport(c.roomId, { ...c.reportInput(second.id), executionId: nextExecution }, c.permits);
  assert.equal(newVersion.artifactId, oldVersion.artifactId); assert.equal(newVersion.baseVersion, oldVersion.id); assert.equal(c.read().artifactVersions[0].stale, true); assert.equal(newVersion.stale, false); assert.equal(c.read().tasks[0].stale, false);
});

test("UTF-8 BOM is preserved exactly in the full file report", async t => {
  const c = await fixture(t), content = "\ufeffFull source with BOM\n"; fs.writeFileSync(path.join(c.target, "hello.txt"), content);
  const checkpoints = new WorkspaceCheckpointService(c.target, { storageWorkspace: c.workspace, permits: c.permits }), checkpoint = await checkpoints.capture();
  await c.mutate(state => { state.executions[0].afterCheckpointId = checkpoint.id; });
  await c.grant(); const manager = c.manager(), ref = await manager.check(c.roomId, c.input(), { permits: c.permits }); await c.finished(ref.id);
  const version = await manager.publishReport(c.roomId, c.reportInput(ref.id), c.permits), body = JSON.parse(c.service.store.readBlob(c.roomId, version.bodyRef).toString("utf8"));
  assert.equal(body.files[0].content, content); assert.deepEqual(Buffer.from(body.files[0].content), fs.readFileSync(path.join(c.target, "hello.txt")));
});

test("software receipt cannot replay acceptance after its reviewed report becomes stale", async t => {
  const c = await fixture(t); await c.grant(); const manager = c.manager(), ref = await manager.check(c.roomId, c.input(), { permits: c.permits }); await c.finished(ref.id);
  const version = await manager.publishReport(c.roomId, c.reportInput(ref.id), c.permits), task = c.read().tasks[0];
  const premature = await c.send({ type: "task.accept", taskId: task.id, expectedRevision: task.revision, evidence: [{ kind: "artifact", id: version.id }] });
  assert.equal(premature.receipt.status, "rejected");
  // Exercise production review claiming/validation with a simulated provider
  // turn; this fixture is not evidence of an actual independent model review.
  const context = new RoomContextService(c.service.store), attemptId = randomUUID(), state = c.read();
  const snapshot = context.prepare(c.roomId, { memberId: task.reviewerId!, taskId: task.id, goalId: task.goalId, triggerMessageIds: [], reviewTargetId: version.id }).snapshot;
  const claim = await c.service.claimReview(c.roomId, { taskId: task.id, memberId: task.reviewerId!, expectedRevision: state.tasks[0].revision, attemptId, snapshot });
  const actor = { kind: "member" as const, memberId: task.reviewerId!, turnId: claim.receipt.entityId!, attemptId, epoch: 1 };
  await c.mutate(s => { s.turns.find(turn => turn.id === actor.turnId)!.state = "running"; });
  const goal = c.read().goals[0];
  const review = await c.service.applyRoomCommand(c.roomId, { idempotencyKey: randomUUID(), goalId: goal.id, goalGeneration: goal.generation, command: { type: "review.submit", taskId: task.id, target: { kind: "artifact", artifactVersionId: version.id }, criteriaVersion: goal.criteriaVersion, verdict: "pass", findings: [], sourceRefs: [] } }, actor);
  assert.equal(review.receipt.status, "accepted");
  await c.mutate(s => { s.turns.find(turn => turn.id === actor.turnId)!.state = "succeeded"; });
  const key = randomUUID(), accept = { type: "task.accept", taskId: task.id, expectedRevision: c.read().tasks[0].revision, evidence: [{ kind: "artifact", id: version.id }] };
  assert.equal((await c.send(accept, key)).receipt.status, "accepted");
  assert.equal((await c.send(accept, key)).receipt.status, "accepted");
  fs.writeFileSync(path.join(c.target, "hello.txt"), "changed after acceptance");
  const changed = await c.send({ ...accept, expectedRevision: c.read().tasks[0].revision });
  assert.equal(changed.receipt.status, "rejected"); assert.equal(c.read().artifactVersions.find(v => v.id === version.id)!.stale, true);
  await assert.rejects(c.send(accept, key), /失效|drift|旧/);
});

test("explicit task pause after native completion blocks check until task resume", async t => {
  const c = await fixture(t), manager = c.manager(); await c.grant();
  await c.send({ type: "task.pause", taskId: c.read().tasks[0].id });
  assert.equal(c.read().controlRequests.at(-1)?.state, "applied");
  await assert.rejects(manager.check(c.roomId, c.input(), { permits: c.permits }), /暂停|范围|活动/);
  assert.equal(c.read().executions.length, 1); assert.equal(c.read().grants[0].used, 0);
  await c.send({ type: "task.resume", taskId: c.read().tasks[0].id });
  const checked = await manager.check(c.roomId, c.input(), { permits: c.permits });
  assert.equal((await c.finished(checked.id)).state, "succeeded");
});

test("explicit task pause after check completion blocks report until task resume", async t => {
  const c = await fixture(t), manager = c.manager(); await c.grant();
  const check = await manager.check(c.roomId, c.input(), { permits: c.permits }); await c.finished(check.id);
  await c.send({ type: "task.pause", taskId: c.read().tasks[0].id });
  await assert.rejects(manager.publishReport(c.roomId, c.reportInput(check.id), c.permits), /暂停|范围|活动/);
  assert.equal(c.read().tasks[0].suspended, true); assert.equal(c.read().artifactVersions.length, 0);
  await c.send({ type: "task.resume", taskId: c.read().tasks[0].id });
  await manager.publishReport(c.roomId, c.reportInput(check.id), c.permits);
  assert.equal(c.read().tasks[0].state, "in_review");
});

test("a report waiting for its writer permit rechecks a newly applied user pause before committing", async t => {
  const c = await fixture(t), manager = c.manager(); await c.grant();
  const check = await manager.check(c.roomId, c.input(), { permits: c.permits }); await c.finished(check.id);
  const blocker = await c.permits.acquire([c.target]);
  const publishing = manager.publishReport(c.roomId, c.reportInput(check.id), c.permits);
  const rejected = assert.rejects(publishing, /暂停|范围|活动/);
  await c.send({ type: "task.pause", taskId: c.read().tasks[0].id });
  await blocker.releaseUnspawned(); await rejected;
  assert.equal(c.read().artifactVersions.length, 0); assert.equal(c.read().tasks[0].suspended, true);
  await c.send({ type: "task.resume", taskId: c.read().tasks[0].id });
  await manager.publishReport(c.roomId, c.reportInput(check.id), c.permits);
});

test("a report waiting for its transaction rechecks the user pause inside commit", async t => {
  const c = await fixture(t), manager = c.manager(); await c.grant();
  const check = await manager.check(c.roomId, c.input(), { permits: c.permits }); await c.finished(check.id);
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => entered = resolve), gate = new Promise<void>(resolve => release = resolve);
  const transact = c.service.store.transact.bind(c.service.store);
  t.mock.method(c.service.store, "transact", async (...args: Parameters<typeof transact>) => {
    if (args[1].idempotencyKey.startsWith("software.report:")) { entered(); await gate; }
    return transact(...args);
  });
  const publishing = manager.publishReport(c.roomId, c.reportInput(check.id), c.permits);
  const rejected = assert.rejects(publishing, /暂停|范围|活动/);
  await ready; await c.send({ type: "task.pause", taskId: c.read().tasks[0].id }); release(); await rejected;
  assert.equal(c.read().tasks[0].userPaused, true); assert.equal(c.read().tasks[0].suspended, true); assert.equal(c.read().artifactVersions.length, 0);
  await c.send({ type: "task.resume", taskId: c.read().tasks[0].id });
  assert.equal(c.read().tasks[0].userPaused, undefined);
  await manager.publishReport(c.roomId, c.reportInput(check.id), c.permits);
});

test("A15 mixed goal accepts proposal/document as text and software only as checked independently reviewed files", async t => {
  const deliveries: RoomState["goals"][number]["deliveries"] = [
    { id: "proposal", title: "建议", kind: "proposal", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null },
    { id: "document", title: "文档", kind: "document", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null },
    { id: "software", title: "软件", kind: "software", required: true, reviewRequired: true, state: "draft", acceptedVersionId: null },
  ];
  const c = await fixture(t, true, deliveries), context = new RoomContextService(c.service.store), ownerId = c.read().members[1].id;
  assert.deepEqual(c.read().goals[0].deliveries.map(d => d.kind), ["proposal", "document", "software"]);
  const acceptDelivery = (deliveryId: string, versionId: string) => c.send({ type: "artifact.accept", goalId: c.read().goals[0].id, expectedRevision: c.read().goals[0].revision, deliveryId, versionId });
  const acceptTask = (taskId: string, versionId: string) => c.send({ type: "task.accept", taskId, expectedRevision: c.read().tasks.find(task => task.id === taskId)!.revision, evidence: [{ kind: "artifact", id: versionId }] });
  const complete = (deliveryVersionIds: string[]) => c.send({ type: "goal.propose_completion", deliveryVersionIds });
  const textIds: string[] = [];
  // Provider turns are simulated fixtures; claimTask/artifact.submit are the
  // production member APIs, not evidence of new real-model execution.
  for (const deliveryId of ["proposal", "document"]) {
    const proposed = await c.send({ type: "task.propose", title: deliveryId, ownerId, criteria: ["完整正文"], dependsOn: [] }), taskId = proposed.receipt.entityId!;
    const task = c.read().tasks.find(task => task.id === taskId)!, attemptId = randomUUID();
    const snapshot = context.prepare(c.roomId, { memberId: ownerId, taskId, goalId: task.goalId, triggerMessageIds: [] }).snapshot;
    const claim = await c.service.claimTask(c.roomId, { taskId, memberId: ownerId, expectedRevision: task.revision, attemptId, snapshot });
    const actor = { kind: "member" as const, memberId: ownerId, turnId: claim.receipt.entityId!, attemptId, epoch: 1 };
    await c.mutate(state => { state.turns.find(turn => turn.id === actor.turnId)!.state = "running"; });
    const goal = c.read().goals[0], submitted = await c.service.applyRoomCommand(c.roomId, { idempotencyKey: randomUUID(), goalId: goal.id, goalGeneration: goal.generation, command: { type: "artifact.submit", taskId, title: deliveryId, format: "md", body: `${deliveryId} 完整纯文本交付，无需目录执行。`, sourceRefs: [] } }, actor);
    assert.equal(submitted.receipt.status, "accepted", submitted.receipt.reason);
    const versionId = submitted.receipt.entityId!;
    await c.mutate(state => { state.turns.find(turn => turn.id === actor.turnId)!.state = "succeeded"; state.tasks.find(task => task.id === taskId)!.state = "in_review"; });
    const version = c.read().artifactVersions.find(version => version.id === versionId)!;
    assert.equal(version.executionStatus, "unexecuted"); assert.equal(version.executionBinding, undefined);
    assert.equal((await acceptTask(taskId, versionId)).receipt.status, "accepted");
    assert.equal((await acceptDelivery(deliveryId, versionId)).receipt.status, "accepted");
    assert.equal((await acceptDelivery("software", versionId)).receipt.status, "unsupported");
    textIds.push(versionId);
    assert.equal((await complete(textIds)).receipt.status, "rejected");
    assert.equal(c.read().goals[0].deliveries.find(delivery => delivery.id === "software")!.state, "draft");
  }
  await c.grant(); const manager = c.manager(), checked = await manager.check(c.roomId, c.input(), { permits: c.permits }); await c.finished(checked.id);
  const software = await manager.publishReport(c.roomId, c.reportInput(checked.id), c.permits), task = c.read().tasks[0];
  assert.equal(software.executionStatus, "verified_files"); assert.equal(software.executionBinding!.checkResultRef, c.read().executions.find(ref => ref.id === checked.id)!.resultRef);
  assert.equal((await acceptDelivery("software", software.id)).receipt.status, "rejected");
  assert.equal((await acceptTask(task.id, software.id)).receipt.status, "rejected");
  const attemptId = randomUUID(), snapshot = context.prepare(c.roomId, { memberId: task.reviewerId!, taskId: task.id, goalId: task.goalId, triggerMessageIds: [], reviewTargetId: software.id }).snapshot;
  const claim = await c.service.claimReview(c.roomId, { taskId: task.id, memberId: task.reviewerId!, expectedRevision: c.read().tasks[0].revision, attemptId, snapshot });
  const reviewer = { kind: "member" as const, memberId: task.reviewerId!, turnId: claim.receipt.entityId!, attemptId, epoch: 1 };
  assert.notEqual(reviewer.memberId, ownerId);
  await c.mutate(state => { state.turns.find(turn => turn.id === reviewer.turnId)!.state = "running"; });
  const goal = c.read().goals[0], reviewed = await c.service.applyRoomCommand(c.roomId, { idempotencyKey: randomUUID(), goalId: goal.id, goalGeneration: goal.generation, command: { type: "review.submit", taskId: task.id, target: { kind: "artifact", artifactVersionId: software.id }, criteriaVersion: goal.criteriaVersion, verdict: "pass", findings: [], sourceRefs: [] } }, reviewer);
  assert.equal(reviewed.receipt.status, "accepted", reviewed.receipt.reason);
  await c.mutate(state => { state.turns.find(turn => turn.id === reviewer.turnId)!.state = "succeeded"; });
  assert.equal((await acceptTask(task.id, software.id)).receipt.status, "accepted");
  assert.equal((await complete([...textIds, software.id])).receipt.status, "rejected");
  assert.equal((await acceptDelivery("software", software.id)).receipt.status, "accepted");
  assert.equal((await complete([...textIds, software.id])).receipt.status, "accepted");
  assert.equal(c.read().goals[0].state, "completed");
  assert.deepEqual(c.read().goals[0].deliveries.map(delivery => delivery.state), ["accepted", "accepted", "accepted"]);
  assert.deepEqual(c.read().goals[0].completion!.deliveryVersionIds, [...textIds, software.id]);
});
