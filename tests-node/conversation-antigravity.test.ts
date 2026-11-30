import { createLegacyConversation } from './helpers/legacy-conversation.js';
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { discoverAdapterModels } from "../packages/runtime/src/adapters/models.js";
import { prepareAdapterInvocation, prepareAdapterSessionInvocation, parseAdapterStructuredSessionResult } from "../packages/runtime/src/adapters/invocation.js";
import { supportsConversationControlTool, prepareConversationProvider } from "../packages/runtime/src/conversations/provider.js";
import { ConversationCapabilities } from "../packages/runtime/src/conversations/capabilities.js";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { NativeConversationRunner } from "../packages/runtime/src/conversations/native-runner.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { conversationToolModels } from "../packages/runtime/src/conversations/tools.js";
import { antigravityEnvironment, prepareAntigravityHome } from "../packages/runtime/src/conversations/antigravity.js";
import { AgentEditForm, agentReasoningOptions } from "../apps/studio-web/src/features/agents/AgentLifecyclePanel.js";
import { createConversationAttachmentApi } from "../packages/runtime/src/conversations/attachment-api.js";
import { ConversationIntentClassifier } from "../packages/runtime/src/conversations/intent-classifier.js";
import { InvocationResourcePermits } from "../packages/runtime/src/invocations/resource-permits.js";
import { startResourceInvocation } from "../packages/runtime/src/invocations/resource-invocation.js";
import { attachConversationImages, type ConversationImage } from "../packages/runtime/src/conversations/image-input.js";

const profile = { toolId: "antigravity-cli", model: "gemini-fixture-low", reasoningEffort: "low" };
const id = "agy-session-12345678";

test("agy advertises conversation sessions, parses current slug catalog and carries effort", () => {
  assert.equal(supportsConversationControlTool(profile.toolId), true);
  const models = discoverAdapterModels(profile.toolId, { runCli: true, providerToolDiscovery: false, commandRunner: () => ({ status: 0, stdout: "gemini-fixture-low\tGemini Fixture (Low)\nclaude-fixture\tClaude Fixture\n", stderr: "" }) });
  assert.equal(models.status, "discovered");
  if (models.status === "discovered") assert.deepEqual(models.models, ["claude-fixture", "gemini-fixture-low"]);
  const agent = { id: "agy", adapter: profile.toolId, command: "agy", args: [], model: profile.model, reasoning_effort: "low" };
  const fresh = prepareAdapterInvocation(agent, { prompt: "hello" });
  assert.ok(fresh.command.includes("--effort"));
  const resume = prepareAdapterSessionInvocation(agent, { prompt: "hello" }, { mode: "resume", providerSessionId: id });
  assert.ok(resume.command.includes("--conversation"));
  assert.ok(resume.command.includes(id));
});

