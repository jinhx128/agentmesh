import { createLegacyConversation } from './helpers/legacy-conversation.js';
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { NativeConversationRunner } from "../packages/runtime/src/conversations/native-runner.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { allowFixtureWrites } from "../packages/runtime/src/conversations/native/boundary.js";
import { installFakeNativeCli } from "./fixtures/fake-native-cli.js";
// Fake CLIs record their calls in fixture directories under the system temporary directory.
allowFixtureWrites(os.tmpdir());

async function fixture(tool: "claude-code-cli" | "codex-cli" | "opencode-cli", body: (f: {
  root: string; send: (text: string) => Promise<void>; value: () => ReturnType<ReturnType<typeof createConversationApi>["store"]["read"]>;
  bindingFile: () => string; activity: string; client: ConversationClient; workspaceId: string; conversationId: string;
}) => Promise<void>, reply?: string) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-response-recovery-"))), oldPath = process.env.PATH;
  mkdirSync(root + "/bin"); mkdirSync(root + "/workspace");
  installFakeNativeCli(root + "/bin", tool as "codex-cli" | "claude-code-cli" | "opencode-cli", root, { reply: reply ?? "({TYPO_KEY:'{\"text\":\"正常回答，含“引号”\",\" disposition\":\"done\",\"actions\":[]}',TYPO_COMMA:'{\"text\":\"正常回答，含“引号”\"\uff0c\"disposition\":\"done\",\"actions\":[]}'})[current]??JSON.stringify({text:'synthetic response',disposition:current==='INVALID'?'INVALID':'done',actions:[]})" });
  process.env.PATH = root + "/bin" + path.delimiter + oldPath;
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const c = (await createLegacyConversation(api, client, { workspaceId: ws.id, title: "response fixture", mode: "single", primaryParticipantIndex: 0,
      participants: [{ profileId: "direct", name: "A", profile: { toolId: tool, model: "test", reasoningEffort: "none" } }] })).conversationId;
    const activity = root + "/client-v1/activity/" + ws.id;
    const bindingFile = () => { const dir = activity + "/conversation-sessions"; return path.join(dir, readdirSync(dir)[0], "binding.json"); };
    await body({ root, activity, bindingFile, client, workspaceId: ws.id, conversationId: c, value: () => api.store.read(ws.id, c),
      send: async text => { await client.send(ws.id, c, text); await executor.tick(); await executor.idle(); } });
  } finally { await executor.stop(); await service.close(); process.env.PATH = oldPath; rmSync(root, { recursive: true, force: true }); }
}

for (const tool of ["claude-code-cli", "codex-cli", "opencode-cli"] as const) for (const first of [false, true]) {
  test(`${tool} ${first ? "first" : "resumed"} response format failure keeps the same session without replaying the failed request`, () => fixture(tool, async f => {
    if (!first) await f.send("SEED");
    const ledger = () => path.join(path.dirname(f.bindingFile()), "context-delivery.json");
    const before = !first ? readFileSync(ledger(), "utf8") : undefined;
    await f.send("INVALID");
    const value = f.value(), turn = value.turns!.at(-1)!;
    assert.equal(turn.state, "failed");
    assert.equal(value.transport!.messages.filter(m => !m.senderParticipantId).at(-1)!.attempts!.at(-1)!.code, "PROVIDER_RESPONSE_INVALID");
    const binding = JSON.parse(readFileSync(f.bindingFile(), "utf8"));
    assert.equal(binding.state, "ready");
    assert.equal(binding.initialized, true);
    if (before) assert.equal(readFileSync(ledger(), "utf8"), before, "failed response must not acknowledge delivery");
    else assert.equal(existsSync(ledger()), false);
    const diagnostic = JSON.parse(readFileSync(f.activity + "/conversation-failures/" + turn.id + ".json", "utf8"));
    assert.equal(diagnostic.stage, "response.parse");
    assert.equal(diagnostic.code, "PROVIDER_RESPONSE_INVALID");
    assert.equal(diagnostic.reason, "disposition");
    await f.send("FOLLOW_UP");
    assert.equal(f.value().turns!.at(-1)!.state, "succeeded");
    const calls = readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(new Set(calls.map(c => c.id)).size, 1);
    assert.equal(calls.at(-1).resumed, true);
    assert.equal(calls.filter(c => c.current === "INVALID").length, 1);
    assert.equal(f.value().participants[0].sessionEpoch, 1);
  }));
}

