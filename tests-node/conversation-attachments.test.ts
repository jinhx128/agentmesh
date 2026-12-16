import assert from "node:assert/strict";
import test from "node:test";
import { ConversationAttachmentSchema, ConversationSchema } from "../packages/core/src/index.js";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os"; import path from "node:path";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { requestRuntimeService } from "../packages/runtime/src/service/client.js";
import { ConversationClient } from "../packages/sdk/src/client.js";

test("attachment metadata is scoped to a conversation and permissions are explicit", () => {
  const attachment = ConversationAttachmentSchema.parse({ id: "att", conversationId: "c", uploaderParticipantId: "user", name: "note.txt", mimeType: "text/plain", size: 4, contentHash: "a".repeat(64), source: { kind: "upload", attachmentId: "att", contentHash: "a".repeat(64) }, permissions: [{ participantId: "p", access: "read", revision: 0 }], permissionRevision: 0, createdAt: new Date().toISOString() });
  assert.equal(attachment.permissions[0].access, "read");
  assert.equal(ConversationSchema.safeParse({ schemaVersion: 1, id: "c", workspaceId: "ws", title: "t", state: "active", primaryParticipantId: "p", primaryRevision: 0, participants: [{ id: "p", profileId: "p", name: "P", responsibility: "work", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, configHash: null }], historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0, attachments: [attachment] }).success, true);
});

