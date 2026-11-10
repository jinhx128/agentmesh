import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { conversationContext } from "../packages/runtime/src/conversations/context.js";

test("invite adds an independent participant and only grants selected public history", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-history-grant-"))), workspacePath = path.join(root, "workspace"); mkdirSync(workspacePath);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => profile });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspacePath);
    const created = await client.create({ workspaceId: ws.id, title: "Grant", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "direct", name: "A", responsibility: "lead" }] });
    const message = await client.send(ws.id, created.conversationId, "public choice", "message-public");
    const invite = await client.command(ws.id, created.conversationId, { kind: "invite", participant: { profileId: "direct", name: "B", responsibility: "review", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "high" } }, grant: { selectedMessageIds: [message.messageId!], boundarySequence: 1 } }, "invite-1", 1);
    const value = await client.show(ws.id, created.conversationId);
    assert.equal(value.participants.length, 2); assert.notEqual(value.participants[0].id, value.participants[1].id);
    assert.equal(value.historyGrants?.length, 1); assert.deepEqual(value.historyGrants?.[0].selectedMessageIds, [message.messageId]);
    assert.equal(invite.conversationId, created.conversationId);
    await assert.rejects(client.command(ws.id, created.conversationId, { kind: "invite", participant: { profileId: "direct", name: "C", responsibility: "review" }, grant: { selectedMessageIds: ["missing"], boundarySequence: 999 } }, "invite-bad", value.revision), /INVALID_HISTORY_GRANT/);
    const after = await client.show(ws.id, created.conversationId); assert.equal(after.participants.length, 2);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("participant history API and context exclude hidden sources and every derived paraphrase", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-history-sources-"))), workspacePath = path.join(root, "workspace"); mkdirSync(workspacePath);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => profile, validateHistoryIsolation: async () => true });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspacePath);
    const created = await client.create({ workspaceId: ws.id, title: "sources", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "direct", name: "A", responsibility: "lead" }] });
    const c = created.conversationId, hidden = await client.send(ws.id, c, "PRIVATE_CANARY"), shared = await client.send(ws.id, c, "approved public");
    await client.command(ws.id, c, { kind: "invite", participant: { profileId: "direct", name: "B", responsibility: "review", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } }, grant: { selectedMessageIds: [shared.messageId!], boundarySequence: 2 } }, "invite", 2);
    const value = api.store.read(ws.id, c), b = value.participants[1].id, a = value.participants[0].id;
    value.transport!.messages.push({ id: "derived", sequence: 3, text: "PRIVATE paraphrase", addressedParticipantIds: [a], primaryRevision: 0, status: "succeeded", senderParticipantId: a, inputMessageIds: [hidden.messageId!, shared.messageId!] },
      { id: "derived-twice", sequence: 4, text: "PRIVATE summary of summary", addressedParticipantIds: [a], primaryRevision: 0, status: "succeeded", senderParticipantId: a, inputMessageIds: ["derived"] });
    value.revision++; await api.store.save(value, value.revision - 1);
    const read = await client.messages(ws.id, c, undefined, 50, b);
    assert.deepEqual(read.messages.map(message => message.id), [shared.messageId]);
    const context = conversationContext(api.store.read(ws.id, c), b); assert.deepEqual(context.inputMessageIds, [shared.messageId]); assert.equal(JSON.stringify(context).includes("PRIVATE"), false);
    await assert.rejects(client.command(ws.id, c, { kind: "invite", participant: { profileId: "direct", name: "C", responsibility: "review", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } }, grant: { selectedMessageIds: [], boundarySequence: 4, summaryRef: "arbitrary-server-path" } }, "invalid-summary", value.revision), /INVALID_HISTORY_SOURCE/);
    const scopeRevision = value.historyGrants[0].scopeRevision;
    await assert.rejects(client.command(ws.id, c, { kind: "history.grant", participantId: b, expectedEpoch: 1, expectedScopeRevision: scopeRevision, grant: { selectedMessageIds: [], boundarySequence: 4 } }, "shrink", value.revision), /HISTORY_GRANT_CANNOT_SHRINK/);
    await client.command(ws.id, c, { kind: "history.grant", participantId: b, expectedEpoch: 1, expectedScopeRevision: scopeRevision, grant: { selectedMessageIds: [hidden.messageId!, shared.messageId!], boundarySequence: 4 } }, "expand", value.revision);
    assert.equal((await client.messages(ws.id, c, undefined, 50, b)).messages.length, 4);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("partial history invitation stays disabled without runtime isolation evidence", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-history-gate-"))), workspacePath = path.join(root, "workspace"); mkdirSync(workspacePath);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => profile });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspacePath), created = await client.create({ workspaceId: ws.id, title: "gate", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "direct", name: "A", responsibility: "lead" }] });
    await client.send(ws.id, created.conversationId, "not shared");
    await assert.rejects(client.command(ws.id, created.conversationId, { kind: "invite", participant: { profileId: "direct", name: "B", responsibility: "review", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } }, grant: { selectedMessageIds: [], boundarySequence: 1 } }, "invite", 1), /HISTORY_ISOLATION_UNVERIFIED/);
    assert.equal((await client.show(ws.id, created.conversationId)).participants.length, 1);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("incompatible provider invitations preserve their reason without changing members or grants", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-invite-protocol-"))), workspacePath = path.join(root, "workspace"); mkdirSync(workspacePath);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async () => { throw new Error("CONTROL_PROVIDER_UNVERIFIED"); } });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspacePath);
    const created = await client.create({ workspaceId: ws.id, title: "protocol", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "direct", name: "A" }] });
    const message = await client.send(ws.id, created.conversationId, "shared");
    const before = await client.show(ws.id, created.conversationId);
    const profile = { toolId: "opencode-cli", model: "selected-model", reasoningEffort: "none" };
    await assert.rejects(client.command(ws.id, created.conversationId, { kind: "invite", participant: { profileId: "direct", name: "B", profile }, grant: { selectedMessageIds: [message.messageId!], boundarySequence: 1 } }, "incompatible", before.revision), /CONTROL_PROVIDER_UNVERIFIED/);
    const after = await client.show(ws.id, created.conversationId);
    assert.deepEqual(after.participants, before.participants);
    assert.deepEqual(after.historyGrants, before.historyGrants);
    assert.equal(after.revision, before.revision);
    await assert.rejects(client.create({ workspaceId: ws.id, title: "bad profile", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "direct", name: "C", profile }] }), /CONTROL_PROVIDER_UNVERIFIED/);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});
