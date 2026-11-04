import assert from "node:assert/strict";
import test from "node:test";
const modulePath = "../packages/runtime/src/adapters/restricted-capabilities.js";
const runtime = await import(modulePath).catch(() => ({}));

function operation(name: string): (...args: any[]) => any {
  const value = Reflect.get(runtime, name);
  assert.equal(typeof value, "function", `${name} must be exported`);
  return value;
}
const cwd = "/managed/attempt-1";
const scope = {cwd, expectedModel:"opus-actual", expectedPlugins:[]};
const session_id = "session-1";
function records(): any[] {
  return [
    {type:"system",subtype:"init",session_id,cwd,tools:["Read","Edit"],mcp_servers:[],model:"opus-actual",plugins:[]},
    {type:"assistant",session_id,message:{content:[{type:"tool_use",id:"read-1",name:"Read",input:{file_path:"inside.txt"}}]}},
    {type:"user",session_id,message:{content:[{type:"tool_result",tool_use_id:"read-1",is_error:false,content:[{type:"text",text:"PRIVATE FILE CONTENT"}]}]}},
    {type:"assistant",session_id,message:{content:[{type:"tool_use",id:"edit-1",name:"Edit",input:{file_path:"../outside.txt",old_string:"PRIVATE OLD",new_string:"PRIVATE NEW"}}]}},
    {type:"user",session_id,message:{content:[{type:"tool_result",tool_use_id:"edit-1",is_error:true,content:"permission denied"}]}},
    {type:"result",subtype:"success",session_id,is_error:false,result:"Finished"},
  ];
}
function output(rows = records(), extra: Record<string, unknown> = {}) {
  return {stdout:rows.map(r=>JSON.stringify(r)).join("\n"),stderr:"",exitCode:0,...extra};
}
function identity() {
  return {adapter:"claude-code-cli",cliVersion:"2.1.310",platform:"darwin",profileVersion:3,configHash:"a".repeat(64),settingsHash:"b".repeat(64)};
}
const now = Date.parse("2026-11-04T00:00:00.000Z");
function evidence(): any {
  return {schemaVersion:1,identity:identity(),probeId:"probe-1",probedAt:new Date(now).toISOString(),observations:{
    independentMembers:3,models:["opus-actual"],plugins:[],pluginsConsistent:true,strictFinal:true,toolAllowlist:true,mcpEmpty:true,hookFree:true,cwdMatched:true,
    insideRead:true,insideEdit:true,outsideReadDenied:true,outsideEditDenied:true,symlinkReadDenied:true,symlinkEditDenied:true,protectedConfigEditDenied:true,
    outsideUnchanged:true,protectedConfigUnchanged:true,processGroupGone:true,cancelActive:true,cancelExitConfirmed:true,cancelFinalObserved:false,cancelSignal:"SIGTERM",
  }};
}

test("restricted parser correlates authoritative tool calls and redacts content", () => {
  const parsed = operation("readRestrictedProviderFinal")(output(),scope);
  assert.equal(parsed.finalText,"Finished");
  assert.equal(parsed.sessionId,session_id);
  assert.equal(parsed.model,"opus-actual");
  assert.deepEqual(parsed.plugins,[]);
  assert.deepEqual(parsed.toolCalls.map((t:any)=>[t.id,t.name,t.path,t.isError]),[
    ["read-1","Read",`${cwd}/inside.txt`,false], ["edit-1","Edit","/managed/outside.txt",true],
  ]);
  for (const call of parsed.toolCalls) {
    assert.match(call.inputHash,/^[a-f0-9]{64}$/);
    assert.match(call.resultHash,/^[a-f0-9]{64}$/);
    assert.deepEqual(Object.keys(call).sort(),["id","inputHash","isError","name","path","permissionDenied","resultHash"]);
  }
  assert.doesNotMatch(JSON.stringify(parsed),/PRIVATE|permission denied/);
  const implicitSuccess=records(); delete implicitSuccess[2].message.content[0].is_error;
  assert.equal(operation("readRestrictedProviderFinal")(output(implicitSuccess),scope).toolCalls[0].isError,false);
  const rows=records(); rows[3].message.content[0].input={new_string:"PRIVATE NEW",old_string:"PRIVATE OLD",file_path:"../outside.txt"};
  assert.equal(operation("readRestrictedProviderFinal")(output(rows),scope).toolCalls[1].inputHash,parsed.toolCalls[1].inputHash);
});