test("attachment metadata permissions use a conversation revision and reject unknown members", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-attachment-api-"))), workspacePath = path.join(root, "workspace"); mkdirSync(workspacePath);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => profile }), service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspacePath), created = await client.create({ workspaceId: ws.id, title: "files", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "p", name: "P", responsibility: "work", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } }] });
    const current = await client.show(ws.id, created.conversationId), participant = current.participants[0];
    const accessPath = `/api/v1/conversations/${created.conversationId}/attachment-access?workspaceId=${ws.id}`;
    const added = await client.command(ws.id, created.conversationId, { kind: "attachment.add", attachment: { id: "att-1", name: "note.txt", mimeType: "text/plain", size: 4, contentHash: "a".repeat(64), source: { kind: "upload", attachmentId: "att-1", contentHash: "a".repeat(64) }, permissions: [{ participantId: participant.id, access: "read" }] } }, "attach-1", current.revision);
    assert.deepEqual(await requestRuntimeService(service.endpoint, { path: accessPath }), { memberCount: 1, files: [{ id: "att-1", readers: [{ id: participant.id, name: "P", access: "read" }] }] });
    await assert.rejects(requestRuntimeService(service.endpoint, { path: `${accessPath}&participantId=${participant.id}` }), /ATTACHMENT_ACCESS_CLIENT_ONLY/);
    const after = await client.show(ws.id, created.conversationId); assert.equal(after.attachments?.[0].permissionRevision, 0); assert.equal(added.conversationId, created.conversationId);
    const changed = await client.command(ws.id, created.conversationId, { kind: "attachment.permissions", attachmentId: "att-1", expectedPermissionRevision: 0, permissions: [{ participantId: participant.id, access: "edit" }] }, "attach-perm", after.revision);
    assert.equal((await client.show(ws.id, created.conversationId)).attachments?.[0].permissions[0].access, "edit");
    await assert.rejects(client.command(ws.id, created.conversationId, { kind: "attachment.permissions", attachmentId: "att-1", expectedPermissionRevision: 0, permissions: [] }, "attach-stale", changed.revision), /ATTACHMENT_PERMISSION_CONFLICT/);
    await assert.rejects(client.command(ws.id, created.conversationId, { kind: "attachment.add", attachment: { id: "att-2", name: "x", mimeType: "text/plain", size: 1, contentHash: "b".repeat(64), source: { kind: "upload", attachmentId: "att-2", contentHash: "b".repeat(64) }, permissions: [{ participantId: "unknown", access: "read" }] } }, "attach-unknown", changed.revision), /ATTACHMENT_PERMISSION_SCOPE/);
    const bound = api.store.read(ws.id, created.conversationId);
    bound.providerSessionBindings.push({ workspaceId: ws.id, conversationId: created.conversationId, participantId: participant.id, channel: "control", epoch: 1, profileHash: bound.participants[0].configHash!, cwdPath: "/private/test-control", cwdDev: 1, cwdIno: 1, executionRootId: null });
    bound.revision++; await api.store.save(bound, bound.revision - 1);
    await assert.rejects(client.command(ws.id, created.conversationId, { kind: "attachment.permissions", attachmentId: "att-1", expectedPermissionRevision: 1, permissions: [] }, "revoke-implicit", bound.revision), /SESSION_REPLACEMENT_REQUIRED/);
    await client.command(ws.id, created.conversationId, { kind: "attachment.permissions", attachmentId: "att-1", expectedPermissionRevision: 1, permissions: [], replaceSessions: [{ participantId: participant.id, expectedEpoch: 1 }] }, "revoke-explicit", bound.revision);
    assert.deepEqual(await requestRuntimeService(service.endpoint, { path: accessPath }), { memberCount: 1, files: [{ id: "att-1", readers: [] }] });
    const revoked = api.store.read(ws.id, created.conversationId); assert.equal(revoked.participants[0].sessionEpoch, 2); assert.deepEqual(revoked.attachments![0].permissions, []); assert.equal(revoked.providerSessionBindings[0].epoch, 1);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("attachment.remove deletes unreferenced uploads and rejects in-use or non-upload attachments", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-attachment-remove-"))), workspacePath = path.join(root, "workspace"); mkdirSync(workspacePath);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => profile }), service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspacePath), created = await client.create({ workspaceId: ws.id, title: "remove", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "p", name: "P", responsibility: "work", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } }] });
    let current = await client.show(ws.id, created.conversationId), participant = current.participants[0];
    const permissions = [{ participantId: participant.id, access: "read" as const }];
    const upload = (id: string) => ({ id, name: `${id}.txt`, mimeType: "text/plain", size: 4, contentHash: "a".repeat(64), source: { kind: "upload", attachmentId: id, contentHash: "a".repeat(64) }, permissions });
    current = await client.command(ws.id, created.conversationId, { kind: "attachment.add", attachment: upload("att-a") }, "add-a", current.revision) && await client.show(ws.id, created.conversationId);
    current = await client.command(ws.id, created.conversationId, { kind: "attachment.add", attachment: upload("att-b") }, "add-b", current.revision) && await client.show(ws.id, created.conversationId);
    await client.command(ws.id, created.conversationId, { kind: "attachment.remove", attachmentId: "att-b" }, "remove-b", current.revision);
    current = await client.show(ws.id, created.conversationId);
    assert.deepEqual(current.attachments?.map(attachment => attachment.id), ["att-a"]);
    await assert.rejects(client.command(ws.id, created.conversationId, { kind: "attachment.remove", attachmentId: "att-b" }, "remove-missing", current.revision), /ATTACHMENT_NOT_FOUND/);
    await client.command(ws.id, created.conversationId, { kind: "attachment.add", attachment: { id: "att-c", name: "derived.txt", mimeType: "text/plain", size: 4, contentHash: "a".repeat(64), source: { kind: "derived", parentAttachmentIds: ["att-a"], operation: "extract" }, permissions } }, "add-c", current.revision);
    current = await client.show(ws.id, created.conversationId);
    await assert.rejects(client.command(ws.id, created.conversationId, { kind: "attachment.remove", attachmentId: "att-a" }, "remove-a", current.revision), /ATTACHMENT_IN_USE/);
    await assert.rejects(client.command(ws.id, created.conversationId, { kind: "attachment.remove", attachmentId: "att-c" }, "remove-c", current.revision), /ATTACHMENT_NOT_REMOVABLE/);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});