test("a mismatched native session remains blocked even if its public reply has a format error", () => fixture("claude-code-cli", async f => {
  await f.send("SEED"); writeFileSync(f.root + "/wrong-id", "yes");
  await f.send("INVALID");
  assert.equal(f.value().transport!.messages.filter(m => !m.senderParticipantId).at(-1)!.attempts!.at(-1)!.code, "PROVIDER_PROTOCOL_INVALID");
  assert.equal(JSON.parse(readFileSync(f.bindingFile(), "utf8")).state, "blocked");
  await f.send("FOLLOW_UP");
  assert.equal(f.value().turns!.at(-1)!.state, "failed");
  assert.equal(readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").length, 2);
}));

for (const tool of ["claude-code-cli", "opencode-cli"] as const) for (const typo of ["TYPO_KEY", "TYPO_COMMA"]) {
  test(`${tool} reply with an observed ${typo === "TYPO_KEY" ? "padded key" : "full-width comma"} is delivered as its text`, () => fixture(tool, async f => {
    await f.send(typo);
    const value = f.value(), turn = value.turns!.at(-1)!;
    assert.equal(turn.state, "succeeded");
    assert.equal(value.transport!.messages.at(-1)!.text, "正常回答，含“引号”");
    assert.equal(existsSync(f.activity + "/conversation-failures/" + turn.id + ".json"), false);
  }));
}

test("a refused repaired envelope saves its draft and counts as withheld evidence", () => fixture("claude-code-cli", async f => {
  await f.send("REFUSE");
  const value = f.value(), turn = value.turns!.at(-1)!, message = value.transport!.messages.filter(m => !m.senderParticipantId).at(-1)!;
  assert.equal(turn.state, "failed");
  assert.equal(message.attempts!.at(-1)!.code, "PROVIDER_RESPONSE_INVALID");
  const diagnostic = JSON.parse(readFileSync(f.activity + "/conversation-failures/" + turn.id + ".json", "utf8"));
  assert.equal(diagnostic.reason, "repairRefused");
  const withheld = { text: "未执行的草稿", actions: [{ title: "核对", ownerParticipantId: "p" }], contextRead: false, review: false };
  assert.deepEqual(diagnostic.withheld, withheld);
  const evidence = await f.client.messageEvidence(f.workspaceId, f.conversationId, message.id);
  assert.equal(evidence.code, "PROVIDER_RESPONSE_INVALID");
  assert.match(evidence.reason, /没有自动修正/);
  assert.deepEqual(evidence.withheld, withheld);
  await f.send("FOLLOW_UP");
  assert.equal(f.value().turns!.at(-1)!.state, "succeeded");
}, `current==='REFUSE'?'{"text":"未执行的草稿","disposition":"done"，"actions":[{"kind":"task.delegate","id":"d","ownerParticipantId":"p","title":"核对","request":"r"}]}':JSON.stringify({text:'synthetic response',disposition:'done',actions:[]})`));

test("a schema-invalid envelope saves its draft and evidence explains the extra action field", () => fixture("claude-code-cli", async f => {
  await f.send("EXTRA");
  const value = f.value(), turn = value.turns!.at(-1)!, message = value.transport!.messages.filter(m => !m.senderParticipantId).at(-1)!;
  assert.equal(turn.state, "failed");
  const diagnostic = JSON.parse(readFileSync(f.activity + "/conversation-failures/" + turn.id + ".json", "utf8"));
  assert.equal(diagnostic.reason, "actionsExtra");
  const withheld = { text: "未执行的处置", actions: [{ title: "返工 d", ownerParticipantId: "p" }], contextRead: false, review: false };
  assert.deepEqual(diagnostic.withheld, withheld);
  const evidence = await f.client.messageEvidence(f.workspaceId, f.conversationId, message.id);
  assert.match(evidence.reason, /额外字段/);
  assert.deepEqual(evidence.withheld, withheld);
}, `current==='EXTRA'?'{"text":"未执行的处置","disposition":"continue","actions":[{"kind":"task.rework","taskId":"d","ownerParticipantId":"p","request":"r","expectedTaskRevision":1,"writes":false}]}':JSON.stringify({text:'synthetic response',disposition:'done',actions:[]})`));
