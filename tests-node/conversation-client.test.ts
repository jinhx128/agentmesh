import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { ConversationStorage } from "../packages/runtime/src/conversations/storage.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { AgentMeshClientError, ConversationClient, DATA_VERSION, PROTOCOL_VERSION } from "../packages/sdk/src/client.js";
import { startDesktopRuntimeProxy } from "../packages/app-server/src/desktop-runtime.js";
import { conversationFixture } from "./fixtures/coordination.js";

test("client persists receipts, replays events, freezes restart queues and hard deletes conversation-owned data", async () => {
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-client-")));
  const workspacePath = path.join(temp, "业务"); mkdirSync(workspacePath);
  const root = path.join(temp, "client-v1");
  const initial = { store: new ConversationStorage({ root }) };
  const start = async () => {
    const api = createConversationApi({ root });
    return runRuntimeService({ directory: path.join(temp, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  };
  let service = await start();
  let proxy: Awaited<ReturnType<typeof startDesktopRuntimeProxy>> | undefined;
  try {
    let client = new ConversationClient(service.endpoint);
    const workspace = await client.openWorkspace(workspacePath, "open-1");
    const create = { workspaceId: workspace.id, title: "测试", mode: "single" as const,
      primaryParticipantIndex: 0, participants: [{ profileId: "claude", name: "A", responsibility: "执行" }] };
    const created = await client.create(create, "create-1");
    const duplicate = await new ConversationClient(service.endpoint).create(create, "create-1");
    assert.deepEqual(duplicate, created);
    const [a, b] = await Promise.all([client.send(workspace.id, created.conversationId, "你好", "send-1"),
      new ConversationClient(service.endpoint).send(workspace.id, created.conversationId, "你好", "send-1")]);
    assert.deepEqual(a, b);
    const assetDir = path.join(temp, "assets"); mkdirSync(assetDir); writeFileSync(path.join(assetDir, "index.html"), "<!doctype html><title>Test</title>");
    proxy = await startDesktopRuntimeProxy({ workspace: workspacePath, assetDir, authToken: "ui-token", runtimeDirectory: path.join(temp, "runtime") });
    const gui = await fetch(`${proxy.url}/api/v1/conversations/${created.conversationId}/commands?workspaceId=${workspace.id}`, {
      method: "POST", headers: { authorization: "Bearer ui-token", "content-type": "application/json" },
      body: JSON.stringify({ schemaVersion: 1, clientId: "desktop", requestId: "send-1", workspaceId: workspace.id, conversationId: created.conversationId, command: { kind: "send", text: "你好" } }),
    });
    assert.equal(gui.status, 200); assert.deepEqual(await gui.json(), a);
    await proxy.close(); proxy = undefined;
    await assert.rejects(client.send(workspace.id, created.conversationId, "不同正文", "send-1"), /REQUEST_ID_CONFLICT/);
    const before = await client.show(workspace.id, created.conversationId);
    assert.equal(before.transport?.messages.length, 1);
    const page = await client.events(workspace.id, created.conversationId, 0);
    assert.equal(page.events.length, 2);
    const stream = client.streamEvents(workspace.id, created.conversationId, 1);
    const event = await stream.next(); assert.equal(event.value?.sequence, 2); await stream.return(undefined);
    await service.close(); service = await start(); client = new ConversationClient(service.endpoint);
    const frozen = await client.show(workspace.id, created.conversationId);
    assert.equal(frozen.transport?.queue.frozen, true);
    assert.equal(frozen.transport?.queue.reason, "service_restart");
    await client.send(workspace.id, created.conversationId, "CLI 新请求", "send-2");
    assert.equal((await client.show(workspace.id, created.conversationId)).transport?.queue.frozen, true);
    const resume = await client.command(workspace.id, created.conversationId, { kind: "resume" }, "resume-1", frozen.revision + 1);
    assert.equal((await client.show(workspace.id, created.conversationId)).transport?.queue.frozen, false);
    const activity = path.join(root, "activity", workspace.id), sessionDir = path.join(activity, "conversation-sessions", "session-test"), invocationDir = path.join(activity, "conversation-invocations"), attachmentDir = path.join(root, "activity", "attachments", workspace.id, created.conversationId), requestDir = path.join(activity, "requests");
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 }); mkdirSync(invocationDir, { recursive: true, mode: 0o700 }); mkdirSync(attachmentDir, { recursive: true, mode: 0o700 }); mkdirSync(requestDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(sessionDir, "binding.json"), JSON.stringify({ roomId: created.conversationId, workspace: workspacePath }), { mode: 0o600 });
    const failureDir = path.join(activity, "conversation-failures"); mkdirSync(failureDir, { mode: 0o700 });
    writeFileSync(path.join(failureDir, "failed-turn.json"), JSON.stringify({ conversationId: created.conversationId, stage: "binding.claim" }), { mode: 0o600 });
    writeFileSync(path.join(failureDir, "other-turn.json"), JSON.stringify({ conversationId: "another-conversation" }), { mode: 0o600 });
    writeFileSync(path.join(attachmentDir, "blob"), "attachment copy", { mode: 0o600 });
    writeFileSync(path.join(invocationDir, "turn-test.json"), JSON.stringify({ conversationId: created.conversationId }), { mode: 0o600 });
    writeFileSync(path.join(requestDir, "a".repeat(64) + ".json"), JSON.stringify({ schemaVersion: 1, requestId: "linked-call", digest: "0".repeat(64), state: "completed", result: { stdout: "", stderr: "", exitCode: 0, truncated: false, status: "completed" }, record: { id: "call-linked", kind: "call", workspaceId: workspace.id, conversationId: created.conversationId, workItemId: null, status: "completed", artifactRef: `agentmesh-artifact:${workspace.id}/calls/call-linked` } }), { mode: 0o600 });
    await initial.store.linkActivity({ kind: "call", id: "call-linked", workspaceId: workspace.id, conversationId: created.conversationId, workItemId: null });
    const orphanRunDir = path.join(activity, "runs", "run-index-only"); mkdirSync(orphanRunDir, { recursive: true, mode: 0o700 }); writeFileSync(path.join(orphanRunDir, "record.json"), "linked without journal", { mode: 0o600 });
    await initial.store.linkActivity({ kind: "run", id: "run-index-only", workspaceId: workspace.id, conversationId: created.conversationId, workItemId: null });
    const sourceFile = path.join(workspacePath, "keep.txt"); writeFileSync(sourceFile, "user source", { mode: 0o600 });
    await client.command(workspace.id, created.conversationId, { kind: "delete" }, "delete-1", resume.revision);
    await assert.rejects(client.show(workspace.id, created.conversationId), /NOT_FOUND/);
    assert.equal(existsSync(path.join(root, "workspaces", workspace.id, "conversations", `${created.conversationId}.json`)), false);
    assert.equal(existsSync(sessionDir), false); assert.equal(existsSync(attachmentDir), false); assert.equal(existsSync(path.join(invocationDir, "turn-test.json")), false);
    assert.equal(existsSync(path.join(failureDir, "failed-turn.json")), false);
    assert.equal(existsSync(path.join(failureDir, "other-turn.json")), true);
    assert.equal(existsSync(path.join(requestDir, "a".repeat(64) + ".json")), false); assert.equal(existsSync(orphanRunDir), false); assert.deepEqual(initial.store.listActivity(), []);
    assert.equal(readFileSync(sourceFile, "utf8"), "user source");
    await assert.rejects(client.show("another-workspace", created.conversationId), /NOT_FOUND/);
    await assert.rejects(new ConversationClient({ ...service.endpoint, token: "member-of-another-conversation" }).show(workspace.id, created.conversationId), /401/);
  } finally { await proxy?.close(); await service.close(); rmSync(temp, { recursive: true, force: true }); }
});

test("a manually paused conversation keeps its user pause and default continue target across a service restart", async () => {
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-paused-restart-")));
  const workspacePath = path.join(temp, "workspace"); mkdirSync(workspacePath);
  const root = path.join(temp, "client-v1"), directory = path.join(temp, "runtime");
  const start = async () => { const api = createConversationApi({ root }); return { api, service: await runRuntimeService({ directory, handler: api.handle, onStart: api.start, onStop: api.stop }) }; };
  let current = await start();
  try {
    const workspace = await current.api.store.openWorkspace(workspacePath);
    const fixture = conversationFixture({ workspaceId: workspace.id, instanceId: current.service.endpoint.instanceId });
    await current.api.store.save(fixture);
    let client = new ConversationClient(current.service.endpoint);
    const sent = await client.send(workspace.id, fixture.id, "开始", "send-paused", ["a"]);
    let started!: () => void; const startedPromise = new Promise<void>(resolve => started = resolve);
    const executor = new ConversationExecutor(current.api, { async run({ signal }) {
      started();
      return new Promise(resolve => signal.addEventListener("abort", () => resolve({ state: "cancelled" as const, code: "CANCELLED_SESSION_REUSABLE", text: "", unspawned: false, startedAt: null, endedAt: new Date().toISOString() }), { once: true }));
    } });
    try {
      await executor.tick(); await startedPromise;
      let value = current.api.store.read(workspace.id, fixture.id);
      await client.command(workspace.id, fixture.id, { kind: "pause" }, "pause", value.revision);
      for (let i = 0; i < 3; i++) { await executor.tick(); await executor.idle(); }
    } finally { await executor.stop(); }
    let value = await client.show(workspace.id, fixture.id);
    assert.equal(value.state, "paused"); assert.equal(value.transport?.queue.reason, "user");
    assert.equal(value.messageRevisionStatus?.continueMessageId, sent.messageId);
    const queuedWhilePaused = await client.send(workspace.id, fixture.id, "暂停中追加", "send-while-paused", ["a"]);
    const beforeRestart = current.api.store.read(workspace.id, fixture.id);
    assert.ok((beforeRestart.dispatchGrants ?? []).some(grant => grant.rootMessageId === queuedWhilePaused.messageId && grant.state === "active"));
    await current.service.close();
    current = await start(); client = new ConversationClient(current.service.endpoint);
    const afterRestart = current.api.store.read(workspace.id, fixture.id);
    assert.equal((afterRestart.dispatchGrants ?? []).filter(grant => grant.state === "active").length, 0);
    value = await client.show(workspace.id, fixture.id);
    assert.equal(value.state, "paused"); assert.equal(value.transport?.queue.reason, "user");
    assert.equal(value.messageRevisionStatus?.continueMessageId, sent.messageId);
    assert.equal(value.messageRevisionStatus?.resumeTargets?.[0]?.isDefault, true);
    const resumed = new ConversationExecutor(current.api, { async run() { return { state: "succeeded" as const, code: null, text: "完成", unspawned: false, startedAt: null, endedAt: null, workOutput: { text: "完成", disposition: "done" as const, actions: [] } }; } });
    try {
      await client.command(workspace.id, fixture.id, { kind: "resume" }, "resume-paused", value.revision);
      for (let i = 0; i < 5; i++) { await resumed.tick(); await resumed.idle(); }
      value = await client.show(workspace.id, fixture.id);
      assert.equal(value.executions?.[0].state, "completed");
    } finally { await resumed.stop(); }
  } finally { await current.service.close(); rmSync(temp, { recursive: true, force: true }); }
});

test("SDK refuses remote endpoints and incompatible versions before sending credentials", () => {
  const base = { token: "private", instanceId: "instance", epoch: 1, protocolVersion: PROTOCOL_VERSION, dataVersion: DATA_VERSION };
  assert.throws(() => new ConversationClient({ ...base, url: "https://example.com" }), /loopback/);
  assert.throws(() => new ConversationClient({ ...base, url: "http://127.0.0.1:1234", protocolVersion: 99 }), /version/i);
  assert.throws(() => new ConversationClient({ ...base, url: "http://127.0.0.1:1234", dataVersion: DATA_VERSION - 1 }), /version/i);
  assert.equal(JSON.stringify(new ConversationClient({ ...base, url: "http://127.0.0.1:1234" })).includes("private"), false);
});

test("conversation history has an explicit byte bound and rejects overflow before accepting another receipt", async () => {
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-conversation-bound-"))), workspacePath = path.join(temp, "workspace"); mkdirSync(workspacePath);
  const api = createConversationApi({ root: path.join(temp, "client-v1"), maxConversationBytes: 4000 });
  const service = await runRuntimeService({ directory: path.join(temp, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), workspace = await client.openWorkspace(workspacePath);
    const created = await client.create({ workspaceId: workspace.id, title: "Bound", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "claude", name: "A", responsibility: "work" }] });
    await assert.rejects(client.send(workspace.id, created.conversationId, "x".repeat(4000), "oversized"), /CONVERSATION_LIMIT_REACHED/);
    assert.equal((await client.show(workspace.id, created.conversationId)).transport?.messages.length, 0);
    await client.send(workspace.id, created.conversationId, "small", "small");
    assert.equal((await client.events(workspace.id, created.conversationId)).events.length, 2);
  } finally { await service.close(); rmSync(temp, { recursive: true, force: true }); }
});