async function fixture(body: (root: string) => Promise<void>, scenario = "normal") {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-agy-test-"))), oldPath = process.env.PATH;
  mkdirSync(root + "/bin"); mkdirSync(root + "/workspace"); mkdirSync(root + "/owned", { mode: 0o700 }); mkdirSync(root + "/private-cwd", { mode: 0o700 });
  writeFileSync(root + "/workspace/AGENTS.md", "HIDDEN_PROJECT_RULE_9284");
  writeFileSync(root + "/scenario", scenario);
  writeFileSync(root + "/bin/agy", `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path'),rl=require('node:readline'),crypto=require('node:crypto'),a=process.argv.slice(2),root=${JSON.stringify(root)};
if(a.includes('--version')){console.log(fs.readFileSync(root+'/scenario','utf8')==='unsupported-version'?'1.5.6':'1.5.5');process.exit(0);}
if(a.includes('--help')){console.log('acp --gemini-dir --app-data-dir --agent --disable-telemetry --include-default-customizations --conversation --effort');process.exit(0);}
const home=a[a.indexOf('--gemini-dir')+1],app=a[a.indexOf('--app-data-dir')+1],dir=path.join(home,app),scenario=fs.readFileSync(root+'/scenario','utf8');let session,model='gemini-fixture',effort='high';
fs.mkdirSync(dir,{recursive:true,mode:0o700});
function send(v){process.stdout.write(JSON.stringify({jsonrpc:'2.0',...v})+'\\n');}
function config(){return [{id:'model',type:'select',currentValue:model,options:['gemini-fixture','claude-fixture'].map(value=>({value,name:value}))},...(model.startsWith('gemini')?[{id:'thought_level',type:'select',currentValue:effort,options:['low','medium','high'].map(value=>({value,name:value}))}]:[])];}
rl.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line),p=m.params||{};fs.appendFileSync(root+'/rpc.jsonl',JSON.stringify({method:m.method,params:p,home,cwd:process.cwd()})+'\\n');
if(m.method==='initialize')return send({id:m.id,result:{protocolVersion:1,agentInfo:{name:'Antigravity ACP Server',version:'1.5.5'},agentCapabilities:{loadSession:true,promptCapabilities:{image:scenario!=='no-image'}}}});
if(m.method==='session/new'){if(scenario==='auth-required')return send({id:m.id,error:{code:-32000,message:'Authentication required'}});session='agy-'+crypto.randomUUID();fs.writeFileSync(path.join(dir,session+'.json'),JSON.stringify({secret:''}));return send({id:m.id,result:{sessionId:session,models:{availableModels:[{modelId:'gemini-fixture-low',name:'Gemini Fixture'},{modelId:'claude-fixture',name:'Claude Fixture'}]},configOptions:config()}});}
if(m.method==='session/load'){session=p.sessionId;const file=path.join(dir,session+'.json');return fs.existsSync(file)?send({id:m.id,result:{configOptions:config(),models:{availableModels:[{modelId:'gemini-fixture-low'},{modelId:'claude-fixture'}]}}}):send({id:m.id,error:{code:-32001,message:'missing session'}});}
if(m.method==='session/set_model')return send({id:m.id,error:{code:-32602,message:'use config receipt'}});
if(m.method==='session/set_config_option'){
if(p.configId==='model'){if(!['gemini-fixture','claude-fixture'].includes(p.value))return send({id:m.id,error:{code:-32602,message:'base model only'}});model=p.value;}
if(p.configId==='thought_level'&&scenario!=='ignored-config')effort=p.value;
return send({id:m.id,result:{configOptions:config()}});}
if(m.method==='session/cancel'){fs.writeFileSync(root+'/cancelled','yes');return;}
if(m.method==='session/prompt'){
const prompt=p.prompt.map(x=>x.text||'').join(''),file=path.join(dir,session+'.json'),state=JSON.parse(fs.readFileSync(file));
const secret=/CONTINUITY_[A-Za-z0-9_-]+/.exec(prompt)?.[0];if(secret){state.secret=secret;fs.writeFileSync(file,JSON.stringify(state));}
fs.writeFileSync(root+'/prompt-started','yes');
if(scenario==='hang')return;
if(scenario==='permission'){send({id:999,method:'session/request_permission',params:{sessionId:session,options:[]}});return;}
if(scenario==='tool'){send({method:'session/update',params:{sessionId:session,update:{sessionUpdate:'tool_call',toolCallId:'native',title:'read'}}});return;}
if(scenario==='malformed'){process.stdout.write('not json\\n');return;}
function finish(){const responses=fs.existsSync(root+'/responses.json')?JSON.parse(fs.readFileSync(root+'/responses.json','utf8')):null;
state.calls=(state.calls||0)+1;fs.writeFileSync(file,JSON.stringify(state));
const text=responses?JSON.stringify(responses[Math.min(state.calls-1,responses.length-1)]):secret?'ACK':prompt.includes('recall')?state.secret||'UNKNOWN':'回复成功';
if(scenario==='abnormal-exit')process.exitCode=7;
send({method:'session/update',params:{sessionId:scenario==='wrong-id'?'other-session-12345678':session,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
return send({id:m.id,result:{stopReason:scenario==='unfinished'?'max_tokens':'end_turn'}});
}if(scenario==='gated'&&prompt.includes('Current user request:\\nA1')){const timer=setInterval(()=>{if(fs.existsSync(root+'/release')){clearInterval(timer);finish();}},10);return;}return finish();
}
if(m.id!==undefined&&m.method)send({id:m.id,error:{code:-32601,message:'unsupported'}});
});
`, { mode: 0o700 });
  process.env.PATH = root + "/bin" + path.delimiter + oldPath;
  try { await body(root); } finally { process.env.PATH = oldPath; rmSync(root, { recursive: true, force: true }); }
}

