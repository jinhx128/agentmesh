import { createLegacyConversation } from './helpers/legacy-conversation.js';
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { desktopGuiEnvironment } from "../packages/runtime/src/conversations/desktop-launch.js";
import { prepareConversationProvider } from "../packages/runtime/src/conversations/provider.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { NativeConversationRunner } from "../packages/runtime/src/conversations/native-runner.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { cancelledConversationSession, confirmedConversationCancellation } from "../packages/runtime/src/conversations/cancel-session.js";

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
  const command = { "codex-cli": "codex", "claude-code-cli": "claude", "opencode-cli": "opencode" }[tool]!;
  writeFileSync(root + "/bin/" + command, `#!${process.execPath}
const fs=require('node:fs'),crypto=require('node:crypto'),a=process.argv.slice(2),root=${JSON.stringify(root)},tool=${JSON.stringify(tool)};
if(a.includes('--version')){console.log(tool==='opencode-cli'?'2.2.6':'fixture-1');process.exit(0);}
if(a.includes('--help')){console.log('--bare auto-memory --safe-mode --tools --session-id --resume resume --json --sandbox --skip-git-repo-check --ephemeral --ignore-rules run api --format --session --agent --model --standalone --archived');process.exit(0);}
if(a[0]==='api'){if(fs.existsSync(root+'/missing'))process.exit(1);const id=decodeURIComponent(a.at(-1).split('/').at(-1));console.log(JSON.stringify({data:{id,location:{directory:process.cwd()}}}));process.exit(0);}
const file=root+'/native.json';let saved=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null;
const resumed=tool==='codex-cli'?a.includes('resume'):tool==='claude-code-cli'?a.includes('--resume'):a.includes('--session');
// Codex positional options may grow; the recorded native ID must be present exactly.
if(resumed&&(!saved||!a.includes(saved.id)))process.exit(3);
if(resumed&&fs.existsSync(root+'/missing')){console.error(tool==='claude-code-cli'?'No conversation found with session ID: missing':'thread not found');process.exit(1);}
const id=resumed?saved.id:tool==='claude-code-cli'?a[a.indexOf('--session-id')+1]:crypto.randomUUID();
let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{
if(tool==='opencode-cli')input=a.at(-1);
const current=input.split('Current user request:\\n').at(-1).split('\\nAuthorized material payloads')[0];
fs.writeFileSync(file,JSON.stringify({id,seed:saved?.seed||current.includes('SEED_MEMORY')}));
fs.appendFileSync(root+'/calls.jsonl',JSON.stringify({id,resumed,current,cwd:process.cwd(),shellRoute:!!process.env.TEST_AGENTMESH_TERMINAL_ROUTE,seed:saved?.seed||false})+'\\n');
function emit(v){console.log(JSON.stringify(v));}
const wireId=fs.existsSync(root+'/wrong-id')?'foreign-session-12345678':id;
if(!fs.existsSync(root+'/no-init')){
if(tool==='claude-code-cli')emit({type:'system',subtype:'init',cwd:process.cwd(),tools:[],mcp_servers:[],session_id:wireId});
else if(tool==='codex-cli')emit({type:'thread.started',thread_id:wireId});
else emit({type:'step_start',sessionID:wireId,part:{type:'step-start'}});}
if(current==='CANCEL_CURRENT'){fs.writeFileSync(root+'/active','yes');setInterval(()=>{},1000);return;}
const text=JSON.stringify({text:'retained:'+!!saved?.seed,disposition:'done',actions:[]});
if(tool==='claude-code-cli')emit({type:'result',subtype:'success',is_error:false,session_id:id,result:text});
else if(tool==='codex-cli'){emit({type:'item.completed',item:{type:'agent_message',text}});emit({type:'turn.completed'});}
else{emit({type:'text',sessionID:id,part:{type:'text',text}});emit({type:'step_finish',sessionID:id,part:{reason:'stop'}});}
});`, { mode: 0o700 });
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

