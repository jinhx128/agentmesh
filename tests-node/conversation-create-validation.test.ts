import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { StudioDiscovery } from "../packages/app-server/src/discovery.js";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { validateConversationProfile } from "../packages/runtime/src/conversations/profile-validation.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { createStudioApiClient, StudioApiError } from "../apps/studio-web/src/api/client.js";

for (const count of [3, 5]) {
  test(`creation validates ${count} members without exhausting the two discovery workers`, async t => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-create-validation-")));
    const workspace = path.join(root, "workspace"), entry = path.join(root, "catalog.mjs");
    mkdirSync(workspace);
    writeFileSync(entry, `import { parentPort } from 'node:worker_threads';
parentPort.postMessage({ok:true,value:{models:['fixture'],reasoningEfforts:['none']}});
parentPort.close();`);
    const discovery = new StudioDiscovery({ maxWorkers: 2, timeoutMs: 3000, workerUrl: pathToFileURL(entry) });
    const prepared: string[] = [];
    const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: profile => validateConversationProfile(
      profile, toolId => discovery.read("conversationToolModels", { toolId }), async p => { prepared.push(p.toolId); },
    ) });
    const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
    t.after(async () => { await service.close(); discovery.close(); rmSync(root, { recursive: true, force: true }); });
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace);
    const tools = ["codex-cli", "opencode-cli", "antigravity-cli", "claude-code-cli", "codex-cli"];
    const input = { workspaceId: ws.id, title: "team", mode: "team" as const, primaryParticipantIndex: 0,
      participants: tools.slice(0, count).map((toolId, index) => ({ profileId: "direct", name: `member-${index}`, profile: { toolId, model: "fixture", reasoningEffort: "none", contextLevel: toolId === "antigravity-cli" ? "lean" as const : "full" as const } })) };
    const receipt = await client.create(input, "create-team");
    const conversation = await client.show(ws.id, receipt.conversationId);
    assert.equal(conversation.participants.length, count);
    assert.deepEqual(conversation.participants.map(p => p.name), input.participants.map(p => p.name));
    assert.equal(conversation.primaryParticipantId, conversation.participants[0].id);
    assert.equal(prepared.length, count);
    assert.deepEqual(await client.create(input, "create-team"), receipt);
    assert.equal(prepared.length, count, "idempotent replay must not validate or create again");
    const invalid = { ...input, participants: input.participants.map((p, index) => index === 2 ? { ...p, profile: { ...p.profile, model: "missing" } } : p) };
    await assert.rejects(client.create(invalid, "invalid-team"), /UNSUPPORTED_PROFILE/);
    assert.equal(api.store.list().length, 1, "a rejected member must not leave a partial conversation");
    const desktop = createStudioApiClient({ baseUrl: service.endpoint.url, token: service.endpoint.token, fetch: (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set("x-agentmesh-instance-id", service.endpoint.instanceId); headers.set("x-agentmesh-epoch", String(service.endpoint.epoch));
      headers.set("x-agentmesh-protocol-version", "1"); headers.set("x-agentmesh-data-version", String(service.endpoint.dataVersion));
      return fetch(url, { ...init, headers });
    } });
    await assert.rejects(desktop.postJson("/api/v1/conversations", { schemaVersion: 1, clientId: "desktop", requestId: "invalid-desktop", input: invalid }), error => {
      assert.ok(error instanceof StudioApiError);
      assert.equal((error as any).details?.participantIndex, 2);
      return true;
    });
  });
}
