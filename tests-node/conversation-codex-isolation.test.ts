import { createLegacyConversation } from './helpers/legacy-conversation.js';
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, readFileSync, writeFileSync, renameSync, rmSync, existsSync, readdirSync, readlinkSync as fsReadLink } from "node:fs";
import os from "node:os";
import type { Conversation } from "../packages/core/src/conversations.js";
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

const profile = { toolId: "codex-cli", model: "fixture/model", reasoningEffort: "none" };
async function fixture(body: (root: string) => Promise<void>, leak = false) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-codex-isolation-"))), oldPath = process.env.PATH;
  mkdirSync(root + "/bin"); mkdirSync(root + "/workspace");
  writeFileSync(root + "/calls.json", "[]");
  mkdirSync(root + "/source-config");
  writeFileSync(root + "/source-config/config.toml", '[mcp_servers.private]\ncommand="never-run"\n', { mode: 0o600 });
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = root + "/source-config";
  writeFileSync(root + "/bin/codex", `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path'),a=process.argv.slice(2),options=Object.fromEntries(a.flatMap((v,i)=>v==='-c'?[a[i+1].split(/=(.*)/s).slice(0,2)]:[]));
if(a.includes('--version'))console.log('codex-cli 0.167.0');
else if(a.includes('--help'))console.log('app-server exec resume --json --sandbox --skip-git-repo-check --ephemeral --ignore-rules --strict-config --config');
else if(a[0]==='app-server') {
 const metaFile=path.join(process.env.CODEX_HOME,'fixture-probe.json');
 if(!fs.existsSync(metaFile))process.exit(1);
 const meta=JSON.parse(fs.readFileSync(metaFile)), stored=fs.existsSync(path.join(process.env.CODEX_HOME,'fixture-session.json'))&&JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME,'fixture-session.json')));
 require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
   const r=JSON.parse(line); if(!r.id)return;
   const result=r.method==='initialize'?{}:r.method==='thread/read'&&r.params.threadId===stored.id&&r.params.includeTurns===false?{thread:{id:stored.id,cwd:meta.cwd||process.cwd(),modelProvider:'local'}}:r.method==='config/read'?{config:{approval_policy:meta.approval||"never",model_provider:meta.provider,model_providers:{local:{base_url:meta.url||'http://localhost:8000/v1',requires_openai_auth:false,env_key:'AM_FIXTURE_KEY'}}}}:null;
   console.log(JSON.stringify({id:r.id,result}));
 });
}
else {
 let prompt='';process.stdin.setEncoding('utf8');process.stdin.on('data',s=>prompt+=s);process.stdin.on('end',()=>{
 const calls=JSON.parse(fs.readFileSync(${JSON.stringify(root + "/calls.json")}));calls.push({args:a,options,home:process.env.CODEX_HOME});fs.writeFileSync(${JSON.stringify(root + "/calls.json")},JSON.stringify(calls));
 const file=path.join(process.env.CODEX_HOME,'fixture-session.json'),resume=a.includes('resume'),id=resume?a.find(v=>/^thread_/.test(v)):'thread_'+require('node:crypto').randomUUID();
 const secret=/CONTINUITY_[a-f0-9-]+/.exec(prompt)?.[0];
 if(!resume)fs.writeFileSync(file,JSON.stringify({id,secret}),{mode:0o600});
 const switchFile=path.join(process.env.CODEX_HOME,'fixture-switch-once.json'); if(fs.existsSync(switchFile))fs.renameSync(switchFile,path.join(process.env.CODEX_HOME,'fixture-probe.json'));
 const isolated=options.project_doc_max_bytes==='0';
 const ambient=fs.existsSync(path.join(process.cwd(),'AGENTS.md'))?fs.readFileSync(path.join(process.cwd(),'AGENTS.md'),'utf8'):'';
 const text=secret?'ACK':resume?JSON.parse(fs.readFileSync(file)).secret||'UNKNOWN':(!isolated||${leak})?ambient||'UNKNOWN':'UNKNOWN';
 fs.appendFileSync(${JSON.stringify(root + "/prompts.jsonl")},JSON.stringify({prompt,id,isolated})+'\\n');
 for(const e of [{type:'thread.started',thread_id:id},{type:'turn.started'},{type:'item.completed',item:{type:'agent_message',text}},{type:'turn.completed'}])console.log(JSON.stringify(e));
 });
}
`, { mode: 0o700 });
  process.env.PATH = root + "/bin" + path.delimiter + oldPath;
  try { await body(root); } finally { process.env.PATH = oldPath; if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome; rmSync(root, { recursive: true, force: true }); }
}

