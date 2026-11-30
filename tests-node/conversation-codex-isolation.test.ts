import { createLegacyConversation } from './helpers/legacy-conversation.js';
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, readFileSync, writeFileSync, renameSync, rmSync, existsSync, readdirSync, readlinkSync as fsReadLink } from "node:fs";
import os from "node:os";
import type { Conversation } from "../packages/core/src/conversations.js";
import path from "node:path";
import test from "node:test";
import { prepareConversationProvider, ToolVersionUnverifiedError } from "../packages/runtime/src/conversations/provider.js";
import { supportsBoundedProvider } from "../packages/runtime/src/conversations/native-boundary.js";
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
if(a.includes('--version'))console.log(process.env.AM_FAKE_CODEX_VERSION||'codex-cli 0.167.0');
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

test("each verified Codex version runs the controlled profile under its own contract; others are refused with the detected version", async () => fixture(async () => {
  const previous = process.env.AM_FAKE_CODEX_VERSION;
  try {
    for (const [version, contract] of [["codex-cli 0.167.0", "codex-text-only-0.167.0-v1"], ["codex-cli 0.172.0", "codex-text-only-0.172.0-v1"]]) {
      process.env.AM_FAKE_CODEX_VERSION = version;
      const prepared = await prepareConversationProvider(profile, { historyIsolation: true });
      assert.equal(prepared.isolationContract, contract, version);
      if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) assert.equal(supportsBoundedProvider("codex-cli", contract), true);
    }
    assert.equal(supportsBoundedProvider("codex-cli", "codex-text-only-0.173.0-v1"), false);
    process.env.AM_FAKE_CODEX_VERSION = "codex-cli 0.173.0";
    await assert.rejects(prepareConversationProvider(profile, { historyIsolation: true }), (error: unknown) => {
      assert.ok(error instanceof ToolVersionUnverifiedError);
      assert.equal(error.message, "ISOLATION_PROBE_UNSUPPORTED");
      assert.equal(error.detected, "codex-cli 0.173.0");
      assert.match(error.verified, /0\.167\.0.*0\.172\.0/);
      return true;
    });
    // Unbounded, non-isolated runs are not version-pinned.
    assert.equal((await prepareConversationProvider(profile)).isolationContract, undefined);
  } finally { if (previous === undefined) delete process.env.AM_FAKE_CODEX_VERSION; else process.env.AM_FAKE_CODEX_VERSION = previous; }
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

test("a Codex member keeps its session across saves that do not route, and a changed endpoint waits for the user", async () => fixture(async root => {
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const c = (await createLegacyConversation(api, client, { workspaceId: ws.id, title: "route", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "direct", name: "A", profile }] })).conversationId;
    const file = root + "/source-config/config.toml", original = readFileSync(file, "utf8");
    const save = (text: string) => { writeFileSync(file + ".new", text); renameSync(file + ".new", file); };
    const calls = (): { args: string[] }[] => JSON.parse(readFileSync(root + "/calls.json", "utf8"));
    const send = async (text: string) => { const { messageId } = await client.send(ws.id, c, text); await executor.tick(); await executor.idle(); return messageId!; };
    const lastCode = (messageId: string) => api.store.read(ws.id, c).transport!.messages.find(m => m.id === messageId)?.attempts?.at(-1)?.code;
    await send("CONTINUITY_abcd");
    const thread = JSON.parse(readFileSync(root + "/source-config/fixture-session.json", "utf8")).id;
    // Settings that do not choose a service, saved by renaming a new file over the old one.
    save(original + '\n[features]\nexample=true\n');
    await send("recall");
    assert.equal(api.store.read(ws.id, c).transport!.messages.at(-1)?.text, "CONTINUITY_abcd");
    assert.equal(calls().length, 2); assert.ok(calls()[1].args.includes(thread));

    save('openai_base_url = "https://other.invalid/v1"\n' + original);
    const messageId = await send("stay on the original route"), failed = api.store.read(ws.id, c);
    assert.equal(lastCode(messageId), "NATIVE_BINDING_CONFIG_CHANGED"); assert.equal(calls().length, 2);
    const attempt = failed.transport!.messages.find(m => m.id === messageId)!.attempts!.at(-1)!;
    assert.match(attempt.cliError ?? "", /配置文件 config\.toml/);
    const diagnostic = JSON.parse(readFileSync(path.join(await api.store.activityRoot(ws.id), "conversation-failures", attempt.id + ".json"), "utf8"));
    assert.deepEqual(diagnostic.bindingChanges, ["配置文件 config.toml"]);
    const retry = { kind: "retry" as const, messageId };
    await assert.rejects(client.command(ws.id, c, retry, "still-changed", failed.revision),
      (error: { code?: string; message: string; details?: { changes?: string[] } }) => /RETRY_BINDING_CONFIG_CHANGED/.test(error.code ?? error.message) && error.details?.changes?.[0] === "配置文件 config.toml");
    assert.deepEqual(api.store.read(ws.id, c), failed, "a refused retry changes nothing");

    // Changed back: a plain retry resumes the original thread.
    save(original);
    await client.command(ws.id, c, retry, "restored", failed.revision); await executor.tick(); await executor.idle();
    assert.equal(api.store.read(ws.id, c).transport!.messages.at(-1)?.text, "CONTINUITY_abcd");
    assert.equal(calls().length, 3); assert.ok(calls()[2].args.includes(thread));

    // Changed again, and the user chooses a new session.
    save('openai_base_url = "https://other.invalid/v1"\n' + original);
    const next = await send("new route"), refused = api.store.read(ws.id, c);
    assert.equal(lastCode(next), "NATIVE_BINDING_CONFIG_CHANGED");
    await client.command(ws.id, c, { kind: "retry", messageId: next, replacement: { participantId: refused.participants[0].id, expectedEpoch: 1 } }, "replace", refused.revision);
    await executor.tick(); await executor.idle();
    const replaced = api.store.read(ws.id, c);
    assert.equal(replaced.participants[0].sessionEpoch, 2); assert.equal(calls().length, 4); assert.ok(!calls()[3].args.includes("resume"));
    assert.equal(replaced.transport!.messages.find(m => m.id === next)?.status, "succeeded");
  } finally { await executor.stop(); await service.close(); }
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

test('the desktop launch label never reaches the provider or its identity', { skip: process.platform !== 'darwin' }, async () => fixture(async () => {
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
