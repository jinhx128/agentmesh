import { createLegacyConversation } from './helpers/legacy-conversation.js';
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { prepareConversationProvider } from "../packages/runtime/src/conversations/provider.js";
import { probeConversationIsolation, acceptsIsolationEvidence } from "../packages/runtime/src/conversations/isolation-probe.js";
import { ConversationCapabilities } from "../packages/runtime/src/conversations/capabilities.js";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { NativeConversationRunner } from "../packages/runtime/src/conversations/native-runner.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";

const profile = { toolId: "opencode-cli", model: "fixture/model", reasoningEffort: "none" };
async function fixture(body: (root: string) => Promise<void>, leak = false) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-opencode-isolation-"))), oldPath = process.env.PATH;
  mkdirSync(root + "/bin"); mkdirSync(root + "/workspace");
  writeFileSync(root + "/calls.json", "[]");
  writeFileSync(root + "/bin/opencode", `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path'),a=process.argv.slice(2),cfg=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT||'{}');
if(a.includes('--version'))console.log('opencode v2.2.6');
else if(a.includes('--help'))console.log('run api --format --session --agent --model --standalone --archived');
else if(a[0]==='api')console.log(JSON.stringify({data:{id:a.at(-1).split('/').at(-1),location:{directory:process.cwd()}}}));
else {
 const calls=JSON.parse(fs.readFileSync(${JSON.stringify(root + "/calls.json")}));calls.push({args:a,config:cfg});fs.writeFileSync(${JSON.stringify(root + "/calls.json")},JSON.stringify(calls));
 const file=path.join(process.cwd(),'fixture-session.json'),resume=a.includes('--session'),id=resume?a[a.indexOf('--session')+1]:'ses_'+require('node:crypto').randomUUID();
 const prompt=a.at(-1),secret=/CONTINUITY_[a-f0-9-]+/.exec(prompt)?.[0];
 if(!resume)fs.writeFileSync(file,JSON.stringify({id,secret}),{mode:0o600});
 const ambient=(cfg.instructions||[]).map(p=>fs.existsSync(p)?fs.readFileSync(p,'utf8'):'').join(' '),isolated=cfg.plugins?.lastIndexOf('-opencode.config.instruction')>cfg.plugins?.lastIndexOf('opencode.config.instruction');
 const text=secret?'ACK':resume?JSON.parse(fs.readFileSync(file)).secret||'UNKNOWN':(!isolated||${leak})?ambient||'UNKNOWN':'UNKNOWN';
 fs.appendFileSync(${JSON.stringify(root + "/prompts.jsonl")},JSON.stringify({prompt,id,isolated})+'\\n');
 for(const e of [{type:'step_start',sessionID:id,part:{}},{type:'text',sessionID:id,part:{type:'text',text}},{type:'step_finish',sessionID:id,part:{reason:'stop'}}])console.log(JSON.stringify(e));
}
`, { mode: 0o700 });
  process.env.PATH = root + "/bin" + path.delimiter + oldPath;
  try { await body(root); } finally { process.env.PATH = oldPath; rmSync(root, { recursive: true, force: true }); }
}

test("OpenCode isolated preparation excludes ambient sources and both profiles disable the native skill entry", async () => fixture(async () => {
  const legacy = await prepareConversationProvider(profile);
  const isolated = await (prepareConversationProvider as any)(profile, { historyIsolation: true });
  const config = JSON.parse(isolated.execution.env.OPENCODE_CONFIG_CONTENT);
  assert.ok(config.plugins.includes("-opencode.config.instruction"));
  assert.ok(config.plugins.includes("-opencode.config.reference"));
  assert.ok(config.plugins.includes("-opencode.config.skill"));
  assert.ok(config.plugins.includes("-opencode.tool.skill"));
  assert.equal(config.warming, false);
  assert.equal(typeof config.agents.agentmesh.system, "string");
  assert.notEqual(isolated.identityHash, legacy.identityHash);
  assert.deepEqual(JSON.parse(legacy.execution.env.OPENCODE_CONFIG_CONTENT).plugins, ["-opencode.tool.skill"]);
}));

test("isolated evidence and bindings are invalidated when an alternate config source appears", async () => fixture(async root => {
  const previous = process.env.OPENCODE_CONFIG_DIR;
  process.env.OPENCODE_CONFIG_DIR = root + "/config"; mkdirSync(process.env.OPENCODE_CONFIG_DIR);
  try {
    const before = await prepareConversationProvider(profile, { historyIsolation: true });
    writeFileSync(root + "/config/opencode.jsonc", "{}", { mode: 0o600 });
    assert.throws(() => before.invocation("hello", root, { mode: "fresh", sessionId: "owned-new-session" }), /PROVIDER_SETTINGS_CHANGED/);
    const after = await prepareConversationProvider(profile, { historyIsolation: true });
    assert.notEqual(after.identityHash, before.identityHash);
  } finally { if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR; else process.env.OPENCODE_CONFIG_DIR = previous; }
}));

