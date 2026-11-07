import assert from "node:assert/strict";
import test from "node:test";
import { ConversationSchema } from "@agentmesh/core";
import { classifyConversationIntent, workGoalForProposal } from "../packages/runtime/src/conversations/intent.js";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os"; import path from "node:path";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
const conversation = ConversationSchema.parse({ schemaVersion: 1, id: "c", workspaceId: "w", title: "t", state: "active", primaryParticipantId: "a", primaryRevision: 0, participants: [{ id: "a", profileId: "p", name: "A", responsibility: "lead", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, configHash: null }], historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0 });
test("intent classifier separates chat, explicit work and ambiguity", () => { assert.equal(classifyConversationIntent(conversation, "m1", "你好").kind, "chat"); const work = classifyConversationIntent(conversation, "m2", "请修复登录接口并给出验证结果"); assert.equal(work.kind, "work.create"); assert.deepEqual(work.participantIds, ["a"]); assert.equal(classifyConversationIntent(conversation, "m3", "刚才那个").ambiguity, "needs_user_choice"); const overlay = workGoalForProposal(work, "c", "a"); assert.equal(overlay.goal.id, overlay.authority.id); });

test("intent submit persists one canonical work item and ambiguity does not create work", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-intent-api-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1") }); const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try { const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), created = await client.create({ workspaceId: ws.id, title: "intent", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "p", name: "A", responsibility: "lead" }] });
    const c = created.conversationId, first = await client.command(ws.id, c, { kind: "intent.submit", text: "请修复登录接口" }, "intent-1", 0), value = api.store.read(ws.id, c); assert.equal(first.conversationId, c); assert.equal(value.work?.length, 1); assert.equal(value.work?.[0].authority.originMessageId, first.messageId);
    await client.command(ws.id, c, { kind: "intent.submit", text: "刚才那个" }, "intent-2", value.revision); assert.equal(api.store.read(ws.id, c).work?.length, 1);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});
