import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { requestRuntimeService } from "../packages/runtime/src/service/client.js";
import { ConversationClient } from "../packages/sdk/src/client.js";

async function setup() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agentmesh-removal-")));
  const api = createConversationApi({ root: path.join(root, "client-v1") });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  const client = new ConversationClient(service.endpoint);
  return { root, api, service, client, cleanup: async () => { await service.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("removeClientWorkspace removes workspace from index", async () => {
  const { root, api, cleanup } = await setup();
  try {
    const p1 = path.join(root, "p1"), p2 = path.join(root, "p2");
    for (const p of [p1, p2]) mkdirSync(p);
    const ws1 = await api.store.openWorkspace(p1), ws2 = await api.store.openWorkspace(p2);
    assert.equal(api.store.listClientWorkspaces().length, 2);
    await api.store.removeClientWorkspace(ws1.id);
    const remaining = api.store.listClientWorkspaces();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, ws2.id);
  } finally { await cleanup(); }
});

test("DELETE /api/v1/workspaces/:id removes an empty workspace", async () => {
  const { root, api, service, client, cleanup } = await setup();
  try {
    const workspace = path.join(root, "project"); mkdirSync(workspace);
    const ws = await client.openWorkspace(workspace);
    const result = await requestRuntimeService<{ removed: boolean }>(service.endpoint, {
      path: `/api/v1/workspaces/${encodeURIComponent(ws.id)}`, method: "DELETE" });
    assert.ok(result.removed);
    assert.equal(api.store.listClientWorkspaces().length, 0);
  } finally { await cleanup(); }
});

test("DELETE /api/v1/workspaces/:id returns 409 when workspace has conversations", async () => {
  const { root, api, service, client, cleanup } = await setup();
  try {
    const workspace = path.join(root, "project"); mkdirSync(workspace);
    const ws = await client.openWorkspace(workspace);
    await client.create({ workspaceId: ws.id, title: "test", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "user", name: "user" }] });
    await assert.rejects(
      () => requestRuntimeService(service.endpoint, { path: `/api/v1/workspaces/${encodeURIComponent(ws.id)}`, method: "DELETE" }),
      (err: Error) => /WORKSPACE_HAS_CONVERSATIONS/.test(err.message)
    );
    assert.equal(api.store.listClientWorkspaces().length, 1, "workspace not removed");
  } finally { await cleanup(); }
});
