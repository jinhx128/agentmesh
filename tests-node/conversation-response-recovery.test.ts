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

async function fixture(tool: "claude-code-cli" | "codex-cli" | "opencode-cli", body: (f: {
  root: string; send: (text: string) => Promise<void>; value: () => ReturnType<ReturnType<typeof createConversationApi>["store"]["read"]>;
  bindingFile: () => string; activity: string;
}) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-response-recovery-"))), oldPath = process.env.PATH;
  mkdirSync(root + "/bin"); mkdirSync(root + "/workspace");
  const command = { "codex-cli": "codex", "claude-code-cli": "claude", "opencode-cli": "opencode" }[tool];
  writeFileSync(root + "/bin/" + command, `#!${process.execPath}
const fs=require('node:fs'),crypto=require('node:crypto'),a=process.argv.slice(2),root=${JSON.stringify(root)},tool=${JSON.stringify(tool)};
if(a.includes('--version')){console.log(tool==='opencode-cli'?'2.2.6':'fixture-1');process.exit(0);}
if(a.includes('--help')){console.log('--bare auto-memory --safe-mode --tools --session-id --resume resume --json --sandbox --skip-git-repo-check --ephemeral --ignore-rules run api --format --session --agent --model --standalone --archived');process.exit(0);}
if(a[0]==='api'){const id=decodeURIComponent(a.at(-1).split('/').at(-1));console.log(JSON.stringify({data:{id,location:{directory:process.cwd()}}}));process.exit(0);}
const file=root+'/native.json',saved=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null;
const resumed=tool==='codex-cli'?a.includes('resume'):tool==='claude-code-cli'?a.includes('--resume'):a.includes('--session');
if(resumed&&(!saved||!a.includes(saved.id)))process.exit(3);
const id=resumed?saved.id:tool==='claude-code-cli'?a[a.indexOf('--session-id')+1]:crypto.randomUUID();
let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{
if(tool==='opencode-cli')input=a.at(-1);
const current=input.split('Current user request:\\n').at(-1).split('\\nAuthorized material payloads')[0];
fs.writeFileSync(file,JSON.stringify({id}));fs.appendFileSync(root+'/calls.jsonl',JSON.stringify({id,resumed,current})+'\\n');
const text=JSON.stringify({text:'synthetic response',disposition:current==='INVALID'?'INVALID':'done',actions:[]});
const wire=fs.existsSync(root+'/wrong-id')?'foreign-session-12345678':id;
const emit=v=>console.log(JSON.stringify(v));
if(tool==='claude-code-cli'){emit({type:'system',subtype:'init',cwd:process.cwd(),tools:[],mcp_servers:[],session_id:wire});emit({type:'result',subtype:'success',is_error:false,session_id:wire,result:text});}
else if(tool==='codex-cli'){emit({type:'thread.started',thread_id:wire});emit({type:'item.completed',item:{type:'agent_message',text}});emit({type:'turn.completed'});}
else{emit({type:'step_start',sessionID:wire,part:{type:'step-start'}});emit({type:'text',sessionID:wire,part:{type:'text',text}});emit({type:'step_finish',sessionID:wire,part:{reason:'stop'}});}
});`, { mode: 0o700 });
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
    await body({ root, activity, bindingFile, value: () => api.store.read(ws.id, c),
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

for (const mode of ["valid", "missing-diagnostic", "lifecycle-failure", "wrong-turn", "wrong-host", "unconfirmed-exit", "observer-failed", "config-drift", "pending"] as const) {
  test(`legacy response-only blocked binding: ${mode}`, () => fixture("opencode-cli", async f => {
    await f.send("SEED"); await f.send("INVALID");
    const file = f.bindingFile(), binding = JSON.parse(readFileSync(file, "utf8"));
    binding.state = "blocked";
    if (mode === "pending") binding.state = "pending";
    if (mode === "config-drift") binding.configHash = "b".repeat(64);
    writeFileSync(file, JSON.stringify(binding));
    const diagnosticFile = f.activity + "/conversation-failures/" + binding.lastAttemptId + ".json";
    const diagnostic = JSON.parse(readFileSync(diagnosticFile, "utf8"));
    diagnostic.code = "PROVIDER_PROTOCOL_INVALID";
    if (mode === "lifecycle-failure") diagnostic.stage = "provider.lifecycle";
    if (mode === "wrong-turn") diagnostic.turnId = "another-turn";
    if (mode === "missing-diagnostic") rmSync(diagnosticFile); else writeFileSync(diagnosticFile, JSON.stringify(diagnostic));
    const evidenceFile = f.activity + "/conversation-invocations/" + binding.lastAttemptId + ".json";
    const proof = JSON.parse(readFileSync(evidenceFile, "utf8"));
    proof.sessionReusable = false; // Old releases only used this flag for cancellations.
    if (mode === "wrong-host") proof.host = "another-host";
    if (mode === "unconfirmed-exit") proof.closeConfirmed = false;
    if (mode === "observer-failed") proof.observerFailed = true;
    writeFileSync(evidenceFile, JSON.stringify(proof));
    await f.send("FOLLOW_UP");
    assert.equal(f.value().turns!.at(-1)!.state, mode === "valid" ? "succeeded" : "failed");
    const calls = readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(calls.length, mode === "valid" ? 3 : 2);
    assert.equal(new Set(calls.map(c => c.id)).size, 1);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).sessionId, binding.sessionId);
  }));
}

test("a mismatched native session remains blocked even if its public reply has a format error", () => fixture("opencode-cli", async f => {
  await f.send("SEED"); writeFileSync(f.root + "/wrong-id", "yes");
  await f.send("INVALID");
  assert.equal(f.value().transport!.messages.filter(m => !m.senderParticipantId).at(-1)!.attempts!.at(-1)!.code, "PROVIDER_PROTOCOL_INVALID");
  assert.equal(JSON.parse(readFileSync(f.bindingFile(), "utf8")).state, "blocked");
  await f.send("FOLLOW_UP");
  assert.equal(f.value().turns!.at(-1)!.state, "failed");
  assert.equal(readFileSync(f.root + "/calls.jsonl", "utf8").trim().split("\n").length, 2);
}));
