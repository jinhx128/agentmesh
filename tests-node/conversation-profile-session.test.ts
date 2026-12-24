import { createLegacyConversation } from "./helpers/legacy-conversation.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { NativeConversationRunner, preSendSessionGone } from "../packages/runtime/src/conversations/native-runner.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { allowFixtureWrites } from "../packages/runtime/src/conversations/native/boundary.js";
import { installFakeNativeCli, type FakeCliOptions } from "./fixtures/fake-native-cli.js";
allowFixtureWrites(os.tmpdir());

type Tool = "codex-cli" | "claude-code-cli" | "opencode-cli";

function findNamed(dir: string, name: string): string | undefined {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === name) return file;
    if (entry.isDirectory()) { const found = findNamed(file, name); if (found) return found; }
  }
  return undefined;
}
async function fixture(tool: Tool, options: FakeCliOptions, body: (f: {
  root: string; api: ReturnType<typeof createConversationApi>; client: ConversationClient; executor: ConversationExecutor;
  workspaceId: string; conversationId: string; memberId: string;
  send: (text: string) => Promise<void>;
  configure: (profile: { toolId: string; model: string; reasoningEffort: string }) => Promise<void>;
  decide: (text: string, decision: "replace" | "cancel") => Promise<{ messageId: string; attemptId: string }>;
  calls: () => Array<{ id: string; resumed: boolean; current: string; seed: boolean; input: string }>;
}) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-profile-session-"))), oldPath = process.env.PATH;
  mkdirSync(root + "/bin"); mkdirSync(root + "/workspace");
  installFakeNativeCli(root + "/bin", tool, root, options);
  process.env.PATH = root + "/bin" + path.delimiter + oldPath;
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const profile = tool === "opencode-cli"
      ? { toolId: tool, model: "p1/test", reasoningEffort: "high" }
      : { toolId: tool, model: "test", reasoningEffort: "high" };
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "profile", mode: "single", primaryParticipantIndex: 0,
      participants: [{ profileId: "direct", name: "A", profile }] });
    const initial = api.store.read(ws.id, created.conversationId);
    const send = async (text: string) => { await client.send(ws.id, created.conversationId, text); await executor.tick(); await executor.idle(); };
    const configure = async (next: { toolId: string; model: string; reasoningEffort: string }) => {
      const value = api.store.read(ws.id, created.conversationId);
      await client.command(ws.id, created.conversationId, { kind: "member.config", participantId: initial.primaryParticipantId, profile: next }, randomUUID(), value.revision);
    };
    const decide = async (text: string, decision: "replace" | "cancel") => {
      const value = api.store.read(ws.id, created.conversationId);
      const message = value.transport!.messages.find(item => item.text === text)!;
      const attempt = message.attempts!.at(-1)!;
      await client.command(ws.id, created.conversationId, { kind: "sessionDecision.answer", participantId: initial.primaryParticipantId,
        messageId: message.id, attemptId: attempt.id, expectedEpoch: attempt.epoch, decision }, randomUUID(), value.revision);
      await executor.tick(); await executor.idle();
      return { messageId: message.id, attemptId: attempt.id };
    };
    const calls = () => readFileSync(root + "/calls.jsonl", "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    await body({ root, api, client, executor, workspaceId: ws.id, conversationId: created.conversationId, memberId: initial.primaryParticipantId,
      send, configure, decide, calls });
  } finally { await executor.stop(); await service.close(); process.env.PATH = oldPath; rmSync(root, { recursive: true, force: true }); }
}

for (const tool of ["codex-cli", "claude-code-cli", "opencode-cli"] as const) {
  test(`${tool} switches model and effort in the same native session`, () => fixture(tool, { models: ["p1/test", "p1/fixture", "p2/other"] }, async f => {
    await f.send("SEED_MEMORY");
    const next = tool === "opencode-cli" ? { toolId: tool, model: "p1/fixture", reasoningEffort: "low" } : { toolId: tool, model: "fixture", reasoningEffort: "low" };
    await f.configure(next);
    await f.send("FOLLOW_UP");
    const value = f.api.store.read(f.workspaceId, f.conversationId), member = value.participants[0];
    assert.equal(value.turns!.at(-1)!.state, "succeeded");
    assert.equal(member.sessionEpoch, 1);
    assert.deepEqual(member.profile, { ...next, contextLevel: "full" });
    const calls = f.calls();
    assert.equal(calls.length, 2);
    assert.equal(calls[0].id, calls[1].id, "same native session");
    assert.equal(calls[1].resumed, true);
    assert.equal(calls[1].seed, true);
  }));
}

