import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

function worker(revertWorks = true, suppressOnly = false, resumeMissing = false, fallbackPrompt?: string, goalsDisabled = false) {
  const root = mkdtempSync(path.join(os.tmpdir(), "am-codex-history-"));
  try {
    const log = path.join(root, "methods.jsonl"), bin = path.join(root, "codex");
    writeFileSync(bin, `#!/usr/bin/env node
const fs=require('node:fs'), log=${JSON.stringify(log)}, works=${revertWorks}, missing=${resumeMissing}, goalsDisabled=${goalsDisabled};
const send=m=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n'); let reverted=false, activeThread='thread-12345678';
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line); if(m.id===undefined)return; fs.appendFileSync(log,JSON.stringify({method:m.method,params:m.params||{}})+'\\n');
 if(m.method==='initialize')return send({id:m.id,result:{}});
 if(m.method==='thread/resume'&&missing)return send({id:m.id,error:{code:-32600,message:'thread not found: thread-12345678'}});
 if(m.method==='thread/resume'||m.method==='thread/start'){activeThread=m.method==='thread/start'?'new-thread-87654321':'thread-12345678';return send({id:m.id,result:{thread:{id:activeThread}}});}
 if(m.method==='thread/queue/list')return send({id:m.id,result:{data:[],nextCursor:null}});
 if(m.method==='thread/backgroundTerminals/list')return send({id:m.id,result:{data:[],nextCursor:null}});
 if(m.method==='thread/memoryMode/set')return send({id:m.id,result:{}});
 if(m.method==='thread/memory/read')return send({id:m.id,result:{summary:null}});
 if(m.method==='thread/goal/clear'||m.method==='thread/goal/get'){if(goalsDisabled)return send({id:m.id,error:{code:-32000,message:'goals feature is disabled'}});return send({id:m.id,result:m.method==='thread/goal/get'?{goal:null}:{}});}
 if(m.method==='thread/revert'){if(!works)return send({id:m.id,error:{code:-32601,message:'thread is not paginated'}});reverted=true;return send({id:m.id,result:{thread:{id:'thread-12345678',turns:[]},turnsBackwardsCursor:null,itemsBackwardsCursor:null}});}
 if(m.method==='thread/turns/list')return send({id:m.id,result:{data:reverted?[{id:'turn-kept'}]:[{id:'turn-kept'},{id:'turn-bad'}],nextCursor:null,backwardsCursor:null}});
 if(m.method==='thread/items/list')return send({id:m.id,result:{data:[{turnId:'turn-kept',item:{id:'item-kept',type:'commandExecution',command:'echo kept',status:'completed'},outputDeferred:true}],nextCursor:null,backwardsCursor:null}});
 if(m.method==='thread/items/read')return send({id:m.id,result:{data:[{turnId:'turn-kept',item:{id:'item-kept',type:'commandExecution',command:'echo kept',status:'completed',aggregatedOutput:'kept'},outputDeferred:false}]}});
 if(m.method==='turn/start'){send({id:m.id,result:{turn:{id:'turn-new'}}});if(missing)send({method:'turn/completed',params:{threadId:'thread-12345678',turn:{id:'old-turn',status:'completed'}}});send({method:'item/started',params:{threadId:activeThread,turnId:'turn-new',item:{id:'cmd',type:'commandExecution',command:'echo changed'}}});send({method:'item/completed',params:{threadId:activeThread,turnId:'turn-new',item:{type:'agentMessage',text:'ok'}}});send({method:'turn/completed',params:{threadId:activeThread,turn:{id:'turn-new',status:'completed'}}});return;}
 send({id:m.id,error:{code:-32601,message:'unsupported'}});
});
`, { mode: 0o755 });
    const request = { tool: "codex-cli", command: bin, model: "m", effort: "none", contextLevel: "full", cwd: root, session: { mode: "resume", sessionId: "thread-12345678" },
      contextGeneration: suppressOnly ? 1 : 2, ...(suppressOnly ? { suppressGoalContinuation: true } : { historyRecovery: { id: "recovery-1", strategy: "revert", beforeTurnId: "turn-bad" } }),
      ...(fallbackPrompt ? { fallbackPrompt } : {}), level: "read-only", confirm: false, prompt: "corrected",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, spec: { config: [], sandbox: "read-only", approvalPolicy: "never" } };
    const entry = fileURLToPath(new URL("../packages/runtime/src/conversations/native/worker.js", import.meta.url));
    const run = spawnSync(process.execPath, [entry], { input: JSON.stringify(request) + "\n", encoding: "utf8", timeout: 30000 });
    const rows = run.stdout.split("\n").filter(Boolean).map(line => JSON.parse(line) as any), calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as any);
    return { run, calls, outcome: rows.find(row => row.event === "agentmesh.outcome"), toolStarts: rows.filter(row => row.event === "agentmesh.tool.started") };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("Codex revision prefers goal clear, thread/revert and paginated verification before the replacement turn", () => {
  const result = worker(true), names = result.calls.map(call => call.method);
  assert.equal(result.run.status, 0, result.run.stderr);
  assert.ok(result.outcome, result.run.stderr || result.run.stdout);
  assert.equal(result.outcome.sessionId, "thread-12345678");
  assert.equal(result.outcome.nativeTurnId, "turn-new");
  assert.equal(result.outcome.historyRecoveryId, "recovery-1"); assert.equal(result.outcome.historyRecoveryApplied, true);
  assert.deepEqual(result.toolStarts.map(row => row.tool), [{ kind: "command", title: "echo changed" }]);
  assert.ok(names.indexOf("thread/goal/clear") < names.indexOf("thread/revert"));
  assert.ok(names.indexOf("thread/turns/list") < names.indexOf("thread/revert"), "the retained prefix is captured before mutating history");
  assert.ok(names.indexOf("thread/revert") < names.lastIndexOf("thread/turns/list"), "the rewritten history is verified after revert");
  assert.ok(names.lastIndexOf("thread/turns/list") < names.indexOf("turn/start"));
  assert.equal(result.calls.find(call => call.method === "thread/revert").params.beforeTurnId, "turn-bad");
  assert.deepEqual(result.calls.find(call => call.method === "initialize").params.capabilities, { experimentalApi: true, requestAttestation: false });
});

test("an unavailable native rewind falls back to a clean provider session without sending into the old thread", () => {
  const result = worker(false, false, false, "FULL_REBUILD_CONTEXT"), names = result.calls.map(call => call.method);
  assert.equal(result.run.status, 0, result.run.stderr);
  assert.ok(result.outcome, result.run.stderr || result.run.stdout);
  assert.equal(result.outcome.sessionId, "new-thread-87654321");
  assert.equal(result.outcome.historyFallback, "rebuild");
  assert.equal(result.outcome.historyRecoveryApplied, true);
  assert.equal(result.outcome.promptSent, true);
  assert.ok(names.indexOf("thread/revert") < names.lastIndexOf("thread/start"));
  assert.ok(names.lastIndexOf("thread/start") < names.indexOf("turn/start"));
  assert.equal(result.calls.find(call => call.method === "turn/start").params.input[0].text, "FULL_REBUILD_CONTEXT");
});

test("a pause-time new message suppresses the old thread goal before its prompt starts", () => {
  const result = worker(true, true), names = result.calls.map(call => call.method);
  assert.equal(result.run.status, 0, result.run.stderr);
  assert.equal(result.outcome.sessionId, "thread-12345678");
  assert.equal(result.outcome.promptSent, true);
  assert.ok(names.indexOf("thread/goal/clear") < names.indexOf("thread/goal/get"));
  assert.ok(names.indexOf("thread/goal/get") < names.indexOf("turn/start"));
});

test("a Codex build with the goals feature disabled does not block pause-time new messages", () => {
  const result = worker(true, true, false, undefined, true), names = result.calls.map(call => call.method);
  assert.equal(result.run.status, 0, result.run.stderr);
  assert.equal(result.outcome.sessionId, "thread-12345678");
  assert.equal(result.outcome.promptSent, true);
  assert.ok(names.includes("thread/goal/clear"));
  assert.equal(names.includes("thread/goal/get"), false, "disabled goals feature has no goal to query");
  assert.ok(names.indexOf("thread/goal/clear") < names.indexOf("turn/start"));
});

test("a Codex build with the goals feature disabled still verifies native history rewind", () => {
  const result = worker(true, false, false, undefined, true), names = result.calls.map(call => call.method);
  assert.equal(result.run.status, 0, result.run.stderr);
  assert.equal(result.outcome.historyRecoveryApplied, true);
  assert.equal(result.outcome.historyFallback, undefined);
  assert.ok(names.includes("thread/revert"));
  assert.equal(names.includes("thread/goal/get"), false);
});

test("a recovery whose old native thread disappeared rebuilds without bypassing the recovery fence", () => {
  const result = worker(true, false, true), names = result.calls.map(call => call.method);
  assert.equal(result.run.status, 0, result.run.stderr);
  assert.equal(result.outcome.sessionId, "new-thread-87654321");
  assert.equal(result.outcome.historyFallback, "rebuild");
  assert.equal(result.outcome.promptSent, true);
  assert.equal(names.includes("thread/revert"), false);
  assert.ok(names.indexOf("thread/resume") < names.indexOf("thread/start"));
});