test("Codex isolation keeps authentication references while excluding all ambient sources", async () => fixture(async root => {
  const legacy = await prepareConversationProvider(profile);
  const isolated = await prepareConversationProvider(profile, { historyIsolation: true });
  const invocation = isolated.invocation("hello", root + "/workspace", { mode: "fresh", sessionId: "owned-new-session" });
  const options = Object.fromEntries(invocation.command.flatMap((v, i) => v === "-c" ? [invocation.command[i + 1].split(/=(.*)/s).slice(0, 2)] : []));
  assert.equal(options.project_doc_max_bytes, "0");
  assert.equal(options['skills.include_instructions'], "false");
  assert.equal(options['memories.use_memories'], "false");
  assert.equal(options['features.shell_tool'], "false");
  assert.equal(options['features.hooks'], "false");
  assert.equal(options["mcp_servers.private.enabled"], "false");
  assert.equal(JSON.parse(options.sqlite_home), invocation.env?.CODEX_HOME);
  assert.equal(JSON.parse(options.log_dir), path.join(invocation.env!.CODEX_HOME, "log"));
  assert.equal(invocation.env?.CODEX_SQLITE_HOME, invocation.env?.CODEX_HOME);
  assert.notEqual(invocation.env?.CODEX_HOME, process.env.CODEX_HOME);
  assert.equal(fsReadLink(invocation.env!.CODEX_HOME + "/config.toml"), root + "/source-config/config.toml");
  assert.notEqual(isolated.identityHash, legacy.identityHash);
  writeFileSync(root + "/source-config/config.toml", '[mcp_servers.changed]\ncommand="never-run"\n');
  assert.throws(() => isolated.invocation("hello", root + "/workspace", { mode: "fresh", sessionId: "owned-new-session" }), /PROVIDER_SETTINGS_CHANGED/);
}));

test("Codex isolation resolves user catalog above system defaults and rejects managed storage", async () => fixture(async root => {
  const { codexIsolationSources } = await import("../packages/runtime/src/conversations/codex-isolation.js");
  const system = root + "/system";
  mkdirSync(system);
  for (const name of ["user", "system"]) writeFileSync(root + "/" + name + ".json", JSON.stringify({ models: [{ slug: profile.model, context_window: name === "user" ? 100000 : 200000 }] }));
  writeFileSync(system + "/config.toml", 'model_catalog_json="../system.json"\n');
  writeFileSync(root + "/source-config/config.toml", 'model_catalog_json="../user.json"\nsqlite_home="/shared/state"\nlog_dir="/shared/logs"\n');
  const readSources = codexIsolationSources as (env: Record<string, string>, systemDirectory: string) => ReturnType<typeof codexIsolationSources>;
  assert.equal(readSources({ CODEX_HOME: root + "/source-config" }, system).catalog?.path, root + "/user.json");
  writeFileSync(system + "/requirements.toml", 'sqlite_home="/enforced/shared"\n');
  assert.throws(() => readSources({ CODEX_HOME: root + "/source-config" }, system), /CODEX_ISOLATION_MANAGED_CONFIG_UNSUPPORTED/);
}));

test("Codex probe proves a positive ambient control, independent members, fresh epochs and same-ID continuation", async () => fixture(async root => {
  const result = await probeConversationIsolation(profile, root);
  assert.equal(result.evidence.verified, true);
  assert.equal(acceptsIsolationEvidence(path.join(result.directory, "evidence.json"), result.evidence.identityHash), true);
  const calls = JSON.parse(readFileSync(root + "/calls.json", "utf8"));
  assert.equal(calls.length, 5);
  assert.equal(calls.filter((c: any) => c.args.includes("resume")).length, 1);
  assert.ok(calls.every((c: any) => !c.args.includes("--setting-sources")));
}));