test("OpenCode refuses a cross-provider model switch and only creates a new session after confirmation", () => fixture("opencode-cli", { models: ["p1/test", "p1/fixture", "p2/other"] }, async f => {
  await f.send("SEED_MEMORY");
  await f.configure({ toolId: "opencode-cli", model: "p2/other", reasoningEffort: "low" });
  await f.send("SWITCH_PROVIDER");
  let value = f.api.store.read(f.workspaceId, f.conversationId);
  const message = value.transport!.messages.find(item => item.text === "SWITCH_PROVIDER")!;
  const failed = message.attempts!.at(-1)!;
  assert.equal(value.turns!.at(-1)!.state, "failed");
  assert.equal(failed.code, "NATIVE_PROFILE_SWITCH_UNSUPPORTED");
  assert.equal(failed.unspawned, true);
  assert.equal(f.calls().length, 1, "other provider's history must not be sent");
  assert.equal(value.participants[0].sessionEpoch, 1);
  const { messageId, attemptId } = await f.decide("SWITCH_PROVIDER", "replace");
  value = f.api.store.read(f.workspaceId, f.conversationId);
  const done = value.transport!.messages.find(item => item.id === messageId)!;
  assert.equal(done.status, "succeeded");
  assert.deepEqual(done.attempts?.map(item => item.state), ["failed", "succeeded"]);
  assert.equal(value.participants[0].sessionEpoch, 2);
  assert.equal(value.participants[0].profile?.model, "p2/other");
  const calls = f.calls();
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].id, calls[1].id, "new native session");
  assert.equal(calls[1].resumed, false);
  assert.equal(calls[1].current, "SWITCH_PROVIDER");
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: f.memberId,
    messageId, attemptId, expectedEpoch: 1, decision: "replace" }, randomUUID(), value.revision), /SESSION_DECISION_NOT_FOUND/);
}));

for (const tool of ["codex-cli", "claude-code-cli", "opencode-cli"] as const) {
  test(`${tool} asks before replacing a missing native session and continues the same message`, () => fixture(tool, { models: ["p1/test", "p1/fixture"] }, async f => {
    await f.send("SEED_MEMORY");
    const oldSession = f.calls()[0].id;
    writeFileSync(f.root + "/missing", "yes");
    await f.send("FOLLOW_UP");
    let value = f.api.store.read(f.workspaceId, f.conversationId);
    const message = value.transport!.messages.find(item => item.text === "FOLLOW_UP")!;
    assert.equal(message.status, "failed");
    assert.equal(message.attempts!.at(-1)!.code, "NATIVE_SESSION_UNAVAILABLE");
    assert.equal(f.calls().length, 1, "no fresh fallback and no duplicate prompt");
    assert.ok(value.transport!.events.some(event => event.kind === "session.decision.pending"));
    const { messageId } = await f.decide("FOLLOW_UP", "replace");
    value = f.api.store.read(f.workspaceId, f.conversationId);
    assert.equal(value.transport!.messages.find(item => item.id === messageId)!.status, "succeeded");
    assert.equal(value.participants[0].sessionEpoch, 2);
    const calls = f.calls();
    assert.equal(calls.length, 2);
    assert.notEqual(calls[1].id, oldSession);
    assert.equal(calls[1].resumed, false);
    assert.equal(calls[1].current, "FOLLOW_UP");
  }));
}