async function invoke(root: string, prompt: string, mode: "fresh" | "resume" = "fresh", sessionId = id, signal?: AbortSignal, images: ConversationImage[] = []) {
  const provider = await prepareConversationProvider(profile, { historyIsolation: true });
  const prepared = attachConversationImages(profile.toolId, provider.invocation(prompt, root + "/private-cwd", { mode, sessionId }, root + "/owned"), images, root + "/owned").invocation;
  const child = spawn(prepared.command[0], prepared.command.slice(1), { cwd: root + "/private-cwd", env: { ...provider.execution.env, ...prepared.env }, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", data => stdout += data); child.stderr.on("data", data => stderr += data);
  child.stdin.end(prepared.stdin);
  const stop = () => child.kill("SIGTERM"); signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
  const exitCode = await new Promise<number | null>(resolve => child.on("close", resolve));
  clearTimeout(timer); signal?.removeEventListener("abort", stop);
  return { stdout, stderr, exitCode: exitCode ?? 1 };
}

test("agy ACP fresh and resume keep a private native ID, model and effort without a paid capability probe", async () => fixture(async root => {
  const capability = new ConversationCapabilities(root + "/client-v1");
  assert.equal((await capability.status(profile)).state, "verified");
  assert.equal(existsSync(root + "/rpc.jsonl"), false);
  const a = parseAdapterStructuredSessionResult(profile.toolId, await invoke(root, "CONTINUITY_2487"));
  assert.equal(a.failure, undefined); assert.equal(a.outputText, "ACK"); assert.ok(a.providerSessionId);
  const b = parseAdapterStructuredSessionResult(profile.toolId, await invoke(root, "recall", "resume", a.providerSessionId));
  assert.equal(b.failure, undefined); assert.equal(b.providerSessionId, a.providerSessionId); assert.equal(b.outputText, "CONTINUITY_2487");
  const calls = readFileSync(root + "/rpc.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(calls.filter(c => c.method === "session/new").length, 1);
  assert.equal(calls.filter(c => c.method === "session/load").length, 1);
  assert.ok(calls.some(c => c.method === "session/set_config_option" && c.params.value === "low"));
}));

for (const supported of [true, false]) test(`agy image prompt ${supported ? "includes actual image blocks" : "rejects a server without image capability"}`, async () => fixture(async root => {
  const image: ConversationImage = { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rZkAAAAASUVORK5CYII=" };
  const result = await invoke(root, "describe the attached picture", "fresh", id, undefined, [image]);
  const prompts = rpc(root).filter(call => call.method === "session/prompt");
  if (supported) { assert.equal(result.exitCode, 0); assert.deepEqual(prompts[0].params.prompt[1], { type: "image", mimeType: image.mimeType, data: image.data }); }
  else { assert.notEqual(result.exitCode, 0); assert.equal(prompts.length, 0); }
}, supported ? "normal" : "no-image"));

for (const scenario of ["wrong-id", "permission", "tool", "malformed", "unfinished", "ignored-config", "abnormal-exit"]) test(`agy ACP rejects ${scenario} without a successful final`, async () => fixture(async root => {
  const output = await invoke(root, "hello");
  assert.notEqual(output.exitCode, 0);
  assert.ok(parseAdapterStructuredSessionResult(profile.toolId, output).failure);
}, scenario));

test("agy classifier removes native transcripts after confirmed success and definite failure", async () => {
  for (const scenario of ["normal", "malformed"]) await fixture(async root => {
    writeFileSync(root + "/responses.json", JSON.stringify([{ kind: "chat" }]));
    const classify = new ConversationIntentClassifier().classifyWithProfile(profile, "conversation", "message", "hello", [{ id: "a", name: "A" }], ["a"]);
    if (scenario === "normal") assert.equal((await classify).kind, "chat");
    else await assert.rejects(classify);
    const home = rpc(root).find(call => call.method === "session/prompt")?.home;
    assert.ok(home);
    const temporaryDirectory = path.dirname(home);
    try { assert.equal(existsSync(temporaryDirectory), false, "classification must not retain native message history"); }
    finally { rmSync(temporaryDirectory, { recursive: true, force: true }); }
  }, scenario);
});

test("agy editing retains saved effort and disables saving while its catalog is unavailable", () => {
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(AgentEditForm, {
    opened: true, agent: { id: "agy", label: "A", adapter: profile.toolId, model: profile.model, reasoning_effort: "high", capabilities: ["execute"], source_layer: "user" },
    busy: false, onSubmit: async () => {}, onLoadAgentModels: async () => { throw new Error("offline"); },
  })));
  const save = [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].find(match => /Save changes|保存修改/.test(match[1]));
  assert.ok(save, "save button must be rendered");
  assert.match(save[0].slice(0, save[0].indexOf(">")), /disabled/);
  assert.match(html, /value="high"/);
});

test("agy classifier records its running group and removes native state after cancellation", async () => fixture(async root => {
  const controller = new AbortController();
  const result = new ConversationIntentClassifier().classifyWithProfile(profile, "conversation", "message", "PRIVATE_INPUT_582", [{ id: "a", name: "A" }], ["a"], controller.signal)
    .then(() => null, error => error);
  try {
    await until(() => existsSync(root + "/prompt-started"));
    const temporaryDirectory = path.dirname(rpc(root).find(call => call.method === "session/prompt")!.home);
    const markerText = readFileSync(temporaryDirectory + "/recovery.json", "utf8"), marker = JSON.parse(markerText);
    assert.equal(marker.state, "running");
    assert.equal(marker.conversationId, "conversation");
    assert.equal(marker.messageId, "message");
    assert.ok(marker.processGroup.pid > 0);
    assert.equal(marker.processGroup.host, os.hostname());
    assert.doesNotMatch(markerText, /PRIVATE_INPUT_582/);
    controller.abort();
    assert.match(String(await result), /INTENT_CLASSIFIER_CANCELLED/);
    assert.equal(existsSync(temporaryDirectory), false);
  } finally { controller.abort(); await result; }
}, "hang"));

test("agy metadata reads each model's ACP options without any prompt or label inference", async () => fixture(async root => {
  const catalog = conversationToolModels(profile.toolId);
  assert.deepEqual(catalog.models, ["gemini-fixture-low", "claude-fixture"]);
  assert.deepEqual(catalog.modelReasoningEfforts, { "gemini-fixture-low": ["none", "low", "medium", "high"], "claude-fixture": ["none"] });
  const calls = readFileSync(root + "/rpc.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.ok(calls.every(c => c.method !== "session/prompt"));
}));

test("agy catalog authentication failures remain explicit without exposing provider errors or invoking a model", async () => fixture(async root => {
  const catalog = conversationToolModels(profile.toolId);
  assert.equal((catalog as any).diagnosticCode, "PROVIDER_AUTH_REQUIRED");
  assert.deepEqual(catalog.models, []);
  assert.match(catalog.diagnostic!, /登录.*刷新/);
  assert.doesNotMatch(readFileSync(root + "/rpc.jsonl", "utf8"), /session\/prompt/);
}, "auth-required"));

test("agy missing native session fails without fresh fallback or prompt", async () => fixture(async root => {
  const output = await invoke(root, "recall", "resume", "missing-session-12345678");
  assert.notEqual(output.exitCode, 0);
  assert.match(output.stderr, /AGY_ACP_SESSION_UNAVAILABLE/);
  const calls = readFileSync(root + "/rpc.jsonl", "utf8");
  assert.doesNotMatch(calls, /session\/new|session\/prompt/);
}));

test("agy refuses an unverified CLI version before opening a session", async () => fixture(async root => {
  await assert.rejects(prepareConversationProvider(profile), /CONTROL_PROVIDER_UNVERIFIED/);
  assert.equal(existsSync(root + "/rpc.jsonl"), false);
}, "unsupported-version"));

test("agy refuses injected cwd rules, repository ancestry and changed private configuration", async () => fixture(async root => {
  const provider = await prepareConversationProvider(profile);
  const invoke = (cwd: string) => provider.invocation("hello", cwd, { mode: "fresh", sessionId: id }, root + "/owned");
  writeFileSync(root + "/private-cwd/AGENTS.md", "MUST_NOT_LOAD");
  assert.throws(() => invoke(root + "/private-cwd"), /AGY_PRIVATE_CWD_CHANGED/);
  rmSync(root + "/private-cwd/AGENTS.md"); mkdirSync(root + "/.git");
  assert.throws(() => invoke(root + "/private-cwd"), /AGY_PRIVATE_CWD_IN_REPOSITORY/);
  rmSync(root + "/.git", { recursive: true });
  invoke(root + "/private-cwd");
  writeFileSync(root + "/owned/gemini/config/hooks.json", "{}");
  assert.throws(() => invoke(root + "/private-cwd"), /AGY_PRIVATE_CUSTOMIZATIONS_CHANGED/);
  rmSync(root + "/owned/gemini/config/hooks.json");
  writeFileSync(root + "/owned/gemini/agentmesh/settings.json", "{}");
  assert.throws(() => invoke(root + "/private-cwd"), /AGY_PRIVATE_CONFIG_CHANGED/);
  symlinkSync(root + "/owned", root + "/alias");
  assert.throws(() => prepareAntigravityHome(root + "/alias"), /AGY_PRIVATE_DIRECTORY_CHANGED/);
  assert.equal(existsSync(root + "/rpc.jsonl"), false);
}));

test("agy removes inherited configuration injection and the agent selector respects each model's choices", () => {
  assert.deepEqual(antigravityEnvironment({ HOME: "/owned", PATH: "/bin", HTTPS_PROXY: "proxy", GEMINI_API_KEY: "secret", AGY_CONFIG: "/outside", NODE_OPTIONS: "--import outside", AGENTMESH_PARENT_RESOURCE_PERMIT: "permit" }),
    { HOME: "/owned", PATH: "/bin", HTTPS_PROXY: "proxy", AGENTMESH_PARENT_RESOURCE_PERMIT: "permit" });
  const entry = { status: "ready" as const, options: ["a", "b"], modelReasoningEfforts: { a: ["none", "low", "high"], b: ["none"] } };
  assert.deepEqual(agentReasoningOptions(profile.toolId, "a", entry), ["none", "low", "high"]);
  assert.deepEqual(agentReasoningOptions(profile.toolId, "b", entry), ["none"]);
  assert.deepEqual(agentReasoningOptions(profile.toolId, "unknown", entry), ["none"]);
});

test("agy ACP cancellation stops an active prompt", async () => fixture(async root => {
  const controller = new AbortController(), run = invoke(root, "hello", "fresh", id, controller.signal);
  for (let i = 0; i < 200 && !existsSync(root + "/prompt-started"); i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(existsSync(root + "/prompt-started"), true);
  controller.abort(); const result = await run;
  assert.notEqual(result.exitCode, 0); assert.equal(existsSync(root + "/cancelled"), true);
}, "hang"));

test("agy managed cancellation confirms the worker and ACP process group exited before releasing its permit", async () => fixture(async root => {
  const provider = await prepareConversationProvider(profile);
  const prepared = provider.invocation("hello", root + "/private-cwd", { mode: "fresh", sessionId: id }, root + "/owned");
  mkdirSync(root + "/permits", { mode: 0o700 });
  const controller = new AbortController();
  const handle = await startResourceInvocation({ command: prepared.command[0], args: prepared.command.slice(1), stdin: prepared.stdin,
    cwd: root + "/private-cwd", env: { ...provider.execution.env, ...prepared.env }, timeoutMs: 10000, signal: controller.signal,
    permits: new InvocationResourcePermits({ directory: root + "/permits" }) });
  try {
    await until(() => existsSync(root + "/prompt-started"));
    controller.abort();
    const output = await handle.result;
    assert.equal(output.cancelled, true);
    assert.equal(output.processGroupGone, true);
    assert.equal(output.closeConfirmed, true);
    assert.ok(parseAdapterStructuredSessionResult(profile.toolId, { ...output, exitCode: output.exitCode ?? 1 }).failure);
    assert.equal(await handle.release(), true);
  } finally { controller.abort(); await handle.result; await handle.release(); }
}, "hang"));

for (const partial of [false, true]) test(`agy ${partial ? "selected" : "zero"} history invitation never sends hidden messages and purges owned state`, async () => fixture(async root => {
  const capability = new ConversationCapabilities(root + "/client-v1");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p, validateHistoryIsolation: p => capability.verified(p) });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const c = (await createLegacyConversation(api, client, { workspaceId: ws.id, title: "agy history", primaryCoordination: false, mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "direct", name: "A" }] })).conversationId;
    await client.send(ws.id, c, "HIDDEN_HISTORY_8483");
    await api.update(ws.id, c, v => { v.transport!.messages[0].status = "succeeded"; }, "fixture.history");
    if (partial) { await client.send(ws.id, c, "AUTHORIZED_HISTORY_5819"); await api.update(ws.id, c, v => { v.transport!.messages[1].status = "succeeded"; }, "fixture.history"); }
    let value = await client.show(ws.id, c);
    await client.command(ws.id, c, { kind: "invite", participant: { profileId: "direct", name: "B", profile }, grant: { selectedMessageIds: partial ? [value.transport!.messages[1].id] : [], boundarySequence: value.transport!.messages.length } }, "invite", value.revision);
    value = await client.show(ws.id, c); const b = value.participants[1].id;
    assert.equal(value.participants[1].historyIsolation, "antigravity-v1");
    for (const text of ["first", "second"]) { await client.send(ws.id, c, text, undefined, [b]); await executor.tick(); await executor.idle(); assert.equal(api.store.read(ws.id, c).turns!.at(-1)!.state, "succeeded", JSON.stringify(api.store.read(ws.id, c).turns!.at(-1))); }
    const calls = readFileSync(root + "/rpc.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
    const prompts = calls.filter(c => c.method === "session/prompt");
    assert.equal(prompts.length, 2); assert.equal(prompts[0].params.sessionId, prompts[1].params.sessionId);
    assert.ok(prompts.every(c => !JSON.stringify(c).includes("HIDDEN_HISTORY_8483")));
    assert.ok(calls.every(c => !c.cwd.startsWith(root + "/workspace")));
    if (partial) { assert.ok(JSON.stringify(prompts[0]).includes("AUTHORIZED_HISTORY_5819")); assert.equal(JSON.stringify(prompts[1]).includes("AUTHORIZED_HISTORY_5819"), false, "resume must reuse the native session's authorized history"); }
    const nativeRoot = root + "/client-v1.provider-sessions/antigravity";
    assert.equal(readdirSync(nativeRoot).length, 1);
    value = await client.show(ws.id, c); await client.command(ws.id, c, { kind: "delete" }, "delete", value.revision);
    assert.deepEqual(readdirSync(nativeRoot), []); assert.equal(existsSync(root + "/workspace/AGENTS.md"), true);
  } finally { await executor.stop(); await service.close(); }
}));