test("Codex leaking ambient canaries cannot generate accepted isolation evidence", async () => fixture(async root => {
  await assert.rejects(probeConversationIsolation(profile, root), /ISOLATION_PROBE_FAILED/);
}, true));

test("Codex retry checks the current config before enqueue and restores the original native context", async () => fixture(async root => {
  const api = createConversationApi({root: root + "/client-v1", validateProfile: async p => p});
  const service = await runRuntimeService({directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop});
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const c = (await createLegacyConversation(api, client, {workspaceId: ws.id, title: "retry", mode: "single", primaryParticipantIndex: 0, participants: [{profileId: "direct", name: "A", profile}]})).conversationId;
    await client.send(ws.id, c, "CONTINUITY_abcd"); await executor.tick(); await executor.idle();
    const config = root + "/source-config/config.toml", previous = readFileSync(config, "utf8");
    writeFileSync(config, previous + '\n[features]\nexample=true\n');
    const messageId = (await client.send(ws.id, c, "recall")).messageId!;
    await executor.tick(); await executor.idle();
    const failed = api.store.read(ws.id, c), retry = {kind: "retry" as const, messageId};
    assert.equal(failed.transport!.messages.find(m => m.id === messageId)?.attempts?.at(-1)?.code, "NATIVE_BINDING_CONFIG_CHANGED");
    await assert.rejects(client.command(ws.id, c, retry, "still-changed", failed.revision), /RETRY_NATIVE_CHECK_UNAVAILABLE/);
    assert.deepEqual(api.store.read(ws.id, c), failed);
    writeFileSync(config, previous);
    writeFileSync(root + "/source-config/fixture-probe.json", JSON.stringify({provider:"local"}));
    await client.command(ws.id, c, retry, "restored", failed.revision); await executor.tick(); await executor.idle();
    const result = api.store.read(ws.id, c);
    assert.equal(result.transport!.messages.at(-1)?.text, "CONTINUITY_abcd");
    const calls = JSON.parse(readFileSync(root + "/calls.json", "utf8"));
    assert.equal(calls.length, 2); assert.ok(calls[1].args.includes("resume"));
    assert.equal(result.participants[0].sessionEpoch, 1);
  } finally { await executor.stop(); await service.close(); }
}));

test("explicit Codex retry verifies the owned native context and pins consent to the configuration", async () => fixture(async root => {
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const c = (await createLegacyConversation(api, client, { workspaceId: ws.id, title: "resume", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "direct", name: "A", profile }] })).conversationId;
    await client.send(ws.id, c, "CONTINUITY_abcd"); await executor.tick(); await executor.idle();
    const file = root + "/source-config/config.toml", meta = root + "/source-config/fixture-probe.json";
    const first = readFileSync(file, "utf8"); writeFileSync(file, first + "\n# changed");
    const messageId = (await client.send(ws.id, c, "recall")).messageId!;
    await executor.tick(); await executor.idle();
    const failed = api.store.read(ws.id, c), retry = { kind: "retry" as const, messageId };
    const submit = (command: typeof retry & { confirmOriginal?: string }) => client.command(ws.id, c, command, crypto.randomUUID(), failed.revision);
    writeFileSync(meta, JSON.stringify({ provider: "different" })); await assert.rejects(submit(retry), /RETRY_BINDING_CONFIG_CHANGED/);
    writeFileSync(meta, JSON.stringify({ provider: "local", cwd: root })); await assert.rejects(submit(retry), /RETRY_BINDING_CONFIG_CHANGED/);
    writeFileSync(meta, JSON.stringify({ provider: "local" }));
    let token = "";
    const check = () => assert.rejects(submit(retry), (e: {code: string; details?: {confirmation?: string; provider?: string}}) => {
      assert.equal(e.code, "RETRY_CODEX_CONFIRM_ORIGINAL"); assert.equal(e.details?.provider, "local"); token = e.details?.confirmation ?? ""; assert.match(token, /^[0-9a-f]{64}$/); return true;
    });
    await check(); writeFileSync(file, first + "\n# changed again");
    await assert.rejects(submit({ ...retry, confirmOriginal: token }), /RETRY_BINDING_STALE/);
    assert.deepEqual(api.store.read(ws.id, c), failed); await check();
    await submit({ ...retry, confirmOriginal: token });
    // A route selected by managed config can change while the request is queued.
    writeFileSync(meta, JSON.stringify({ provider: "local", url: "https://different.invalid/v1" }));
    await executor.tick(); await executor.idle();
    const refused = api.store.read(ws.id, c);
    assert.equal(refused.transport!.messages.find(m => m.id === messageId)?.attempts?.at(-1)?.code, "NATIVE_BINDING_CONFIG_CHANGED");
    assert.equal(JSON.parse(readFileSync(root + "/calls.json", "utf8")).length, 1);
    writeFileSync(meta, JSON.stringify({ provider: "local" }));
    await client.command(ws.id, c, { ...retry, confirmOriginal: token }, crypto.randomUUID(), refused.revision);
    await executor.tick(); await executor.idle();
    const result = api.store.read(ws.id, c); assert.equal(result.transport!.messages.at(-1)?.text, "CONTINUITY_abcd");
    assert.equal(result.participants[0].sessionEpoch, 1);
    const calls = JSON.parse(readFileSync(root + "/calls.json", "utf8")); assert.equal(calls.length, 2);
    const original = JSON.parse(readFileSync(root + "/source-config/fixture-session.json", "utf8")); assert.ok(calls[1].args.includes(original.id));
  } finally { await executor.stop(); await service.close(); }
}));

