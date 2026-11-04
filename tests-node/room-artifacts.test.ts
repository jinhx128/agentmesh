import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as runtime from "../packages/runtime/src/index.js";
import { InvocationResourcePermits } from "../packages/runtime/src/invocations/resource-permits.js";

async function setup(t: any, reviewRequired = false) {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "room-artifacts-")), output = path.join(workspace, "outputs"); mkdirSync(output);
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const store = new runtime.RoomStore(workspace), service: any = new runtime.RoomService(store), context: any = new runtime.RoomContextService(store);
  const initial = await service.createRoom({ title: "方案交付", outputPath: output, members: [
    { agentId: "provider", name: "主持", responsibility: "汇总", role: "coordinator" },
    { agentId: "provider", name: "作者", responsibility: "写方案", role: "specialist" },
    { agentId: "provider", name: "复核", responsibility: "核查", role: "specialist" },
  ] });
  const roomId = initial.room.id, read = () => store.read(roomId), members = initial.members;
  const send = (command: any, actor: any = { kind: "user" }, key: string = randomUUID()) => service.applyRoomCommand(roomId, { idempotencyKey: key, goalId: read().room.currentGoalId, goalGeneration: read().goals.find(g => g.id === read().room.currentGoalId)?.generation ?? null, command }, actor);
  await send({ type: "goal.create", title: "研究方案", request: "比较可行方案", criteria: ["有来源"], deliveries: [{ id: "report", kind: "document", title: "方案报告", required: true, reviewRequired, state: "draft", acceptedVersionId: null }] });
  await send({ type: "task.propose", title: "编写报告", ownerId: members[1].id, dependsOn: [], criteria: ["包含比较和局限"] });
  const taskId = read().tasks[0].id;
  if (reviewRequired) await send({ type: "task.assign", taskId, expectedRevision: read().tasks[0].revision, ownerId: members[1].id, reviewerId: members[2].id });
  const mutate = (fn: (s: any) => void) => store.transact(roomId, { idempotencyKey: randomUUID(), commandHash: "a".repeat(64) }, s => { fn(s); return { events: [], receipt: { status: "accepted", entityId: null, entityRevision: null, reason: "fake provider evidence" } }; });
  const start = async (reviewTargetId?: string) => {
    const memberId = reviewTargetId ? members[2].id : members[1].id, attemptId = randomUUID();
    const p = context.prepare(roomId, { memberId, goalId: read().room.currentGoalId, taskId, triggerMessageIds: [], ...(reviewTargetId ? { reviewTargetId } : {}) });
    const intent = { memberId, taskId, attemptId, expectedRevision: read().tasks[0].revision, snapshot: p.snapshot };
    const result = reviewTargetId ? await service.claimReview(roomId, intent) : await service.claimTask(roomId, intent);
    await mutate(s => { s.turns.find((t: any) => t.id === result.receipt.entityId).state = "running"; });
    return { kind: "member", memberId, turnId: result.receipt.entityId, attemptId, epoch: 1 };
  };
  const finish = (actor: any) => mutate(s => { const turn = s.turns.find((t: any) => t.id === actor.turnId); turn.state = "succeeded"; if (turn.purpose === "execute") s.tasks[0].state = s.artifactVersions.length ? "in_review" : "waiting_reply"; });
  const submit = (body = "方案正文", extra: any = {}, actor: any = { kind: "user" }, key?: string) => send({ type: "artifact.submit", taskId, title: "方案", format: "md", body, sourceRefs: [], ...extra }, actor, key);
  const review = (id: string, actor: any, extra: any = {}) => send({ type: "review.submit", taskId, target: { kind: "artifact", artifactVersionId: id }, criteriaVersion: 1, verdict: "pass", findings: [], sourceRefs: [], ...extra }, actor);
  const accept = (versionId: string) => send({ type: "artifact.accept", goalId: read().room.currentGoalId, deliveryId: "report", expectedRevision: read().goals[0].revision, versionId });
  return { workspace, output, store, service, context, roomId, read, send, members, taskId, mutate, start, finish, submit, review, accept };
}

test("runtime artifact output waits for the same permit as a writer in its external output directory", async t => {
  const c = await setup(t), blocker = await new InvocationResourcePermits().acquire([c.output]);
  let complete = false;
  const submitting = c.submit("serialized artifact").then((result: any) => { complete = true; return result; });
  await new Promise(r => setTimeout(r, 50));
  assert.equal(complete, false); assert.equal(readdirSync(c.output).length, 0);
  await blocker.releaseUnspawned();
  assert.equal((await submitting).receipt.status, "accepted"); assert.equal(readdirSync(c.output).length, 1);
});

