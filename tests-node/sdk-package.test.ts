import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";

test("SDK tarball installs alone with JS/types, private discovery and real HTTP/SSE", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-sdk-pack-")));
  const project = path.join(root, "consumer"), workspace = path.join(root, "workspace"), directory = path.join(root, "runtime");
  mkdirSync(project); mkdirSync(workspace);
  let service: Awaited<ReturnType<typeof runRuntimeService>> | undefined;
  try {
    const build = spawnSync(process.execPath, ["scripts/build-sdk.mjs", "--out", path.join(root, "sdk")], { cwd: process.cwd(), encoding: "utf8" });
    assert.equal(build.status, 0, build.stderr);
    const manifest = JSON.parse(readFileSync(path.join(root, "sdk/package.json"), "utf8"));
    assert.equal(manifest.name, "@jinhx128/agentmesh-sdk"); assert.equal(manifest.private, undefined);
    assert.deepEqual(manifest.dependencies ?? {}, {});
    const pack = spawnSync("npm", ["pack", "--json", "--pack-destination", root], { cwd: path.join(root, "sdk"), encoding: "utf8" });
    assert.equal(pack.status, 0, pack.stderr);
    const tarball = JSON.parse(pack.stdout)[0].filename;
    writeFileSync(path.join(project, "package.json"), '{"type":"module","private":true}');
    const install = spawnSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", path.join(root, tarball)], { cwd: project, encoding: "utf8" });
    assert.equal(install.status, 0, install.stderr);
    const module = await import(pathToFileURL(path.join(project, "node_modules/@jinhx128/agentmesh-sdk/dist/public.js")).href);
    await assert.rejects(module.discoverService({ directory }), /SERVICE_NOT_RUNNING/);
    const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async p => p });
    service = await runRuntimeService({ directory, handler: api.handle, onStop: api.stop });
    const client = await module.discoverService({ directory, scope: "service" });
    const w = await client.openWorkspace(workspace);
    const c = await client.create({ workspaceId: w.id, title: "SDK", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "claude", name: "A", responsibility: "执行", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } }] });
    const sent = await client.send(w.id, c.conversationId, "tarball message", "tarball-send");
    const stream = client.streamEvents(w.id, c.conversationId, 1);
    assert.equal((await stream.next()).value.kind, "message.accepted"); await stream.return();
    let current = await client.show(w.id, c.conversationId);
    await client.command(w.id, c.conversationId, { kind: "message.edit", messageId: sent.messageId, text: "tarball edit" }, "tarball-edit", current.revision);
    current = await client.show(w.id, c.conversationId);
    assert.equal(current.transport.messages[0].text, "tarball edit");
    await client.command(w.id, c.conversationId, { kind: "message.cancel", messageId: sent.messageId }, "tarball-cancel", current.revision);
    assert.equal((await client.show(w.id, c.conversationId)).transport.messages[0].status, "cancelled");
    const timeline = await client.timeline(w.id, c.conversationId, undefined, 50);
    assert.deepEqual(timeline.entries.map((entry: any) => entry.type), ["system", "message", "system", "system"]);
    assert.equal(timeline.entries[0].event.notice.actor, "sdk");
    await client.send(w.id, c.conversationId, "bounded request", "sdk-execution");
    const executor = new ConversationExecutor(api, { async run() { return { state: "succeeded", text: "tool receipt", code: null, unspawned: false, startedAt: null, endedAt: null, toolResults: [{ ok: true }] }; } });
    try {
      await executor.tick(); await executor.idle(); current = await client.show(w.id, c.conversationId);
      assert.equal(current.work?.length ?? 0, 0); const execution = current.executions[0];
      await client.controlExecution(w.id, c.conversationId, { executionId: execution.id, action: "pause", expectedExecutionRevision: execution.revision }, "sdk-pause", current.revision);
      current = await client.show(w.id, c.conversationId); assert.equal(current.executions[0].state, "paused");
      await client.controlExecution(w.id, c.conversationId, { executionId: execution.id, action: "cancel", expectedExecutionRevision: current.executions[0].revision }, "sdk-cancel", current.revision);
      assert.equal((await client.show(w.id, c.conversationId)).executions[0].state, "cancelled");
    } finally { await executor.stop(); }
    const reader = await module.discoverService({ directory });
    await assert.rejects(reader.send(w.id, c.conversationId, "read cannot write"), /403/);
    writeFileSync(path.join(project, "index.ts"), 'import { ConversationClient, type Receipt, type ConversationTimelinePage, type ConversationNotice } from "@jinhx128/agentmesh-sdk";\ndeclare const c: ConversationClient;\nconst receipt: Promise<Receipt> = c.send("workspace", "conversation", "text", "request");\nconst timeline: Promise<ConversationTimelinePage> = c.timeline("workspace", "conversation");\ndeclare const notice: ConversationNotice;\nvoid receipt;void timeline;void notice.actor;\n');
    writeFileSync(path.join(project, "queue.ts"), 'import { type ConversationCommand, type MessageExecution } from "@jinhx128/agentmesh-sdk";\nconst commands: ConversationCommand[] = [{kind:"message.edit",messageId:"m",text:"updated"},{kind:"message.cancel",messageId:"m"},{kind:"message.deliver",messageId:"old"},{kind:"execution.control",executionId:"x",expectedExecutionRevision:0,action:"resume",allowance:{calls:8,durationMs:300000}}];\ndeclare const execution: MessageExecution;\nvoid execution.budget.calls;void commands;\n');
    const types = spawnSync(process.execPath, [path.join(process.cwd(), "node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--module", "nodenext", "--target", "es2022", "--skipLibCheck", "index.ts", "queue.ts"], { cwd: project, encoding: "utf8" });
    assert.equal(types.status, 0, types.stdout + types.stderr);
  } finally { await service?.close(); rmSync(root, { recursive: true, force: true }); }
});
