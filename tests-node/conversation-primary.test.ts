import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os"; import path from "node:path"; import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";

test("primary change and member removal are revision checked and preserve old addressed messages", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-primary-"))), workspacePath = path.join(root, "workspace"); mkdirSync(workspacePath);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => profile }), service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspacePath), created = await client.create({ workspaceId: ws.id, title: "Primary", mode: "team", primaryParticipantIndex: 0, participants: [{ profileId: "p", name: "A", responsibility: "lead", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "high" } }, { profileId: "p", name: "B", responsibility: "review", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "high" } }] });
    const old = await client.send(ws.id, created.conversationId, "old", "old"), pending = await client.show(ws.id, created.conversationId);
    await assert.rejects(client.command(ws.id, created.conversationId, { kind: "primary.set", targetParticipantId: pending.participants[1].id }, "busy", pending.revision), /PRIMARY_CHANGE_BUSY/);
    await client.command(ws.id, created.conversationId, { kind: "message.cancel", messageId: old.messageId! }, "cancel-old", pending.revision);
    const before = await client.show(ws.id, created.conversationId);
    const changed = await client.command(ws.id, created.conversationId, { kind: "primary.set", targetParticipantId: before.participants[1].id }, "primary-1", before.revision);
    const after = await client.show(ws.id, created.conversationId); assert.equal(after.primaryParticipantId, before.participants[1].id); assert.equal(after.primaryRevision, 1);
    const next = await client.send(ws.id, created.conversationId, "new", "new"); const messages = (await client.messages(ws.id, created.conversationId)).messages; assert.equal(messages.at(-1)?.sequence, 2); assert.equal(next.sequence > old.sequence, true);
    await assert.rejects(client.command(ws.id, created.conversationId, { kind: "primary.set", targetParticipantId: before.participants[0].id }, "primary-stale", before.revision), /REVISION_CONFLICT/);
    const removed = await client.command(ws.id, created.conversationId, { kind: "member.remove", participantId: before.participants[0].id, pendingMessages: { kind: "cancel" } }, "remove-1", after.revision + 1);
    const final = await client.show(ws.id, created.conversationId); assert.equal(final.participants.find(p => p.id === before.participants[0].id)?.enabled, false); assert.equal(final.primaryParticipantId, before.participants[1].id); assert.equal(removed.conversationId, created.conversationId);
    await assert.rejects(client.command(ws.id, created.conversationId, { kind: "member.remove", participantId: before.participants[1].id }, "remove-last", final.revision), /LAST_PARTICIPANT/);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});
