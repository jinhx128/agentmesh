import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createStudioServer } from "../packages/app-server/src/server.js";
import { loadConfig, parseAgentmeshToml } from "../packages/runtime/src/config.js";
import type { StudioRoomOptions } from "../packages/app-server/src/rooms.js";
import { RoomService } from "../packages/runtime/src/rooms/service.js";
import { RoomStore } from "../packages/runtime/src/rooms/store.js";
import { RoomScheduler } from "../packages/runtime/src/rooms/scheduler.js";
import { RoomMaterialService } from "../packages/runtime/src/rooms/materials.js";
import { RoomClient } from "../packages/sdk/src/rooms.js";

async function setup(t: any, options: { rooms?: StudioRoomOptions; config?: string } = {}) {
  const workspace = mkdtempSync(path.join(tmpdir(), "room-api-"));
  const output = path.join(workspace, "output"); mkdirSync(output);
  const store = new RoomStore(workspace), service = new RoomService(store);
  const state = await service.createRoom({ title: "研究团队", outputPath: output, members: [
    { agentId: "test", name: "主持", role: "coordinator", responsibility: "汇总" },
    { agentId: "test", name: "专员", role: "specialist", responsibility: "研究" },
  ] });
  const configPath = path.join(workspace, "config.toml");
  writeFileSync(configPath, options.config ?? "schema_version = 1\n");
  const server = createStudioServer({ cwd: workspace, configPath, authToken: "secret", rooms: { autoStart: false, registryPath: path.join(workspace, "registry.json"), managedRoot: path.join(workspace, "managed"), ...options.rooms } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(workspace, { recursive: true, force: true }); });
  const request = async (route: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(url + route, { method, headers: { Authorization: "Bearer secret", "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  const root = `/api/rooms/${state.room.id}`;
  const command = (command: any, idempotencyKey = randomUUID(), extra = {}) => request(root + "/commands", { idempotencyKey, goalId: null, goalGeneration: null, command, ...extra });
  return { workspace, output, service, store, state, url, root, request, command, configPath, server };
}

test("room HTTP routes require existing auth and expose one-revision overview with offline status", async t => {
  const c = await setup(t);
  assert.equal((await fetch(c.url + c.root + "/overview")).status, 401);
  assert.equal((await fetch(c.url + c.root + "/events?auth_token=secret")).status, 401);
  const result = await c.request(c.root + "/overview");
  assert.equal(result.status, 200);
  assert.equal(result.body.overview.revision, result.body.revision);
  assert.equal(result.body.overview.cursor, result.body.cursor);
  assert.equal(result.body.overview.members.length, 2);
  assert.deepEqual(result.body.members, c.state.members);
  assert.deepEqual(result.body.activity, []);
  assert.equal(result.body.runtime.status, "offline");
  const list = await c.request("/api/rooms?scope=current");
  assert.equal(list.status, 200); assert.equal(list.body.rooms[0].roomId, c.state.room.id);
});

test("public room creation requires two enabled members and replays successful legacy creation", async t => {
  const c = await setup(t), members = [{ agentId: "test", name: "主持", role: "coordinator", responsibility: "汇总" }];
  const single = await c.request("/api/rooms", { title: "单人成员", members, idempotencyKey: randomUUID() });
  assert.equal(single.status, 422); assert.match(single.body.error, /团队至少需要2名启用成员/);
  const pair = await c.request("/api/rooms", { title: "双人成员", members: [...members, { ...members[0], name: "专员", role: "specialist" }], idempotencyKey: randomUUID() });
  assert.equal(pair.status, 201); assert.equal(pair.body.members.filter((member: any) => member.enabled).length, 2);
  const input = { title: "历史单人群", outputPath: c.output, members: [{ ...members[0], role: "coordinator" as const }], idempotencyKey: randomUUID() };
  const legacy = await c.service.createRoom(input);
  const overview = await c.request(c.root + "/overview");
  const replay = await c.request("/api/rooms", { ...input, workspaceId: overview.body.workspace.id });
  assert.equal(replay.status, 201); assert.equal(replay.body.roomId, legacy.room.id); assert.equal(replay.body.members.length, 1);
});

test("public member disable keeps two enabled members and serializes concurrent disables", async t => {
  const c = await setup(t), minimumError = /团队至少需要2名启用成员/;
  const denied = await c.command({ type: "member.disable", memberId: c.state.members[1].id });
  assert.equal(denied.status, 422); assert.match(denied.body.receipt.reason, minimumError);
  const sdk = new RoomClient({ url: c.url, token: "secret" });
  const sdkDenied = await sdk.command(c.state.room.id, { idempotencyKey: randomUUID(), goalId: null, goalGeneration: null, command: { type: "member.disable", memberId: c.state.members[1].id } });
  assert.equal(sdkDenied.receipt.status, "rejected"); assert.match(sdkDenied.receipt.reason, minimumError);
  const third = await c.command({ type: "member.add", agentId: "test", name: "第三成员", responsibility: "协作" });
  assert.equal(third.status, 200);
  const results = await Promise.all([c.command({ type: "member.disable", memberId: c.state.members[1].id }), c.command({ type: "member.disable", memberId: third.body.receipt.entityId })]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 422]);
  assert.match(results.find(result => result.status === 422)!.body.receipt.reason, minimumError);
  assert.equal(c.store.read(c.state.room.id).members.filter(member => member.enabled).length, 2);
});

test("pending public member disable reserves the minimum headcount before settling", async t => {
  const c = await setup(t), third = await c.command({ type: "member.add", agentId: "test", name: "第三成员", responsibility: "协作" });
  await c.command({ type: "goal.create", title: "保留任务", request: "研究", criteria: ["报告"], deliveries: [{ id: "report", kind: "document", title: "报告", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null }] });
  const goal = c.store.read(c.state.room.id).goals[0];
  const assigned = await c.command({ type: "task.propose", title: "待安置任务", ownerId: c.state.members[1].id, criteria: ["结果"], dependsOn: [] }, randomUUID(), { goalId: goal.id, goalGeneration: goal.generation });
  assert.equal(assigned.status, 200);
  const disableKey = randomUUID(), disableCommand = { type: "member.disable", memberId: c.state.members[1].id };
  const first = await c.command(disableCommand, disableKey);
  assert.equal(first.status, 200);
  assert.ok(c.store.read(c.state.room.id).controlRequests.some(request => request.state === "waiting_assignment" && request.operation.type === "member.disable"));
  const second = await c.command({ type: "member.disable", memberId: third.body.receipt.entityId });
  assert.equal(second.status, 422); assert.match(second.body.receipt.reason, /团队至少需要2名启用成员/);
  const replacement = await c.command({ type: "member.disable", memberId: c.state.members[1].id, reassignTo: third.body.receipt.entityId });
  assert.equal(replacement.status, 200);
  assert.equal(c.store.read(c.state.room.id).members.filter(member => member.enabled).length, 2);
  const replay = await c.command(disableCommand, disableKey);
  assert.equal(replay.status, 200); assert.equal(replay.body.replayed, true);
});

test("rooms configuration defaults on, preserves an explicit off value and rejects invalid values", async t => {
  const c = await setup(t, { config: "schema_version = 1\n[rooms]\nenabled = false\n" });
  assert.equal(loadConfig(c.configPath, c.workspace).rooms?.enabled, false);
  assert.equal(parseAgentmeshToml("schema_version = 1", "default").rooms?.enabled ?? true, true);
  assert.throws(() => parseAgentmeshToml('[rooms]\nenabled = "false"', "bad"), /enabled/);
});

test("two Studio instances share one supervisor and disabling rooms stops active work while keeping reads", async t => {
  const starts: string[] = [], stops: string[] = [];
  let c: Awaited<ReturnType<typeof setup>>;
  const supervisor = { pollIntervalMs: 20, runner: { startTurn: async (roomId: string, actor: any) => {
    starts.push(actor.turnId);
    let finish!: () => void;
    const result = new Promise<void>(resolve => { finish = resolve; });
    let stopped = false;
    return { result, stop: () => {
      if (stopped) return; stopped = true; stops.push(actor.turnId);
      void c.service.confirmTurnStopped(roomId, { turnId: actor.turnId, epoch: actor.epoch, outcome: "clean", evidence: "fake runner confirmed exited" }).then(finish, finish);
    } };
  } } };
  c = await setup(t, { rooms: { autoStart: true, supervisor } });
  const second = createStudioServer({ cwd: c.workspace, configPath: c.configPath, authToken: "secret", rooms: { registryPath: path.join(c.workspace, "registry.json"), supervisor } });
  await new Promise<void>(resolve => second.listen(0, "127.0.0.1", resolve));
  t.after(async () => { second.closeAllConnections(); await new Promise<void>(resolve => second.close(() => resolve())); });
  const eventually = async (check: () => boolean) => { const end = Date.now() + 5000; while (!check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20)); assert.ok(check()); };
  await c.command({ type: "goal.create", title: "研究", request: "开始", criteria: ["完成报告"], deliveries: [{ id: "report", kind: "document", title: "报告", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null }] });
  await eventually(() => starts.length > 0); assert.equal(starts.length, 1);
  writeFileSync(c.configPath, "schema_version = 1\n[rooms]\nenabled = false\n");
  await eventually(() => stops.length === 1);
  await eventually(() => c.store.read(c.state.room.id).goals[0].state === "paused");
  const result = await c.request(c.root + "/overview");
  assert.equal(result.status, 200); assert.equal(result.body.runtime.status, "disabled");
  assert.equal(starts.length, 1);
});

test("a configuration read failure stops active work and reports diagnostics without pretending disabled", async t => {
  const starts: string[] = [], stops: string[] = [];
  let c: Awaited<ReturnType<typeof setup>>;
  const supervisor = { pollIntervalMs: 20, runner: { startTurn: async (roomId: string, actor: any) => {
    starts.push(actor.turnId);
    let finish!: () => void;
    const result = new Promise<void>(resolve => { finish = resolve; });
    let stopped = false;
    return { result, stop: () => {
      if (stopped) return; stopped = true; stops.push(actor.turnId);
      void c.service.confirmTurnStopped(roomId, { turnId: actor.turnId, epoch: actor.epoch, outcome: "clean", evidence: "fake runner confirmed exited" }).then(finish, finish);
    } };
  } } };
  c = await setup(t, { rooms: { autoStart: true, supervisor } });
  const second = createStudioServer({ cwd: c.workspace, configPath: c.configPath, authToken: "secret", rooms: { registryPath: path.join(c.workspace, "registry.json"), supervisor } });
  await new Promise<void>(resolve => second.listen(0, "127.0.0.1", resolve));
  t.after(async () => { second.closeAllConnections(); await new Promise<void>(resolve => second.close(() => resolve())); });
  const eventually = async (check: () => boolean) => { const end = Date.now() + 5000; while (!check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20)); assert.ok(check()); };
  await c.command({ type: "goal.create", title: "研究", request: "开始", criteria: ["完成报告"], deliveries: [{ id: "report", kind: "document", title: "报告", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null }] });
  await eventually(() => starts.length > 0); assert.equal(starts.length, 1);
  writeFileSync(c.configPath, 'schema_version = 1\n[rooms]\nenabled = "invalid"\n');
  await eventually(() => stops.length === 1);
  await eventually(() => c.store.read(c.state.room.id).goals[0].state === "paused");
  const result = await c.request(c.root + "/overview");
  assert.equal(result.status, 200); assert.equal(result.body.runtime.status, "error"); assert.equal(result.body.runtime.code, "config_unavailable");
  const list = await c.request("/api/rooms?scope=current");
  assert.equal(list.status, 200); assert.equal(list.body.rooms.length, 1);
  assert.equal(list.body.rooms[0].runtime.code, "config_unavailable");
  assert.equal(starts.length, 1);
});

test("HTTP binds the user actor and replays a duplicate command without duplicate messages", async t => {
  const c = await setup(t), key = randomUUID(), message = { type: "message.send", to: c.state.members[0].id, body: "先讨论方案" };
  const first = await c.command(message, key), repeated = await c.command(message, key);
  assert.equal(first.status, 200); assert.equal(repeated.status, 200);
  assert.equal(repeated.body.replayed, true); assert.equal(repeated.body.receipt.id, first.body.receipt.id);
  assert.equal(c.store.read(c.state.room.id).messages.length, 1);
  const forged = await c.command(message, randomUUID(), { actor: { kind: "member", memberId: c.state.members[1].id } });
  assert.equal(forged.status, 400); assert.equal(c.store.read(c.state.room.id).messages.length, 1);
  assert.equal((await c.command({ ...message, body: "changed" }, key)).status, 409);
});

test("Studio detail and history redact credentials while keeping immutable source identities", async t => {
  const c = await setup(t), secret = "sk-abcdefghijklmnopqrstuvwxyz1234567890";
  const sent = await c.command({ type: "message.send", to: c.state.members[0].id, body: `公开内容 api_key=${secret}` });
  const id = sent.body.receipt.entityId;
  const message = await c.request(c.root + `/messages/${id}`);
  assert.equal(message.status, 200);
  assert.equal(message.body.message.id, id); assert.match(message.body.message.body, /公开内容/);
  assert.ok(!JSON.stringify(message.body).includes(secret));
  assert.equal((await c.request(c.root + "/messages/foreign")).status, 404);
  const history = await c.request(c.root + "/history");
  assert.ok(!JSON.stringify(history.body).includes(secret));
  await c.command({ type: "context.add", goalId: null, kind: "material", body: `资料 api_key=${secret}`, sourceRefs: [], hardConstraint: false });
  const context = await c.request(c.root + "/context");
  assert.ok(!JSON.stringify(context.body).includes(secret));
  assert.ok(c.store.read(c.state.room.id).contextEntries[0].body.includes(secret), "redacted views do not rewrite source history");
  await c.command({ type: "goal.create", title: "验收", request: "给出文档", criteria: ["有依据"], deliveries: [{ id: "doc", kind: "document", title: "文档", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null }] });
  const goal = c.store.read(c.state.room.id).goals[0], scope = { goalId: goal.id, goalGeneration: goal.generation };
  const task = await c.command({ type: "task.propose", title: "文档任务", ownerId: c.state.members[1].id, criteria: ["来源完整"], dependsOn: [] }, randomUUID(), scope);
  const submitted = await c.command({ type: "artifact.submit", taskId: task.body.receipt.entityId, title: "公开报告", format: "md", body: `# 结论\npassword=${secret}`, sourceRefs: [] }, randomUUID(), scope);
  assert.equal(submitted.status, 200);
  const v = c.store.read(c.state.room.id).artifactVersions[0];
  const artifact = await c.request(c.root + `/artifacts/${v.artifactId}/versions/${v.id}`);
  assert.equal(artifact.status, 200); assert.ok(!JSON.stringify(artifact.body).includes(secret));
  assert.equal(artifact.body.version.contentHash, v.contentHash);
  const overview = await c.request(c.root + "/overview");
  assert.ok(overview.body.completionIssues[goal.id].includes("delivery doc is not accepted"));
});

test("redacted decision options are selected by stable index and replay without resending secrets", async t => {
  const c = await setup(t), secret = "sk-abcdefghijklmnopqrstuvwxyz1234567890";
  await c.command({ type: "goal.create", title: "决策", request: "选择方案", criteria: ["决定"], deliveries: [{ id: "doc", kind: "document", title: "文档", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null }] });
  const goal = c.store.read(c.state.room.id).goals[0], scope = { goalId: goal.id, goalGeneration: goal.generation };
  const decision = await c.command({ type: "decision.request", question: "凭证处理", options: [`移除 api_key=${secret}`, "保留离线"], blockedTaskIds: [] }, randomUUID(), scope);
  const overview = await c.request(c.root + "/overview"); assert.ok(!JSON.stringify(overview.body).includes(secret));
  const input = { ...scope, idempotencyKey: randomUUID(), command: { type: "decision.choose", decisionId: decision.body.receipt.entityId, expectedRevision: 0, optionIndex: 0 } };
  const result = await c.request(c.root + "/commands", input);
  assert.equal(result.status, 200); assert.equal((await c.request(c.root + "/commands", input)).body.replayed, true);
  assert.equal(c.store.read(c.state.room.id).decisions[0].resolution, `移除 api_key=${secret}`);
  assert.ok(!JSON.stringify(result.body).includes(secret));
  assert.equal((await c.request(c.root + "/commands", { ...input, idempotencyKey: randomUUID(), command: { ...input.command, optionIndex: 2 } })).status, 422);
});

test("Studio approvals resolve the stored exact grant object and source-preserving edits keep source identity", async t => {
  const c = await setup(t), secret = "sk-abcdefghijklmnopqrstuvwxyz1234567890";
  await c.command({ type: "goal.create", title: "范围", request: "复核", criteria: ["依据"], deliveries: [{ id: "doc", kind: "document", title: "文档", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null }] });
  const goal = c.store.read(c.state.room.id).goals[0], scope = { goalId: goal.id, goalGeneration: goal.generation }, object = `task-${secret}`;
  await c.store.transact(c.state.room.id, { idempotencyKey: randomUUID(), commandHash: "a".repeat(64) }, state => {
    state.actionRequests.push({ id: "request", revision: 0, goalId: goal.id, goalGeneration: goal.generation, requesterId: c.state.members[1].id, taskId: null, capability: "task.manage", object, actionRef: "change", reason: "范围测试", state: "pending", grantId: null, resolvedBy: null, resolution: null });
    return { events: [], receipt: { status: "accepted", entityId: null, entityRevision: null, reason: "fixture" } };
  });
  const request = { ...scope, idempotencyKey: randomUUID(), command: { type: "grant.approve", requestId: "request", maxUses: 2 } };
  assert.equal((await c.request(c.root + "/commands", request)).status, 200);
  assert.equal((await c.request(c.root + "/commands", request)).body.replayed, true);
  const grant = c.store.read(c.state.room.id).grants[0]; assert.equal(grant.object, object); assert.equal(grant.memberId, c.state.members[1].id);
  const sourceRefs = [{ kind: "self_reported", locator: `source access_token=${secret}`, reportedBy: "user" }];
  await c.command({ type: "context.add", goalId: goal.id, kind: "fact", body: "原文", hardConstraint: false, sourceRefs }, randomUUID(), scope);
  const entry = c.store.read(c.state.room.id).contextEntries[0];
  const revise = { ...scope, idempotencyKey: randomUUID(), command: { type: "context.revise_saved_sources", entryId: entry.id, expectedRevision: entry.revision, body: "新版" } };
  assert.equal((await c.request(c.root + "/commands", revise)).status, 200);
  assert.equal((await c.request(c.root + "/commands", revise)).body.replayed, true);
  assert.deepEqual(c.store.read(c.state.room.id).contextEntries.at(-1)!.sourceRefs, sourceRefs);
});

test("failed material requests can be retried by identity after display redaction and replay after their revision changes", async t => {
  const c = await setup(t), locator = "sk-abcdefghijklmnopqrstuvwxyz1234567890.txt";
  await c.command({ type: "goal.create", title: "补料", request: "读取", criteria: ["依据"], deliveries: [{ id: "doc", kind: "document", title: "文档", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null }] });
  const goal = c.store.read(c.state.room.id).goals[0];
  await c.request(c.root + "/materials/provide", { idempotencyKey: randomUUID(), goalId: goal.id, goalGeneration: goal.generation, locators: [locator], memberId: c.state.members[0].id, maxUses: 1 });
  const id = c.store.read(c.state.room.id).materialRequests[0].id;
  await new RoomMaterialService(c.store).process(c.state.room.id, id);
  const failed = c.store.read(c.state.room.id).materialRequests[0]; assert.equal(failed.state, "failed");
  writeFileSync(path.join(c.workspace, locator), "可读内容");
  const retry = { idempotencyKey: randomUUID(), goalId: goal.id, goalGeneration: goal.generation, retryRequestId: id, expectedRevision: failed.revision, memberId: failed.memberId, maxUses: 1 };
  assert.equal((await c.request(c.root + "/materials/provide", retry)).status, 200);
  await new RoomMaterialService(c.store).process(c.state.room.id, id);
  assert.equal(c.store.read(c.state.room.id).materialRequests[0].state, "completed");
  assert.equal((await c.request(c.root + "/materials/provide", retry)).body.replayed, true);
});

test("unrelated member edits and chat do not conflict; the same stale member returns its current revision", async t => {
  const c = await setup(t), [host, worker] = c.state.members;
  const edit = (memberId: string, expectedRevision: number) => ({ type: "member.edit", memberId, expectedRevision, name: "新昵称", responsibility: "新职责" });
  assert.equal((await c.command(edit(host.id, 0))).status, 200);
  assert.equal((await c.command({ type: "message.send", to: host.id, body: "插话" })).status, 200);
  assert.equal((await c.command(edit(worker.id, 0))).status, 200);
  const stale = await c.command(edit(host.id, 0));
  assert.equal(stale.status, 409); assert.equal(stale.body.receipt.entityRevision, 1);
  assert.equal(stale.body.revision, c.store.readIndex(c.state.room.id).room.revision);
});

test("foreign room references are rejected and view cursors advance monotonically without waking members", async t => {
  const c = await setup(t);
  const other = await c.service.createRoom({ title: "另一群", outputPath: c.output, members: [{ agentId: "test", name: "主持", responsibility: "汇总", role: "coordinator" }] });
  assert.equal((await c.request(c.root + `/members/${other.members[0].id}`)).status, 404);
  const before = c.store.read(c.state.room.id);
  const invalid = await c.command({ type: "member.edit", memberId: other.members[0].id, expectedRevision: 0, name: "冒充", responsibility: "错误" });
  assert.equal(invalid.status, 422);
  assert.deepEqual(c.store.read(c.state.room.id).members, before.members);
  const sequence = c.store.readIndex(c.state.room.id).room.sequence;
  const advance = await c.request(c.root + "/view-cursor", { sequence: sequence + 100, idempotencyKey: randomUUID() }, "PUT");
  assert.equal(advance.status, 200);
  await c.request(c.root + "/view-cursor", { sequence: 0, idempotencyKey: randomUUID() }, "PUT");
  const cursor = await c.request(c.root + "/view-cursor");
  assert.equal(cursor.body.sequence, sequence);
  assert.equal(c.store.read(c.state.room.id).outbox.length, 0);
});

test("history is paged, includes linked message bodies, and future cursors require a new snapshot", async t => {
  const c = await setup(t);
  for (const body of ["一", "二", "三"]) await c.command({ type: "message.send", to: c.state.members[0].id, body });
  const first = await c.request(c.root + "/history?after=0&limit=2");
  assert.equal(first.status, 200); assert.equal(first.body.events.length, 2); assert.equal(first.body.hasMore, true);
  const next = await c.request(c.root + `/history?after=${first.body.cursor}&limit=100`);
  assert.ok(next.body.events.every((e: any) => e.sequence > first.body.cursor));
  assert.ok([...first.body.messages, ...next.body.messages].some((m: any) => m.body === "三"));
  assert.equal((await c.request(c.root + "/history?after=1junk")).status, 400);
  const expired = await c.request(c.root + "/history?after=99999");
  assert.equal(expired.status, 409); assert.equal(expired.body.code, "cursor_reset_required");
});

test("HTTP creates a persistent room without Git and context preview does not create a turn", async t => {
  const c = await setup(t);
  const list = await c.request("/api/rooms?scope=current"); assert.equal(list.status, 200);
  const result = await c.request("/api/rooms", { title: "文档群", outputPath: c.output, members: [{ agentId: "test", name: "主持", role: "coordinator", responsibility: "写文档" }, { agentId: "test", name: "专员", role: "specialist", responsibility: "复核" }], workspaceId: list.body.workspaces[0].id });
  assert.equal(result.status, 201);
  const message = await c.command({ type: "message.send", to: c.state.members[0].id, body: "准备下次答复" });
  const preview = await c.request(c.root + "/context-preview", { memberId: c.state.members[0].id, goalId: null, taskId: null, triggerMessageIds: [message.body.receipt.entityId] });
  assert.equal(preview.status, 200); assert.equal(preview.body.kind, "preview");
  assert.equal(c.store.read(c.state.room.id).turns.length, 0);
  assert.equal((await c.request(c.root + "/context")).status, 200);
  assert.equal((await c.request(c.root + "/turns/missing/context")).status, 404);
});

test("oversized HTTP JSON gets a bounded 413 response and malformed JSON gets 400", async t => {
  const c = await setup(t);
  const result = await c.command({ type: "message.send", to: c.state.members[0].id, body: "x".repeat(2 * 1024 * 1024) });
  assert.equal(result.status, 413);
  const invalid = await fetch(c.url + c.root + "/commands", { method: "POST", headers: { Authorization: "Bearer secret", "Content-Type": "application/json" }, body: "{" });
  assert.equal(invalid.status, 400);
});

test("managed creation is retry-safe and output directory repair is an explicit user command", async t => {
  const c = await setup(t), key = randomUUID();
  const input = { idempotencyKey: key, title: "持久文档组", members: [{ agentId: "test", name: "主持", role: "coordinator", responsibility: "撰写" }, { agentId: "test", name: "专员", role: "specialist", responsibility: "复核" }] };
  const [first, repeated] = await Promise.all([c.request("/api/rooms", input), c.request("/api/rooms", input)]);
  assert.equal(first.status, 201); assert.equal(repeated.status, 201); assert.equal(first.body.roomId, repeated.body.roomId);
  assert.equal((await c.request("/api/rooms", { ...input, title: "不同请求" })).status, 409);
  const output = path.join(c.workspace, "new-output"); mkdirSync(output);
  const configured = await c.command({ type: "room.output.configure", expectedOutputPath: c.state.room.outputPath, outputPath: output });
  assert.equal(configured.status, 200); assert.equal(c.store.read(c.state.room.id).room.outputPath, realpathSync(output));
  assert.equal((await c.command({ type: "room.output.configure", expectedOutputPath: c.state.room.outputPath, outputPath: c.output })).status, 409);
});

test("context revision conflicts use the same explicit 409 contract as task and member edits", async t => {
  const c = await setup(t);
  const added = await c.command({ type: "context.add", goalId: null, kind: "fact", body: "原资料", hardConstraint: false, sourceRefs: [] });
  assert.equal(added.status, 200);
  const entry = c.store.read(c.state.room.id).contextEntries[0];
  const edit = { type: "context.revise", entryId: entry.id, expectedRevision: 0, body: "资料修订", sourceRefs: [] };
  assert.equal((await c.command(edit)).status, 200);
  const stale = await c.command(edit);
  assert.equal(stale.status, 409); assert.equal(stale.body.receipt.entityRevision, 1);
});

test("independent task edits retain object revisions across unrelated edits and chat", async t => {
  const c = await setup(t);
  await c.command({ type: "goal.create", title: "研究", request: "比较两个方案", criteria: ["清楚"], deliveries: [{ id: "report", kind: "document", title: "报告", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null }] });
  const goal = c.store.read(c.state.room.id).goals[0], scope = { goalId: goal.id, goalGeneration: goal.generation };
  for (const title of ["方案 A", "方案 B"]) assert.equal((await c.command({ type: "task.propose", title, criteria: ["有依据"], dependsOn: [] }, randomUUID(), scope)).status, 200);
  const [a, b] = c.store.read(c.state.room.id).tasks;
  const edit = (task: typeof a) => ({ type: "task.edit", taskId: task.id, expectedRevision: task.revision, title: task.title + " 修订", criteria: task.criteria, priority: 1 });
  assert.equal((await c.command(edit(a), randomUUID(), scope)).status, 200);
  assert.equal((await c.command({ type: "message.send", to: c.state.members[0].id, body: "增加对比" }, randomUUID(), scope)).status, 200);
  assert.equal((await c.command(edit(b), randomUUID(), scope)).status, 200);
  assert.equal((await c.command(edit(a), randomUUID(), scope)).status, 409);
});

test("HTTP overview replays P1 ownership and attention counts at one committed revision", async t => {
  const c = await setup(t), fixture = JSON.parse(readFileSync("tests-node/fixtures/rooms/general-team.json", "utf8"));
  for (const snapshot of fixture.state.contextSnapshots) snapshot.bodyRef = c.store.putBlob(c.state.room.id, "录制输入");
  for (const version of fixture.state.artifactVersions) version.bodyRef = version.contentHash = c.store.putBlob(c.state.room.id, "录制成果");
  await c.store.transact(c.state.room.id, { idempotencyKey: randomUUID(), commandHash: "f".repeat(64) }, state => {
    const room = { ...fixture.state.room, id: state.room.id, revision: state.room.revision, sequence: state.room.sequence, viewSequence: 0, workspacePath: state.room.workspacePath, outputPath: state.room.outputPath };
    Object.assign(state, fixture.state, { room });
    return { events: [{ id: randomUUID(), type: "goal.changed", actorId: "user", entityId: room.currentGoalId, goalId: room.currentGoalId, message: "录制场景回放" }], receipt: { status: "accepted", entityId: null, entityRevision: null, reason: "fixture" } };
  });
  const { body, status } = await c.request(c.root + "/overview");
  assert.equal(status, 200); assert.equal(body.overview.revision, body.revision);
  assert.deepEqual(body.overview.members.map((m: any) => [m.id, m.taskIds]), fixture.overview.members.map((m: any) => [m.id, m.taskIds]));
  assert.equal(body.overview.attention.decisions, fixture.overview.attention.decisions);
  assert.equal(body.overview.attention.blockedTasks, fixture.overview.attention.blockedTasks);
  assert.equal(body.overview.currentGoalId, fixture.overview.currentGoalId);
});

test("message status refresh and turn interruption remain scoped, revisioned and retry-safe over HTTP", async t => {
  const c = await setup(t), to = c.state.members[0].id;
  const sent = await c.command({ type: "message.send", to, body: "A" });
  const actor = await new RoomScheduler(c.service).claimNext(c.state.room.id); assert.ok(actor);
  const message = c.store.read(c.state.room.id).messages.find(m => m.id === sent.body.receipt.entityId)!;
  const status = await c.request(c.root + "/message-status", { sequences: [message.sequence] });
  assert.equal(status.status, 200); assert.equal(status.body.messages[0].deliveryState, "claimed");
  const interrupt = { type: "turn.interrupt", turnId: actor.turnId, expectedEpoch: actor.epoch, body: "调整" }, key = randomUUID();
  assert.equal((await c.command({ ...interrupt, expectedEpoch: actor.epoch + 1 })).status, 409);
  assert.equal((await c.command(interrupt, key)).status, 200); assert.equal((await c.command(interrupt, key)).body.replayed, true);
  const after = c.store.read(c.state.room.id);
  assert.equal(after.turns[0].state, "stopping"); assert.equal(after.messages.filter(m => m.body === "调整").length, 1);
  const evidence = await c.request(c.root + `/turns/${actor.turnId}/evidence`);
  assert.equal(evidence.status, 200); assert.equal(evidence.body.startedAt, null); assert.equal(evidence.body.actualModel, null);
  await c.store.transact(c.state.room.id, { idempotencyKey: "action.partial", attemptId: actor.attemptId, commandHash: "e".repeat(64) }, () => ({ events: [], receipt: { status: "accepted", entityId: message.id, entityRevision: null, reason: "已提交但协议归档尚未保存" } }));
  const partial = await c.request(c.root + `/turns/${actor.turnId}/evidence`);
  assert.equal(partial.body.protocolComplete, false); assert.equal(partial.body.actions.length, 1); assert.equal(partial.body.actions[0].receipt.actionId, "action.partial");
  assert.equal((await c.request(c.root + "/message-status", { sequences: Array.from({ length: 501 }, (_, i) => i) })).status, 400);
});

test("Studio material provision is goal-bound, retry-safe and returns a redacted captured source", async t => {
  const c = await setup(t);
  await c.command({ type: "goal.create", title: "资料分析", request: "读取给定资料", criteria: ["依据可追溯"], deliveries: [{ id: "report", kind: "document", title: "报告", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null }] });
  const goal = c.store.read(c.state.room.id).goals[0], memberId = c.state.members[0].id;
  writeFileSync(path.join(c.workspace, "source.txt"), "公开依据\napi_key=sk-abcdefghijklmnopqrstuvwxyz1234567890\n");
  const input = { idempotencyKey: "material-ui-test", goalId: goal.id, goalGeneration: goal.generation, locators: ["source.txt"], memberId, maxUses: 3 };
  const first = await c.request(c.root + "/materials/provide", input);
  assert.equal(first.status, 200); assert.equal(first.body.receipt.status, "accepted");
  assert.equal((await c.request(c.root + "/materials/provide", input)).body.replayed, true);
  assert.equal((await c.request(c.root + "/materials/provide", { ...input, idempotencyKey: "foreign", goalGeneration: goal.generation + 1 })).status, 422);
  const pending = c.store.read(c.state.room.id).materialRequests[0];
  await new RoomMaterialService(c.store).process(c.state.room.id, pending.id);
  const version = c.store.read(c.state.room.id).materialVersions[0]; assert.ok(version);
  const source = await c.request(c.root + `/materials/${version.id}`);
  assert.equal(source.status, 200); assert.ok(source.body.body.includes("公开依据"));
  assert.ok(!source.body.body.includes("sk-abcdefghijklmnopqrstuvwxyz1234567890"));
  assert.equal(source.body.version.readAt, version.readAt); assert.equal(source.body.version.contentHash, version.contentHash);
  assert.equal((await c.request(c.root + "/materials/foreign-version")).status, 404);
});

test("member credential commands bind the current turn and cannot become user commands",async t=>{
 const c=await setup(t),roomId=c.state.room.id;
 await c.command({type:'goal.create',title:'goal',request:'do',criteria:['clear'],deliveries:[{id:'doc',kind:'document',title:'doc',required:true,reviewRequired:false,state:'draft',acceptedVersionId:null}]});
 const actor=await new RoomScheduler(c.service).claimNext(roomId);assert.ok(actor);
 await c.store.transact(roomId,{idempotencyKey:randomUUID(),commandHash:'a'.repeat(64)},s=>{s.turns[0].state='running';return{events:[],receipt:{status:'accepted',entityId:null,entityRevision:null,reason:''}};});
 const issued=await c.request(c.root+'/member-credentials',{turnId:actor.turnId,ttlMs:60000});assert.equal(issued.status,201);assert.ok(issued.body.token);
 const state=c.store.read(roomId),goal=state.goals[0];
 const request={idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command:{type:'message.send',to:c.state.members[1].id,body:'from member'}};
 const send=async(route:string,input:any)=>fetch(c.url+c.root+route,{method:'POST',headers:{Authorization:'Bearer '+issued.body.token,'Content-Type':'application/json'},body:JSON.stringify(input)});
 assert.equal((await send('/commands',request)).status,401);
 assert.equal((await send('/member-commands',{...request,actor:{kind:'user'}})).status,400);
 const result=await send('/member-commands',request);assert.equal(result.status,200,await result.text());
 assert.equal(c.store.read(roomId).messages.at(-1)?.authorId,actor.memberId);
 const replay=await send('/member-commands',request);assert.equal(replay.status,200);assert.equal((await replay.json() as any).replayed,true);
 assert.equal((await send('/member-commands',{...request,idempotencyKey:randomUUID(),command:{type:'room.archive'}})).status,403);
 await c.store.transact(roomId,{idempotencyKey:randomUUID(),commandHash:'b'.repeat(64)},s=>{s.turns[0].epoch++;return{events:[],receipt:{status:'accepted',entityId:null,entityRevision:null,reason:''}};});
 assert.equal((await send('/member-commands',{...request,idempotencyKey:randomUUID()})).status,401);
});

test('anonymous Studio cannot issue member credentials or interpret a bearer as user authority',async t=>{
 const c=await setup(t);const server=createStudioServer({cwd:c.workspace,configPath:c.configPath,rooms:{autoStart:false,registryPath:path.join(c.workspace,'registry.json')}});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});const url=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
 const issue=await fetch(url+c.root+'/member-credentials',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({turnId:'fake'})});assert.equal(issue.status,403);
 const user=await fetch(url+c.root+'/commands',{method:'POST',headers:{Authorization:'Bearer invalid','Content-Type':'application/json'},body:JSON.stringify({})});assert.equal(user.status,401);
 const member=await fetch(url+c.root+'/member-commands',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({})});assert.equal(member.status,401);
});