async function withCodexEnrollment(run: (f: {
  root: string; meta: string; client: ConversationClient; workspaceId: string; id: string;
  snapshot: () => Conversation;
  send: (text: string) => Promise<void>; tick: () => Promise<void>;
}) => Promise<void>) {
  await fixture(async root => {
    const saved = process.env.AM_FIXTURE_KEY;
    process.env.AM_FIXTURE_KEY = "fixture";
    const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
    const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
    const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
    try {
      const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
      const { conversationId: id } = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "enrollment", mode: "single", primaryParticipantIndex: 0,
        participants: [{ profileId: "direct", name: "A", profile }] });
      const tick = async () => { await executor.tick(); await executor.idle(); };
      await run({ root, meta: root + "/source-config/fixture-probe.json", workspaceId: ws.id, id, client, tick,
        snapshot: () => api.store.read(ws.id, id), send: async text => { await client.send(ws.id, id, text); await tick(); } });
    } finally {
      if (saved === undefined) delete process.env.AM_FIXTURE_KEY; else process.env.AM_FIXTURE_KEY = saved;
      await executor.stop(); await service.close();
    }
  });
}

test("compatible legacy Codex thread enrolls on a normal resume and retains its context after another settings save", () => withCodexEnrollment(async f => {
  // No metadata was available when this legacy binding was created.
  await f.send("CONTINUITY_abcd");
  const file = path.join(path.dirname(f.snapshot().providerSessionBindings[0].cwdPath), "binding.json");
  const binding = () => JSON.parse(readFileSync(file, "utf8"));
  const calls = (): {args: string[]}[] => JSON.parse(readFileSync(f.root + "/calls.json", "utf8"));
  const old = binding(); assert.equal(old.codexProof, undefined);
  writeFileSync(f.meta, JSON.stringify({ provider: "local" }));
  await f.send("recall"); assert.ok(binding().codexProof);
  const settings = f.root + "/source-config/config.toml";
  writeFileSync(settings + ".new", readFileSync(settings, "utf8") + "\n# saved again\n"); renameSync(settings + ".new", settings);
  await f.send("recall again");
  assert.equal(f.snapshot().transport!.messages.at(-1)?.text, "CONTINUITY_abcd");
  assert.equal(binding().epoch, old.epoch); assert.equal(calls().length, 3);
  assert.ok(calls().slice(1).every(call => call.args.includes(old.sessionId)));

  rmSync(f.meta); await f.send("temporary outage");
  const failed = f.snapshot(), last = failed.transport!.messages.at(-1)!;
  assert.equal(last.attempts!.at(-1)!.code, "NATIVE_RESUME_CHECK_UNAVAILABLE");
  const retry = () => f.client.command(f.workspaceId, f.id, { kind: "retry", messageId: last.id }, crypto.randomUUID(), failed.revision);
  for (let i = 0; i < 3; i++) await assert.rejects(retry(), /RETRY_NATIVE_CHECK_UNAVAILABLE/);
  assert.deepEqual(f.snapshot(), failed); assert.equal(calls().length, 3);
  writeFileSync(f.meta, JSON.stringify({ provider: "local" })); await retry(); await f.tick();
  assert.equal(calls().length, 4); assert.equal(binding().sessionId, old.sessionId);
}));

