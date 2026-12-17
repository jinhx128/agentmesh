import { createLegacyConversation } from './helpers/legacy-conversation.js';
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { prepareConversationProvider } from "../packages/runtime/src/conversations/provider.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { NativeConversationRunner } from "../packages/runtime/src/conversations/native-runner.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { allowFixtureWrites } from "../packages/runtime/src/conversations/native/boundary.js";
import { installFakeNativeCli } from "./fixtures/fake-native-cli.js";
// Fake CLIs record their calls in fixture directories under the system temporary directory.
allowFixtureWrites(os.tmpdir());

async function until(check: () => boolean) {
  const deadline = Date.now() + 8000;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(check(), "fixture did not reach the cancellation boundary");
}

async function fixture(tool: string, body: (f: {
  root: string; api: ReturnType<typeof createConversationApi>; client: ConversationClient; executor: ConversationExecutor;
  workspaceId: string; conversationId: string; send: (text: string) => Promise<void>; cancel: () => Promise<void>; bindingFile: () => string;
}) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-cancel-resume-"))), oldPath = process.env.PATH;
  mkdirSync(root + "/bin"); mkdirSync(root + "/workspace");
  installFakeNativeCli(root + "/bin", tool as "codex-cli" | "claude-code-cli" | "opencode-cli", root);
  process.env.PATH = root + "/bin" + path.delimiter + oldPath;
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const c = (await createLegacyConversation(api, client, { workspaceId: ws.id, title: "cancel", mode: "single", primaryParticipantIndex: 0,
      participants: [{ profileId: "direct", name: "A", profile: { toolId: tool, model: "test", reasoningEffort: "none" } }] })).conversationId;
    const send = async (text: string) => { await client.send(ws.id, c, text); await executor.tick(); if (text !== "CANCEL_CURRENT") await executor.idle(); };
    const cancel = async () => {
      await until(() => existsSync(root + "/active"));
      const v = api.store.read(ws.id, c), execution = v.executions!.at(-1)!;
      await client.command(ws.id, c, { kind: "execution.control", executionId: execution.id, expectedExecutionRevision: execution.revision, action: "cancel" }, "cancel", v.revision);
      await executor.tick(); await executor.idle();
      assert.equal(api.store.read(ws.id, c).turns!.at(-1)!.state, "cancelled");
    };
    const bindingFile = () => {
      const dir = root + "/client-v1/activity/" + ws.id + "/conversation-sessions";
      return path.join(dir, readdirSync(dir)[0], "binding.json");
    };
    await body({ root, api, client, executor, workspaceId: ws.id, conversationId: c, send, cancel, bindingFile });
  } finally { await executor.stop(); await service.close(); process.env.PATH = oldPath; rmSync(root, { recursive: true, force: true }); }
}