test("OpenCode compares against the accepted provider after rejected attempts and a restored configuration", () => fixture("opencode-cli", { models: ["p1/test", "p1/fixture", "p2/other"] }, async f => {
  await f.send("SEED_MEMORY");
  const oldSession = f.calls()[0].id;
  await f.configure({ toolId: "opencode-cli", model: "p2/other", reasoningEffort: "low" });
  await f.send("SWITCH_A");
  let value = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal(value.turns!.at(-1)!.state, "failed");
  assert.equal(value.transport!.messages.find(item => item.text === "SWITCH_A")!.attempts!.at(-1)!.code, "NATIVE_PROFILE_SWITCH_UNSUPPORTED");
  // Declining restores p1 and the session stays usable; a repeated p2 attempt is still refused.
  await f.decide("SWITCH_A", "cancel");
  value = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal(value.participants[0].profile?.model, "p1/test");
  await f.configure({ toolId: "opencode-cli", model: "p2/other", reasoningEffort: "low" });
  await f.send("SWITCH_B");
  value = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal(value.transport!.messages.find(item => item.text === "SWITCH_B")!.attempts!.at(-1)!.code, "NATIVE_PROFILE_SWITCH_UNSUPPORTED");
  assert.equal(f.calls().length, 1, "rejected attempts never send the old session to another provider");
  await f.decide("SWITCH_B", "replace");
  value = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal(value.participants[0].sessionEpoch, 2);
  assert.equal(f.calls().length, 2);
  assert.notEqual(f.calls()[1].id, oldSession);
  // Once p2 has been accepted, a later attempt to move that new binding back to p1 is refused too.
  await f.configure({ toolId: "opencode-cli", model: "p1/test", reasoningEffort: "low" });
  await f.send("BACK_P1");
  value = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal(value.transport!.messages.find(item => item.text === "BACK_P1")!.attempts!.at(-1)!.code, "NATIVE_PROFILE_SWITCH_UNSUPPORTED");
  assert.equal(f.calls().length, 2);
}));

test("a configuration proven by a successful session does not offer rolling back when a later session is lost", () => fixture("codex-cli", {}, async f => {
  await f.send("SEED_MEMORY");
  await f.configure({ toolId: "codex-cli", model: "fixture", reasoningEffort: "low" });
  await f.send("FIRST_B");
  const value = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal(value.participants[0].profile?.model, "fixture");
  writeFileSync(f.root + "/missing", "yes");
  await f.send("LOST_LATER");
  const failed = f.api.store.read(f.workspaceId, f.conversationId);
  const pending = failed.transport!.events.filter(event => event.kind === "session.decision.pending").at(-1)!;
  assert.equal(pending.payload.previousConfig, undefined, "a configuration already proven usable is not rolled back");
  const view = await f.client.show(f.workspaceId, f.conversationId);
  assert.equal(view.sessionDecisions?.length, 1);
  assert.equal(view.sessionDecisions![0].previousConfig, undefined);
  await f.decide("LOST_LATER", "cancel");
  const cancelled = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal(cancelled.participants[0].profile?.model, "fixture");
  assert.equal(cancelled.transport!.messages.find(item => item.text === "LOST_LATER")!.status, "cancelled");
}));

