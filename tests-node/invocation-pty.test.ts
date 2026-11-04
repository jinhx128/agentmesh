import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { startInvocationProcess } from "../packages/runtime/src/invocations/process.js";
import { startResourceInvocation } from "../packages/runtime/src/invocations/resource-invocation.js";
import { InvocationResourcePermits } from "../packages/runtime/src/invocations/resource-permits.js";

function fixture(t: any) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "invocation-pty-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registry = path.join(root, "registry"), cwd = path.join(root, "work"); mkdirSync(registry); mkdirSync(cwd);
  return { cwd, permits: new InvocationResourcePermits({ directory: registry }) };
}
const options = (cwd: string, args: string[], extra = {}) => ({ command: process.execPath, args, cwd, env: process.env, timeoutMs: 4000, killGraceMs: 100, terminal: { columns: 80, rows: 24 }, ...extra });

test("PTY has a controlling terminal and transports input and window changes", async t => {
  const f = fixture(t); let call: any;
  const script = `const f=require('fs');f.closeSync(f.openSync('/dev/tty','r+'));process.stdin.setRawMode(true);process.stdin.resume();console.log('TTY '+process.stdin.isTTY+' '+process.stdout.columns+'x'+process.stdout.rows);process.on('SIGWINCH',()=>console.log('SIZE '+process.stdout.columns+'x'+process.stdout.rows));process.stdin.on('data',d=>{console.log('INPUT '+d);setTimeout(()=>process.exit(0),80)});`;
  call = startInvocationProcess(options(f.cwd, ["-e", script], { onStdout: (s: string) => { if (s.includes("TTY ")) { call.resize(101, 37); call.write("hello"); } } }) as any);
  const result = await call.result;
  assert.equal(result.exitCode, 0); assert.equal(result.processGroupGone, true);
  assert.match(result.stdout, /TTY true 80x24/); assert.match(result.stdout, /SIZE 101x37/); assert.match(result.stdout, /INPUT hello/);
});

test("PTY cancellation retains its permit through descendant cleanup", async t => {
  const f = fixture(t), abort = new AbortController();
  const grandchild = "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)";
  const script = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'inherit'});process.on('SIGTERM',()=>process.exit(0));setTimeout(()=>console.log('ACTIVE'),150);setInterval(()=>{},1000);`;
  const call = await startResourceInvocation(options(f.cwd, ["-e", script], { permits: f.permits, signal: abort.signal, onStdout: (s: string) => { if(s.includes('ACTIVE')) abort.abort(); } }) as any);
  await assert.rejects(f.permits.acquire([f.cwd], { timeoutMs: 0 }), /busy/);
  const result = await call.result;
  assert.equal(result.cancelled, true); assert.equal(result.closeConfirmed, true); assert.equal(result.processGroupGone, true);
  assert.equal(await call.release(), true);
  const next = await f.permits.acquire([f.cwd], { timeoutMs: 0 }); await next.releaseUnspawned();
});

test("PTY overflow, observer failure, bad executable and timeout preserve failure evidence", async t => {
  const f = fixture(t);
  const overflow = await startInvocationProcess(options(f.cwd, ['-e',"process.stdout.write('x'.repeat(4096));setInterval(()=>{},1000)"], { maxOutputBytes: 256 }) as any).result;
  assert.equal(overflow.overflow, true); assert.equal(overflow.processGroupGone, true);
  const observer = await startInvocationProcess(options(f.cwd, ['-e',"console.log('hello');setInterval(()=>{},1000)"], { onStdout: () => { throw new Error('fixture observer'); } }) as any).result;
  assert.equal(observer.observerFailed, true); assert.equal(observer.processGroupGone, true);
  const missing = await startInvocationProcess(options(f.cwd, [], { command: '/no-such/pty-command' }) as any).result;
  assert.ok(missing.exitCode !== 0 || missing.diagnostics.error); assert.equal(missing.processGroupGone, true);
  const timeout = await startInvocationProcess(options(f.cwd, ['-e','setInterval(()=>{},1000)'], { timeoutMs: 50 }) as any).result;
  assert.equal(timeout.timedOut, true); assert.equal(timeout.processGroupGone, true);
});

test("a successfully exited PTY is not failed by a late process-group query", async t => {
  const cp = await import('node:child_process'), { syncBuiltinESMExports } = await import('node:module');
  const f = fixture(t), original = cp.default.execFileSync;
  t.mock.method(cp.default, 'execFileSync', (...args: any[]) => {
    if(args[0]==='/bin/ps') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,200);
    return Reflect.apply(original, cp.default, args);
  }); syncBuiltinESMExports();
  try {
    const result = await startInvocationProcess(options(f.cwd, [], { command: '/usr/bin/true' }) as any).result;
    assert.equal(result.exitCode,0);assert.equal(result.processGroupGone,true);assert.equal(result.diagnostics.error,null);
  } finally { cp.default.execFileSync=original;syncBuiltinESMExports(); }
});

test("pre-spawn terminal cleanup failure does not strand an unknown writer permit", async t => {
  const f=fixture(t);
  await assert.rejects(startResourceInvocation(options(f.cwd,[],{permits:f.permits,beforeSpawn:()=>{throw new Error('prepare failed')},onUnspawned:()=>{throw new Error('restore failed')}}) as any),/restore failed/);
  const next=await f.permits.acquire([f.cwd],{timeoutMs:0});await next.releaseUnspawned();
});