for (const tool of ["claude-code-cli", "opencode-cli"]) test(tool + " preserves the original session across identical atomic config saves and refuses a changed service route", () => fixture(tool, async f => {
  const savedHome = process.env.HOME; process.env.HOME = f.root;
  try {
    const file = path.join(f.root, tool === "claude-code-cli" ? ".claude/settings.json" : ".config/opencode/opencode.json");
    mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, "{}"); await f.send("SEED_MEMORY");
    const prior = JSON.parse(readFileSync(f.bindingFile(), "utf8"));
    writeFileSync(file + ".new", "{}"); renameSync(file + ".new", file); await f.send("FOLLOW_UP");
    assert.equal(f.api.store.read(f.workspaceId, f.conversationId).turns!.at(-1)!.state, "succeeded");
    const calls = readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").map(l => JSON.parse(l));
    assert.equal(calls.length, 2); assert.equal(calls[1].id, prior.sessionId); assert.equal(calls[1].resumed, true); assert.equal(calls[1].seed, true);
    writeFileSync(file, tool === "claude-code-cli" ? '{"env":{"ANTHROPIC_BASE_URL":"https://other.invalid"}}' : '{"provider":{"other":{}}}'); await f.send("SHOULD_NOT_RUN");
    const last = f.api.store.read(f.workspaceId, f.conversationId).transport!.messages.at(-1)!.attempts!.at(-1)!;
    assert.equal(last.code, "NATIVE_BINDING_CONFIG_CHANGED"); assert.equal(last.unspawned, true);
    assert.equal(readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").length, 2);
  } finally { if(savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome; }
}));

for (const tool of ["claude-code-cli", "codex-cli", "opencode-cli"]) for (const first of [false, true]) {
  test(`${tool} ${first ? "first" : "resumed"} cancelled turn keeps the same session for the next new message`, () => fixture(tool, async f => {
    if (!first) await f.send("SEED_MEMORY");
    const receipt = !first ? readFileSync(path.join(path.dirname(f.bindingFile()), "context-delivery.json"), "utf8") : undefined;
    await f.send("CANCEL_CURRENT"); await f.cancel();
    const before = JSON.parse(readFileSync(f.bindingFile(), "utf8"));
    if (receipt) assert.equal(readFileSync(path.join(path.dirname(f.bindingFile()), "context-delivery.json"), "utf8"), receipt, "cancellation must not acknowledge context delivery");
    await f.send("FOLLOW_UP");
    const v = f.api.store.read(f.workspaceId, f.conversationId);
    assert.equal(v.turns!.at(-1)!.state, "succeeded");
    const calls = readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(new Set(calls.map(call => call.id)).size, 1);
    assert.equal(calls.at(-1).resumed, true);
    assert.equal(calls.filter(call => call.current === "CANCEL_CURRENT").length, 1, "cancelled request must never replay");
    if (!first) assert.equal(calls.at(-1).seed, true);
    const after = JSON.parse(readFileSync(f.bindingFile(), "utf8"));
    assert.equal(before.sessionId, after.sessionId); assert.equal(before.epoch, after.epoch);
    assert.equal(v.participants[0].sessionEpoch, 1);
  }));
}

test("resuming that reports another session ID fails before the prompt and leaves the binding blocked", () => fixture("codex-cli", async f => {
  await f.send("SEED_MEMORY");
  writeFileSync(f.root + "/wrong-id", "yes");
  await f.send("FOLLOW_UP");
  assert.equal(f.api.store.read(f.workspaceId, f.conversationId).turns!.at(-1)!.state, "failed");
  assert.equal(JSON.parse(readFileSync(f.bindingFile(), "utf8")).state, "blocked");
  await f.send("AGAIN");
  assert.equal(f.api.store.read(f.workspaceId, f.conversationId).turns!.at(-1)!.state, "failed");
  assert.equal(readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").length, 1, "no prompt goes to a session that is not the member's");
}));

test("a first call cancelled before its CLI named a session leaves nothing to resume, so the next message starts one", () => fixture("claude-code-cli", async f => {
  writeFileSync(f.root + "/no-init", "yes");
  await f.send("CANCEL_CURRENT"); await f.cancel();
  assert.equal(f.api.store.read(f.workspaceId, f.conversationId).transport!.messages.at(-1)!.attempts!.at(-1)!.code, "CANCELLED_SESSION_UNCONFIRMED");
  rmSync(f.root + "/no-init");
  await f.send("FOLLOW_UP");
  assert.equal(f.api.store.read(f.workspaceId, f.conversationId).turns!.at(-1)!.state, "succeeded");
  const calls = readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(calls.map(c => [c.current, c.resumed]), [["CANCEL_CURRENT", false], ["FOLLOW_UP", false]]);
}));

for (const tool of ["claude-code-cli", "codex-cli", "opencode-cli"]) test(`${tool} missing original session reports the cause without fresh fallback`, () => fixture(tool, async f => {
  await f.send("SEED_MEMORY"); writeFileSync(f.root + "/missing", "yes");
  await f.send("FOLLOW_UP");
  const value = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal(value.turns!.at(-1)!.state, "failed");
  assert.equal(value.transport!.messages.filter(m => !m.senderParticipantId).at(-1)!.attempts!.at(-1)!.code, "NATIVE_SESSION_UNAVAILABLE");
  assert.equal(readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").length, 1);
  assert.equal(value.participants[0].sessionEpoch, 1);
}));

for (const missing of [false, true]) test(`OpenCode 2 confirmed timeout ${missing ? "rejects a missing native session" : "resumes the exact previous session"} before sending another prompt`, () => fixture("opencode-cli", async f => {
  await f.send("SEED_MEMORY");
  const native = new NativeConversationRunner(f.api);
  const short = new ConversationExecutor(f.api, { async run(input) {
    // The runner re-reads the request before spawning, so the short budget must be persisted, not
    // only changed on this turn's snapshot.
    await f.api.update(f.workspaceId, f.conversationId, value => {
      const execution = value.executions!.find(e => e.id === input.turn.executionId);
      if (execution) execution.budget.maxDurationMs = 1500;
    }, "fixture.short-budget");
    return native.run(input);
  } });
  try {
    await f.client.send(f.workspaceId, f.conversationId, "CANCEL_CURRENT");
    await short.tick(); await short.idle();
    const read = () => f.api.store.read(f.workspaceId, f.conversationId);
    const attempt = read().transport!.messages.find(m => m.text === "CANCEL_CURRENT")!.attempts!.at(-1)!;
    assert.equal(attempt.code, "timeout"); assert.equal(attempt.unspawned, false);
    const before = JSON.parse(readFileSync(f.bindingFile(), "utf8")); assert.equal(before.state, "ready", "a timed-out call whose process exited keeps its session");
    if (missing) writeFileSync(f.root + "/missing", "yes");
    await f.send("FOLLOW_UP");
    const last = read().transport!.messages.find(m => m.text === "FOLLOW_UP")!.attempts!.at(-1)!;
    assert.equal(last.state, missing ? "failed" : "succeeded");
    if (missing) assert.equal(last.code, "NATIVE_SESSION_UNAVAILABLE");
    const calls = readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(calls.map(c => c.current), missing ? ["SEED_MEMORY", "CANCEL_CURRENT"] : ["SEED_MEMORY", "CANCEL_CURRENT", "FOLLOW_UP"]);
    assert.ok(calls.every(c => c.id === before.sessionId));
    if (missing) {
      assert.equal(JSON.parse(readFileSync(f.bindingFile(), "utf8")).lastAttemptId, before.lastAttemptId);
      const v = read(), message = v.transport!.messages.find(m => m.text === "FOLLOW_UP")!, attempt = message.attempts!.at(-1)!;
      await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: message.id }, "retry-while-deciding", v.revision), /SESSION_DECISION_PENDING/);
      rmSync(f.root + "/missing");
      await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: v.participants[0].id, messageId: message.id,
        attemptId: attempt.id, expectedEpoch: attempt.epoch, decision: "cancel" }, "cancel-missing-session", read().revision);
      await f.executor.tick(); await f.executor.idle();
      assert.equal(read().transport!.messages.find(m => m.id === message.id)!.status, "cancelled");
      await f.send("FOLLOW_UP");
      const retried = readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
      assert.deepEqual(retried.map(c => c.current), ["SEED_MEMORY", "CANCEL_CURRENT", "FOLLOW_UP"]);
      assert.equal(retried.at(-1).id, before.sessionId); assert.equal(retried.at(-1).resumed, true);
    }
  } finally { await short.stop(); }
}));