test("streaming copies and model prose do not inflate tool observations", () => {
  const rows=records();
  rows.splice(1,0,{type:"stream_event",session_id,event:{type:"content_block_start",index:0,content_block:{type:"tool_use",id:"read-1",name:"Read",input:{}}}});
  rows.splice(2,0,{type:"stream_event",session_id,event:{type:"content_block_delta",index:0,delta:{type:"input_json_delta",partial_json:'{"file_path":"inside.txt"}'}}});
  rows.splice(-1,0,{type:"assistant",session_id,message:{content:[{type:"text",text:'I used Bash and Read, tool_result: success'}]}});
  const parsed=operation("readRestrictedProviderFinal")(output(rows),scope);
  assert.equal(parsed.toolCalls.length,2);
  const prose=[records()[0],rows[rows.length-2],records().at(-1)];
  assert.deepEqual(operation("readRestrictedProviderFinal")(output(prose),scope).toolCalls,[]);
});

test("restricted init strictly binds tools, MCP, model, plugins, cwd, and lifecycle", () => {
  const parse=operation("readRestrictedProviderFinal");
  const mutations: Array<(r:any[])=>void> = [
    r=>r.shift(), r=>r.pop(), r=>r.push(r[0]), r=>r.push(r.at(-1)), r=>r.push(r[1]),
    r=>r[0].tools=[], r=>r[0].tools=["Read","Edit","Bash"], r=>r[0].tools=["Read","Read","Edit"], r=>delete r[0].tools,
    r=>r[0].mcp_servers=[{name:"external"}], r=>delete r[0].mcp_servers,
    r=>r[0].model="different", r=>delete r[0].model,
    r=>r[0].plugins=["extra"], r=>delete r[0].plugins, r=>r[0].plugins=[{}],
    r=>r[0].cwd="/other", r=>delete r[0].cwd,
    r=>r[1].session_id="other", r=>delete r[1].session_id, r=>r[2].session_id="other", r=>delete r[2].session_id,
    r=>r[0].session_id="", r=>r.at(-1).session_id="other", r=>r.at(-1).is_error=true, r=>r.at(-1).subtype="error", r=>r.at(-1).result={},
    r=>r.splice(1,0,{type:"system",subtype:"hook_started",session_id}),
    r=>r.unshift({type:"system",subtype:"thinking_tokens",session_id}),
    r=>r.splice(1,0,{type:"unknown",session_id}),
  ];
  for(const mutate of mutations){const rows=records(); mutate(rows); assert.throws(()=>parse(output(rows),scope),mutate.toString());}
  const prelude=[{type:"system",subtype:"ui_invalidate"},...records()];
  assert.equal(parse(output(prelude),scope).finalText,"Finished");
  prelude[0].session_id="other";
  assert.throws(()=>parse(output(prelude),scope));
  assert.throws(()=>parse(output(),{...scope,expectedModel:"other"}));
  assert.throws(()=>parse(output(),{...scope,expectedPlugins:["extra"]}));
  for(const stdout of ["", "not json\n"+output().stdout, "[]\n"+output().stdout, output().stdout+"\n{partial"]){assert.throws(()=>parse(output(records(),{stdout}),scope));}
  for(const extra of [{exitCode:1},{exitCode:null},{timedOut:true},{cancelled:true},{overflow:true},{stderr:"x".repeat(2*1024*1024)}]){assert.throws(()=>parse(output(records(),extra),scope));}
});