test("SDK preserves HTTP status and structured error type for a truncated or non-JSON error response", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-sdk-error-")));
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: (_request, response) => {
    response.writeHead(502, { "content-type": "application/json" }); response.end('{"code":'); return true;
  } });
  try { await assert.rejects(new ConversationClient(service.endpoint).show("workspace", "conversation"),
    error => error instanceof AgentMeshClientError && error.status === 502 && error.code === "INVALID_RESPONSE"); }
  finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("restart freezes a full conversation without blocking runtime startup or growing the recovery log again", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-full-recover-"))), workspacePath = path.join(root, "workspace"); mkdirSync(workspacePath);
  const initial = createConversationApi({ root: path.join(root, "client-v1") });
  let service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: initial.handle, onStart: initial.start, onStop: initial.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspacePath);
    const c = await client.create({ workspaceId: ws.id, title: "full", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "claude", name: "A", responsibility: "work" }] });
    const size = Buffer.byteLength(JSON.stringify(initial.store.read(ws.id, c.conversationId)));
    await service.close();
    const start = async () => { const api = createConversationApi({ root: path.join(root, "client-v1"), maxConversationBytes: size + 1 }); return runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop }); };
    service = await start();
    const frozen = await new ConversationClient(service.endpoint).show(ws.id, c.conversationId);
    assert.equal(frozen.transport?.queue.frozen, true);
    const events = await new ConversationClient(service.endpoint).events(ws.id, c.conversationId);
    await service.close(); service = await start();
    assert.equal((await new ConversationClient(service.endpoint).events(ws.id, c.conversationId)).events.length, events.events.length);
    const finalClient = new ConversationClient(service.endpoint), finalState = await finalClient.show(ws.id, c.conversationId);
    await finalClient.command(ws.id, c.conversationId, { kind: "delete" }, "delete-full", finalState.revision);
    await assert.rejects(finalClient.show(ws.id, c.conversationId), /NOT_FOUND/);
  } finally { await service.close().catch(() => {}); rmSync(root, { recursive: true, force: true }); }
});