async function nativeConversation(root: string, names: string[], body: (f: {
  api: ReturnType<typeof createConversationApi>; client: ConversationClient; executor: ConversationExecutor;
  workspaceId: string; conversationId: string;
}) => Promise<void>) {
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const attachments = createConversationAttachmentApi(api);
  const service = await runRuntimeService({ directory: root + "/runtime", handler: async (req, res, ctx) => await attachments.handle(req, res) || api.handle(req, res, ctx), onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const conversationId = (await createLegacyConversation(api, client, { workspaceId: ws.id, title: "agy native", primaryCoordination: false, mode: names.length > 1 ? "team" : "single", primaryParticipantIndex: 0,
      participants: names.map(name => ({ profileId: "direct", name, profile })) })).conversationId;
    await body({ api, client, executor, workspaceId: ws.id, conversationId });
  } finally { await executor.stop(); await service.close(); }
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 7000;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(check(), "native fixture did not reach the expected boundary");
}

for (const first of [false, true]) test(`agy ${first ? "first" : "resumed"} cancelled prompt continues the original session`, async () => fixture(async root => {
  await nativeConversation(root, ["A"], async ({ api, client, executor, workspaceId: w, conversationId: c }) => {
    if (!first) { await client.send(w, c, "CONTINUITY_BEFORE_CANCEL"); await executor.tick(); await executor.idle(); }
    await client.send(w, c, "A1"); await executor.tick();
    await until(() => rpc(root).some(call => call.method === "session/prompt" && call.params.prompt[0].text.includes("Current user request:\nA1")));
    let value = api.store.read(w, c); const execution = value.executions!.at(-1)!;
    await client.command(w, c, { kind: "execution.control", executionId: execution.id, action: "cancel", expectedExecutionRevision: execution.revision }, "cancel", value.revision);
    await executor.tick(); await executor.idle();
    assert.equal(api.store.read(w, c).turns!.at(-1)!.state, "cancelled");
    await client.send(w, c, "recall"); await executor.tick(); await executor.idle();
    value = api.store.read(w, c);
    assert.equal(value.turns!.at(-1)!.state, "succeeded");
    const prompts = rpc(root).filter(call => call.method === "session/prompt");
    assert.equal(prompts.length, first ? 2 : 3);
    assert.equal(new Set(prompts.map(call => call.params.sessionId)).size, 1);
    assert.equal(rpc(root).filter(call => call.method === "session/new").length, 1);
    if (!first) assert.equal(value.transport!.messages.at(-1)!.text, "CONTINUITY_BEFORE_CANCEL");
    assert.equal(value.participants[0].sessionEpoch, 1);
  });
}, "gated"));

/** Point the member's session at another route, as if it had been bound under a different service. */
function rebindRoute(conversation: { providerSessionBindings: Array<{ cwdPath: string }> }, configHash: string | null) {
  const file = path.join(path.dirname(conversation.providerSessionBindings[0].cwdPath), "binding.json");
  const record = JSON.parse(readFileSync(file, "utf8")), previous = record.configHash;
  record.configHash = configHash; writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
  return previous as string;
}

test("agy environment that does not choose a service keeps the same native session", async () => fixture(async root => {
  await nativeConversation(root, ["A"], async ({ api, client, executor, workspaceId: w, conversationId: c }) => {
    const send = async (text: string) => { await client.send(w, c, text); await executor.tick(); await executor.idle(); return api.store.read(w, c); };
    assert.equal((await send("first")).turns!.at(-1)!.state, "succeeded");
    const before = process.env.SSL_CERT_FILE;
    try {
      process.env.SSL_CERT_FILE = "AGY_UNRELATED";
      assert.equal((await send("second")).turns!.at(-1)!.state, "succeeded");
    } finally { if (before === undefined) delete process.env.SSL_CERT_FILE; else process.env.SSL_CERT_FILE = before; }
    const prompts = rpc(root).filter(v => v.method === "session/prompt");
    assert.equal(prompts.length, 2); assert.equal(prompts[0].params.sessionId, prompts[1].params.sessionId);
  });
}));

test("agy route drift records a specific unspawned failure and restoring it resumes the same native session", async () => fixture(async root => {
  await nativeConversation(root, ["A"], async ({ api, client, executor, workspaceId: w, conversationId: c }) => {
    const send = async (text: string) => { await client.send(w, c, text); await executor.tick(); await executor.idle(); return api.store.read(w, c); };
    const first = await send("first"); assert.equal(first.turns!.at(-1)!.state, "succeeded");
    const original = rebindRoute(first, "f".repeat(64));
    const failed = await send("second"), attempt = failed.transport!.messages.filter(m => !m.senderParticipantId).at(-1)!.attempts!.at(-1)!;
    assert.equal(attempt.code, "NATIVE_BINDING_CONFIG_CHANGED");
    assert.equal(attempt.unspawned, true); assert.equal(attempt.startedAt, null);
    const failedMessageId = failed.turns!.at(-1)!.messageId, retry = { kind: "retry" as const, messageId: failedMessageId };
    assert.equal((await client.messageEvidence(w, c, failedMessageId)).nextAction, "check_binding");
    for (let i = 0; i < 2; i++) await assert.rejects(client.command(w, c, retry, "rejected-" + i, failed.revision), /RETRY_BINDING_CONFIG_CHANGED/);
    assert.deepEqual(api.store.read(w, c), failed, "failed checks neither enqueue nor spend attempts or change the epoch");
    const diagnostic = JSON.parse(readFileSync(root + "/client-v1/activity/" + w + "/conversation-failures/" + failed.turns!.at(-1)!.id + ".json", "utf8"));
    assert.equal(diagnostic.stage, "binding.claim"); assert.equal(diagnostic.code, attempt.code);
    assert.equal(JSON.stringify(diagnostic).includes("second"), false);
    rebindRoute(failed, original);
    await client.command(w, c, retry, "repaired", api.store.read(w, c).revision);
    await executor.tick(); await executor.idle();
    assert.equal(api.store.read(w, c).turns!.at(-1)!.state, "succeeded");
    const prompts = rpc(root).filter(v => v.method === "session/prompt");
    assert.equal(prompts.length, 2); assert.equal(prompts[0].params.sessionId, prompts[1].params.sessionId);
  });
}));

test("confirmed route-drift replacement retries exactly the original message in a new epoch", async () => fixture(async root => {
  await nativeConversation(root, ["A"], async ({ api, client, executor, workspaceId: w, conversationId: c }) => {
    await client.send(w, c, "first"); await executor.tick(); await executor.idle();
    rebindRoute(api.store.read(w, c), "f".repeat(64));
    const sent = await client.send(w, c, "second"); await executor.tick(); await executor.idle();
    const failed = api.store.read(w, c), member = failed.participants[0];
    assert.equal(failed.turns!.at(-1)!.state, "failed");
    const retry = {kind: "retry" as const, messageId: sent.messageId!, replacement: {participantId: member.id, expectedEpoch: member.sessionEpoch}};
    await assert.rejects(client.command(w, c, {...retry, replacement: {...retry.replacement, expectedEpoch: 2}}, "stale", failed.revision), /RETRY_BINDING_STALE/);
    assert.deepEqual(api.store.read(w, c), failed);
    const receipt = await client.command(w, c, retry, "confirmed", failed.revision);
    assert.deepEqual(await client.command(w, c, retry, "confirmed", failed.revision), receipt);
    await executor.tick(); await executor.idle();
    const final = api.store.read(w, c), turns = final.turns!.filter(t => t.messageId === sent.messageId);
    assert.deepEqual(turns.map(t => [t.epoch, t.state]), [[1, "failed"], [2, "succeeded"]]);
    assert.equal(final.transport!.messages.filter(m => !m.senderParticipantId).length, 2);
    assert.equal(final.transport!.events.filter(e => e.kind === "conversation.retry").length, 1);
    assert.equal(rpc(root).filter(call => call.method === "session/new").length, 2);
  });
}));

test("agy desktop and terminal presentation environments resume the same native session", async () => fixture(async root => {
  await nativeConversation(root, ["A"], async ({ api, client, executor, workspaceId: w, conversationId: c }) => {
    const send = async (text: string) => { await client.send(w, c, text); await executor.tick(); await executor.idle(); return api.store.read(w, c); };
    assert.equal((await send("first")).turns!.at(-1)!.state, "succeeded");
    const values = { PATH: process.env.PATH + path.delimiter + "/synthetic-unused-bin", LANG: "zh_CN.UTF-8", LC_ALL: "C", LC_CTYPE: "C", TERM: "xterm-256color", COLORTERM: "truecolor" };
    const before = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    try {
      Object.assign(process.env, values);
      const resumed = await send("second"), attempt = resumed.transport!.messages.filter(m => !m.senderParticipantId).at(-1)!.attempts!.at(-1)!;
      assert.equal(attempt.state, "succeeded"); assert.equal(attempt.code, null);
      const prompts = rpc(root).filter(value => value.method === "session/prompt");
      assert.equal(prompts.length, 2); assert.equal(prompts[0].params.sessionId, prompts[1].params.sessionId);
    } finally { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
}));
function rpc(root: string): any[] {
  return existsSync(root + "/rpc.jsonl") ? readFileSync(root + "/rpc.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
}

test("agy members run concurrently and keep independent native IDs while one member's second message waits", async () => fixture(async root => {
  await nativeConversation(root, ["A", "B"], async ({ api, client, executor, workspaceId: ws, conversationId: c }) => {
    const [a, b] = api.store.read(ws, c).participants;
    await client.send(ws, c, "A1", undefined, [a.id]);
    await client.send(ws, c, "A2", undefined, [a.id]);
    await client.send(ws, c, "B1", undefined, [b.id]);
    await executor.tick(); await executor.tick();
    await until(() => api.store.read(ws, c).turns?.some(t => t.participantId === b.id && t.state === "succeeded") === true);
    await until(() => rpc(root).filter(call => call.method === "session/prompt").length === 2);
    assert.equal(rpc(root).filter(call => call.method === "session/prompt").length, 2);
    assert.equal(executor.activeCount(), 1);
    writeFileSync(root + "/release", "yes"); await executor.idle(); await executor.tick(); await executor.idle();
    const prompts = rpc(root).filter(call => call.method === "session/prompt");
    assert.equal(prompts.length, 3);
    const first = prompts.find(p => p.params.prompt[0].text.includes("Current user request:\nA1"));
    const second = prompts.find(p => p.params.prompt[0].text.includes("Current user request:\nA2"));
    const other = prompts.find(p => p.params.prompt[0].text.includes("Current user request:\nB1"));
    assert.ok(first && second && other);
    assert.equal(first.params.sessionId, second.params.sessionId);
    assert.notEqual(first.params.sessionId, other.params.sessionId);
    assert.notEqual(first.home, other.home);
    assert.ok(api.store.read(ws, c).turns!.every(t => t.state === "succeeded"));
  });
}, "gated"));

test("agy uses authorized runtime file actions and resumes the same execution session through read/write/check", async () => fixture(async root => {
  writeFileSync(root + "/workspace/input.txt", "authorized input");
  writeFileSync(root + "/responses.json", JSON.stringify([
    { text: "read", disposition: "continue", actions: [], fileActions: [{ operation: "read", path: "input.txt" }] },
    { text: "write", disposition: "continue", actions: [], fileActions: [{ operation: "write", path: "output.txt", content: "verified output", expectedHash: null }] },
    { text: "check", disposition: "continue", actions: [], fileActions: [{ operation: "check", path: "output.txt", contains: "verified output" }] },
    { text: "done", disposition: "done", actions: [] },
  ]));
  await nativeConversation(root, ["A"], async ({ api, client, executor, workspaceId: ws, conversationId: c }) => {
    let value = api.store.read(ws, c);
    await client.command(ws, c, { kind: "files.configure", expectedScopeRevision: 0, grants: [{ participantId: value.primaryParticipantId, path: "", kind: "directory", access: "edit" }] }, "scope", value.revision);
    value = api.store.read(ws, c);
    await client.command(ws, c, { kind: "work.create", text: "read input, create output, then verify" }, "work", value.revision);
    for (let i = 0; i < 4; i++) { await executor.tick(); await executor.idle(); }
    assert.equal(readFileSync(root + "/workspace/output.txt", "utf8"), "verified output");
    const prompts = rpc(root).filter(p => p.method === "session/prompt");
    assert.equal(prompts.length, 4); assert.equal(new Set(prompts.map(p => p.params.sessionId)).size, 1);
    assert.ok(prompts.every(p => !p.cwd.startsWith(root + "/workspace") && !JSON.stringify(p.params).includes("HIDDEN_PROJECT_RULE_9284")));
    assert.ok(JSON.stringify(prompts[1].params).includes("authorized input"));
    assert.ok(api.store.read(ws, c).turns!.every(t => t.state === "succeeded"));
  });
}));

test("agy receives attachment bytes only for their authorized member", async () => fixture(async root => {
  await nativeConversation(root, ["A", "B"], async ({ api, client, executor, workspaceId: ws, conversationId: c }) => {
    const [a, b] = api.store.read(ws, c).participants;
    const uploaded = await client.uploadAttachment(ws, c, { name: "private.txt", mimeType: "text/plain", bytes: Buffer.from("ATTACHMENT_SECRET_89421") }, [{ participantId: a.id, access: "read" }]);
    const value = api.store.read(ws, c);
    await client.command(ws, c, { kind: "send", text: "read authorized material", attachmentIds: [uploaded.attachment.id], participantIds: [a.id] }, "send-material", value.revision);
    await executor.tick(); await executor.idle();
    await client.send(ws, c, "hello B", undefined, [b.id]); await executor.tick(); await executor.idle();
    const prompts = rpc(root).filter(p => p.method === "session/prompt");
    assert.equal(prompts.length, 2);
    assert.ok(JSON.stringify(prompts[0].params).includes("ATTACHMENT_SECRET_89421"));
    assert.ok(!JSON.stringify(prompts[1].params).includes("ATTACHMENT_SECRET_89421"));
  });
}));