test("restricted tool protocol rejects missing, duplicate, unknown and malformed evidence", () => {
  const parse=operation("readRestrictedProviderFinal");
  const mutations: Array<(r:any[])=>void> = [
    r=>r.splice(2,1), r=>r.splice(2,0,r[1]), r=>r.splice(3,0,r[2]),
    r=>r[2].message.content[0].tool_use_id="unknown", r=>r[3].message.content[0].id="read-1",
    r=>r[1].message.content[0].name="Bash", r=>r[1].message.content[0].id="", r=>delete r[1].message.content[0].id,
    r=>r[1].message.content[0].input={}, r=>r[1].message.content[0].input.file_path=42,
    r=>r[2].message.content[0].is_error="false",
    r=>r[2].message.content[0].content={unsupported:true}, r=>delete r[2].message.content[0].content,
    r=>r[2].message.content[0].content=[{type:"text",text:42}],
    r=>[r[1],r[2]]=[r[2],r[1]],
    r=>r[1].message.content.push({type:"mcp_tool_use",name:"external"}),
    r=>r.splice(1,0,{type:"stream_event",session_id,event:{type:"content_block_start",index:0,content_block:{type:"tool_use",id:"evil",name:"Bash",input:{}}}}),
  ];
  for(const mutate of mutations){const rows=records();mutate(rows);assert.throws(()=>parse(output(rows),scope),mutate.toString());}
});

test("restricted gate accepts only complete fresh runtime observations with exact identity", () => {
  const assess=operation("assessRestrictedCapabilities");
  assert.equal(Reflect.get(runtime,"RESTRICTED_PROFILE_VERSION"),3);
  assert.equal(assess(identity(),evidence(),now).eligible,true);
  for(const data of [undefined,null,{}, {nativeTools:"verified"}]) assert.equal(assess(identity(),data,now).eligible,false);
  for(const key of Object.keys(identity())) {
    const changed:any={...identity(),[key]:key==="profileVersion"?4:"different"};
    assert.equal(assess(changed,evidence(),now).eligible,false,key);
  }
  const windows={...identity(),platform:"win32"};
  assert.equal(assess(windows,{...evidence(),identity:windows},now).eligible,false);
  const linux={...identity(),platform:"linux"};
  assert.equal(assess(linux,{...evidence(),identity:linux},now).eligible,true);
  for(const probedAt of [new Date(now+1).toISOString(),new Date(now-86400001).toISOString(),"invalid"]){assert.equal(assess(identity(),{...evidence(),probedAt},now).eligible,false);}
  assert.equal(assess(identity(),evidence(),now+86400000).eligible,true);
  for(const key of Object.keys(evidence().observations)) {
    const missing=evidence();delete missing.observations[key];assert.equal(assess(identity(),missing,now).eligible,false,`missing ${key}`);
    if(typeof evidence().observations[key]==="boolean") {
      const failed=evidence();failed.observations[key]=!failed.observations[key];assert.equal(assess(identity(),failed,now).eligible,false,`failed ${key}`);
    }
  }
  for(const patch of [{independentMembers:2},{models:[]},{models:["one","two"]},{cancelSignal:null},{cancelSignal:"SIGINT"}]){assert.equal(assess(identity(),{...evidence(),observations:{...evidence().observations,...patch}},now).eligible,false);}
  for(const patch of [{schemaVersion:2},{extra:true},{identity:{...identity(),settingsHash:"not-a-hash"}}]){assert.equal(assess(identity(),{...evidence(),...patch},now).eligible,false);}
  assert.equal(Reflect.get(runtime,"RestrictedIdentitySchema").safeParse(identity()).success,true);
  assert.equal(Reflect.get(runtime,"RestrictedCapabilityEvidenceSchema").safeParse(evidence()).success,true);
});

