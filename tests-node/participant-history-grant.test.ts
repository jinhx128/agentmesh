import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";

test("invite adds an independent participant and only grants selected public history", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-history-grant-"))), workspacePath = path.join(root, "workspace"); mkdirSync(workspacePath);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => profile });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspacePath);
    const created = await client.create({ workspaceId: ws.id, title: "Grant", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "direct", name: "A", responsibility: "lead" }] });
    const message = await client.send(ws.id, created.conversationId, "public choice", "message-public");
    const invite = await client.command(ws.id, created.conversationId, { kind: "invite", participant: { profileId: "direct", name: "B", responsibility: "review", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "high" } }, grant: { selectedMessageIds: [message.messageId!], boundarySequence: message.sequence } }, "invite-1", 1);
    const value = await client.show(ws.id, created.conversationId);
    assert.equal(value.participants.length, 2); assert.notEqual(value.participants[0].id, value.participants[1].id);
    assert.equal(value.historyGrants?.length, 1); assert.deepEqual(value.historyGrants?.[0].selectedMessageIds, [message.messageId]);
    assert.equal(invite.conversationId, created.conversationId);
    await assert.rejects(client.command(ws.id, created.conversationId, { kind: "invite", participant: { profileId: "direct", name: "C", responsibility: "review" }, grant: { selectedMessageIds: ["missing"], boundarySequence: 999 } }, "invite-bad", value.revision), /INVALID_HISTORY_GRANT/);
    const after = await client.show(ws.id, created.conversationId); assert.equal(after.participants.length, 2);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});
