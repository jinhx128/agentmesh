import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createStudioServer } from "../packages/app-server/src/server.js";
import { prepareRegisteredRoomInvocation } from "../packages/runtime/src/adapters.js";
import { RoomStore } from "../packages/runtime/src/rooms/store.js";

async function fixture(t: any) {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "room-general-"))), configPath = path.join(workspace, "config.toml");
  t.mock.method(os,"homedir",()=>workspace);
  const script = path.join(workspace, "provider.cjs");
  writeFileSync(script, `#!${process.execPath}\n` + readFileSync("tests-node/fixtures/rooms/research-provider.cjs", "utf8"), { mode: 0o700 });
  writeFileSync(configPath, `schema_version = 1\n[agents.fixture]\nadapter = "claude-code-cli"\ncommand = ${JSON.stringify(script)}\nargs = ["-p"]\nmodel = "fixture-model"\n`);
  const prepared = await prepareRegisteredRoomInvocation({ workspace, executionCwd: workspace, agentId: "fixture", prompt: "fixture identity", configPath, persistentMemberSession: true });
  const probeDir = path.join(workspace, ".agentmesh/room-capability-probes/probe-fixture"); mkdirSync(probeDir, { recursive: true });
  // Synthetic capability evidence is ONLY for this deterministic subprocess double.
  writeFileSync(path.join(probeDir, "capability.json"), JSON.stringify({ identity: prepared.identity, probeId: "probe-fixture", probedAt: new Date().toISOString(), observations: { sessionContinuity:true,sessionIsolation:true,explicitSessionIdentity:true,resumeCancellation:true, independentMembers: 3, toolsEmpty: true, mcpEmpty: true, canaryUnchanged: true, toolEvents: 0, strictEnvelope: true, cwdMatched: true, exitCode: 0, cancelExitConfirmed: true, cancelPhase: "request_active", cancelTrigger: "assistant", cancelFinalObserved: false, cancelSignal: "SIGTERM", cancelEscalated: false, processGroupGone: true, finalChannel: "claude-result", textStreaming: false, models: ["fixture-model"], plugins: [], pluginsConsistent: true, hookEvents: 0 } }));
  let server: ReturnType<typeof createStudioServer>, url = "";
  const start = async (autoStart = true) => {
    server = createStudioServer({ cwd: workspace, configPath, authToken: "fixture-auth", rooms: { autoStart, registryPath: path.join(workspace, "registry.json"), managedRoot: path.join(workspace, "managed"), supervisor: { pollIntervalMs: 20, turnTimeoutMs: 15000 } } });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const close = async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); };
  await start(); t.after(async () => { await close(); rmSync(workspace, { recursive: true, force: true }); });
  const request = async (route: string, body?: unknown) => {
    const response = await fetch(url + route, { method: body === undefined ? "GET" : "POST", headers: { Authorization: "Bearer fixture-auth", "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  const listing = await request("/api/rooms?scope=current");
  const created = await request("/api/rooms", { idempotencyKey: randomUUID(), title: "无 Git 研究团队", workspaceId: listing.body.workspaces[0].id, members: [
    { agentId: "fixture", name: "主持", role: "coordinator", responsibility: "组织分工和汇总" },
    { agentId: "fixture", name: "研究员", role: "specialist", responsibility: "比较资料并撰写" },
    { agentId: "fixture", name: "复核员", role: "specialist", responsibility: "独立检查来源与结论" },
  ] }); assert.equal(created.status, 201);
  const roomId = created.body.roomId, root = `/api/rooms/${roomId}`, store = new RoomStore(workspace), read = () => store.read(roomId);
  const command = async (command: unknown, idempotencyKey = randomUUID(), goalId: string | null = read().room.currentGoalId) => {
    const goal = read().goals.find(g => g.id === goalId);
    const result = await request(root + "/commands", { idempotencyKey, goalId: goal?.id ?? null, goalGeneration: goal?.generation ?? null, command });
    assert.equal(result.status, 200, JSON.stringify(result.body)); assert.equal(result.body.receipt.status, "accepted", result.body.receipt.reason); return result;
  };
  for (const name of ["cloud", "local"]) await command({ type: "context.add", goalId: null, kind: "material", body: readFileSync(`tests-node/fixtures/rooms/research-docs/${name}.md`, "utf8"), hardConstraint: false, sourceRefs: [] });
  const eventually = async (check: () => boolean, description: string) => {
    // Multiple test workers share durable permit transactions. Allow the full
    // multi-turn handoff to finish under contention; individual calls still
    // retain the supervisor's 15-second timeout.
    const deadline = Date.now() + 40000;
    while (!check() && Date.now() < deadline) await delay(25);
    assert.ok(check(), description + JSON.stringify({ tasks: read().tasks, turns: read().turns.map(t => ({ state: t.state, purpose: t.purpose })), messages: read().messages.map(m => m.body) }));
  };
  const goal = () => command({ type: "goal.create", title: "比较知识库方案", request: "5人，月预算150元、维护2小时、2天上线。只给一次目标，自主分工、互问、复核修订，交付Markdown。", criteria: ["有依据的比较与建议", "独立复核"], deliveries: [{ id: "proposal", kind: "document", title: "选型方案", required: true, reviewRequired: true, state: "draft", acceptedVersionId: null }] });
  return { workspace, root, roomId, store, read, request, command, eventually, goal, start, close };
}

test("one Studio goal drives three isolated members through question, revision, review and delivery without Git", { timeout: 90000 }, async t => {
  const c = await fixture(t); assert.equal(existsSync(path.join(c.workspace, ".git")), false);
  await c.goal();
  await c.eventually(() => c.read().goals[0].state === "ready_for_user", "autonomous handoff did not complete: ");
  const s = c.read(), versions = s.artifactVersions;
  assert.equal(s.tasks.length, 1); assert.equal(s.tasks[0].state, "done");
  assert.equal(new Set(s.turns.map(t => t.memberId)).size, 3);
  assert.ok(s.turns.every(t => t.state === "succeeded"));
  assert.equal(versions.length, 2); assert.equal(versions[1].baseVersion, versions[0].id);
  assert.deepEqual(s.reviews.map(r => r.verdict), ["revise", "pass"]);
  const question = s.messages.find(m => m.body === "请先指出两方案的风险遗漏。")!;
  assert.equal(question.taskId, s.tasks[0].id); assert.equal(question.deliveryState, "responded");
  assert.equal(s.messages.filter(m => m.inReplyTo === question.id).length, 1);
  const intents = s.turns.map(turn => JSON.parse(c.store.readBlob(c.roomId, turn.invocationRef!).toString()));
  assert.equal(new Set(intents.map(i => i.executionCwd)).size, 3);
  assert.ok(intents.every(i => i.identity.profileVersion === 3 && i.memberSession));
  for (const member of s.members) {
    const own = intents.filter(i => i.memberId === member.id);
    assert.equal(new Set(own.map(i => i.memberSession.bindingRef)).size,1);
    assert.equal(own[0].memberSession.mode,'fresh');
    assert.ok(own.slice(1).every(i=>i.memberSession.mode==='resume'));
  }
  const calls=readFileSync(path.join(c.workspace,'provider-calls.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(new Set(calls.map(call=>call.session)).size,3);
  assert.equal(calls.filter(call=>!call.resume).length,3);
  assert.ok(calls.some(call=>call.resume));
  assert.ok(intents.every(i => i.model === "fixture-model"));
  const overview = await c.request(c.root + "/overview");
  assert.equal(overview.body.overview.members.length, 3); assert.equal(overview.body.reviews.length, 2);
  const turn = s.turns.find(turn => turn.purpose === "review")!;
  const context = await c.request(c.root + `/turns/${turn.id}/context`);
  assert.equal(context.status, 200); assert.ok(JSON.stringify(context.body).includes("context_entry"));
  const detail = await c.request(c.root + `/artifacts/${versions[1].artifactId}/versions/${versions[1].id}`);
  assert.equal(detail.status, 200); assert.ok(JSON.stringify(detail.body).includes("备份责任"));
  await c.command({ type: "artifact.accept", goalId: s.goals[0].id, deliveryId: "proposal", versionId: versions[1].id, expectedRevision: s.goals[0].revision });
  assert.equal(c.read().goals[0].state, "completed");
  const before = c.read().turns.length; await c.close(); await c.start();
  const restored = await c.request(c.root + "/overview"); assert.equal(restored.body.goals[0].state, "completed");
  await delay(100); assert.equal(c.read().turns.length, before, "restart must not repeat a completed goal");
});

test("Studio pause stops a persistent provider and restart never silently replaces its uncertain session", { timeout: 90000 }, async t => {
  const c = await fixture(t), hold = path.join(c.workspace, "hold-provider"); writeFileSync(hold, "test-controlled hold");
  await c.goal(); await c.eventually(() => c.read().turns.some(t => t.state === "running"), "provider never started: ");
  await c.command({ type: "goal.pause", goalId: c.read().goals[0].id });
  await c.eventually(() => c.read().goals[0].state === "paused", "pause did not settle: ");
  assert.ok(!c.read().turns.some(t => ["starting", "running", "stopping"].includes(t.state)));
  const before = c.read().turns.length; await c.close(); rmSync(hold); await c.start();
  await delay(150); assert.equal(c.read().goals[0].state, "paused"); assert.equal(c.read().turns.length, before);
  await c.command({ type: "goal.resume", goalId: c.read().goals[0].id });
  await delay(300);
  assert.equal(c.read().turns.length,before,"goal resume must not silently reset cancelled native session");
  assert.equal(readFileSync(path.join(c.workspace,'provider-calls.jsonl'),'utf8').trim().split('\n').length,1);
  const overview=await c.request(c.root+'/overview');
  assert.match(JSON.stringify(overview.body.runtime),/会话|阻塞|不能自动继续/);
});

test("Studio interruptions retain queued mentions, conflicting sources, revisions and exact material reads", { timeout: 90000 }, async t => {
  const c = await fixture(t);
  await c.command({type:'message.send',to:c.read().members[0].id,body:'先确认研究准备。'},randomUUID(),null);
  await c.eventually(()=>c.read().turns[0]?.state==='succeeded','warm-up chat did not finish: ');
  const originalTurn = c.read().turns[0], frozen = await c.request(c.root + `/turns/${originalTurn.id}/context`);
  // Pause before goal admission; cancelling an already spawned persistent call
  // deliberately blocks that member and is covered by the preceding test.
  await c.close(); await c.start(false); await c.goal();
  await c.command({ type: "goal.pause", goalId: c.read().goals[0].id });
  await c.eventually(() => c.read().goals[0].state === "paused", "pause did not settle: ");
  const s = c.read(), goal = s.goals[0], reviewer = s.members.find(m => m.name === "复核员")!;
  const mention = await c.command({ type: "message.send", to: reviewer.id, body: "补充：请确认未知项不会被写成保证。" });
  const source = s.contextEntries[0];
  await c.command({ type: "context.revise", entryId: source.id, expectedRevision: source.revision, body: source.body + "\n修订说明：未知工时必须保留为未知。", sourceRefs: [] }, randomUUID(), null);
  await c.command({ type: "context.add", goalId: goal.id, kind: "fact", body: "维护工时最多2小时", hardConstraint: true, sourceRefs: [] });
  const hard = c.read().contextEntries.at(-1)!;
  await c.command({ type: "context.add", goalId: goal.id, kind: "recommendation", body: "另一意见愿意承担4小时，但未经用户采纳", hardConstraint: false, sourceRefs: [], conflictsWith: [{ kind: "context_entry", entryId: hard.id, versionId: hard.versionId }] });
  const preview = await c.request(c.root + "/context-preview", { memberId: s.members[0].id, goalId: goal.id, taskId: null, triggerMessageIds: [] });
  assert.equal(preview.status, 200); assert.ok(JSON.stringify(preview.body).includes("未解决冲突"));
  assert.ok(JSON.stringify(preview.body).includes("修订说明"));
  const actual = (await c.request(c.root + `/turns/${originalTurn.id}/context`)).body;
  assert.equal(actual.body, frozen.body.body, "old actual input is immutable");
  assert.deepEqual(actual.snapshot, frozen.body.snapshot);
  const materialPath = path.join(c.workspace, "provided.md"); writeFileSync(materialPath, "# 追加资料\n记录日期2026-11-02。所有未知能力继续标记未知。\n");
  const provision = await c.request(c.root + "/materials/provide", { idempotencyKey: randomUUID(), goalId: goal.id, goalGeneration: goal.generation, memberId: reviewer.id, locators: [materialPath], maxUses: 1 });
  assert.equal(provision.status, 200, JSON.stringify(provision.body));
  await delay(100); assert.equal(c.read().materialVersions.length, 0, "pause defers exact-source IO");
  await c.close(); await c.start(); await c.command({ type: "goal.resume", goalId: goal.id });
  await c.eventually(() => c.read().materialVersions.length === 1 && c.read().messages.some(m => m.inReplyTo === mention.body.receipt.entityId), "queued input or material did not resume: ");
  const material = c.read().materialVersions[0];
  assert.ok(Date.parse(material.readAt)); assert.match(material.contentHash, /^[a-f0-9]{64}$/);
  assert.ok(c.store.readBlob(c.roomId, material.bodyRef).toString().includes("追加资料"));
  await c.eventually(() => c.read().goals[0].state === "ready_for_user", "work after revision did not finish: ");
  const final = c.read(), version = final.artifactVersions.at(-1)!;
  assert.ok(!final.reviews.at(-1)!.stale);
  await c.command({ type: "context.revise", entryId: hard.id, expectedRevision: hard.revision, body: "维护工时最多1小时", sourceRefs: [] });
  assert.equal(c.read().artifactVersions.find(v => v.id === version.id)!.stale, true);
  assert.equal(c.read().reviews.at(-1)!.stale, true);
  const reject = await c.request(c.root + "/commands", { idempotencyKey: randomUUID(), goalId: goal.id, goalGeneration: goal.generation, command: { type: "artifact.accept", goalId: goal.id, deliveryId: "proposal", versionId: version.id, expectedRevision: c.read().goals[0].revision } });
  assert.equal(reject.status, 422); assert.equal(reject.body.receipt.status, "rejected");
});