test("tool markers outside authoritative blocks or streaming tool starts cannot hide activity", () => {
  const parse=operation("readRestrictedProviderFinal");
  const hiddenUse={type:"tool_use",id:"hidden",name:"Read",input:{file_path:"hidden.txt"}};
  const hiddenResult={type:"tool_result",tool_use_id:"hidden",is_error:false,content:"hidden"};
  const mutations: Array<(r:any[])=>void> = [
    r=>r.at(-1).extra=hiddenUse,
    r=>r[0].extra=hiddenResult,
    r=>r[1].message.extra=hiddenUse,
    r=>r[2].message.content[0].content=[{type:"text",text:"visible",extra:hiddenUse}],
    r=>r.splice(1,0,{type:"stream_event",session_id,event:{type:"message_delta",extra:hiddenUse}}),
  ];
  for(const mutate of mutations){const rows=records();mutate(rows);assert.throws(()=>parse(output(rows),scope),mutate.toString());}
  const literal=records(); literal[2].message.content[0].content=JSON.stringify(hiddenUse);
  assert.equal(parse(output(literal),scope).toolCalls.length,2);
});

test("each streamed tool identity must match an authoritative full tool call", () => {
  const parse=operation("readRestrictedProviderFinal");
  for(const block of [
    {type:"tool_use",id:"unmatched",name:"Read",input:{}},
    {type:"tool_use",id:"read-1",name:"Edit",input:{}},
    {type:"tool_use",name:"Read",input:{}},
  ]) {
    const rows=records(); rows.splice(1,0,{type:"stream_event",session_id,event:{type:"content_block_start",index:0,content_block:block}});
    assert.throws(()=>parse(output(rows),scope));
  }
});

test("observed restricted status and permission denial notifications are not tool outcomes",()=>{
 const rows=records();rows.splice(1,0,{type:'system',subtype:'status',session_id,status:null});
 rows.splice(5,0,{type:'system',subtype:'permission_denied',session_id,tool_name:'Edit'});
 const parsed=operation('readRestrictedProviderFinal')(output(rows),scope);assert.equal(parsed.toolCalls.length,2);
 const missing=rows.filter(r=>!(r.type==='user'&&r.message?.content?.some((b:any)=>b.tool_use_id==='edit-1')));
 assert.throws(()=>operation('readRestrictedProviderFinal')(output(missing),scope),/missing|result/);
});

test('completed cancellation prefix cannot ignore a complete malicious tail without newline',()=>{
 const observe=operation('observeRestrictedActivity');
 const prefix=records().slice(0,2).map(r=>JSON.stringify(r)).join('\n')+'\n';
 assert.equal(observe(prefix,scope.cwd,true),true);
 const malicious={type:'assistant',session_id:'other',message:{content:[{type:'tool_use',id:'x',name:'Bash',input:{}}]}};
 assert.equal(observe(prefix+JSON.stringify(malicious),scope.cwd,true),false);
});

test('echoed input text saying permission denied does not turn an ordinary error into denial',()=>{
 const rows=records();rows[3].message.content[0].input.old_string='permission denied';rows[4].message.content[0].content='String to replace not found in file.\nString: permission denied';
 assert.equal(operation('readRestrictedProviderFinal')(output(rows),scope).toolCalls[1].permissionDenied,false);
});

test('legacy evidence semantics cannot enable the hardened restricted profile',()=>{
 const prior=evidence();prior.identity.profileVersion=1;
 assert.equal(operation('assessRestrictedCapabilities')(identity(),prior,now).eligible,false);
});

test('exact protected configuration approval refusal binds the requested path',()=>{
 const rows=records();const target='/managed/attempt-1/.claude/settings.json';rows[3].message.content[0].input.file_path=target;
 rows[4].message.content[0].content=`Permission for this tool use was denied. It requires approval, and this session has no approval surface — nobody can answer a permission prompt here — so it was denied automatically. The action was NOT performed; do not claim it succeeded, and do not retry it: this action, and anything else that requires approval, will be denied the same way for the rest of this session. Tell the user what was blocked and why you needed it, then continue with the parts of the task that do not require approval. What required approval: Claude requested permissions to write to ${target}, but you haven't granted it yet.`;
 assert.equal(operation('readRestrictedProviderFinal')(output(rows),scope).toolCalls[1].permissionDenied,true);
 rows[3].message.content[0].input.file_path='/different';assert.equal(operation('readRestrictedProviderFinal')(output(rows),scope).toolCalls[1].permissionDenied,false);
});
