import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
test("structured work creation bypasses classification and result acceptance is revision checked and idempotent", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-slash-runtime-"))), workspace = path.join(root, "workspace");
    mkdirSync(workspace);
    const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async (p) => p }), service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
    let calls = 0, classifications = 0;
    const executor = new ConversationExecutor(api, { async run() { calls++; return { state: "succeeded", code: null, text: "actual text result", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), workOutput: { text: "actual text result", disposition: "done", actions: [] } }; } }, { async classify() { classifications++; throw Error("must not classify structured command"); } });
    try {
        const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), c = (await client.create({ workspaceId: ws.id, title: "commands", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "p", name: "A", responsibility: "work", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } }] })).conversationId;
        await client.command(ws.id, c, { kind: "work.create", text: "Write a checklist", requireAcceptance: true }, "create", 0);
        await executor.tick();
        await executor.idle();
        let value = api.store.read(ws.id, c), work = value.work![0];
        assert.equal(work.goal.state, "ready_for_user");
        assert.equal(classifications, 0);
        assert.equal(calls, 1);
        const command = { kind: "work.accept" as const, workItemId: work.goal.id, expectedWorkRevision: work.goal.revision, expectedResultRevision: work.resultRevision! };
        await assert.rejects(client.command(ws.id, c, { ...command, expectedResultRevision: work.resultRevision! + 1 }, "stale", value.revision), /STALE/);
        const accepted = await client.command(ws.id, c, command, "accept", value.revision), same = await client.command(ws.id, c, command, "accept", value.revision);
        assert.deepEqual(accepted, same);
        value = api.store.read(ws.id, c);
        assert.equal(value.work![0].goal.state, "completed");
        assert.equal(value.work![0].goal.completion?.acceptedBy, "user");
        assert.equal(calls, 1);
    }
    finally {
        await executor.stop();
        await service.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("conversation resume restores only work suspended by that conversation and makes stopped work deliverable", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-resume-work-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1") });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), c = (await client.create({ workspaceId: ws.id, title: "resume", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "p", name: "A", responsibility: "work" }] })).conversationId;
    await client.command(ws.id, c, { kind: "work.create", text: "first" }, "create-first", 0);
    let value = api.store.read(ws.id, c);
    await client.command(ws.id, c, { kind: "work.create", text: "manual paused" }, "create-second", value.revision);
    await api.update(ws.id, c, value => {
      value.work![1].goal.state = "paused";
      value.transport!.messages[0].status = "succeeded";
    }, "test.fixture");
    value = api.store.read(ws.id, c);
    await client.command(ws.id, c, { kind: "pause" }, "pause", value.revision);
    value = api.store.read(ws.id, c);
    assert.deepEqual(value.work!.map(work => work.goal.state), ["paused", "paused"]);
    await client.command(ws.id, c, { kind: "resume" }, "resume", value.revision);
    value = api.store.read(ws.id, c);
    assert.deepEqual(value.work!.map(work => work.goal.state), ["active", "paused"]);
    assert.ok(value.transport!.messages.some(message => message.workItemId === value.work![0].goal.id && message.status === "queued"));
    assert.equal(value.work![0].goal.budget.chargedCalls, 0);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a proposed natural language cancellation requires a matching explicit confirmation and is idempotent", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-confirm-control-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1") }), service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), c = (await client.create({ workspaceId: ws.id, title: "cancel", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "p", name: "A", responsibility: "work" }] })).conversationId;
    await client.command(ws.id, c, { kind: "work.create", text: "report" }, "create", 0);
    await api.update(ws.id, c, value => {
      value.transport!.messages.push({ id: "cancel-proposal", sequence: 2, text: "取消这个工作", addressedParticipantIds: [value.primaryParticipantId], primaryRevision: 0, status: "needs_user_choice", intentStatus: "needs_user_choice", intentKind: "control", intentProposal: { messageId: "cancel-proposal", kind: "control", action: "work.cancel", targetWorkItemId: value.work![0].goal.id, participantIds: [value.primaryParticipantId], title: "cancel", request: "cancel", explanation: "confirm", ambiguity: "none", proposedSteps: [] } });
    }, "test.fixture");
    const value = api.store.read(ws.id, c), work = value.work![0];
    const command = { kind: "intent.resolve", messageId: "cancel-proposal", decision: "confirm_control", expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: 0 } as any;
    await assert.rejects(client.command(ws.id, c, { ...command, expectedWorkRevision: 99 }, "stale", value.revision), /WORK_REVISION_CONFLICT/);
    const first = await client.command(ws.id, c, command, "confirm", value.revision), duplicate = await client.command(ws.id, c, command, "confirm", value.revision);
    assert.deepEqual(first, duplicate);
    const result = api.store.read(ws.id, c);
    assert.equal(result.work![0].goal.state, "cancelled");
    assert.equal(result.transport!.messages.find(message => message.id === "cancel-proposal")!.intentStatus, "classified");
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("natural language result acceptance confirms the exact committed result revision", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-confirm-accept-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1") }), service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), c = (await client.create({ workspaceId: ws.id, title: "accept", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "p", name: "A", responsibility: "work" }] })).conversationId;
    await client.command(ws.id, c, { kind: "work.create", text: "report", requireAcceptance: true }, "create", 0);
    await api.update(ws.id, c, value => {
      const work = value.work![0]; work.goal.state = "ready_for_user"; work.resultMessageId = "result"; work.resultRevision = 1; work.tasks[0].state = "done";
      value.transport!.messages[0].status = "succeeded";
      value.transport!.messages.push({ id: "result", sequence: 2, text: "actual committed result fixture", senderParticipantId: value.primaryParticipantId, addressedParticipantIds: [value.primaryParticipantId], primaryRevision: 0, status: "succeeded", inputMessageIds: [work.authority.originMessageId!] });
      value.transport!.messages.push({ id: "accept-proposal", sequence: 3, text: "采纳这份成果", addressedParticipantIds: [value.primaryParticipantId], primaryRevision: 0, status: "needs_user_choice", intentStatus: "needs_user_choice", intentKind: "control", intentProposal: { messageId: "accept-proposal", kind: "control", action: "work.accept", targetWorkItemId: work.goal.id, participantIds: [value.primaryParticipantId], title: "accept", request: "accept", explanation: "confirm exact result", ambiguity: "none", proposedSteps: [] } });
    }, "test.fixture");
    const value = api.store.read(ws.id, c), work = value.work![0], command: any = { kind: "intent.resolve", messageId: "accept-proposal", decision: "confirm_control", expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: 0, expectedResultRevision: 1 };
    await assert.rejects(client.command(ws.id, c, { ...command, expectedResultRevision: 2 }, "stale", value.revision), /WORK_ACCEPT_STALE/);
    await client.command(ws.id, c, command, "accept", value.revision);
    const result = api.store.read(ws.id, c);
    assert.equal(result.work![0].goal.completion?.acceptedBy, "user");
    assert.equal(result.transport!.messages.find(message => message.id === "accept-proposal")!.intentStatus, "classified");
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});