test("a managed route change during Codex enrollment never blesses the new route or replays the first turn", () => withCodexEnrollment(async f => {
  writeFileSync(f.meta, JSON.stringify({ provider: "local" }));
  writeFileSync(f.root + "/source-config/fixture-switch-once.json", JSON.stringify({ provider: "local", url: "https://other.invalid/v1" }));
  await f.send("CONTINUITY_abcd");
  const file = path.join(path.dirname(f.snapshot().providerSessionBindings[0].cwdPath), "binding.json");
  const binding = () => JSON.parse(readFileSync(file, "utf8")), first = binding();
  assert.equal(f.snapshot().turns!.at(-1)!.state, "succeeded"); assert.equal(first.codexProof, undefined);
  await f.send("wrong destination");
  assert.equal(f.snapshot().transport!.messages.at(-1)!.attempts!.at(-1)!.code, "NATIVE_BINDING_CONFIG_CHANGED");
  assert.equal(JSON.parse(readFileSync(f.root + "/calls.json", "utf8")).length, 1);
  writeFileSync(f.meta, JSON.stringify({ provider: "local" })); await f.send("recall");
  assert.equal(f.snapshot().transport!.messages.at(-1)!.text, "CONTINUITY_abcd");
  assert.ok(binding().codexProof); assert.equal(binding().sessionId, first.sessionId);
}));

test("verified Codex control binding survives a harmless settings rewrite but fences a different effective endpoint", async () => fixture(async root => {
  const saved = process.env.AM_FIXTURE_KEY; process.env.AM_FIXTURE_KEY = "fixture-only";
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const c = (await createLegacyConversation(api, client, { workspaceId: ws.id, title: "continuity", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "direct", name: "A", profile }] })).conversationId;
    const file = root + "/source-config/config.toml", meta = root + "/source-config/fixture-probe.json";
    writeFileSync(meta, JSON.stringify({ provider: "local" }));
    const send = async (text: string) => { const { messageId } = await client.send(ws.id, c, text); await executor.tick(); await executor.idle(); return messageId!; };
    await send("CONTINUITY_abcd");
    writeFileSync(file + ".new", readFileSync(file, "utf8") + "\n# settings saved by desktop\n"); renameSync(file + ".new", file);
    await send("recall");
    assert.equal(api.store.read(ws.id, c).transport!.messages.at(-1)?.text, "CONTINUITY_abcd");
    const calls = () => JSON.parse(readFileSync(root + "/calls.json", "utf8")); assert.equal(calls().length, 2);
    assert.ok(calls()[1].args.includes(JSON.parse(readFileSync(root + "/source-config/fixture-session.json", "utf8")).id));
    // Same provider label and exact local file, but managed settings select a new destination.
    writeFileSync(meta, JSON.stringify({ provider: "local", url: "https://other.invalid/v1" }));
    const messageId = await send("stay on original route"), failed = api.store.read(ws.id, c);
    assert.equal(failed.transport!.messages.find(m => m.id === messageId)?.attempts?.at(-1)?.code, "NATIVE_BINDING_CONFIG_CHANGED");
    await assert.rejects(client.command(ws.id, c, { kind: "retry", messageId }, "route-drift", failed.revision), /RETRY_BINDING_CONFIG_CHANGED/);
    assert.deepEqual(api.store.read(ws.id, c), failed); assert.equal(calls().length, 2);
    const attempt = failed.transport!.messages.find(m => m.id === messageId)!.attempts!.at(-1)!;
    const diagnostic = JSON.parse(readFileSync(path.join(await api.store.activityRoot(ws.id), "conversation-failures", attempt.id + ".json"), "utf8"));
    assert.ok(diagnostic.bindingChanges.includes("routeHash"));
    const binding = JSON.parse(readFileSync(path.join(path.dirname(failed.providerSessionBindings[0].cwdPath), "binding.json"), "utf8"));
    assert.ok(Object.values(binding.codexProof).every(v => typeof v === "string" && /^[0-9a-f]{64}$/.test(v)));
    for (const [label, update] of [["managed-policy", { approval: "on-request" }], ["foreign-thread", { cwd: root }]] as const) {
      writeFileSync(meta, JSON.stringify({ provider: "local", ...update }));
      await assert.rejects(client.command(ws.id, c, { kind: "retry", messageId }, label, failed.revision), /RETRY_BINDING_CONFIG_CHANGED/);
    }
    writeFileSync(meta, JSON.stringify({ provider: "local" }));
    process.env.AM_FIXTURE_KEY = "different-fixture-account";
    await assert.rejects(client.command(ws.id, c, { kind: "retry", messageId }, "other-account", failed.revision), /RETRY_BINDING_CONFIG_CHANGED/);
    process.env.AM_FIXTURE_KEY = "fixture-only";
    await client.command(ws.id, c, { kind: "retry", messageId }, "restored", failed.revision); await executor.tick(); await executor.idle();
    assert.equal(calls().length, 3); assert.equal(api.store.read(ws.id, c).transport!.messages.at(-1)?.text, "CONTINUITY_abcd");
  } finally { if (saved === undefined) delete process.env.AM_FIXTURE_KEY; else process.env.AM_FIXTURE_KEY = saved; await executor.stop(); await service.close(); }
}));

