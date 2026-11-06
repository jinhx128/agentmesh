import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor, type ConversationTurnRunner } from "../packages/runtime/src/conversations/executor.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";

const done = (text: string) => ({ state: "succeeded" as const, text, code: null, unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
test("dispatch serializes each participant while switching primary preserves queued recipients", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-dispatch-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => profile });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  const calls: Parameters<ConversationTurnRunner["run"]>[0][] = [];
  const executor = new ConversationExecutor(api, { async run(input) { calls.push(input); if (calls.length === 1) await held; return done(`reply ${input.turn.participantId}`); } });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), created = await client.create({ workspaceId: ws.id, title: "dispatch", mode: "team", primaryParticipantIndex: 0,
      participants: ["A", "B"].map(name => ({ profileId: "direct", name, responsibility: "work", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } })) });
    const c = created.conversationId, first = await client.send(ws.id, c, "A first"), second = await client.send(ws.id, c, "A queued");
    await executor.tick(); assert.equal(calls.length, 1); assert.equal(calls[0].turn.messageId, first.messageId);
    const before = await client.show(ws.id, c), [a, b] = before.participants;
    await client.command(ws.id, c, { kind: "primary.set", targetParticipantId: b.id }, "switch", before.revision);
    await client.send(ws.id, c, "B new"); await executor.tick(); assert.equal(calls.length, 2); assert.equal(calls[1].turn.participantId, b.id);
    release(); await executor.idle(); await executor.tick(); await executor.idle();
    assert.equal(calls.length, 3); assert.equal(calls[2].turn.messageId, second.messageId); assert.equal(calls[2].turn.participantId, a.id);
    const value = api.store.read(ws.id, c); assert.equal(value.transport!.messages.filter(m => m.senderParticipantId).length, 3);
    assert.ok(value.turns!.every(turn => turn.inputMessageIds?.length));
  } finally { release(); await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
});
