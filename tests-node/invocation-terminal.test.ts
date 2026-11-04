import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

for (const mode of ["input", "interrupt", "suspend", "timeout", "helper_exit", "parent_exit"] as const) test(`sync interactive PTY restores the host terminal after ${mode}`, { timeout: 20000 }, t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "terminal-bridge-"))), registry = path.join(root, "registry"); mkdirSync(registry);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const provider = mode === 'input' ? `const fs=require('fs');fs.closeSync(fs.openSync('/dev/tty','r+'));process.stdin.setRawMode(true);process.stdin.resume();console.log('READY');process.stdin.once('data',d=>{console.log('INPUT '+d);setTimeout(()=>process.exit(0),50)});` : mode === 'helper_exit' ? `console.log('READY');setTimeout(()=>process.kill(process.ppid,'SIGKILL'),150);setTimeout(()=>process.exit(0),250);` : `process.stdin.resume();console.log('READY');setInterval(()=>{},1000);`;
  const caller = path.join(root, 'caller.mjs');
  writeFileSync(caller, `import {executeLegacyInvocationSync} from ${JSON.stringify(new URL('../packages/runtime/src/invocations/sync-call.js',import.meta.url).href)};try {const r=executeLegacyInvocationSync(${JSON.stringify({command:[process.execPath,'-e',provider],cwd:root,permitDirectory:registry,captureStdout:false,timeoutMs:mode==='timeout'?500:8000,stdio:{stdin:'inherit',stdout:'inherit',stderr:'inherit'}})},process.env);console.log('OUTCOME '+JSON.stringify({exit:r.process.exitCode,gone:r.process.processGroupGone,cancelled:r.process.cancelled,timedOut:r.process.timedOut,error:r.error}));}catch(e){console.log('CALL_FAILED '+e.message)}`);
  const result = spawnSync('python3', ['tests-node/fixtures/pty/drive.py',process.execPath,caller,mode],{encoding:'utf8',timeout:18000});
  assert.equal(result.status,0,result.stderr); const report=JSON.parse(result.stdout);
  assert.equal(report.ended,true,report.output);assert.equal(report.sent,true,report.output);assert.equal(report.restored,true,report.output);
  if(mode==='helper_exit') assert.match(report.output,/CALL_FAILED/);
  else if(mode!=='parent_exit') {
    assert.match(report.output,/"gone":true/);
    if(mode==='input'){assert.match(report.output,/INPUT hello/);assert.match(report.output,/"exit":0/);}
    else if(mode==='timeout') assert.match(report.output,/"timedOut":true/);
    else assert.match(report.output,/"cancelled":true/);
  }
});