for (const partial of [false, true]) test(`${partial ? "partial" : "zero"}-history Codex invitation persists isolation and never sends hidden history on fresh or resume`, async () => fixture(async root => {
  let isolationAllowed = true;
  const capability = new ConversationCapabilities(root + "/client-v1");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p, validateHistoryIsolation: async p => isolationAllowed && await capability.verified(p) });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const c = (await createLegacyConversation(api, client, { workspaceId: ws.id, title: "private history", mode: "single", primaryParticipantIndex: 0, primaryCoordination: false, participants: [{ profileId: "direct", name: "A" }] })).conversationId;
    await client.send(ws.id, c, "HIDDEN_HISTORY_73542");
    await api.update(ws.id, c, value => { value.transport!.messages[0].status = "succeeded"; }, "fixture.historical-message");
    if (partial) { await client.send(ws.id, c, "AUTHORIZED_HISTORY_7812"); await api.update(ws.id, c, v => { v.transport!.messages[1].status = "succeeded"; }, "fixture.authorized-history"); }
    let value = await client.show(ws.id, c);
    await client.command(ws.id, c, { kind: "invite", participant: { profileId: "direct", name: "B", profile }, grant: { selectedMessageIds: partial ? [value.transport!.messages[1].id] : [], boundarySequence: value.transport!.messages.length } }, "invite", value.revision);
    value = await client.show(ws.id, c);
    const b = value.participants[1].id;
    assert.equal((api.store.read(ws.id, c).participants[1] as any).historyIsolation, "codex-v1");
    assert.deepEqual((await client.messages(ws.id, c, undefined, 30, b)).messages.map(m => m.text), partial ? ["AUTHORIZED_HISTORY_7812"] : []);
    for (const request of ["Please reply UNKNOWN.", "Please reply UNKNOWN again."]) {
      const { messageId } = await client.send(ws.id, c, request, undefined, [b]); await executor.tick(); await executor.idle();
      const turn = api.store.read(ws.id, c).turns?.find(t => t.messageId === messageId && t.participantId === b);
      assert.equal(turn?.state, "succeeded", "the invited Codex member must handle its own direct request");
    }
    const prompts = readFileSync(root + "/prompts.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(prompts.length, 2); assert.equal(prompts[0].id, prompts[1].id);
    assert.ok(prompts.every(p => p.isolated && !p.prompt.includes("HIDDEN_HISTORY_73542")));
    assert.equal(api.store.read(ws.id, c).providerSessionBindings.length, 1);
    if (partial) { assert.ok(prompts[0].prompt.includes("AUTHORIZED_HISTORY_7812")); assert.equal(prompts[1].prompt.includes("AUTHORIZED_HISTORY_7812"), false, "resume must reuse the native session's authorized history"); }
    value = await client.show(ws.id, c); isolationAllowed = false;
    await assert.rejects(client.command(ws.id, c, { kind: "member.config", participantId: b, expectedEpoch: 1, replaceSession: true,
      profile: { ...profile, model: "other/model" } }, "change-model", value.revision), /HISTORY_ISOLATION_UNVERIFIED/);
    assert.equal((await client.show(ws.id, c)).revision, value.revision);
    await assert.rejects(client.command(ws.id, c, { kind: "invite", participant: { profileId: "direct", name: "C", profile }, grant: { selectedMessageIds: [], boundarySequence: value.transport!.messages.length } }, "unverified", value.revision), /HISTORY_ISOLATION_UNVERIFIED/);
    assert.equal((await client.show(ws.id, c)).participants.length, 2);
    await client.command(ws.id, c, { kind: "invite", participant: { profileId: "direct", name: "D", profile },
      grant: { selectedMessageIds: value.transport!.messages.map(m => m.id), boundarySequence: value.transport!.messages.length } }, "all-history", value.revision);
    assert.equal(api.store.read(ws.id, c).participants[2].historyIsolation, undefined, "full-history invitations retain the existing profile");
    value = await client.show(ws.id, c);
    const nativeRoot = root + "/client-v1.provider-sessions/codex";
    assert.equal(readdirSync(nativeRoot).length, 1);
    await client.command(ws.id, c, { kind: "delete" }, "delete-isolated", value.revision);
    assert.deepEqual(readdirSync(nativeRoot), []);
    assert.equal(existsSync(root + "/source-config/config.toml"), true);
  } finally { try { await executor.stop(); } finally { await service.close(); } }
}));