test("a resident service from another data version opens the mismatch page instead of a blank window", async () => {
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-mismatch-")));
  const workspacePath = path.join(temp, "workspace"); mkdirSync(workspacePath);
  const assetDir = path.join(temp, "assets"); mkdirSync(assetDir);
  writeFileSync(path.join(assetDir, "index.html"), "<!doctype html><title>Mismatch</title>");
  const runtimeDirectory = path.join(temp, "runtime");
  const api = createConversationApi({ root: path.join(temp, "client-v1") });
  const service = await runRuntimeService({ directory: runtimeDirectory, handler: api.handle, onStart: api.start, onStop: api.stop });
  let proxy: Awaited<ReturnType<typeof startDesktopRuntimeProxy>> | undefined;
  try {
    const ownerFile = path.join(runtimeDirectory, "OWNER.json");
    const stale = JSON.parse(readFileSync(ownerFile, "utf8")); stale.dataVersion = 1;
    writeFileSync(ownerFile, JSON.stringify(stale), { mode: 0o600 });
    proxy = await startDesktopRuntimeProxy({ workspace: workspacePath, assetDir, authToken: "token", runtimeDirectory });
    const headers = { cookie: "agentmesh_studio_token=token" };
    const status = await fetch(`${proxy.url}/api/desktop/runtime-status`, { headers });
    assert.equal(status.status, 200);
    const body = await status.json() as { state: string; owner: { dataVersion: number } };
    assert.equal(body.state, "mismatch");
    assert.equal(body.owner.dataVersion, 1);
    const blocked = await fetch(`${proxy.url}/api/v1/conversations`, { headers });
    assert.equal(blocked.status, 503);
    assert.equal((await blocked.json() as { code: string }).code, "RUNTIME_VERSION_MISMATCH");
    const page = await fetch(`${proxy.url}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Mismatch/);
  } finally { await proxy?.close().catch(() => {}); await service.close().catch(() => {}); rmSync(temp, { recursive: true, force: true }); }
});