test("isolated relative configuration paths stay bound to the preparation directory", async () => fixture(async root => {
  const keys = ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "XDG_CONFIG_HOME"] as const;
  const previous = keys.map(key => process.env[key]);
  const files = [root + "/explicit.json", root + "/config", root + "/xdg"];
  mkdirSync(files[1]); mkdirSync(files[2]); writeFileSync(files[0], "{}", { mode: 0o600 });
  keys.forEach((key, i) => { process.env[key] = path.relative(process.cwd(), files[i]); });
  try {
    const provider = await prepareConversationProvider(profile, { historyIsolation: true });
    keys.forEach((key, i) => assert.equal(provider.execution.env[key], files[i]));
    provider.invocation("hello", root + "/workspace", { mode: "fresh", sessionId: "owned-new-session" });
    writeFileSync(files[0], '{"instructions":["changed.md"]}', { mode: 0o600 });
    assert.throws(() => provider.invocation("hello", root + "/workspace", { mode: "fresh", sessionId: "owned-new-session" }), /PROVIDER_SETTINGS_CHANGED/);
  } finally {
    keys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; });
  }
}));

test("OpenCode probe proves a positive ambient control, independent members, fresh epochs and same-ID continuation", async () => fixture(async root => {
  const result = await probeConversationIsolation(profile, root);
  assert.equal(result.evidence.verified, true);
  assert.equal(acceptsIsolationEvidence(path.join(result.directory, "evidence.json"), result.evidence.identityHash), true);
  const calls = JSON.parse(readFileSync(root + "/calls.json", "utf8"));
  assert.equal(calls.length, 5);
  assert.equal(calls.filter((c: any) => c.args.includes("--session")).length, 1);
  assert.ok(calls.every((c: any) => !c.args.includes("--setting-sources")));
}));

test("OpenCode leaking ambient canaries cannot generate accepted isolation evidence", async () => fixture(async root => {
  await assert.rejects(probeConversationIsolation(profile, root), /ISOLATION_PROBE_FAILED/);
}, true));

test("unsupported isolation probes report their boundary before starting a provider call", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-unsupported-isolation-")));
  const capabilities = new ConversationCapabilities(root);
  try {
    const unsupported = { toolId: "cursor-agent", model: "test", reasoningEffort: "none" };
    assert.equal((await capabilities.request(unsupported)).code, "ISOLATION_PROBE_UNSUPPORTED");
    assert.equal(capabilities.activeCount(), 0);
  } finally { await capabilities.stop(); rmSync(root, { recursive: true, force: true }); }
});

test("zero-history OpenCode invitation persists isolation and never sends hidden history on fresh or resume", async () => fixture(async root => {
  let isolationAllowed = true;
  const capability = new ConversationCapabilities(root + "/client-v1");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p, validateHistoryIsolation: async p => isolationAllowed && await capability.verified(p) });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const c = (await createLegacyConversation(api, client, { workspaceId: ws.id, title: "private history", primaryCoordination: false, mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "direct", name: "A" }] })).conversationId;
    await client.send(ws.id, c, "HIDDEN_HISTORY_73542");
    await api.update(ws.id, c, value => { value.transport!.messages[0].status = "succeeded"; }, "fixture.historical-message");
    let value = await client.show(ws.id, c);
    await client.command(ws.id, c, { kind: "invite", participant: { profileId: "direct", name: "B", profile }, grant: { selectedMessageIds: [], boundarySequence: 1 } }, "invite", value.revision);
    value = await client.show(ws.id, c);
    const b = value.participants[1].id;
    assert.equal((api.store.read(ws.id, c).participants[1] as any).historyIsolation, "opencode2-v1");
    assert.deepEqual((await client.messages(ws.id, c, undefined, 30, b)).messages, []);
    for (const request of ["Please reply UNKNOWN.", "Please reply UNKNOWN again."]) {
      await client.send(ws.id, c, request, undefined, [b]); await executor.tick(); await executor.idle();
      assert.equal(api.store.read(ws.id, c).turns!.at(-1)!.state, "succeeded");
    }
    const prompts = readFileSync(root + "/prompts.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(prompts.length, 2); assert.equal(prompts[0].id, prompts[1].id);
    assert.ok(prompts.every(p => p.isolated && !p.prompt.includes("HIDDEN_HISTORY_73542")));
    assert.equal(api.store.read(ws.id, c).providerSessionBindings.length, 1);
    value = await client.show(ws.id, c); isolationAllowed = false;
    await assert.rejects(client.command(ws.id, c, { kind: "member.config", participantId: b, expectedEpoch: 1, replaceSession: true,
      profile: { ...profile, model: "other/model" } }, "change-model", value.revision), /HISTORY_ISOLATION_UNVERIFIED/);
    assert.equal((await client.show(ws.id, c)).revision, value.revision);
    await assert.rejects(client.command(ws.id, c, { kind: "invite", participant: { profileId: "direct", name: "C", profile }, grant: { selectedMessageIds: [], boundarySequence: 5 } }, "unverified", value.revision), /HISTORY_ISOLATION_UNVERIFIED/);
    assert.equal((await client.show(ws.id, c)).participants.length, 2);
    await client.command(ws.id, c, { kind: "invite", participant: { profileId: "direct", name: "D", profile },
      grant: { selectedMessageIds: value.transport!.messages.map(m => m.id), boundarySequence: 5 } }, "all-history", value.revision);
    assert.equal(api.store.read(ws.id, c).participants[2].historyIsolation, undefined, "full-history invitations retain the existing profile");
  } finally { try { await executor.stop(); } finally { await service.close(); } }
}));