for (const tool of ["claude-code-cli", "opencode-cli"]) test(tool + " preserves the original session across identical atomic config saves and refuses changed contents", () => fixture(tool, async f => {
  const savedHome = process.env.HOME; process.env.HOME = f.root;
  try {
    const file = path.join(f.root, tool === "claude-code-cli" ? ".claude/settings.json" : ".config/opencode/opencode.json");
    mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, "{}"); await f.send("SEED_MEMORY");
    const prior = JSON.parse(readFileSync(f.bindingFile(), "utf8"));
    writeFileSync(file + ".new", "{}"); renameSync(file + ".new", file); await f.send("FOLLOW_UP");
    assert.equal(f.api.store.read(f.workspaceId, f.conversationId).turns!.at(-1)!.state, "succeeded");
    const calls = readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").map(l => JSON.parse(l));
    assert.equal(calls.length, 2); assert.equal(calls[1].id, prior.sessionId); assert.equal(calls[1].resumed, true); assert.equal(calls[1].seed, true);
    writeFileSync(file, '{"model":"different"}'); await f.send("SHOULD_NOT_RUN");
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

for (const valid of [true, false]) test(`legacy cancelled blocked binding ${valid ? "recovers" : "stays blocked without matching exit evidence"}`, () => fixture("codex-cli", async f => {
  await f.send("SEED_MEMORY"); await f.send("CANCEL_CURRENT"); await f.cancel();
  const file = f.bindingFile(), binding = JSON.parse(readFileSync(file, "utf8"));
  binding.state = "blocked"; writeFileSync(file, JSON.stringify(binding));
  const evidenceFile = f.root + "/client-v1/activity/" + f.workspaceId + "/conversation-invocations/" + binding.lastAttemptId + ".json";
  const evidence = JSON.parse(readFileSync(evidenceFile, "utf8"));
  delete evidence.host; delete evidence.sessionReusable;
  if (!valid) evidence.processGroupGone = false;
  writeFileSync(evidenceFile, JSON.stringify(evidence));
  await f.send("FOLLOW_UP");
  const v = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal(v.turns!.at(-1)!.state, valid ? "succeeded" : "failed");
  const calls = readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(calls.length, valid ? 3 : 2);
  assert.equal(new Set(calls.map(call => call.id)).size, 1);
}));

for (const flag of ["wrong-id", "no-init"]) test(`cancelled ${flag} cannot unblock the binding or create a new session`, () => fixture("codex-cli", async f => {
  if (flag === "wrong-id") await f.send("SEED_MEMORY");
  writeFileSync(f.root + "/" + flag, "yes");
  await f.send("CANCEL_CURRENT"); await f.cancel();
  const value = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal(value.transport!.messages.at(-1)!.attempts!.at(-1)!.code, "CANCELLED_SESSION_UNCONFIRMED");
  await f.send("FOLLOW_UP");
  assert.equal(f.api.store.read(f.workspaceId, f.conversationId).turns!.at(-1)!.state, "failed");
  assert.equal(JSON.parse(readFileSync(f.bindingFile(), "utf8")).state, "blocked");
  assert.equal(readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").length, flag === "wrong-id" ? 2 : 1);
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

test("cancellation identity refuses wrong IDs, native tools, partial JSON and absent first-turn identity", () => {
  const scope = { cwd: "/private/owned", expectedSessionId: "session-12345678" };
  const json = (...values: unknown[]) => values.map(value => JSON.stringify(value)).join("\n");
  const codex = { type: "thread.started", thread_id: scope.expectedSessionId };
  assert.equal(cancelledConversationSession("codex-cli", json(codex), scope), scope.expectedSessionId);
  assert.equal(cancelledConversationSession("codex-cli", "", scope), scope.expectedSessionId);
  assert.throws(() => cancelledConversationSession("codex-cli", "", { cwd: scope.cwd }));
  assert.throws(() => cancelledConversationSession("codex-cli", json({ ...codex, thread_id: "different-12345" }), scope));
  assert.throws(() => cancelledConversationSession("codex-cli", json(codex, codex), scope));
  assert.throws(() => cancelledConversationSession("codex-cli", json(codex, { type: "item.started", item: { type: "command_execution" } }), scope));
  assert.throws(() => cancelledConversationSession("codex-cli", json(codex) + '\n{"type":', scope));
  const claude = { type: "system", subtype: "init", session_id: scope.expectedSessionId, cwd: scope.cwd, tools: [], mcp_servers: [] };
  assert.throws(() => cancelledConversationSession("claude-code-cli", json({ ...claude, cwd: "/other" }), scope));
  assert.throws(() => cancelledConversationSession("claude-code-cli", json({ ...claude, tools: ["Bash"] }), scope));
  assert.throws(() => cancelledConversationSession("claude-code-cli", json(claude, { type: "assistant", session_id: scope.expectedSessionId, message: { content: [{ type: "tool_use" }] } }), scope));
  assert.throws(() => cancelledConversationSession("opencode-cli", json({ type: "text", sessionID: scope.expectedSessionId, part: { type: "text", text: "no init" } }), scope));
  assert.throws(() => cancelledConversationSession("antigravity-cli", json({ event: "init", conversation_id: scope.expectedSessionId, init: { cwd: scope.cwd, tools: ["terminal"] } }), scope));
});

test("only a confirmed cancellation with clean observation can make a session reusable", () => {
  const proof: any = { spawned: true, cancelled: true, closeConfirmed: true, processGroupGone: true,
    timedOut: false, overflow: false, observerFailed: false, stopReason: "cancelled", diagnostics: { error: null } };
  assert.equal(confirmedConversationCancellation(proof), true);
  for (const change of [{ spawned: false }, { closeConfirmed: false }, { processGroupGone: false }, { timedOut: true },
    { overflow: true }, { observerFailed: true }, { stopReason: "observer_error" }, { diagnostics: { error: { hash: "error" } } }]) {
    assert.equal(confirmedConversationCancellation({ ...proof, ...change }), false);
  }
});

test("Codex startup diagnostics do not erase a verified native identity on cancellation", () => {
  const id = "session-12345678";
  const stream = [{ type: "thread.started", thread_id: id },
    { type: "item.completed", item: { id: "0", type: "error", message: "[features].collab is deprecated" } },
    { type: "error", message: "reconnecting" }, { type: "turn.started" }].map(r => JSON.stringify(r)).join("\n");
  assert.equal(cancelledConversationSession("codex-cli", stream, { cwd: "/owned", expectedSessionId: id }), id);
});

for (const missing of [false, true]) test(`OpenCode 2 confirmed timeout ${missing ? "rejects a missing native session" : "resumes the exact previous session"} before sending another prompt`, () => fixture("opencode-cli", async f => {
  await f.send("SEED_MEMORY");
  const native = new NativeConversationRunner(f.api);
  const short = new ConversationExecutor(f.api, { run(input) {
    input.conversation.executions!.find(e => e.id === input.turn.executionId)!.budget.maxDurationMs = 350;
    return native.run(input);
  } });
  try {
    await f.client.send(f.workspaceId, f.conversationId, "CANCEL_CURRENT");
    await short.tick(); await short.idle();
    const read = () => f.api.store.read(f.workspaceId, f.conversationId);
    const attempt = read().transport!.messages.find(m => m.text === "CANCEL_CURRENT")!.attempts!.at(-1)!;
    assert.equal(attempt.code, "timeout"); assert.equal(attempt.unspawned, false);
    const before = JSON.parse(readFileSync(f.bindingFile(), "utf8")); assert.equal(before.state, "blocked");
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
      rmSync(f.root + "/missing");
      const v = read(), message = v.transport!.messages.find(m => m.text === "FOLLOW_UP")!;
      await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: message.id }, "retry-restored-session", v.revision);
      await f.executor.tick(); await f.executor.idle();
      const retried = readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
      assert.deepEqual(retried.map(c => c.current), ["SEED_MEMORY", "CANCEL_CURRENT", "FOLLOW_UP"]);
      assert.equal(retried.at(-1).id, before.sessionId); assert.equal(retried.at(-1).resumed, true);
    }
  } finally { await short.stop(); }
}));


test("desktop uses the verified GUI launch environment for an old Claude ID without forwarding the terminal route", { skip: process.platform !== "darwin" }, () => fixture("claude-code-cli", async f => {
  const saved = { ...process.env };
  try {
    process.env.HOME = f.root;
    process.env.__CFBundleIdentifier = "dev.agentmesh.studio.workspaceclient.verified";
    await f.send("SEED_MEMORY");
    const file = f.bindingFile(), binding = JSON.parse(readFileSync(file, "utf8"));
    const profile = f.api.store.read(f.workspaceId, f.conversationId).turns!.at(-1)!.profile;
    // Seed the exact digest this native ID would have recorded under a Finder launch.
    const original = await prepareConversationProvider(profile, { baseEnv: desktopGuiEnvironment(process.env) });
    binding.configHash = original.identityHash; writeFileSync(file, JSON.stringify(binding));
    process.env.TEST_AGENTMESH_TERMINAL_ROUTE = "fixture";
    await f.send("FOLLOW_UP");
    const calls = readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(calls.length, 2); assert.equal(calls[1].id, binding.sessionId); assert.equal(calls[1].resumed, true);
    assert.equal(calls[1].shellRoute, false);
    assert.equal(process.env.TEST_AGENTMESH_TERMINAL_ROUTE, "fixture");
  } finally { process.env = saved; }
}));