test("artifact submission writes immutable bodies, CAS branches and replay without overwriting", async t => {
  const c = await setup(t), key = randomUUID(), first = await c.submit("v1", {}, undefined, key);
  assert.equal(first.receipt.status, "accepted", first.receipt.reason);
  const v1 = c.read().artifactVersions[0];
  await c.submit("v1", {}, undefined, key);
  const second = await c.submit("v2", { artifactId: v1.artifactId, baseVersion: v1.id });
  const branch = await c.submit("branch", { artifactId: v1.artifactId, baseVersion: v1.id });
  assert.equal(second.receipt.status, "accepted"); assert.equal(branch.receipt.status, "accepted");
  assert.deepEqual(c.read().artifactVersions.map(v => v.branch), [false, false, true]);
  assert.equal(c.store.readBlob(c.roomId, v1.bodyRef).toString(), "v1");
  assert.equal(readdirSync(c.output).length, 3);
  assert.equal(readFileSync(path.join(c.output, `${v1.id}.md`), "utf8"), "v1");
  assert.equal((await c.accept(branch.receipt.entityId)).receipt.status, "rejected");
  assert.equal((await c.accept(v1.id)).receipt.status, "rejected");
  assert.equal((await c.accept(second.receipt.entityId)).receipt.status, "accepted");
});

test("artifact validation rejects invalid JSON, empty bodies, arbitrary paths and cross-task bases", async t => {
  const c = await setup(t);
  assert.equal((await c.submit("not json", { format: "json" })).receipt.status, "rejected");
  assert.equal((await c.submit("   ")).receipt.status, "rejected");
  await assert.rejects(c.submit("body", { outputPath: "../escape.md" }));
  const result = await c.submit('{"ok":true}', { format: "json", title: "../../user-file" });
  assert.equal(result.receipt.status, "accepted"); assert.ok(readdirSync(c.output).every(f => !f.includes("user-file")));
  const version = c.read().artifactVersions[0];
  const other = await c.send({ type: "task.propose", title: "其他章节", ownerId: c.members[1].id, dependsOn: [], criteria: ["章节"] });
  assert.equal((await c.submit("foreign", { taskId: other.receipt.entityId, artifactId: version.artifactId, baseVersion: version.id })).receipt.status, "rejected");
});

test("output directory replacement cannot redirect artifact writes", async t => {
  const c = await setup(t), outside = path.join(c.workspace, "outside"); mkdirSync(outside);
  renameSync(c.output, `${c.output}-old`); symlinkSync(outside, c.output);
  const result = await c.submit();
  assert.equal(result.receipt.status, "rejected"); assert.equal(c.read().artifactVersions.length, 0); assert.deepEqual(readdirSync(outside), []);
});

test("members submit only their task with captured evidence and a real execution turn", async t => {
  const c = await setup(t), author = await c.start();
  const uncaptured = await c.send({ type: "context.add", goalId: c.read().room.currentGoalId, kind: "fact", body: "not captured", hardConstraint: false, sourceRefs: [] });
  const entry = c.read().contextEntries.find(e => e.versionId === uncaptured.receipt.entityId)!;
  assert.equal((await c.submit("claim", { sourceRefs: [{ kind: "context_entry", entryId: entry.id, versionId: entry.versionId }] }, author)).receipt.status, "rejected");
  const result = await c.submit("author draft", {}, author); assert.equal(result.receipt.status, "accepted", result.receipt.reason);
  const version = c.read().artifactVersions[0]; assert.equal(version.authorId, author.memberId); assert.equal(version.turnId, author.turnId); assert.ok(version.contextSnapshotId);
});

