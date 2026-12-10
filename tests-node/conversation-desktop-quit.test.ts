import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { requestRuntimeService } from "../packages/runtime/src/service/client.js";
import { ConversationClient } from "../packages/sdk/src/client.js";

test("quitting Desktop lists only running conversations and pauses exactly those", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-desktop-quit-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => profile });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  let calls = 0;
  const executor = new ConversationExecutor(api, { run(input) { calls++; return new Promise(resolve => {
    const cancelled = () => resolve({ state: "cancelled", code: "cancelled", text: "", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
    if (input.signal.aborted) cancelled(); else input.signal.addEventListener("abort", cancelled, { once: true });
  }); } });
  const request = <T>(route: string, method = "GET") => requestRuntimeService<T>(service.endpoint, { path: route, method, ...(method === "POST" ? { body: {} } : {}) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace);
    const make = async (title: string) => (await client.create({ workspaceId: ws.id, title, mode: "team", primaryParticipantIndex: 0, primaryCoordination: false,
      participants: ["A", "B"].map(name => ({ profileId: "direct", name, responsibility: "work", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } })) })).conversationId;
    const running = await make("running"), idle = await make("idle");
    assert.deepEqual((await request<{ busy: unknown[] }>("/api/v1/conversations?view=busy")).busy, []);
    await client.send(ws.id, running, "work"); await executor.tick();
    assert.equal(calls, 1);
    const listed = await request<{ busy: Array<{ id: string; title: string }> }>("/api/v1/conversations?view=busy");
    assert.deepEqual(listed.busy.map(row => [row.id, row.title]), [[running, "running"]]);
    assert.deepEqual(await request("/api/v1/conversations/pause-busy", "POST"), { paused: 1, failed: [] });
    await executor.tick(); await executor.idle();
    assert.equal((await client.show(ws.id, running)).state, "paused");
    assert.equal((await client.show(ws.id, idle)).state, "active", "an idle conversation is left as it was");
    assert.deepEqual((await request<{ busy: unknown[] }>("/api/v1/conversations?view=busy")).busy, []);
    // A second quit finds nothing left to pause.
    assert.deepEqual(await request("/api/v1/conversations/pause-busy", "POST"), { paused: 0, failed: [] });
    await assert.rejects(request("/api/v1/conversations/pause-busy"), /405|METHOD/);
  } finally { await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
});
