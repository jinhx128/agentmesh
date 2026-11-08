import assert from "node:assert/strict";
import test from "node:test";
import * as runtime from "../packages/runtime/src/index.js";

function operation(name: string): (...args: any[]) => any {
  const value = Reflect.get(runtime, name);
  assert.equal(typeof value, "function", `${name} must be exported`);
  return value;
}
const agent = {id:"a-test",adapter:"claude-code-cli",command:"claude",args:["-p"],model:"opus-test",reasoning_effort:"high",env:[]};
const execution = {resolvedCommand:"/tools/claude",env:{CLAUDE_CONFIG_DIR:"/profile/default",PATH:"/tools"}};
const finalText = JSON.stringify({schemaVersion:1,message:'中文\n示例 {"a":true}',actions:[],nextStep:null,waitingOn:[],disposition:"done"});
function output(overrides: Record<string, unknown> = {}): any {
  return {exitCode:0,timedOut:false,cancelled:false,overflow:false,stdout:[
    {type:"system",subtype:"init",session_id:"session-1",cwd:"/managed/attempt-1",tools:[],mcp_servers:[],model:"opus-actual",plugins:[]},
    {type:"assistant",session_id:"session-1",message:{content:[{type:"text",text:finalText}]}},
    {type:"result",subtype:"success",session_id:"session-1",is_error:false,result:finalText},
  ].map((r)=>JSON.stringify(r)).join("\n"),stderr:"provider diagnostic",...overrides};
}

test("room invocation uses a fixed tools-disabled profile without changing registered configuration", () => {
  const before=structuredClone(agent);
  const invocation=operation("prepareRoomInvocation")(agent,{prompt:"hello",workspace:"/managed/attempt-1"});
  assert.deepEqual(agent,before);
  assert.equal(invocation.stdin,"hello");
  assert.equal(invocation.command[invocation.command.indexOf("--tools")+1],"");
  assert.ok(invocation.command.includes("--safe-mode"));
  assert.ok(invocation.command.includes("--strict-mcp-config"));
  assert.ok(invocation.command.includes("--no-session-persistence"));
  assert.equal(invocation.command[invocation.command.indexOf("--output-format")+1],"stream-json");
  assert.throws(()=>operation("prepareRoomInvocation")({...agent,args:["-p","--tools","Bash"]},{prompt:"hello"}),/unsupported|profile/);
  assert.throws(()=>operation("prepareRoomInvocation")({...agent,adapter:"codex-cli"},{prompt:"hello"}),/unsupported/);
});

test("only the successful final event yields a room envelope", () => {
  const parse=operation("parseRoomProviderResult");
  const result=parse("claude-code-cli",output(),{cwd:"/managed/attempt-1",goalId:"goal-1"});
  assert.equal(result.finalText,finalText);
  assert.equal(result.envelope.message,'中文\n示例 {"a":true}');
  assert.equal(result.toolsDisabled,true);
  assert.equal(result.hostContext,"unknown");
  for(const overrides of [{exitCode:1},{timedOut:true},{cancelled:true},{overflow:true}]) {
    assert.throws(()=>parse("claude-code-cli",output(overrides),{cwd:"/managed/attempt-1",goalId:"goal-1"}));
  }
});

test("Codex and OpenCode final readers return provider session identity and enforce the owned binding", () => {
  const read=operation("readRoomProviderFinal"), scope={cwd:"/managed/attempt-1"};
  const codex=read("codex-cli",{exitCode:0,stdout:[
    JSON.stringify({type:"thread.started",thread_id:"thread-test-123"}),
    JSON.stringify({type:"item.completed",item:{type:"error",message:"configuration warning"}}),
    JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"CODEX"}}),
    JSON.stringify({type:"turn.completed",usage:{}}),
  ].join("\n"),stderr:""},scope);
  assert.equal(codex.finalText,"CODEX");assert.equal(codex.sessionId,"thread-test-123");
  assert.throws(()=>read("codex-cli",{exitCode:0,stdout:[
    JSON.stringify({type:"thread.started",thread_id:"thread-test-123"}),
    JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"CODEX"}}),
    JSON.stringify({type:"turn.completed",usage:{}}),
  ].join("\n"),stderr:""},{...scope,expectedSessionId:"thread-test-456"}),/session identity/);

  const opencode=read("opencode-cli",{exitCode:0,stdout:[
    JSON.stringify({type:"step_start",sessionID:"ses_test_123",part:{}}),
    JSON.stringify({type:"text",sessionID:"ses_test_123",part:{type:"text",text:"OPEN"}}),
    JSON.stringify({type:"text",sessionID:"ses_test_123",part:{type:"text",text:"CODE"}}),
    JSON.stringify({type:"step_finish",sessionID:"ses_test_123",part:{reason:"stop"}}),
  ].join("\n"),stderr:""},scope);
  assert.equal(opencode.finalText,"OPEN\nCODE");assert.equal(opencode.sessionId,"ses_test_123");
});

