import { createLegacyConversation } from './helpers/legacy-conversation.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,realpathSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createConversationApi} from '../packages/runtime/src/conversations/api.js';
import {NativeConversationRunner} from '../packages/runtime/src/conversations/native-runner.js';
import {freezeConversationTurn} from '../packages/runtime/src/conversations/lifecycle.js';
import {conversationContext} from '../packages/runtime/src/conversations/context.js';
import {runRuntimeService} from '../packages/runtime/src/service/server.js';
import {ConversationClient} from '../packages/sdk/src/client.js';

for(const mode of ['work', 'message'] as const) for(const channel of ['control','execution'] as const)test(`${mode} ${channel} invalid file actions fail before effects instead of requiring unknown reconciliation`,async()=>{
 const root=realpathSync(mkdtempSync(path.join(os.tmpdir(),'am-native-protocol-'))),workspace=path.join(root,'workspace'),bin=path.join(root,'bin'),oldPath=process.env.PATH;
 mkdirSync(workspace);mkdirSync(bin);
 const body={text:'invalid action combination',disposition:'continue',actions:channel==='execution'?[{kind:'task.delegate',id:'t',ownerParticipantId:'unused',title:'task',request:'task',dependsOn:[]}]:[],fileActions:[{operation:'write',path:'output.txt',content:'must not write',expectedHash:null}]};
 // Synthetic CLI emits a completed process and a well-formed provider lifecycle.
 writeFileSync(path.join(bin,'claude'),`#!${process.execPath}\nconst args=process.argv.slice(2);if(args.includes('--version')){console.log('fixture 1');}else if(args.includes('--help')){console.log('--bare auto-memory --safe-mode --tools --session-id --resume');}else{let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{const id=args[args.indexOf('--session-id')+1];console.log(JSON.stringify({type:'system',subtype:'init',cwd:process.cwd(),tools:[],mcp_servers:[],session_id:id}));console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:id,result:JSON.stringify(${JSON.stringify(body)})}));});}`,{mode:0o700});
 process.env.PATH=bin+path.delimiter+oldPath;
 const api=createConversationApi({root:path.join(root,'client-v1'),validateProfile:async p=>p}),service=await runRuntimeService({directory:path.join(root,'runtime'),handler:api.handle,onStart:api.start,onStop:api.stop});
 try{
  const client=new ConversationClient(service.endpoint),ws=await client.openWorkspace(workspace),profile={toolId:'claude-code-cli',model:'test',reasoningEffort:'none'};
  const c=(await createLegacyConversation(api, client, {workspaceId:ws.id,title:'protocol fixture',mode:'single',primaryParticipantIndex:0,participants:[{profileId:'direct',name:'A',responsibility:'test',profile}]})).conversationId;
  let v=api.store.read(ws.id,c);
  if(channel==='execution'){await client.command(ws.id,c,{kind:'files.configure',expectedScopeRevision:0,grants:[{participantId:v.primaryParticipantId,path:'output.txt',kind:'file',access:'edit'}]},'files',v.revision);v=api.store.read(ws.id,c);}
  await client.command(ws.id,c,{kind:mode === 'work' ? 'work.create' : 'send',text:'produce a result'},'work',v.revision);
  const turn=await api.update(ws.id,c,current=>freezeConversationTurn(current,current.transport!.messages[0].id,current.primaryParticipantId),'test.freeze');
  v=api.store.read(ws.id,c);const result=await new NativeConversationRunner(api).run({conversation:v,turn,context:conversationContext(v,v.primaryParticipantId),signal:new AbortController().signal});
  assert.equal(result.state,'failed');assert.equal(result.code,'PROVIDER_RESPONSE_INVALID');assert.ok(result.endedAt);assert.equal(result.unspawned,false);
  const diagnostic=JSON.parse(readFileSync(path.join(root,'client-v1','activity',ws.id,'conversation-failures',turn.id+'.json'),'utf8'));
  assert.equal(diagnostic.stage,'response.validate');assert.equal(diagnostic.code,result.code);
  assert.equal(diagnostic.conversationId,c);assert.match(diagnostic.causeHash,/^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(diagnostic).includes('invalid action combination'),false);
  const{existsSync}=await import('node:fs');assert.equal(existsSync(path.join(workspace,'output.txt')),false);
 }finally{await service.close();process.env.PATH=oldPath;rmSync(root,{recursive:true,force:true});}
});

