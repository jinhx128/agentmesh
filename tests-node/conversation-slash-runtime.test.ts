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
