import { createLegacyConversation } from './helpers/legacy-conversation.js';
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareConversationProvider } from "../packages/runtime/src/conversations/provider.js";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { NativeConversationRunner } from "../packages/runtime/src/conversations/native-runner.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";

const help2 = "run --format --session --agent --model --standalone --archived api";
async function withProvider(version: string, help: string, body: (provider: Awaited<ReturnType<typeof prepareConversationProvider>>) => void | Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-opencode2-"))), oldPath = process.env.PATH;
  const bin = path.join(root, "bin"); mkdirSync(bin);
  writeFileSync(path.join(bin, "opencode"), `#!${process.execPath}\nconst args=process.argv.slice(2);console.log(args.includes('--version')?${JSON.stringify(version)}:${JSON.stringify(help)});`, { mode: 0o700 });
  process.env.PATH = bin + path.delimiter + oldPath;
  try { await body(await prepareConversationProvider({ toolId: "opencode-cli", model: "fixture/model", reasoningEffort: "xhigh" })); }
  finally { process.env.PATH = oldPath; rmSync(root, { recursive: true, force: true }); }
}

test("OpenCode 2 uses a private server, controlled agent and model suffix without removed flags", async () => {
  await withProvider("opencode v2.2.6", help2, provider => {
    const invocation = provider.invocation("hello", "/controlled/workspace", { mode: "fresh", sessionId: "owned-fresh-session" });
    const args = invocation.command.slice(1);
    assert.ok(args.includes("--standalone"));
    assert.ok(args.includes("--archived"));
    assert.equal(args[args.indexOf("--agent") + 1], "agentmesh");
    assert.equal(args[args.indexOf("--model") + 1], "fixture/model#xhigh");
    for (const flag of ["--pure", "--dir", "--variant", "--session", "--auto", "--continue"]) assert.equal(args.includes(flag), false, flag);
    const config = JSON.parse(provider.execution.env.OPENCODE_CONFIG_CONTENT);
    assert.deepEqual(config.agents.agentmesh.permissions, [{ action: "*", resource: "*", effect: "deny" }]);
    for (const action of ["tool.use", "mcp.use", "skill.use", "plugin.use", "websearch.use"]) assert.ok(config.policies.some((p: { action: string; effect: string }) => p.action === action && p.effect === "deny"));
    assert.equal(provider.execution.env.OPENCODE_CONFIG_PROJECT_DISABLE, "1");
    assert.equal(provider.execution.env.OPENCODE_DISABLE_AUTOUPDATE, "1");
    assert.equal(provider.execution.env.PWD, undefined);
  });
});

test("OpenCode 2 resume requests an exact session and provides a read-only existence check", async () => {
  await withProvider("opencode v2.2.6", help2, provider => {
    const session = { mode: "resume" as const, sessionId: "ses_owned_12345678" };
    const invocation = provider.invocation("second", "/controlled/workspace", session);
    assert.equal(invocation.command[invocation.command.indexOf("--session") + 1], session.sessionId);
    const check = (provider as any).sessionCheck?.("/controlled/workspace", session);
    assert.ok(check, "resume must not silently recreate a missing 2.x session");
    assert.deepEqual(check.command.slice(1), ["api", "--standalone", "GET", "/api/session/ses_owned_12345678"]);
    assert.equal(check.acceptsOutput(JSON.stringify({ data: { id: session.sessionId, location: { directory: "/controlled/workspace" } } })), true);
    assert.equal(check.acceptsOutput(JSON.stringify({ data: { id: "ses_other", location: { directory: "/controlled/workspace" } } })), false);
    assert.equal(check.acceptsOutput(JSON.stringify({ data: { id: session.sessionId, location: { directory: "/other/workspace" } } })), false);
    assert.equal(check.acceptsOutput("not JSON"), false);
    assert.equal((provider as any).sessionCheck("/controlled/workspace", { ...session, mode: "fresh" }), undefined);
  });
});

test("the previously supported OpenCode 1 protocol keeps its existing invocation", async () => {
  await withProvider("1.19.5", "run --format --session --dir --pure --agent --variant", provider => {
    const args = provider.invocation("hello", "/controlled/workspace", { mode: "fresh", sessionId: "owned-fresh-session" }).command;
    assert.ok(args.includes("--pure")); assert.ok(args.includes("--dir")); assert.ok(args.includes("--variant"));
    assert.equal(args.includes("--standalone"), false);
  });
});

