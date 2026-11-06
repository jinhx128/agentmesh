import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { startDesktopRuntimeProxy } from "../packages/app-server/src/desktop-runtime.js";

test("client persists one receipt across clients, replays events, freezes restart queues and restores deleted as paused", async () => {
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-client-")));
  const workspacePath = path.join(temp, "业务"); mkdirSync(workspacePath);
  const root = path.join(temp, "client-v1");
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
    await client.command(workspace.id, created.conversationId, { kind: "delete" }, "delete-1", resume.revision);
    const deleted = await client.show(workspace.id, created.conversationId);
    assert.equal(deleted.state, "deleted");
    assert.ok(deleted.transport?.messages.every(m => m.status === "cancelled"));
    await client.command(workspace.id, created.conversationId, { kind: "restore" }, "restore-1", deleted.revision);
    const restored = await client.show(workspace.id, created.conversationId);
    assert.equal(restored.state, "paused"); assert.equal(restored.transport?.queue.frozen, true);
    await assert.rejects(client.show("another-workspace", created.conversationId), /NOT_FOUND/);
    await assert.rejects(new ConversationClient({ ...service.endpoint, token: "member-of-another-conversation" }).show(workspace.id, created.conversationId), /401/);
    assert.equal((await client.events(workspace.id, created.conversationId, page.nextCursor)).events[0].kind, "queue.frozen");
  } finally { await proxy?.close(); await service.close(); rmSync(temp, { recursive: true, force: true }); }
});

test("SDK refuses remote endpoints and incompatible versions before sending credentials", () => {
  const base = { token: "private", instanceId: "instance", epoch: 1, protocolVersion: 1, dataVersion: 1 };
  assert.throws(() => new ConversationClient({ ...base, url: "https://example.com" }), /loopback/);
  assert.throws(() => new ConversationClient({ ...base, url: "http://127.0.0.1:1234", protocolVersion: 99 }), /version/i);
  assert.equal(JSON.stringify(new ConversationClient({ ...base, url: "http://127.0.0.1:1234" })).includes("private"), false);
});
