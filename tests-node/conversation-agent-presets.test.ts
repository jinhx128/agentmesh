import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { requestRuntimeService } from "../packages/runtime/src/service/client.js";

test("a preset-backed member submits and freezes its complete profile without re-reading the Agent", async t => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-agent-member-"))), workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => profile });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  t.after(async () => { await service.close(); rmSync(root, { recursive: true, force: true }); });
  const client = new ConversationClient(service.endpoint), workspaceView = await client.openWorkspace(workspace);
  const research = { toolId: "claude-code-cli", model: "session-model", reasoningEffort: "medium", contextLevel: "lean" as const,
    command: "/opt/claude", args: ["-p"], env: ["ROUTE=a"] };
  const created = await client.create({ workspaceId: workspaceView.id, title: "preset", mode: "single", primaryParticipantIndex: 0,
    participants: [{ profileId: "direct", name: "研究员", sourceAgentId: "a-research", profile: research }] });
  let conversation = await client.show(workspaceView.id, created.conversationId);
  assert.equal(conversation.participants[0].name, "研究员");
  assert.equal(conversation.participants[0].sourceAgentId, "a-research");
  assert.deepEqual(conversation.participants[0].profile, research);
  const scoped = await requestRuntimeService(service.endpoint, { path: `/api/v1/conversations/${created.conversationId}?workspaceId=${workspaceView.id}&participantId=${conversation.primaryParticipantId}` }) as any;
  assert.equal(scoped.participants[0].profile.env, undefined, "member-scoped views never expose profile environment values");
  const listed = await requestRuntimeService(service.endpoint, { path: `/api/v1/conversations?participantId=${conversation.primaryParticipantId}` }) as any;
  assert.equal(listed.conversations.length, 1);
  assert.equal(listed.conversations[0].participants[0].profile.env, undefined, "member-scoped lists redact every profile environment");
  await assert.rejects(requestRuntimeService(service.endpoint, { path: `/api/v1/conversations/${created.conversationId}/events?workspaceId=${workspaceView.id}&participantId=${conversation.primaryParticipantId}` }), /EVENTS_CLIENT_ONLY/);
  await assert.rejects(requestRuntimeService(service.endpoint, { path: "/api/v1/conversations?participantId=" }), /INVALID_PARTICIPANT/);
  await assert.rejects(requestRuntimeService(service.endpoint, { path: `/api/v1/conversations/${created.conversationId}?workspaceId=${workspaceView.id}&participantId=` }), /INVALID_PARTICIPANT/);

  research.model = "changed-after-selection";
  conversation = await client.show(workspaceView.id, created.conversationId);
  assert.equal(conversation.participants[0].profile?.model, "session-model", "the member owns its submitted snapshot");

  await client.command(workspaceView.id, created.conversationId, { kind: "invite", participant: { profileId: "direct", name: "第二位研究员", sourceAgentId: "a-research", profile: research },
    grant: { boundarySequence: 0, selectedMessageIds: [] } }, "invite-same-template", conversation.revision);
  conversation = await client.show(workspaceView.id, created.conversationId);

  const reviewProfile = { toolId: "codex-cli", model: "model-b", reasoningEffort: "none", contextLevel: "full" as const,
    command: "codex", args: ["exec", "--skip-git-repo-check"], env: [] };
  await client.command(workspaceView.id, created.conversationId, { kind: "invite", participant: { profileId: "direct", name: "现场审查员", sourceAgentId: "a-review", profile: reviewProfile },
    grant: { boundarySequence: 0, selectedMessageIds: [] } }, "invite-review", conversation.revision);
  conversation = await client.show(workspaceView.id, created.conversationId);
  const review = conversation.participants.find(participant => participant.sourceAgentId === "a-review");
  assert.equal(review?.name, "现场审查员");
  assert.deepEqual(review?.profile, reviewProfile);

  const target = conversation.participants.find(participant => participant.sourceAgentId === "a-research")!;
  await client.command(workspaceView.id, created.conversationId, { kind: "member.config", participantId: target.id, expectedEpoch: target.sessionEpoch,
    name: "本次会话研究员", profile: { ...target.profile!, contextLevel: "full" as const } }, "member-config", conversation.revision);
  conversation = await client.show(workspaceView.id, created.conversationId);
  assert.equal(conversation.participants.find(participant => participant.id === target.id)?.name, "本次会话研究员");
  assert.equal(conversation.participants.find(participant => participant.id === target.id)?.pendingConfig?.profile.contextLevel, "full");

  const repeated = await client.create({ workspaceId: workspaceView.id, title: "repeated preset", mode: "team", primaryParticipantIndex: 0,
    participants: [{ profileId: "direct", name: "A", sourceAgentId: "a-review", profile: reviewProfile }, { profileId: "direct", name: "B", sourceAgentId: "a-review", profile: reviewProfile }] }, "repeated-agent");
  const repeatedView = await client.show(workspaceView.id, repeated.conversationId);
  assert.deepEqual(repeatedView.participants.map(participant => [participant.name, participant.sourceAgentId, participant.profile]), [["A", "a-review", reviewProfile], ["B", "a-review", reviewProfile]]);

  const defaulted = { toolId: "codex-cli", model: "model-c", reasoningEffort: "none", command: "codex", args: ["exec"], env: ["ROUTE=defaulted"] };
  const createdDefault = await client.create({ workspaceId: workspaceView.id, title: "default context", mode: "single", primaryParticipantIndex: 0,
    participants: [{ profileId: "direct", name: "Default", profile: defaulted as any }] });
  const defaultView = await client.show(workspaceView.id, createdDefault.conversationId);
  assert.deepEqual(defaultView.participants[0].profile, { ...defaulted, contextLevel: "full" });
  assert.deepEqual(Object.keys(defaultView.participants[0].profile!), ["toolId", "model", "reasoningEffort", "contextLevel", "command", "args", "env"],
    "stored profile key order stays hash-stable after schema parsing");
});