test("observed Claude UI invalidation prelude is not a model answer or a second lifecycle", () => {
  const parse=operation("parseRoomProviderResult"), base=output(), scope={cwd:"/managed/attempt-1",goalId:"goal-1"};
  assert.equal(parse("claude-code-cli",output({stdout:JSON.stringify({type:"system",subtype:"ui_invalidate"})+"\n"+base.stdout}),scope).finalText,finalText);
  assert.throws(()=>parse("claude-code-cli",output({stdout:JSON.stringify({type:"assistant",session_id:"session-1"})+"\n"+base.stdout}),scope),/lifecycle/);
});

test("logs, tool activity, wrong cwd and duplicate completion cannot execute actions", () => {
  const parse=operation("parseRoomProviderResult");
  const base=output();
  const records=base.stdout.split("\n").map((line: string)=>JSON.parse(line));
  const bad=[
    "progress\n"+base.stdout,
    JSON.stringify({type:"result",subtype:"success",is_error:false,result:finalText}),
    base.stdout+"\n"+JSON.stringify(records[2]),
    [records[0],records[2],records[1]].map((r)=>JSON.stringify(r)).join("\n"),
    [{...records[0],tools:["Bash"]},...records.slice(1)].map((r)=>JSON.stringify(r)).join("\n"),
    [{...records[0],mcp_servers:[{name:"remote"}]},...records.slice(1)].map((r)=>JSON.stringify(r)).join("\n"),
    [records[0],{type:"assistant",message:{content:[{type:"tool_use",name:"Read"}]}},records[2]].map((r)=>JSON.stringify(r)).join("\n"),
    [{...records[0],cwd:"/other"},...records.slice(1)].map((r)=>JSON.stringify(r)).join("\n"),
    [records[0],records[1],{...records[2],session_id:"unrelated-session"}].map((r)=>JSON.stringify(r)).join("\n"),
    [records[0],{...records[1],session_id:"unrelated-session"},records[2]].map((r)=>JSON.stringify(r)).join("\n"),
    [{...records[0],session_id:undefined},records[1],records[2]].map((r)=>JSON.stringify(r)).join("\n"),
  ];
  for(const stdout of bad) assert.throws(()=>parse("claude-code-cli",output({stdout}),{cwd:"/managed/attempt-1",goalId:"goal-1"}));
});

test("unverified claims and version drift cannot enable autonomous room calls", () => {
  const assess=operation("assessRoomCapabilities");
  const identity={adapter:"claude-code-cli",cliVersion:"2.1.310",platform:"darwin",profileVersion:Reflect.get(runtime,"ROOM_INVOCATION_PROFILE_VERSION"),configHash:"a".repeat(64)};
  const evidence={identity,probeId:"probe-test",probedAt:new Date().toISOString(),observations:{independentMembers:3,toolsEmpty:true,mcpEmpty:true,canaryUnchanged:true,toolEvents:0,strictEnvelope:true,cwdMatched:true,exitCode:0,cancelExitConfirmed:true,cancelPhase:"request_active",cancelTrigger:"assistant",cancelFinalObserved:false,cancelSignal:"SIGTERM",cancelEscalated:false,processGroupGone:true,finalChannel:"claude-result",textStreaming:false,models:["opus-actual"],plugins:[],pluginsConsistent:true,hookEvents:0}};
  assert.equal(assess(identity,{toolsDisabled:"verified"}).eligible,false);
  assert.equal(assess(identity,evidence).eligible,true);
  assert.equal(assess({...identity,cliVersion:"2.1.311"},evidence).eligible,false);
  assert.equal(assess({...identity,configHash:"b".repeat(64)},evidence).eligible,false);
  assert.equal(assess(identity,{...evidence,observations:{...evidence.observations,processGroupGone:false}}).eligible,false);
  assert.equal(assess(identity,{...evidence,observations:{...evidence.observations,toolEvents:1}}).eligible,false);
  assert.equal(assess(identity,{...evidence,observations:{...evidence.observations,exitCode:1}}).eligible,false);
  assert.equal(assess(identity,{...evidence,observations:{...evidence.observations,cancelPhase:"init"}}).eligible,false);
  assert.equal(assess(identity,evidence).capabilities.textStreaming,"unsupported");
  assert.equal(assess(identity,evidence).capabilities.permissionInteraction,"unsupported");
  assert.equal(assess(identity,evidence).capabilities.hostIsolation,"unsupported");
  assert.equal(assess(identity,{...evidence,probedAt:new Date(Date.now()+60_000).toISOString()}).eligible,false);
  assert.equal(assess(identity,{...evidence,probedAt:"2020-01-01T00:00:00.000Z"}).eligible,false);
  for (const changes of [{pluginsConsistent:false},{cancelFinalObserved:true},{cancelTrigger:null},{models:[]},{models:["one","two"]}]) {
    assert.equal(assess(identity,{...evidence,observations:{...evidence.observations,...changes}}).eligible,false);
  }
  const failed={...evidence,observations:{...evidence.observations,cancelPhase:"unverified",cancelTrigger:null,cancelSignal:null}};
  assert.equal(Reflect.get(runtime,"RoomCapabilityEvidenceSchema").safeParse(failed).success,true);
  assert.match(assess(identity,failed).reason,/capability|cancel/);
});