test("independent reviews bind exact frozen artifact, criteria and current assignment", async t => {
  const c = await setup(t, true), author = await c.start(), submitted = await c.submit("draft v1", {}, author);
  assert.equal(submitted.receipt.status, "accepted", submitted.receipt.reason);
  assert.equal((await c.review(submitted.receipt.entityId, author)).receipt.status, "rejected");
  await c.finish(author);
  assert.equal((await c.accept(submitted.receipt.entityId)).receipt.status, "rejected");
  const reviewer = await c.start(submitted.receipt.entityId), turn = c.read().turns.find(t => t.id === reviewer.turnId)!;
  assert.ok(c.context.readTurnContext(c.roomId, turn.id).body.includes("draft v1"));
  assert.equal((await c.review(submitted.receipt.entityId, reviewer, { criteriaVersion: 2 })).receipt.status, "rejected");
  const result = await c.review(submitted.receipt.entityId, reviewer); assert.equal(result.receipt.status, "accepted", result.receipt.reason);
  await c.finish(reviewer); assert.equal((await c.accept(submitted.receipt.entityId)).receipt.status, "accepted");
  const old = c.read().artifactVersions[0];
  const newer = await c.submit("draft v2", { artifactId: old.artifactId, baseVersion: old.id });
  assert.equal(newer.receipt.status, "rejected", "a task automatically accepted after review cannot append a new version");
  assert.equal(c.read().goals[0].deliveries[0].acceptedVersionId, old.id);
});

test("review-only source changes invalidate a pass without changing the author's artifact", async t => {
  const c = await setup(t, true), first = await c.submit("independent draft");
  assert.equal(first.receipt.status, "accepted", first.receipt.reason);
  const added = await c.send({ type: "context.add", goalId: c.read().room.currentGoalId, kind: "fact", body: "review checklist v1", hardConstraint: false, sourceRefs: [] });
  const entry = c.read().contextEntries.find(e => e.versionId === added.receipt.entityId)!;
  const reviewer = await c.start(first.receipt.entityId);
  assert.equal((await c.review(first.receipt.entityId, reviewer)).receipt.status, "accepted"); await c.finish(reviewer);
  await c.send({ type: "context.revise", entryId: entry.id, expectedRevision: entry.revision, body: "review checklist v2", sourceRefs: [] });
  assert.equal(c.read().artifactVersions[0].stale, false); assert.equal((c.read().reviews[0] as any).stale, true);
  assert.equal((await c.accept(first.receipt.entityId)).receipt.status, "rejected");
});

test("a review cannot cite an artifact omitted from its frozen input or survive reassignment", async t => {
  const c = await setup(t, true), a = await c.submit("a"), b = await c.submit("b");
  assert.equal(a.receipt.status, "accepted"); assert.equal(b.receipt.status, "accepted");
  const reviewer = await c.start(a.receipt.entityId);
  assert.equal((await c.review(b.receipt.entityId, reviewer)).receipt.status, "rejected");
  await c.send({ type: "task.edit", taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, title: "new criteria", criteria: ["new check"], priority: 0 });
  assert.equal((await c.review(a.receipt.entityId, reviewer)).receipt.status, "rejected");
});

test("software execution remains unsupported and example text stays explicitly unexecuted", async t => {
  const c = await setup(t);
  const attempt = await c.service.applyRoomCommand(c.roomId, { idempotencyKey: randomUUID(), goalId: null, goalGeneration: null, command: { type: "goal.create", title: "software", request: "execute", criteria: ["tests"], deliveries: [{ id: "code", kind: "software", title: "实现", required: true, reviewRequired: true, state: "draft", acceptedVersionId: null }] } }, { kind: "user" });
  assert.equal(attempt.receipt.status, "unsupported");
  assert.equal((await c.send({ type: "check.request", taskId: c.taskId, registeredCheckId: "test", checkpointId: "head" })).receipt.status, "unsupported");
  const result = await c.submit("```js\nconsole.log('example');\n```", { containsExampleCode: true });
  assert.equal(result.receipt.status, "accepted"); assert.equal((c.read().artifactVersions[0] as any).executionStatus, "unexecuted");
  assert.equal(c.read().goals[0].deliveries[0].kind, "document");
});