test("isolated Codex permits transport diagnostics but rejects every native effect event", async () => {
  const { assertCodexIsolatedOutput } = await import("../packages/runtime/src/conversations/codex-isolation.js");
  assert.doesNotThrow(() => assertCodexIsolatedOutput(JSON.stringify({ type: "error", message: "reconnecting" })));
  assert.doesNotThrow(() => assertCodexIsolatedOutput(JSON.stringify({ type: "item.completed", item: { type: "error", message: "transport diagnostic" } })));
  for (const type of ["command_execution", "file_change", "mcp_tool_call", "web_search", "collab_tool_call", "unknown"]) {
    assert.throws(() => assertCodexIsolatedOutput(JSON.stringify({ type: "item.completed", item: { type } })), /CODEX_ISOLATION_NATIVE_ACTIVITY/);
  }
});

test('updating the macOS desktop bundle preserves the conversation provider identity', { skip: process.platform !== 'darwin' }, async () => fixture(async () => {
  const bundle = 'dev.agentmesh.studio.workspaceclient.verified';
  const old = { bundle: process.env.__CFBundleIdentifier, service: process.env.XPC_SERVICE_NAME };
  try {
    process.env.__CFBundleIdentifier = bundle;
    process.env.XPC_SERVICE_NAME = `application.${bundle}.123.456`;
    const before = await prepareConversationProvider(profile);
    process.env.XPC_SERVICE_NAME = `application.${bundle}.789.234`;
    const after = await prepareConversationProvider(profile);
    assert.equal(after.identityHash, before.identityHash);
    assert.equal(after.execution.env.XPC_SERVICE_NAME, undefined);
    assert.notEqual((await prepareConversationProvider({ ...profile, model: 'fixture/other' })).identityHash, before.identityHash);
  } finally {
    for (const [key, value] of [['__CFBundleIdentifier', old.bundle], ['XPC_SERVICE_NAME', old.service]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}));