test("OpenCode restores the tool-default effort when switching from high to none in the same session", () => fixture("opencode-cli", { models: ["p1/test"] }, async f => {
  await f.send("FIRST");
  const snapshot = findNamed(f.root, "acp-defaults.json");
  assert.ok(snapshot);
  const saved = JSON.parse(readFileSync(snapshot!, "utf8"));
  assert.equal(saved.entries["opencode-cli"]["p1/test"]["agentmesh"].effort, "default", "the snapshot is bound to the selected model and agent");
  await f.configure({ toolId: "opencode-cli", model: "p1/test", reasoningEffort: "none" });
  await f.send("SECOND");
  const value = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal(value.turns!.at(-1)!.state, "succeeded");
  assert.equal(f.calls().length, 2);
  assert.equal(f.calls()[0].id, f.calls()[1].id);
  const configs = readFileSync(f.root + "/config.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
  const efforts = configs.filter(item => item.configId === "effort").map(item => item.value);
  assert.ok(efforts.includes("high"));
  assert.equal(efforts.at(-1), "default", "the resumed session is explicitly reset to the tool default");
}));

test("a missing OpenCode agent keeps its explanatory failure code instead of degrading to a generic provider error", () => fixture("opencode-cli", { models: ["p1/test"] }, async f => {
  writeFileSync(f.root + "/no-agent", "yes");
  await f.send("HELLO");
  const value = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal(value.turns!.at(-1)!.state, "failed");
  assert.equal(value.transport!.messages.at(-1)!.attempts!.at(-1)!.code, "OPENCODE_AGENT_UNAVAILABLE");
  assert.equal(existsSync(f.root + "/calls.jsonl"), false, "no prompt reached the CLI");
}));

test("Claude tool activity followed by missing-session stderr is never treated as an absent session", () => fixture("claude-code-cli", {}, async f => {
  await f.send("SEED_MEMORY");
  writeFileSync(f.root + "/late-missing", "yes");
  await f.send("LATE_MISSING");
  const value = f.api.store.read(f.workspaceId, f.conversationId);
  const attempt = value.transport!.messages.find(item => item.text === "LATE_MISSING")!.attempts!.at(-1)!;
  assert.equal(value.turns!.at(-1)!.state, "failed");
  assert.notEqual(attempt.code, "NATIVE_SESSION_UNAVAILABLE");
  assert.equal(attempt.unspawned, false);
  assert.notEqual(attempt.startedAt, null);
  assert.equal(value.transport!.events.some(event => event.kind === "session.decision.pending"), false);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length, 0);
}));

test("saving a new configuration supersedes a pending choice while repeating the same pending configuration is idempotent", () => fixture("codex-cli", {}, async f => {
  await f.send("SEED_MEMORY");
  await f.configure({ toolId: "codex-cli", model: "fixture", reasoningEffort: "low" });
  let value = f.api.store.read(f.workspaceId, f.conversationId), member = value.participants[0];
  const pending = member.pendingConfig!;
  await f.configure({ toolId: "codex-cli", model: "fixture", reasoningEffort: "low" });
  value = f.api.store.read(f.workspaceId, f.conversationId); member = value.participants[0];
  assert.deepEqual(member.pendingConfig, pending, "saving the same pending configuration changes nothing");
  writeFileSync(f.root + "/missing", "yes");
  await f.send("WAIT_CHOICE");
  value = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length, 1);
  // Saving a different configuration supersedes the pending choice and invalidates the old answer.
  const message = value.transport!.messages.find(item => item.text === "WAIT_CHOICE")!;
  const attempt = message.attempts!.at(-1)!;
  await f.configure({ toolId: "codex-cli", model: "test", reasoningEffort: "high" });
  value = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal(value.participants[0].pendingConfig?.profile.model, "test");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length, 0);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: member.id,
    messageId: message.id, attemptId: attempt.id, expectedEpoch: attempt.epoch, decision: "replace" }, randomUUID(), value.revision), /SESSION_DECISION_NOT_PENDING/);
}));

test("declining a new session restores the previous configuration and cancels only this delivery", () => fixture("codex-cli", {}, async f => {
  await f.send("SEED_MEMORY");
  const oldSession = f.calls()[0].id;
  await f.configure({ toolId: "codex-cli", model: "fixture", reasoningEffort: "low" });
  writeFileSync(f.root + "/missing", "yes");
  await f.send("FOLLOW_UP");
  let value = f.api.store.read(f.workspaceId, f.conversationId), member = value.participants[0];
  assert.equal(member.profile?.model, "fixture");
  const pending = value.transport!.events.find(event => event.kind === "session.decision.pending")!;
  assert.equal((pending.payload.previousConfig as any)?.profile.model, "test");
  const failedMessage = value.transport!.messages.find(item => item.text === "FOLLOW_UP")!;
  const previousRevision = member.configRevision;
  const { messageId, attemptId } = await f.decide("FOLLOW_UP", "cancel");
  value = f.api.store.read(f.workspaceId, f.conversationId); member = value.participants[0];
  const message = value.transport!.messages.find(item => item.id === messageId)!;
  assert.equal(message.status, "cancelled");
  assert.equal(message.deliveries?.find(item => item.turnId === attemptId)?.state, "cancelled");
  assert.equal(message.attempts?.find(item => item.id === attemptId)?.state, "cancelled");
  assert.equal(member.profile?.model, "test");
  assert.equal(member.profile?.reasoningEffort, "high");
  assert.ok((member.configRevision ?? 0) > (previousRevision ?? 0), "restore advances the configuration revision");
  assert.equal(member.sessionEpoch, 1);
  assert.equal(f.calls().length, 1, "declining must not create a native session");
  assert.equal(failedMessage.id, messageId);
  // The original session is still usable once the temporary cause is gone.
  rmSync(f.root + "/missing");
  await f.send("FOLLOW_UP");
  value = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal(value.turns!.at(-1)!.state, "succeeded");
  const calls = f.calls();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].id, oldSession);
  assert.equal(calls[1].resumed, true);
}));