test("structured coordination completion requires the declared exact reply, not arbitrary chat", async t => {
  const c = await setup(t);
  const question = await c.send({ type: "message.send", taskId: c.taskId, to: c.members[2].id, body: "确认格式" });
  const policy = await c.send({ type: "task.completion.set", taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, condition: { kind: "reply", questionId: question.receipt.entityId, responderId: c.members[2].id } });
  assert.equal(policy.receipt.status, "accepted", policy.receipt.reason);
  const author = await c.start(); await c.finish(author);
  const unrelated = await c.send({ type: "message.send", taskId: c.taskId, to: c.members[1].id, body: "完成了" });
  await assert.rejects(c.service.completeTask(c.roomId, { taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, evidence: [{ kind: "message", id: unrelated.receipt.entityId }] }), /协调|条件/);
  // P3 will create consultation turns; this fixture provides verified turn identity.
  const p = c.context.prepare(c.roomId, { memberId: c.members[2].id, goalId: c.read().room.currentGoalId, taskId: c.taskId, triggerMessageIds: [question.receipt.entityId] });
  const responder = { kind: "member", memberId: c.members[2].id, turnId: randomUUID(), attemptId: randomUUID(), epoch: 1 };
  await c.mutate(s => { s.contextSnapshots.push(p.snapshot); s.turns.push({ id: responder.turnId, memberId: responder.memberId, goalId: s.room.currentGoalId, taskId: c.taskId, purpose: "consult", attemptId: responder.attemptId, epoch: 1, state: "running", contextSnapshotId: p.snapshot.id, reconciliation: null }); });
  const reply = await c.send({ type: "message.send", taskId: c.taskId, to: c.members[1].id, inReplyTo: question.receipt.entityId, body: "确认使用Markdown" }, responder);
  await c.finish(responder);
  // Trusted task completion happens after all involved turns exit.
  const complete = await c.service.completeTask(c.roomId, { taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, evidence: [{ kind: "message", id: reply.receipt.entityId }] });
  assert.equal(complete.receipt.status, "accepted"); assert.equal(c.read().tasks[0].state, "done");
  const next = await c.send({ type: "task.propose", title: "按答复汇总", ownerId: c.members[0].id, dependsOn: [c.taskId], criteria: ["采用协调结论"] });
  const view = c.context.preview(c.roomId, { memberId: c.members[0].id, goalId: c.read().room.currentGoalId, taskId: next.receipt.entityId, triggerMessageIds: [] });
  assert.ok(view.body.includes("确认使用Markdown")); assert.ok(view.body.includes("确认格式"));
});

test("a new head prevents task acceptance of an older reviewed artifact", async t => {
  const c = await setup(t, true), v1 = await c.submit("v1"), reviewer = await c.start(v1.receipt.entityId);
  await c.review(v1.receipt.entityId, reviewer); await c.finish(reviewer);
  const version = c.read().artifactVersions[0]; await c.submit("v2", { artifactId: version.artifactId, baseVersion: version.id });
  const result = await c.send({ type: "task.accept", taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, evidence: [{ kind: "artifact", id: version.id }] });
  assert.equal(result.receipt.status, "rejected");
});

test("completed task becomes stale when its required review evidence changes", async t => {
  const c = await setup(t, true), first = await c.submit("draft");
  const added = await c.send({ type: "context.add", goalId: c.read().room.currentGoalId, kind: "fact", body: "review input", hardConstraint: false, sourceRefs: [] });
  const entry = c.read().contextEntries.find(e => e.versionId === added.receipt.entityId)!;
  const reviewer = await c.start(first.receipt.entityId); await c.review(first.receipt.entityId, reviewer); await c.finish(reviewer);
  await c.service.completeTask(c.roomId, { taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, evidence: [{ kind: "artifact", id: first.receipt.entityId }] });
  await c.send({ type: "context.revise", entryId: entry.id, expectedRevision: entry.revision, body: "changed", sourceRefs: [] });
  assert.equal(c.read().tasks[0].state, "done"); assert.equal(c.read().tasks[0].stale, true);
});

test("coordination decision must match the declared pending request and resolved answer", async t => {
  const c = await setup(t);
  const request = await c.send({ type: "decision.request", question: "选择输出格式", options: ["md", "txt"], blockedTaskIds: [c.taskId] });
  const condition = await c.send({ type: "task.completion.set", taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, condition: { kind: "decision", decisionId: request.receipt.entityId } });
  assert.equal(condition.receipt.status, "accepted", condition.receipt.reason);
  await assert.rejects(c.service.completeTask(c.roomId, { taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, evidence: [{ kind: "decision", id: request.receipt.entityId }] }));
  await c.send({ type: "decision.respond", decisionId: request.receipt.entityId, expectedRevision: 0, resolution: "md" });
  assert.equal(c.read().tasks[0].state,"done");
  assert.deepEqual(c.read().tasks[0].acceptance!.evidence,[{kind:"decision",id:request.receipt.entityId}]);
});