test('ephemeral command authorization is rechecked under the transaction lock before replay',async t=>{
 const c=await setup(t),request={idempotencyKey:randomUUID(),goalId:null,goalGeneration:null,command:{type:'message.send' as const,to:c.state.members[0].id,body:'first'}};
 await c.service.applyRoomCommand(c.state.room.id,request,{kind:'user'});
 let calls=0;await assert.rejects(c.service.applyRoomCommand(c.state.room.id,request,{kind:'user'},()=>{if(++calls>=2)throw new Error('expired at commit')}),/expired at commit/);assert.equal(c.store.read(c.state.room.id).messages.length,1);
});

test('member credentials expire while a request body is still arriving',async t=>{
 const {request:httpRequest}=await import('node:http');const c=await setup(t),roomId=c.state.room.id;
 await c.command({type:'goal.create',title:'goal',request:'do',criteria:['clear'],deliveries:[{id:'doc',kind:'document',title:'doc',required:true,reviewRequired:false,state:'draft',acceptedVersionId:null}]});const actor=await new RoomScheduler(c.service).claimNext(roomId);assert.ok(actor);
 await c.store.transact(roomId,{idempotencyKey:randomUUID(),commandHash:'a'.repeat(64)},s=>{s.turns[0].state='running';return{events:[],receipt:{status:'accepted',entityId:null,entityRevision:null,reason:''}};});
 const issue=await c.request(c.root+'/member-credentials',{turnId:actor.turnId,ttlMs:150}),goal=c.store.read(roomId).goals[0];assert.equal(issue.status,201);
 const payload=JSON.stringify({idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command:{type:'message.send',to:c.state.members[1].id,body:'expired message'}});
 const status=await new Promise<number>((resolve,reject)=>{const request=httpRequest(c.url+c.root+'/member-commands',{method:'POST',headers:{Authorization:'Bearer '+issue.body.token,'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload)}},response=>{response.resume();response.on('end',()=>resolve(response.statusCode!));});request.on('error',reject);request.write(payload.slice(0,-1));setTimeout(()=>request.end(payload.slice(-1)),200);});
 assert.equal(status,401);assert.equal(c.store.read(roomId).messages.some(m=>m.body==='expired message'),false);
});

test('execution link HTTP exposes legacy call state without completing the Room task',async t=>{
 const c=await setup(t);await c.command({type:'goal.create',title:'goal',request:'do',criteria:['valid'],deliveries:[{id:'d',kind:'document',title:'doc',required:true,reviewRequired:false,state:'draft',acceptedVersionId:null}]});let state=c.store.read(c.state.room.id);const goal=state.goals[0];
 await c.command({type:'task.propose',title:'work',ownerId:state.members[0].id,criteria:['valid'],dependsOn:[]},randomUUID(),{goalId:goal.id,goalGeneration:goal.generation});state=c.store.read(c.state.room.id);
 const {createCallRecord,completeCallRecord}=await import('../packages/runtime/src/calls/history.js');const call=createCallRecord({workspace:c.workspace,cwd:c.workspace,agentId:'test',adapter:'command',promptSource:'inline'});completeCallRecord(call,{status:'success',stdout:'done'});
 const input={taskId:state.tasks[0].id,kind:'call',referenceId:call.record.id,idempotencyKey:randomUUID()};const linked=await c.request(c.root+'/executions/link',input);assert.equal(linked.status,200);assert.equal(linked.body.execution.state,'succeeded');const repeat=await c.request(c.root+'/executions/link',input);assert.equal(repeat.body.execution.id,linked.body.execution.id);
 const overview=await c.request(c.root+'/overview');assert.equal(overview.body.executions.length,1);assert.notEqual(overview.body.tasks[0].state,'done');assert.equal((await c.request(c.root+'/executions')).body.executions.length,1);
});

test('explicit launch token replaces a stale browser cookie without enabling query auth on APIs',async t=>{const c=await setup(t);const root=await fetch(c.url+'/?token=secret',{headers:{Cookie:'agentmesh_studio_token=old'}});assert.equal(root.status,200);assert.match(root.headers.get('set-cookie')??'',/agentmesh_studio_token=secret/);const api=await fetch(c.url+c.root+'/overview?token=secret',{headers:{Cookie:'agentmesh_studio_token=old'}});assert.equal(api.status,401);});

test("invalid workspace config does not prevent later rooms from starting recovery and pausing goals", async t => {
  const c = await setup(t, { config: '[rooms]\nenabled = "invalid"\n', rooms: { autoStart: true, supervisor: { pollIntervalMs: 20 } } });
  const second = await c.service.createRoom({ title: "second", outputPath: c.output, members: [
    { agentId: "test", name: "A", role: "coordinator", responsibility: "plan" },
    { agentId: "test", name: "B", role: "specialist", responsibility: "review" },
  ] });
  const ids = [c.state.room.id, second.room.id];
  for (const id of ids) {
    const result = await c.service.applyRoomCommand(id, { idempotencyKey: randomUUID(), goalId: null, goalGeneration: null,
      command: { type: "goal.create", title: "goal", request: "wait for correct config", criteria: ["report"], deliveries: [{ id: "report", kind: "document", title: "report", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null }] } }, { kind: "user" });
    assert.equal(result.receipt.status, "accepted");
  }
  const deadline = Date.now() + 5000;
  while (!ids.every(id => c.store.read(id).goals[0].state === "paused") && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(ids.map(id => c.store.read(id).goals[0].state), ["paused", "paused"]);
});

test("member recovery is scoped to the selected room and never exposes native IDs",async t=>{
  const c=await setup(t),member=c.state.members[0];
  const {RoomMemberSessionStore}=await import('../packages/runtime/src/rooms/member-session.js');
  const sessions=new RoomMemberSessionStore(c.workspace),binding=await sessions.open(c.state.room.id,member.id,member.agentId,false);
  const claim=await sessions.claim(binding,'unknown-attempt','a'.repeat(64));
  const response=await c.request(c.root+`/members/${member.id}/recovery`);
  assert.equal(response.status,200);assert.equal(response.body.canReplace,false);assert.equal(response.body.state,'pending');
  assert.equal(JSON.stringify(response.body).includes(binding.sessionId),false);
  const foreign=await c.request(c.root+'/members/foreign/recovery');assert.notEqual(foreign.status,200);
  const denied=await c.request(c.root+`/members/${member.id}/recovery`,{expectedHash:response.body.hash,requestId:randomUUID(),evidence:'force',sharePublicHistory:true});
  assert.notEqual(denied.status,200);assert.equal(sessions.status(c.state.room.id,member.id),'pending');
  await sessions.settle(claim,'unspawned');
});

test("message delivery API links receiving attempts without revealing other room data",async t=>{
  const c=await setup(t),sent=await c.command({type:'message.send',to:c.state.members[0].id,body:'diagnose'});
  const actor=(await new RoomScheduler(c.service).claimNext(c.state.room.id))!;
  const {RoomInvocationRunner}=await import('../packages/runtime/src/invocations/room.js');
  await assert.rejects(new RoomInvocationRunner(c.service,{configPath:c.configPath}).startTurn(c.state.room.id,actor,{timeoutMs:1000}));
  const view=await c.request(c.root+`/messages/${sent.body.receipt.entityId}/delivery`);
  assert.equal(view.status,200);assert.equal(view.body.canRetry,true);assert.equal(view.body.attempts[0].turnId,actor.turnId);
  const retry=await c.command({type:'turn.retry',turnId:actor.turnId,expectedEpoch:actor.epoch});assert.equal(retry.status,200);
  const unavailable=await c.request(c.root+'/messages/foreign/delivery');assert.notEqual(unavailable.status,200);
});
