import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import {
  DEFAULT_GENERAL_SETTINGS,
  generalSettingsPathForRoot,
  readGeneralSettings,
  updateGeneralSettings,
} from "../packages/runtime/src/general-settings.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { cachedGeneralSettings, loadStudioGeneralSettings, updateStudioGeneralSettings } from "../apps/studio-web/src/api/general-settings.js";

const profile = { toolId: "claude-code-cli" as const, model: "fixture", reasoningEffort: "none" };

test("general settings default safely, persist every global preference and reject invalid values", () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-general-settings-")));
  try {
    const file = generalSettingsPathForRoot(path.join(root, "client-v1"));
    assert.deepEqual(readGeneralSettings(file), DEFAULT_GENERAL_SETTINGS);
    const updated = updateGeneralSettings({
      defaultReplyFolded: false,
      defaultPermissionMode: "approve-write",
      rebindOnRouteChange: true,
      requestDurationMs: 600000,
    }, file);
    assert.deepEqual(updated, {
      defaultReplyFolded: false,
      defaultPermissionMode: "approve-write",
      rebindOnRouteChange: true,
      requestDurationMs: 600000,
    });
    assert.deepEqual(readGeneralSettings(file), updated);
    assert.equal(updateGeneralSettings({ requestDurationMs: 900000 }, file).defaultPermissionMode, "approve-write");
    assert.throws(() => updateGeneralSettings({ requestDurationMs: 123 } as never, file), /Invalid input|invalid/i);
    assert.equal(readGeneralSettings(file).requestDurationMs, 900000);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("new conversations inherit the global default permission mode", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-general-permission-")));
  const workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async p => p });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace);
    const file = generalSettingsPathForRoot(api.store.root);
    updateGeneralSettings({ defaultPermissionMode: "read-only" }, file);
    const reads = await client.create({ workspaceId: ws.id, title: "read-only default", mode: "single", primaryParticipantIndex: 0,
      participants: [{ profileId: "direct", name: "A", profile }] });
    assert.equal(api.store.read(ws.id, reads.conversationId).permissionMode, "read-only");

    updateGeneralSettings({ defaultPermissionMode: "approve-write" }, file);
    const approved = await client.create({ workspaceId: ws.id, title: "approve default", mode: "single", primaryParticipantIndex: 0,
      confirmedFullAccess: true, participants: [{ profileId: "direct", name: "A", profile }] });
    const stored = api.store.read(ws.id, approved.conversationId);
    assert.equal(stored.permissionMode, "full-access");
    assert.equal(stored.confirmChanges, true);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("requests use the global duration when a conversation has no override", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-general-duration-")));
  const workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async p => p });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, { async run() {
    return { state: "succeeded", code: null, text: "ok", unspawned: false, startedAt: null, endedAt: null };
  } });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace);
    updateGeneralSettings({ requestDurationMs: 600000 }, generalSettingsPathForRoot(api.store.root));
    const created = await client.create({ workspaceId: ws.id, title: "duration", mode: "single", primaryParticipantIndex: 0,
      participants: [{ profileId: "direct", name: "A", profile }] });
    await client.send(ws.id, created.conversationId, "hello");
    await executor.tick(); await executor.idle();
    const execution = api.store.read(ws.id, created.conversationId).executions?.[0];
    assert.ok(execution);
    assert.equal(execution.budget.maxDurationMs, 600000);
  } finally { await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
});


test("corrupt or unsupported general settings fail loudly and are never overwritten", () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-general-corrupt-")));
  try {
    const file = generalSettingsPathForRoot(path.join(root, "client-v1"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "{broken", { mode: 0o600 });
    assert.throws(() => readGeneralSettings(file), /JSON|通用设置/);
    assert.throws(() => updateGeneralSettings({ defaultReplyFolded: false }, file), /JSON|通用设置/);
    assert.equal(readFileSync(file, "utf8"), "{broken", "a partial save must not replace a corrupt settings file");
    writeFileSync(file, JSON.stringify({ schemaVersion: 2, defaultReplyFolded: true }), { mode: 0o600 });
    assert.throws(() => readGeneralSettings(file), /版本|通用设置/);
    assert.throws(() => updateGeneralSettings({ defaultPermissionMode: "read-only" }, file), /版本|通用设置/);
    assert.match(readFileSync(file, "utf8"), /"schemaVersion":2/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("stale general settings reads and writes never overwrite newer user choices", async () => {
  let releaseLoad!: (value: unknown) => void;
  const loadClient = { getJson: () => new Promise(resolve => { releaseLoad = resolve; }) } as any;
  const saveClient = {
    putJson: async (_route: string, patch: Record<string, unknown>) => ({ ...DEFAULT_GENERAL_SETTINGS, ...patch }),
  } as any;
  const pendingLoad = loadStudioGeneralSettings(loadClient);
  const saved = await updateStudioGeneralSettings(saveClient, { defaultPermissionMode: "read-only", requestDurationMs: 600000 });
  releaseLoad({ ...DEFAULT_GENERAL_SETTINGS, defaultPermissionMode: "workspace-write", requestDurationMs: 1800000 });
  await pendingLoad;
  assert.equal(cachedGeneralSettings().defaultPermissionMode, "read-only");
  assert.deepEqual(cachedGeneralSettings(), saved);
});


test("global rebind and duration settings override legacy per-conversation overrides", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-general-overrides-")));
  const workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async p => p });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, { async run() {
    return { state: "succeeded", code: null, text: "ok", unspawned: false, startedAt: null, endedAt: null };
  } });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace);
    const created = await client.create({ workspaceId: ws.id, title: "overrides", mode: "single", primaryParticipantIndex: 0,
      participants: [{ profileId: "direct", name: "A", profile }] });
    const file = generalSettingsPathForRoot(api.store.root);
    await api.update(ws.id, created.conversationId, value => { value.rebindOnRouteChange = true; value.requestDurationMs = 300000; }, "fixture.legacy");
    assert.equal((await client.show(ws.id, created.conversationId)).rebindOnRouteChange, false, "saved legacy rebind true cannot override global off");
    updateGeneralSettings({ rebindOnRouteChange: true, requestDurationMs: 1800000 }, file);
    assert.equal((await client.show(ws.id, created.conversationId)).rebindOnRouteChange, true);
    const before = await client.show(ws.id, created.conversationId);
    await client.command(ws.id, created.conversationId, { kind: "rebind.set", enabled: false }, "rebind-off", before.revision);
    assert.equal(readGeneralSettings(file).rebindOnRouteChange, false);
    const after = await client.show(ws.id, created.conversationId);
    assert.equal(after.rebindOnRouteChange, false, "turning global rebind off is visible and stays off");
    await client.send(ws.id, created.conversationId, "hello");
    await executor.tick(); await executor.idle();
    const execution = api.store.read(ws.id, created.conversationId).executions?.[0];
    assert.equal(execution?.budget.maxDurationMs, 1800000, "old conversation duration cannot cap the global setting");
  } finally { await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
});