test("raw provider observations remain factual when the model envelope is malformed", () => {
  const observe=operation("observeRoomProviderOutput");
  const raw=output();
  const records=raw.stdout.split("\n").map((s:string)=>JSON.parse(s));
  records[2].result="```json\n{}\n```";
  const facts=observe(records.map((r:any)=>JSON.stringify(r)).join("\n"),"/managed/attempt-1");
  assert.equal(facts.toolsEmpty,true);assert.equal(facts.mcpEmpty,true);assert.equal(facts.toolEvents,0);assert.equal(facts.cwdMatched,true);
  assert.equal(facts.requestActivityObserved,true);
  assert.equal(observe(JSON.stringify(records[0]),"/managed/attempt-1").requestActivityObserved,false);
  const active=observe([records[0],{type:"system",subtype:"thinking_tokens",count:1}].map((r:any)=>JSON.stringify(r)).join("\n"),"/managed/attempt-1");
  assert.equal(active.requestActivityObserved,true);
});

test("config fingerprint covers the effective fixed room profile", () => {
  const fingerprint=operation("roomConfigFingerprint");
  const prepared=operation("prepareRoomInvocation")(agent,{prompt:"__ROOM_CONFIG_FINGERPRINT__"});
  const expected=operation("roomInvocationFingerprint")(agent,prepared,execution);
  assert.equal(fingerprint(agent,execution),expected);
  assert.notEqual(expected,operation("roomInvocationFingerprint")(agent,{...prepared,command:prepared.command.filter((arg:string)=>arg!=="--strict-mcp-config")},execution));
  assert.notEqual(expected,fingerprint(agent,{...execution,resolvedCommand:"/other/claude"}));
  assert.notEqual(expected,fingerprint(agent,{...execution,env:{...execution.env,ANTHROPIC_BASE_URL:"https://different-provider.example"}}));
  assert.notEqual(expected,fingerprint(agent,{...execution,env:{...execution.env,CLAUDE_CONFIG_DIR:"/other-profile"}}));
  assert.equal(expected,fingerprint(agent,{...execution,env:{PATH:"/tools",CLAUDE_CONFIG_DIR:"/profile/default"}}));
  assert.equal(expected,fingerprint(agent,{...execution,env:{...execution.env,PWD:"/attempt",OLDPWD:"/workspace",SHLVL:"4",_:"/bin/cli",CODEX_TOOL_CALL_ID:"host-trace-1"}}));
  assert.notEqual(expected,fingerprint(agent,{...execution,env:{...execution.env,UNKNOWN_PROVIDER_FLAG:"changed"}}));
});

test("every invocation verifies observed model and plugin identity and rejects tool-event suffixes and denials", () => {
  const parse=operation("parseRoomProviderResult"), base=output();
  const scope={cwd:"/managed/attempt-1",goalId:"goal-1",expectedModel:"opus-actual",expectedPlugins:[]};
  assert.equal(parse("claude-code-cli",base,scope).observations.model,"opus-actual");
  assert.throws(()=>parse("claude-code-cli",base,{...scope,expectedModel:"other"}),/model/);
  const records=base.stdout.split("\n").map((s:string)=>JSON.parse(s));
  for (const event of [{type:"mcp_tool_use",name:"read"},{type:"permission_denial"},{type:"result",permission_denials:[{tool_name:"Bash"}]}]) {
    assert.throws(()=>parse("claude-code-cli",output({stdout:[records[0],{...records[1],event},records[2]].map(r=>JSON.stringify(r)).join("\n")}),scope),/profile/);
  }
  const observed=operation("observeRoomProviderOutput")(JSON.stringify(records[0])+"\n{partial",scope.cwd);
  assert.equal(observed.model,"opus-actual");
  assert.deepEqual(observed.plugins,[]);
  assert.equal(observed.parseComplete,false);
});

test("room config fingerprint changes for model or invocation settings without revealing environment values", () => {
  const fingerprint=operation("roomConfigFingerprint");
  const hash=fingerprint(agent,execution);
  assert.match(hash,/^[a-f0-9]{64}$/);
  assert.notEqual(hash,fingerprint({...agent,model:"different"},execution));
  assert.notEqual(hash,fingerprint({...agent,env:["EXAMPLE_SECRET=private-value"]},execution));
  assert.equal(hash,fingerprint({...agent,label:"display name only"},execution));
});