test("artifact size and mandatory review body budgets fail explicitly", async t => {
  const c = await setup(t, true);
  assert.equal((await c.submit("文".repeat(100_000))).receipt.status, "rejected");
  const result = await c.submit("文".repeat(3000)); assert.equal(result.receipt.status, "accepted");
  const context = new runtime.RoomContextService(c.store, { maxBytes: 5000 });
  assert.throws(() => context.prepare(c.roomId, { memberId: c.members[2].id, goalId: c.read().room.currentGoalId, taskId: c.taskId, triggerMessageIds: [], reviewTargetId: result.receipt.entityId }), /必需上下文/);
});

test("concurrent revisions retain both candidates and historical view reads exact bytes", async t => {
  const c = await setup(t), first = await c.submit("original"), base = c.read().artifactVersions[0];
  const results = await Promise.all([c.submit("candidate A", { artifactId: base.artifactId, baseVersion: base.id }), c.submit("candidate B", { artifactId: base.artifactId, baseVersion: base.id })]);
  assert.ok(results.every(r => r.receipt.status === "accepted")); assert.equal(c.read().artifactVersions.filter(v => v.branch).length, 1);
  const Service = Reflect.get(runtime, "RoomArtifactService"); assert.equal(typeof Service, "function");
  const view = new Service(c.store).readVersion(c.roomId, first.receipt.entityId); assert.equal(view.body, "original"); assert.equal(view.version.contentHash, base.contentHash);
});

test("automatic coordination completion respects dependencies, suspension and goal pauses", async t => {
  const c = await setup(t), upstream = await c.send({ type: "task.propose", title: "前置分析", ownerId: c.members[0].id, dependsOn: [], criteria: ["分析"] });
  await c.send({ type: "task.dependencies.update", taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, dependsOn: [upstream.receipt.entityId] });
  const request = await c.send({ type: "decision.request", question: "确认", options: ["yes"], blockedTaskIds: [c.taskId] });
  await c.send({ type: "task.completion.set", taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, condition: { kind: "decision", decisionId: request.receipt.entityId } });
  await c.send({ type: "decision.respond", decisionId: request.receipt.entityId, expectedRevision: 0, resolution: "yes" });
  const complete = () => c.service.completeTask(c.roomId, { taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, evidence: [{ kind: "decision", id: request.receipt.entityId }] });
  await assert.rejects(complete(), /依赖|自动验收/);
  await c.send({ type: "task.pause", taskId: c.taskId });
  await c.send({ type: "task.waive", taskId: upstream.receipt.entityId, expectedRevision: c.read().tasks[1].revision, reason: "明确豁免" });
  await assert.rejects(complete(), /暂停|自动验收/);
  await c.send({ type: "goal.pause", goalId: c.read().room.currentGoalId });
  await c.send({ type: "task.resume", taskId: c.taskId }); await assert.rejects(complete(), /目标|自动验收/);
  await c.send({ type: "goal.resume", goalId: c.read().room.currentGoalId });
  assert.equal(c.read().tasks[0].state,"done");
});

test("artifact references preserve the frozen baseline for known outdated supporting citations", async t => {
  const c = await setup(t, true);
  const added = await c.send({ type: "context.add", goalId: c.read().room.currentGoalId, kind: "fact", body: "support v1", hardConstraint: false, sourceRefs: [] });
  const entry = c.read().contextEntries.find(e => e.versionId === added.receipt.entityId)!;
  await c.send({ type: "decision.record", scope: "user_scope", statement: "必须本地部署", sourceRefs: [{ kind: "context_entry", entryId: entry.id, versionId: entry.versionId }] });
  await c.send({ type: "context.revise", entryId: entry.id, expectedRevision: entry.revision, body: "support v2", sourceRefs: [] });
  const author = await c.start(), version = await c.submit("遵守用户决定的新方案", {}, author); await c.finish(author);
  assert.equal(c.read().artifactVersions[0].stale, false);
  const reviewer = await c.start(version.receipt.entityId);
  const result = await c.review(version.receipt.entityId, reviewer, { sourceRefs: [{ kind: "artifact", artifactVersionId: version.receipt.entityId }] });
  assert.equal(result.receipt.status, "accepted", result.receipt.reason); assert.equal(c.read().reviews[0].stale, false);
});

