import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";

test("CLI controls a message execution and legacy direct delivery keeps the original recipient and unknown fence", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-message-clients-"))), workspace = path.join(root, "workspace"), directory = path.join(root, "runtime"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async p => p });
  const service = await runRuntimeService({ directory, handler: api.handle, onStart: api.start, onStop: api.stop }), client = new ConversationClient(service.endpoint);
  const cli = (args: string[]) => new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(process.cwd(), "dist-node/packages/cli/src/cli.js"), "conversations", ...args], { cwd: workspace, env: { ...process.env, AGENTMESH_RUNTIME_DIRECTORY: directory }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = ""; child.stdout.on("data", c => out += c); child.stderr.on("data", c => err += c); child.once("error", reject); child.once("close", code => resolve({ code, out, err }));
  });
  const executor = new ConversationExecutor(api, { async run() { return { state: "succeeded", text: "tool receipt", code: null, unspawned: false, startedAt: null, endedAt: null, toolResults: [{ ok: true }] }; } });
  try {
    const ws = await client.openWorkspace(workspace), c = (await client.create({ workspaceId: ws.id, title: "messages", mode: "team", primaryParticipantIndex: 0,
      participants: ["A", "B"].map(name => ({ profileId: "direct", name, responsibility: "member", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } })) })).conversationId;
    await client.send(ws.id, c, "hello", "message"); await executor.tick(); await executor.idle();
    let current = await client.show(ws.id, c), execution = current.executions![0];
    const base = ["execution", c, "--workspace-id", ws.id, "--execution-id", execution.id, "--expected-revision", String(current.revision), "--action", "pause", "--json"];
    assert.equal((await cli(base)).code, 2);
    const args = [...base, "--execution-revision", String(execution.revision), "--request-id", "cli-pause"];
    const paused = await cli(args); assert.equal(paused.code, 0, paused.err);
    assert.deepEqual(JSON.parse((await cli(args)).out), JSON.parse(paused.out));
    current = await client.show(ws.id, c); assert.equal(current.executions![0].state, "paused"); execution = current.executions![0];
    await client.controlExecution(ws.id, c, { executionId: execution.id, action: "cancel", expectedExecutionRevision: execution.revision }, "cancel", current.revision);
    await api.update(ws.id, c, v => {
      const a = v.participants[0].id; v.primaryParticipantId = v.participants[1].id; v.primaryRevision++;
      for (const id of ["legacy", "unknown-legacy"]) v.transport!.messages.push({ id, text: "original request", sequence: v.transport!.messages.length + 1, addressedParticipantIds: [a], primaryRevision: 0, status: "failed", intentStatus: "failed", classificationAttempts: [{ id: `attempt-${id}`, state: id === "legacy" ? "failed" : "unknown", code: "OLD", startedAt: new Date().toISOString(), endedAt: null }] });
    }, "test.legacy");
    current = await client.show(ws.id, c);
    await client.deliverMessage(ws.id, c, "legacy", "deliver-original", current.revision);
    current = await client.show(ws.id, c); const legacy = current.transport!.messages.find(m => m.id === "legacy")!;
    assert.equal(legacy.status, "queued"); assert.equal(legacy.intentStatus, undefined); assert.deepEqual(legacy.addressedParticipantIds, [current.participants[0].id]);
    await assert.rejects(client.deliverMessage(ws.id, c, "unknown-legacy", "refuse-unknown", current.revision), /WAITING_RECONCILE/);
  } finally { await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
});
