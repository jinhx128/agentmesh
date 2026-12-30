import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, realpathSync, rmSync, existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as runtime from "../packages/runtime/src/index.js";

function start(options: Record<string, unknown>): any {
  const fn = Reflect.get(runtime, "startInvocationProcess");
  assert.equal(typeof fn, "function", "controlled process must be exported");
  return fn({ command: process.execPath, args: ["-e", "process.stdout.write('ok')"], cwd: realpathSync(process.cwd()), env: process.env, timeoutMs: 3000, killGraceMs: 100, ...options });
}
function directory(t: any) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "room-process-")));
  t.after(() => rmSync(dir, { recursive: true, force: true })); return dir;
}

test("controlled invocation uses the actual cwd and separates channels with lifecycle evidence", async t => {
  const cwd = directory(t), events: any[] = [];
  const call = start({ cwd, args: ["-e", "process.stdin.on('data', d=>{process.stdout.write(process.cwd()+' '+d);process.stderr.write('warning')})"], stdin: "input", onEvent: (e: any) => events.push(e) });
  const result = await call.result;
  assert.equal(result.exitCode, 0); assert.equal(result.stdout, cwd + " input"); assert.equal(result.stderr, "warning");
  assert.equal(result.processGroupGone, true); assert.equal(result.closeConfirmed, true);
  assert.equal(events[0].type, "started"); assert.equal(events.at(-1).type, "closed");
  assert.equal(events.some(e => e.type === "text_delta"), false);
  assert.equal(JSON.stringify(result.diagnostics).includes("warning"), false);
});

test("combined output limit kills the process and never keeps a truncated envelope as success", async () => {
  const result = await start({ maxOutputBytes: 128, args: ["-e", "process.stdout.write('x'.repeat(100));process.stderr.write('y'.repeat(100));setInterval(()=>{},1000)"] }).result;
  assert.equal(result.overflow, true); assert.equal(result.processGroupGone, true);
  assert.ok(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) <= 128);
});

test("external cancellation terminates descendants even when the leader exits before them", async t => {
  const cwd = directory(t), marker = path.join(cwd, "late");
  const grandchild = "process.on('SIGTERM',()=>{});setTimeout(()=>require('fs').writeFileSync(" + JSON.stringify(marker) + ",'late'),1000);setInterval(()=>{},1000)";
  const script = "const c=require('child_process').spawn(process.execPath,['-e'," + JSON.stringify(grandchild) + "],{stdio:'ignore'});setTimeout(()=>process.stdout.write('active'),100);setInterval(()=>{},1000)";
  const controller = new AbortController();
  const call = start({ cwd, args: ["-e", script], signal: controller.signal, onStdout: () => controller.abort() });
  const result = await call.result;
  assert.equal(result.cancelled, true); assert.equal(result.processGroupGone, true);
  assert.equal(result.escalated, true); assert.equal(result.closeConfirmed, true);
  call.stop(); call.stop();
  await delay(1100); assert.equal(existsSync(marker), false);
});

test("pre-aborted, failed spawn, timeout and nonzero exit preserve distinct facts", async () => {
  const controller = new AbortController(); controller.abort();
  const cancelled = await start({ signal: controller.signal }).result;
  assert.equal(cancelled.spawned, false); assert.equal(cancelled.cancelled, true);
  const failed = await start({ command: "/nonexistent/room-command" }).result;
  assert.equal(failed.spawned, false); assert.equal(failed.exitCode, null);
  assert.equal(failed.processGroupGone, true); assert.ok(failed.diagnostics.error);
  const timeout = await start({ timeoutMs: 50, args: ["-e", "setInterval(()=>{},1000)"] }).result;
  assert.equal(timeout.timedOut, true); assert.equal(timeout.processGroupGone, true);
  const nonzero = await start({ args: ["-e", "process.stdout.write('{}');process.exit(2)"] }).result;
  assert.equal(nonzero.exitCode, 2); assert.equal(nonzero.stdout, "{}");
});

test("observer failure stops the process rather than leaving an untracked invocation", async () => {
  const result = await start({ args: ["-e", "process.stdout.write('active');setInterval(()=>{},1000)"], onStdout: () => { throw new Error("secret-value"); } }).result;
  assert.equal(result.observerFailed, true); assert.equal(result.processGroupGone, true);
  assert.equal(JSON.stringify(result.diagnostics).includes("secret-value"), false);
});

test("a late abort during descendant cleanup still invalidates a successful final", async () => {
  const controller=new AbortController();
  const script="require('child_process').spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)\"],{stdio:'ignore'});setTimeout(()=>{process.stdout.write('{}');process.exit(0)},100)";
  const result=await start({args:["-e",script],signal:controller.signal,onEvent:(e:any)=>{if(e.type==="stopping") setTimeout(()=>controller.abort(),10);}}).result;
  assert.equal(result.exitCode,0); assert.equal(result.cancelled,true); assert.equal(result.processGroupGone,true);
});

test("unconfirmed stop never emits a closed or exited claim", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events:any[]=[];
  const call=start({timeoutMs:100,killGraceMs:10,args:["-e","setInterval(()=>{},1000)"],onEvent:(e:any)=>events.push(e)});
  const original=process.kill.bind(process);
  const mock=t.mock.method(process,"kill",((pid:number,signal:any)=>{
    if(pid===-call.pid) {const error=new Error("denied") as NodeJS.ErrnoException;error.code="EPERM";throw error;}
    return original(pid,signal);
  }) as typeof process.kill);
  try {
    const startedDeadline = Date.now() + 1000;
    while (!events.some(e => e.type === "started") && Date.now() < startedDeadline) await delay(5);
    assert.ok(events.some(e => e.type === "started"), "process must spawn before timers advance");
    t.mock.timers.tick(100);
    t.mock.timers.tick(10);
    t.mock.timers.tick(2010);
    const result=await call.result;
    assert.equal(result.closeConfirmed,false);assert.equal(result.processGroupGone,false);assert.equal(result.exitedAt,null);
    assert.equal(events.some(e=>e.type==="closed"),false);assert.equal(events.at(-1).type,"stop_unconfirmed");
  } finally {t.mock.timers.reset();mock.mock.restore();original(-call.pid,"SIGKILL");}
});

test("managed lifecycle supports inherited stdin and output without corrupting its result channel", async t => {
  const cwd = directory(t), module = new URL("../packages/runtime/src/invocations/process.js", import.meta.url).href, resultPath = path.join(cwd, "result.json");
  const script = `import fs from 'node:fs';import {startInvocationProcess} from ${JSON.stringify(module)};
const result=await startInvocationProcess({command:process.execPath,args:['-e',"process.stdin.on('data',d=>{process.stdout.write(d);process.stderr.write('diagnostic')})"],cwd:${JSON.stringify(cwd)},env:process.env,timeoutMs:null,stdio:{stdin:'inherit',stdout:'inherit',stderr:'inherit'}}).result;
fs.writeFileSync(${JSON.stringify(resultPath)},JSON.stringify(result));`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  let stdout = "", stderr = "";
  child.stdout.on("data", c => { stdout += c; }); child.stderr.on("data", c => { stderr += c; });
  const closed = once(child, "close"); child.stdin.end("中文 inherited input");
  assert.equal((await closed)[0], 0, stderr);
  assert.equal(stdout, "中文 inherited input"); assert.equal(stderr, "diagnostic");
  const result = JSON.parse(readFileSync(resultPath, "utf8"));
  assert.equal(result.exitCode, 0); assert.equal(result.processGroupGone, true); assert.equal(result.stdout, "");
});
