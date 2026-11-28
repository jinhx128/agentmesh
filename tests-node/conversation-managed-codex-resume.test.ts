import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { NativeConversationRunner } from "../packages/runtime/src/conversations/native-runner.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";

// Opt-in native integration: a real Codex CLI speaks only to this loopback Responses fixture.
test("managed Codex retries a revised message in the original thread and tolerates an atomic settings save", {
  skip: process.platform !== "darwin" || !process.env.AGENTMESH_TEST_CODEX_BINARY,
}, async t => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "managed-codex-retry-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "source"), workspace = path.join(root, "work");
  for (const dir of [home, workspace]) mkdirSync(dir, { mode: 0o700 });
  const previous = process.env.CODEX_HOME, previousPath = process.env.PATH;
  process.env.CODEX_HOME = home;
  process.env.PATH = path.dirname(process.env.AGENTMESH_TEST_CODEX_BINARY!) + path.delimiter + previousPath;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; process.env.PATH = previousPath; });
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (!req.url?.endsWith("/responses")) { res.writeHead(404).end(); return; }
    calls++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const emit = (type: string, fields: object) => res.write(`data: ${JSON.stringify({ type, ...fields })}\n\n`);
    const item = { type: "message", id: `m${calls}`, role: "assistant", phase: "final_answer" };
    emit("response.created", { response: { id: `r${calls}`, model: "fixture", status: "in_progress" } });
    emit("response.output_item.added", { output_index: 0, item: { ...item, content: [] } });
    emit("response.output_item.done", { output_index: 0, item: { ...item, content: [{ type: "output_text", text: `reply-${calls}` }] } });
    emit("response.completed", { response: { id: `r${calls}`, status: "completed", model: "fixture", output: [], usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } } });
    res.end();
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); t.after(() => server.close());
  const port = (server.address() as AddressInfo).port, config = path.join(home, "config.toml");
  const initial = `model_provider="fixture"\n[model_providers.fixture]\nname="fixture"\nbase_url="http://127.0.0.1:${port}/v1"\nwire_api="responses"\nsupports_websockets=false\n`;
  writeFileSync(config, initial, { mode: 0o600 });
  const api = createConversationApi({ root: path.join(root, "client"), validateProfile: async p => p });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace);
    const profile = { toolId: "codex-cli", model: "fixture", reasoningEffort: "none" };
    const id = (await client.create({ workspaceId: ws.id, title: "Managed", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "direct", name: "A", profile }] })).conversationId!;
    const read = () => api.store.read(ws.id, id);
    const tick = async () => { await executor.tick(); await executor.idle(); };
    const sent = await client.send(ws.id, id, "hello"); await tick();
    assert.equal(calls, 1); assert.equal(read().turns?.at(-1)?.state, "succeeded");
    const bindingDir = path.join(await api.store.activityRoot(ws.id), "conversation-sessions");
    const bindingFile = path.join(bindingDir, readdirSync(bindingDir)[0], "binding.json");
    const binding = () => JSON.parse(readFileSync(bindingFile, "utf8"));
    const original = binding();
    // Simulate a changed configuration, not a changed thread or missing history.
    writeFileSync(config, initial + '\n[features]\nmemories=false\n');
    const v = read(), revised = await client.command(ws.id, id, { kind: "message.revise", messageId: sent.messageId!, expectedMessageRevision: 0,
      text: "revised hello", participantIds: [v.primaryParticipantId!], attachmentIds: [], routingVersion: 1, expectedPrimaryRevision: v.primaryRevision ?? 0 }, "edit", v.revision);
    await tick();
    const message = read().transport!.messages.find(m => m.text === "revised hello")!;
    assert.ok(revised); assert.equal(message.attempts?.at(-1)?.code, "NATIVE_BINDING_CONFIG_CHANGED");
    const retry = { kind: "retry" as const, messageId: message.id };
    const rev = read().revision;
    const {prepareBindingRetry} = await import("../packages/runtime/src/conversations/binding-retry.js");
    let confirmation: string | undefined;
    await assert.rejects(prepareBindingRetry(api.store, read(), message, undefined, {}), (e: {code: string; details?: {confirmation?: string;host?: string}}) => {
      confirmation = e.details?.confirmation;
      return e.code === "RETRY_CODEX_CONFIRM_ORIGINAL" && e.details?.host === `127.0.0.1:${port}` && !!confirmation;
    });
    assert.equal(calls, 1);
    await assert.rejects(client.command(ws.id, id, { ...retry, confirmOriginal: "0".repeat(64) }, "stale", rev), /RETRY_BINDING_STALE/);
    await client.command(ws.id, id, { ...retry, confirmOriginal: confirmation }, "retry", rev); await tick();
    assert.equal(read().turns?.at(-1)?.state, "succeeded"); assert.equal(calls, 2);
    const replacement = config + ".tmp";
    writeFileSync(replacement, readFileSync(config), { mode: 0o600 }); renameSync(replacement, config);
    await client.send(ws.id, id, "one more"); await tick();
    assert.equal(read().turns?.at(-1)?.state, "succeeded"); assert.equal(calls, 3);
    assert.equal(binding().sessionId, original.sessionId); assert.equal(binding().epoch, original.epoch);
    const receipts = path.join(await api.store.activityRoot(ws.id), "conversation-invocations");
    const modes = read().turns!.map(t => path.join(receipts, t.id + ".json")).filter(existsSync).map(f => JSON.parse(readFileSync(f, "utf8")).mode);
    assert.deepEqual(modes, ["fresh", "resume", "resume"]);
  } finally { await executor.stop(); await service.close(); }
});