test("a member session's route covers the tool, model and service route only, by hashed parts", async () => {
  const { routeIdentity } = await import("../packages/runtime/src/conversations/route-identity.js");
  const { mkdtempSync, rmSync, writeFileSync, renameSync } = await import("node:fs");
  const { tmpdir } = await import("node:os"); const path = await import("node:path");
  const dir = mkdtempSync(path.join(tmpdir(), "am-route-"));
  try {
    const config = path.join(dir, "config.toml");
    const write = (text: string) => { writeFileSync(config + ".new", text); renameSync(config + ".new", config); };
    write('model_provider = "corp"\n[model_providers.corp]\nbase_url = "https://a.example/v1"\nenv_key = "CORP_KEY"\n[projects."/x"]\ntrust_level = "trusted"\n');
    const env = { OPENAI_BASE_URL: "https://o.example", CORP_KEY: "k1", PATH: "/bin", SSH_AUTH_SOCK: "/tmp/a", CLAUDE_PID: "1" };
    const codex = (overrides: Record<string, string | undefined> = {}, model = "m") => routeIdentity({ toolId: "codex-cli", model, env: { ...env, ...overrides }, files: [config] });
    const base = codex();
    assert.deepEqual(Object.keys(base.parts), ["env:CORP_KEY", "env:OPENAI_BASE_URL", `file:${config}`, "model", "tool"]);
    assert.ok(Object.values(base.parts).every(value => /^[0-9a-f]{16}$/.test(value)) && !JSON.stringify(base).includes("k1"), "only hashes");
    assert.equal(codex({ PATH: "/usr/bin", SSH_AUTH_SOCK: "/tmp/b", CLAUDE_PID: "2", UNRELATED: "x" }).hash, base.hash, "unrelated environment does not route");
    assert.notEqual(codex({ CORP_KEY: "k2" }).hash, base.hash, "the key named by env_key routes");
    assert.notEqual(codex({}, "other").hash, base.hash);
    // A CLI rewriting its own trust entries, or an editor saving with a new inode, keeps the route.
    write('model_provider = "corp"\n[model_providers.corp]\nbase_url = "https://a.example/v1"\nenv_key = "CORP_KEY"\n[projects."/y"]\ntrust_level = "trusted"\n');
    assert.equal(codex().hash, base.hash);
    write('model_provider = "corp"\n[model_providers.corp]\nbase_url = "https://b.example/v1"\nenv_key = "CORP_KEY"\n');
    assert.notEqual(codex().hash, base.hash, "a different endpoint is another route");
    // A missing file routes like one without routing settings.
    const missing = path.join(dir, "absent.json"), present = path.join(dir, "present.json");
    writeFileSync(present, JSON.stringify({ theme: "dark" }));
    assert.equal(routeIdentity({ toolId: "claude-code-cli", model: "m", env: {}, files: [missing] }).parts[`file:${missing}`],
      routeIdentity({ toolId: "claude-code-cli", model: "m", env: {}, files: [present] }).parts[`file:${present}`]);
    // OpenCode reads provider keys from the environment and its JSONC config.
    const jsonc = path.join(dir, "opencode.jsonc");
    writeFileSync(jsonc, '{\n  // comment\n  "provider": { "x": { "options": { "apiKey": "{env:X_SECRET}" } } },\n}\n');
    const open = routeIdentity({ toolId: "opencode-cli", model: "x/m", env: { X_SECRET: "s", DEEPSEEK_API_KEY: "d", HOME: "/h" }, files: [jsonc] });
    assert.deepEqual(Object.keys(open.parts).filter(key => key.startsWith("env:")), ["env:DEEPSEEK_API_KEY", "env:X_SECRET"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("host agent session variables never reach a member CLI", async () => {
  const { buildAgentProcessEnv } = await import("../packages/runtime/src/process-env.js");
  const env = buildAgentProcessEnv(undefined, { platform: "linux", baseEnv: { PATH: "/bin", CLAUDECODE: "1", CLAUDE_PID: "9", BAGGAGE: "b", CLAUDE_CODE_SESSION_ID: "s",
    CLAUDE_CODE_MESSAGING_TOKEN: "t", CLAUDE_AGENT_SDK_VERSION: "1", XPC_SERVICE_NAME: "application.x.1.2", CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_BASE_URL: "https://a" } });
  assert.deepEqual(Object.keys(env).sort(), ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "PATH"]);
});
