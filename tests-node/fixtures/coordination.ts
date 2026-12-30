import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConversationSchema, type Conversation } from "../../packages/core/src/conversations.js";
import { createConversationApi } from "../../packages/runtime/src/conversations/api.js";
import { createConversationAttachmentApi } from "../../packages/runtime/src/conversations/attachment-api.js";
import { runRuntimeService } from "../../packages/runtime/src/service/server.js";
import { ConversationClient } from "../../packages/sdk/src/client.js";

export function conversationFixture({ primaryCoordination = true, workspaceId = "workspace", instanceId = "instance" }: { primaryCoordination?: boolean; workspaceId?: string; instanceId?: string } = {}): Conversation {
  return ConversationSchema.parse({ schemaVersion: 1, id: "conversation", workspaceId, title: "coordination", state: "active", primaryParticipantId: "a", primaryRevision: 0, primaryCoordination,
    participants: ["a", "b", "c", "d"].map(id => ({ id, name: id, profileId: "p", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, configRevision: 0, configHash: "a".repeat(64), toolId: "claude-code-cli", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } })),
    historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0,
    transport: { queue: { frozen: false, reason: "none", ownerInstanceId: instanceId }, messages: [], events: [], receipts: [] } });
}

export async function coordinationFixture(run: (f: { api: ReturnType<typeof createConversationApi>; value: Conversation; client: ConversationClient; root: string }) => Promise<void>, { primaryCoordination = true, ...options }: { classifyMessages?: boolean; primaryCoordination?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-coordination-")));
  mkdirSync(path.join(root, "workspace"));
  const api = createConversationApi({ root: path.join(root, "client-v1"), ...options });
  const attachments = createConversationAttachmentApi(api);
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: async (req, res, ctx) => await attachments.handle(req, res) || await api.handle(req, res, ctx), onStart: api.start, onStop: api.stop });
  try {
    const workspace = await api.store.openWorkspace(path.join(root, "workspace"));
    const value = conversationFixture({ primaryCoordination, workspaceId: workspace.id, instanceId: service.endpoint.instanceId });
    await api.store.save(value);
    await run({ api, value, client: new ConversationClient(service.endpoint), root });
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
}