test("goal completion retains intermediate task reviews without pretending they are deliveries", async t => {
  const c = await setup(t);
  await c.send({ type: "task.assign", taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, ownerId: c.members[1].id, reviewerId: c.members[2].id });
  const intermediate = await c.submit("中间研究"), reviewer = await c.start(intermediate.receipt.entityId);
  await c.review(intermediate.receipt.entityId, reviewer); await c.finish(reviewer);
  await c.service.completeTask(c.roomId, { taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, evidence: [{ kind: "artifact", id: intermediate.receipt.entityId }] });
  const task = await c.send({ type: "task.propose", title: "最终汇总", ownerId: c.members[0].id, dependsOn: [c.taskId], criteria: ["完成报告"] });
  const final = await c.submit("最终报告", { taskId: task.receipt.entityId });
  await c.send({ type: "task.accept", taskId: task.receipt.entityId, expectedRevision: c.read().tasks[1].revision, evidence: [{ kind: "artifact", id: final.receipt.entityId }] });
  assert.equal((await c.accept(final.receipt.entityId)).receipt.status, "accepted");
  const done = await c.send({ type: "goal.propose_completion", deliveryVersionIds: [final.receipt.entityId] });
  assert.equal(done.receipt.status, "accepted", done.receipt.reason);
  assert.deepEqual(c.read().goals[0].completion!.deliveryVersionIds, [final.receipt.entityId]);
  assert.deepEqual(c.read().goals[0].completion!.reviewIds, [c.read().reviews[0].id]);
});

test("changing acceptance criteria invalidates a previously declared coordination condition", async t => {
  const c = await setup(t);
  const request = await c.send({ type: "decision.request", question: "只需确认格式", options: ["md"], blockedTaskIds: [c.taskId] });
  await c.send({ type: "task.completion.set", taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, condition: { kind: "decision", decisionId: request.receipt.entityId } });
  await c.send({ type: "task.edit", taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, title: "新增风险分析", priority: 0, criteria: ["完成新的风险分析"] });
  await c.send({ type: "decision.respond", decisionId: request.receipt.entityId, expectedRevision: 0, resolution: "md" });
  await assert.rejects(c.service.completeTask(c.roomId, { taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, evidence: [{ kind: "decision", id: request.receipt.entityId }] }));
  assert.equal(c.read().tasks[0].completionCondition, null);
});

test("artifact and review submission preserve pending user decisions and interrupted work", async t => {
  const c = await setup(t, true), version = await c.submit("draft"), reviewer = await c.start(version.receipt.entityId);
  await c.send({ type: "decision.request", question: "需要补充范围", options: ["补充"], blockedTaskIds: [c.taskId] });
  assert.equal(c.read().tasks[0].state, "waiting_user");
  assert.equal((await c.review(version.receipt.entityId, reviewer)).receipt.status, "accepted");
  assert.equal(c.read().tasks[0].state, "waiting_user");
  await c.finish(reviewer); await c.submit("another draft"); assert.equal(c.read().tasks[0].state, "waiting_user");
  await c.mutate(s => { s.turns[0].state = "interrupted"; s.tasks[0].state = "interrupted"; });
  assert.equal((await c.submit("unreconciled draft")).receipt.status, "rejected"); assert.equal(c.read().tasks[0].state, "interrupted");
});

test("review citations cannot impersonate reading the author's private source body", async t => {
  const c = await setup(t, true), bodyRef = c.store.putBlob(c.roomId, "only author can read this");
  await c.mutate(s => {
    s.materialRequests.push({ id: "private", goalId: s.room.currentGoalId, goalGeneration: 1, memberId: c.members[1].id, taskId: c.taskId, revision: 1, shareWithGoal: false, locator: "private.txt", purpose: "private", grantId: null, state: "completed", resultVersionId: "private-v1", error: null });
    s.materialVersions.push({ id: "private-v1", requestId: "private", goalId: s.room.currentGoalId, locator: "private.txt", readAt: new Date().toISOString(), contentHash: bodyRef, bodyRef, bytes: 25 });
  });
  const author = await c.start(), version = await c.submit("public conclusion", {}, author); await c.finish(author);
  const reviewer = await c.start(version.receipt.entityId);
  const view = c.context.readTurnContext(c.roomId, reviewer.turnId); assert.ok(!view.body.includes("only author can read this"));
  const claimedRead = await c.review(version.receipt.entityId, reviewer, { sourceRefs: [{ kind: "material", materialId: "private", versionId: "private-v1", contentHash: bodyRef }] });
  assert.equal(claimedRead.receipt.status, "rejected");
  assert.equal((await c.review(version.receipt.entityId, reviewer, { sourceRefs: [{ kind: "artifact", artifactVersionId: version.receipt.entityId }] })).receipt.status, "accepted");
});