test("OpenCode 2 without its private-server protocol and unknown major versions remain rejected", async () => {
  await assert.rejects(withProvider("opencode v2.2.6", "run --format --session --agent --model", () => {}), /CONTROL_PROVIDER_UNVERIFIED/);
  await assert.rejects(withProvider("opencode v3.0.0", help2, () => {}), /CONTROL_PROVIDER_UNVERIFIED/);
});

for (const lookup of ["valid", "missing", "other-directory", "native-skill"] as const) test(`OpenCode 2 native runner ${lookup} lookup preserves the owned binding before a second prompt`, async () => {
  const canResume = lookup === "valid" || lookup === "native-skill";
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-opencode2-runner-"))), oldPath = process.env.PATH;
  const bin = path.join(root, "bin"), workspace = path.join(root, "workspace"), calls = path.join(root, "calls.json");
  mkdirSync(bin); mkdirSync(workspace); writeFileSync(calls, "[]");
  writeFileSync(path.join(bin, "opencode"), `#!${process.execPath}
const fs=require('node:fs'),a=process.argv.slice(2),id='ses_owned_12345678';
if(a.includes('--version'))console.log('opencode v2.2.6');
else if(a.includes('--help'))console.log(${JSON.stringify(help2)});
else if(a[0]==='api'){if(${JSON.stringify(lookup)}==='missing'){console.error('HTTP 404 Not Found');process.exitCode=1;}else console.log(JSON.stringify({data:{id,location:{directory:${JSON.stringify(lookup)}==='other-directory'?'/other':process.cwd()}}}));}
else{const file=${JSON.stringify(calls)},calls=JSON.parse(fs.readFileSync(file));calls.push(a);fs.writeFileSync(file,JSON.stringify(calls));
const text=JSON.stringify({text:'reply',disposition:'done',actions:[]})+'\\n\\n---\\n_used_: skills=无 · tools=无';
if(${JSON.stringify(lookup)}==='native-skill'&&!JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).plugins?.includes('-opencode.tool.skill')){console.log(JSON.stringify({type:'tool_use',sessionID:id,part:{type:'tool',tool:'skill',state:{status:'error',error:'Unable to load skill task.delegate'}}}));}
for(const value of [{type:'step_start',sessionID:id,part:{}},{type:'text',sessionID:id,part:{type:'text',text}},{type:'step_finish',sessionID:id,part:{reason:'stop'}}])console.log(JSON.stringify(value));}
`, { mode: 0o700 });
  process.env.PATH = bin + path.delimiter + oldPath;
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => { await prepareConversationProvider(profile); return profile; } });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace);
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "owned native session", mode: "single", primaryParticipantIndex: 0,
      participants: [{ profileId: "direct", name: "A", profile: { toolId: "opencode-cli", model: "fixture/model", reasoningEffort: "none" } }] });
    const c = created.conversationId;
    await client.send(ws.id, c, "first"); await executor.tick(); await executor.idle();
    assert.equal(api.store.read(ws.id, c).turns!.at(-1)!.state, "succeeded");
    assert.equal(api.store.read(ws.id, c).transport!.messages.filter(message => message.senderParticipantId).at(-1)!.text, "reply\n\n---\n_used_: skills=无 · tools=无");
    await client.send(ws.id, c, "second"); await executor.tick(); await executor.idle();
    const result = api.store.read(ws.id, c), last = result.turns!.at(-1)!;
    assert.equal(last.state, canResume ? "succeeded" : "failed");
    if (!canResume) assert.equal(result.transport!.messages.filter(message => !message.senderParticipantId).at(-1)!.attempts?.at(-1)?.code, "NATIVE_SESSION_UNAVAILABLE");
    const prompts = JSON.parse(readFileSync(calls, "utf8")) as string[][];
    assert.equal(prompts.length, canResume ? 2 : 1, "a missing or moved native session must never receive a new prompt");
    if (canResume) assert.equal(prompts[1][prompts[1].indexOf("--session") + 1], "ses_owned_12345678");
    assert.equal(result.providerSessionBindings.length, 1);
  } finally { await executor.stop(); await service.close(); process.env.PATH = oldPath; rmSync(root, { recursive: true, force: true }); }
});