test("a message without a prior configuration still cancels without creating a session", () => fixture("claude-code-cli", {}, async f => {
  await f.send("SEED_MEMORY");
  writeFileSync(f.root + "/missing", "yes");
  await f.send("FOLLOW_UP");
  await f.decide("FOLLOW_UP", "cancel");
  const value = f.api.store.read(f.workspaceId, f.conversationId);
  const message = value.transport!.messages.find(item => item.text === "FOLLOW_UP")!;
  assert.equal(message.status, "cancelled");
  assert.equal(value.participants[0].sessionEpoch, 1);
  assert.equal(f.calls().length, 1);
}));

test("Claude tool permission before any stream message blocks missing-session resend", () => fixture("claude-code-cli", {}, async f => {
  await f.send("SEED_MEMORY");
  writeFileSync(f.root + "/early-tool-missing", "yes");
  await f.send("EARLY_TOOL_MISSING");
  const value = f.api.store.read(f.workspaceId, f.conversationId);
  const message = value.transport!.messages.find(item => item.text === "EARLY_TOOL_MISSING")!;
  const attempt = message.attempts!.at(-1)!;
  assert.notEqual(attempt.code, "NATIVE_SESSION_UNAVAILABLE", "a tool callback proves the CLI consumed the prompt");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.equal(message.attempts!.length, 1, "no second attempt was queued for the same message");
}));

test("missing-session resend evidence requires both a confirmed exit and no consumed prompt", () => {
  assert.equal(preSendSessionGone(true, false, false), false, "unknown process loss is not pre-send evidence");
  assert.equal(preSendSessionGone(true, false, undefined), false);
  assert.equal(preSendSessionGone(true, true, true), false);
  assert.equal(preSendSessionGone(false, true, false), false);
  assert.equal(preSendSessionGone(true, true, false), true);
  assert.equal(preSendSessionGone(true, true, undefined), true);
});

test("OpenCode records its accepted provider even when the first reply fails validation", () => fixture("opencode-cli", {
  models: ["p1/test", "p2/other"], reply: "current==='BAD_REPLY'?'not-json':JSON.stringify({text:'ok',disposition:'done',actions:[]})" }, async f => {
  const before = f.api.store.read(f.workspaceId, f.conversationId);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "BAD_REPLY", participantIds: [f.memberId] }, randomUUID(), before.revision);
  await f.executor.tick(); await f.executor.idle();
  let value = f.api.store.read(f.workspaceId, f.conversationId);
  const failed = value.transport!.messages.find(item => item.text === "BAD_REPLY")!.attempts!.at(-1)!;
  assert.equal(failed.state, "failed");
  assert.equal(failed.code, "PROVIDER_RESPONSE_INVALID");
  assert.equal(f.calls().length, 1);
  assert.ok(value.transport!.events.some(event => event.kind === "session.provider" && event.payload.provider === "p1"));
  await f.configure({ toolId: "opencode-cli", model: "p2/other", reasoningEffort: "low" });
  await f.send("CROSS_PROVIDER");
  value = f.api.store.read(f.workspaceId, f.conversationId);
  const refused = value.transport!.messages.find(item => item.text === "CROSS_PROVIDER")!.attempts!.at(-1)!;
  assert.equal(refused.code, "NATIVE_PROFILE_SWITCH_UNSUPPORTED");
  assert.equal(f.calls().length, 1, "a failed business reply still proves which provider owns the native session");
}));