test("stale head stays identifiable and code block detection cannot be explicitly suppressed", async t => {
  const c = await setup(t), v1 = await c.submit("old head"), old = c.read().artifactVersions[0];
  const source = await c.send({ type: "context.add", goalId: c.read().room.currentGoalId, kind: "fact", body: "old source", hardConstraint: false, sourceRefs: [] });
  const entry = c.read().contextEntries.find(e => e.versionId === source.receipt.entityId)!;
  const v2 = await c.submit("```js\nnewHead()\n```", { artifactId: old.artifactId, baseVersion: v1.receipt.entityId, containsExampleCode: false, sourceRefs: [{ kind: "context_entry", entryId: entry.id, versionId: entry.versionId }] });
  assert.equal(c.read().artifactVersions[1].containsExampleCode, true);
  await c.send({ type: "context.revise", entryId: entry.id, expectedRevision: 0, body: "new source", sourceRefs: [] });
  const view = c.context.preview(c.roomId, { memberId: c.members[1].id, goalId: c.read().room.currentGoalId, taskId: c.taskId, triggerMessageIds: [] });
  assert.ok(!view.snapshot.inputRefs.some((r: any) => r.ref === `artifact:${v1.receipt.entityId}`));
  const versionRef = view.snapshot.referenceEncoding?.entities.find((e: any) => e.kind === "artifact_version" && e.id === v2.receipt.entityId)?.ref;
  assert.ok(versionRef); assert.ok(view.body.includes(versionRef)); assert.ok(view.body.includes("当前成果依据已变化"));
});

test("user can expand context budget to review a large artifact without changing its version", async t => {
  const c = await setup(t, true), version = await c.submit("长".repeat(50_000));
  const input = { memberId: c.members[2].id, goalId: c.read().room.currentGoalId, taskId: c.taskId, triggerMessageIds: [], reviewTargetId: version.receipt.entityId };
  assert.throws(() => c.context.prepare(c.roomId, input), /必需上下文/);
  const goal = c.read().goals[0], budget = goal.budget;
  const expanded = await c.send({ type: "budget.update", goalId: goal.id, expectedRevision: goal.revision, maxCalls: budget.maxCalls, activeDurationMs: budget.activeDurationMs, maxConcurrency: budget.maxConcurrency, maxContextBytes: 256 * 1024 });
  assert.equal(expanded.receipt.status, "accepted", expanded.receipt.reason);
  const prepared = c.context.prepare(c.roomId, input); assert.ok(prepared.body.includes("长".repeat(100))); assert.equal(c.read().artifactVersions.length, 1);
  const reviewer = await c.start(version.receipt.entityId); assert.equal((await c.review(version.receipt.entityId, reviewer)).receipt.status, "accepted");
});

test("downstream context includes the exact adopted coordination answer", async t => {
  const c = await setup(t);
  const request = await c.send({ type: "decision.request", question: "具体采用哪个存储", options: ["ADOPTED_SQLITE_ONLY_73921", "files"], blockedTaskIds: [c.taskId] });
  await c.send({ type: "task.completion.set", taskId: c.taskId, expectedRevision: c.read().tasks[0].revision, condition: { kind: "decision", decisionId: request.receipt.entityId } });
  await c.send({ type: "decision.respond", decisionId: request.receipt.entityId, expectedRevision: 0, resolution: "ADOPTED_SQLITE_ONLY_73921" });
  assert.equal(c.read().tasks[0].state,"done");
  const downstream = await c.send({ type: "task.propose", title: "编写下游方案", ownerId: c.members[0].id, dependsOn: [c.taskId], criteria: ["依据用户选择"] });
  const view = c.context.preview(c.roomId, { memberId: c.members[0].id, goalId: c.read().room.currentGoalId, taskId: downstream.receipt.entityId, triggerMessageIds: [] });
  assert.ok(view.body.includes("具体采用哪个存储")); assert.ok(view.body.includes("ADOPTED_SQLITE_ONLY_73921"));
  assert.ok(!view.snapshot.sourceRefs.some((r: any) => r.kind === "decision" && r.decisionId === request.receipt.entityId));
});
