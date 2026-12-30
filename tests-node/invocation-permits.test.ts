import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { InvocationResourcePermits } from "../packages/runtime/src/invocations/resource-permits.js";
import { startResourceInvocation } from "../packages/runtime/src/invocations/resource-invocation.js";
import { runAgentCallAsync, runAgentCallWithTiming } from "../packages/runtime/src/adapters.js";

function fixture(t: any) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "invocation-permits-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registry = path.join(root, "registry"), workspace = path.join(root, "work"), child = path.join(workspace, "child"), sibling = path.join(root, "work-other");
  for (const dir of [registry, child, sibling]) mkdirSync(dir, { recursive: true });
  return { root, registry, workspace, child, sibling, permits: new InvocationResourcePermits({ directory: registry }) };
}

test("persistent write generations invalidate parent checkpoints but preserve unrelated siblings", async t => {
  const f = fixture(t);
  const token = (permit: any) => {
    assert.equal(typeof permit.checkpointToken, "function", "permits must expose quiescent write generations");
    return permit.checkpointToken();
  };
  const parent = await f.permits.acquire([f.workspace]), sibling = await f.permits.acquire([f.sibling]);
  const before = token(parent), other = token(sibling);
  await parent.releaseUnspawned(); await sibling.releaseUnspawned();
  const writer = await f.permits.acquire([f.child]);
  await writer.prepareSpawn();
  assert.throws(() => token(writer), /quiescent|unknown|running/);
  await writer.releaseUnspawned();
  const restarted = new InvocationResourcePermits({ directory: f.registry });
  const after = await restarted.acquire([f.workspace]), unchanged = await restarted.acquire([f.sibling]);
  assert.notDeepEqual(token(after), before, "even an attempted write invalidates prior acceptance");
  assert.deepEqual(token(unchanged), other);
  await after.releaseUnspawned(); await unchanged.releaseUnspawned();
});

test("runtime writes advance a held checkpoint generation and removed journals cannot validate old evidence", async t => {
  const f = fixture(t), permit: any = await f.permits.acquire([f.workspace]);
  assert.equal(typeof permit.markWriteAttempt, "function");
  const before = permit.checkpointToken();
  await permit.markWriteAttempt();
  const changed = permit.checkpointToken();
  assert.notDeepEqual(changed, before);
  await permit.releaseUnspawned();
  rmSync(path.join(f.registry, "write-generations.json"));
  const next: any = await new InvocationResourcePermits({ directory: f.registry }).acquire([f.workspace]);
  assert.notDeepEqual(next.checkpointToken(), before);
  assert.notDeepEqual(next.checkpointToken(), changed);
  await next.releaseUnspawned();
});

test("same, parent, child and symlink resource scopes conflict while siblings remain independent", async t => {
  const f = fixture(t), alias = path.join(f.root, "alias"); symlinkSync(f.workspace, alias);
  const first = await f.permits.acquire([f.child]);
  for (const directory of [f.child, f.workspace, path.join(alias, "child")]) await assert.rejects(f.permits.acquire([directory], { timeoutMs: 0 }), /resource.*busy/);
  const sibling = await f.permits.acquire([f.sibling], { timeoutMs: 0 });
  await sibling.releaseUnspawned(); await first.releaseUnspawned();
  const parent = await f.permits.acquire([f.workspace]);
  await assert.rejects(f.permits.acquire([f.child], { timeoutMs: 0 }), /resource.*busy/);
  await parent.releaseUnspawned();
});

test("declared output resources are acquired atomically and failed acquisition leaks no partial permit", async t => {
  const f = fixture(t), first = await f.permits.acquire([f.sibling]);
  await assert.rejects(f.permits.acquire([f.workspace, f.sibling], { timeoutMs: 0 }), /resource.*busy/);
  const free = await f.permits.acquire([f.workspace], { timeoutMs: 0 });
  await free.releaseUnspawned(); await first.releaseUnspawned();
});

test("waiting acquisition can be aborted and never removes the active writer", async t => {
  const f = fixture(t), first = await f.permits.acquire([f.workspace]), abort = new AbortController();
  const waiting = f.permits.acquire([f.workspace], { timeoutMs: 3000, signal: abort.signal });
  abort.abort(); await assert.rejects(waiting, /abort/i);
  await assert.rejects(f.permits.acquire([f.workspace], { timeoutMs: 0 }), /resource.*busy/);
  await first.releaseUnspawned();
});

test("a stale record for a vanished unrelated directory does not freeze other acquisitions", async t => {
  const f = fixture(t), claims = path.join(f.registry, "claims");
  mkdirSync(claims, { recursive: true });
  const id = randomUUID(), gone = path.join(tmpdir(), `invocation-gone-${id}`, "output");
  writeFileSync(path.join(claims, `${id}.json`), JSON.stringify({ schemaVersion: 1, id,
    owner: { pid: 2147483647, host: hostname(), start: new Date().toISOString() },
    resources: [{ path: gone, dev: 1, ino: 1 }], phase: "starting", process: null, createdAt: new Date().toISOString() }));
  const permit = await f.permits.acquire([f.sibling], { timeoutMs: 0 });
  await permit.releaseUnspawned();
  assert.equal(existsSync(path.join(claims, `${id}.json`)), true, "the unknown record is kept for reconciliation");
});

test("directory rename or replacement is fail-closed, including acquisition through the new path", async t => {
  const f = fixture(t), first = await f.permits.acquire([f.workspace]), moved = path.join(f.root, "moved");
  renameSync(f.workspace, moved); mkdirSync(f.workspace);
  await assert.rejects(first.prepareSpawn(), /resource.*changed/);
  await assert.rejects(f.permits.acquire([path.join(moved, "child")], { timeoutMs: 0 }), /resource.*changed/);
});

test("registry replacement and corrupt claims are never treated as an empty registry", async t => {
  const f = fixture(t), first = await f.permits.acquire([f.workspace]);
  const file = path.join(f.registry, "claims", readdirSync(path.join(f.registry, "claims"))[0]);
  writeFileSync(file, "{broken");
  await assert.rejects(f.permits.acquire([f.sibling], { timeoutMs: 0 }), /invalid.*permit/);
  renameSync(f.registry, path.join(f.root, "old-registry")); mkdirSync(f.registry);
  await assert.rejects(first.releaseUnspawned(), /registry.*changed/);
});

test("a live holder keeps its permit after provider exit until protected finalization releases it", async t => {
  const f = fixture(t), first = await f.permits.acquire([f.workspace]);
  await first.prepareSpawn();
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 100)"], { detached: true, stdio: "ignore" });
  const exited = once(child, "exit");
  await first.bindProcess(child.pid!); await exited;
  await assert.rejects(f.permits.acquire([f.workspace], { timeoutMs: 0 }), /resource.*busy/);
  await assert.rejects(first.releaseUnspawned(), /already.*spawn/);
  assert.equal(await first.releaseExited(), true);
  const next = await f.permits.acquire([f.workspace]); await next.releaseUnspawned();
});

test("a running process cannot be released by time expiry or unspawned cleanup", async t => {
  const f = fixture(t), first = await f.permits.acquire([f.workspace]); await first.prepareSpawn();
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  const exited = once(child, "exit");
  t.after(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch {} });
  await first.bindProcess(child.pid!);
  assert.equal(await first.releaseExited(), false);
  await assert.rejects(first.releaseUnspawned(), /already.*spawn/);
  await assert.rejects(f.permits.acquire([f.workspace], { timeoutMs: 0 }), /resource.*busy/);
  process.kill(-child.pid!, "SIGKILL"); await exited;
  assert.equal(await first.releaseExited(), true);
});

test("cross-process callers serialize a critical section through one shared registry", { timeout: 30000 }, async t => {
  const f = fixture(t), marker = path.join(f.workspace, "critical"), log = path.join(f.root, "done");
  const module = new URL("../packages/runtime/src/invocations/resource-permits.js", import.meta.url).href;
  const code = `import fs from 'node:fs'; import {InvocationResourcePermits} from ${JSON.stringify(module)};
const permits=new InvocationResourcePermits({directory:${JSON.stringify(f.registry)}});
const permit=await permits.acquire([${JSON.stringify(f.workspace)}],{timeoutMs:15000});
const fd=fs.openSync(${JSON.stringify(marker)},'wx');
await new Promise(r=>setTimeout(r,40)); fs.closeSync(fd); fs.unlinkSync(${JSON.stringify(marker)});
fs.appendFileSync(${JSON.stringify(log)},'done\\n'); await permit.releaseUnspawned();`;
  const children = Array.from({ length: 4 }, () => spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "ignore", "pipe"] }));
  t.after(() => children.forEach(child => { if (child.exitCode === null) child.kill("SIGKILL"); }));
  const results = await Promise.all(children.map(async child => { let error = ""; child.stderr!.on("data", c => { error += c; }); const [code] = await once(child, "exit"); return { code, error }; }));
  for (const result of results) assert.equal(result.code, 0, result.error);
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 4);
});

async function orphan(t: any, f: ReturnType<typeof fixture>, phase: "reserved" | "starting" | "running") {
  const module = new URL("../packages/runtime/src/invocations/resource-permits.js", import.meta.url).href;
  const code = `import {spawn} from 'node:child_process'; import {InvocationResourcePermits} from ${JSON.stringify(module)};
const permit=await new InvocationResourcePermits({directory:${JSON.stringify(f.registry)}}).acquire([${JSON.stringify(f.workspace)}]);
if(${JSON.stringify(phase)} !== 'reserved') await permit.prepareSpawn();
let pid=null;
if(${JSON.stringify(phase)} === 'running') { const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'}); pid=child.pid; await permit.bindProcess(pid); child.unref(); }
console.log(JSON.stringify({pid})); setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  let pid: number | null = null;
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); if (pid) { try { process.kill(-pid, "SIGKILL"); } catch {} } });
  pid = await new Promise<number | null>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("fixture did not acquire permit")), 5000);
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; if (output.includes("\n")) { clearTimeout(timeout); resolve(JSON.parse(output.split("\n")[0]).pid); } });
    child.once("error", error => { clearTimeout(timeout); reject(error); });
  });
  child.kill("SIGKILL"); await exited; return pid;
}

test("a confirmed dead reservation is reclaimable but an unknown spawn window is not", async t => {
  const f = fixture(t);
  await orphan(t, f, "reserved");
  const recovered = await f.permits.acquire([f.workspace], { timeoutMs: 0 }); await recovered.releaseUnspawned();
  await orphan(t, f, "starting");
  await assert.rejects(f.permits.acquire([f.workspace], { timeoutMs: 0 }), /resource.*busy/);
});

test("runtime owner death does not evict a living provider group; confirmed exit permits recovery", async t => {
  const f = fixture(t), pid = (await orphan(t, f, "running"))!;
  await assert.rejects(f.permits.acquire([f.workspace], { timeoutMs: 0 }), /resource.*busy/);
  process.kill(-pid, "SIGKILL");
  const recovered = await f.permits.acquire([f.workspace], { timeoutMs: 3000 }); await recovered.releaseUnspawned();
});

test("process-group permission failures retain the permit", async t => {
  const f = fixture(t), first = await f.permits.acquire([f.workspace]); await first.prepareSpawn(); await first.bindProcess(process.pid);
  const kill = process.kill.bind(process);
  const mock = t.mock.method(process, "kill", ((pid: number, signal: any) => {
    if (pid === -process.pid && signal === 0) throw Object.assign(new Error("denied"), { code: "EPERM" });
    return kill(pid, signal);
  }) as typeof process.kill);
  assert.equal(await first.releaseExited(), false);
  await assert.rejects(f.permits.acquire([f.workspace], { timeoutMs: 0 }), /resource.*busy/);
  mock.mock.restore();
});

test("retargeting an acquired symlink is rejected even when its target is another declared resource", async t => {
  const f = fixture(t), alias = path.join(f.root, "alias"); symlinkSync(f.workspace, alias);
  const first = await f.permits.acquire([alias, f.sibling]);
  rmSync(alias); symlinkSync(f.sibling, alias);
  await assert.rejects(first.prepareSpawn(), /resource.*changed/);
  await first.releaseUnspawned();
});

test("managed invocation retains all resources through finalization then admits the next writer", async t => {
  const f = fixture(t);
  const options = { command: process.execPath, args: ["-e", "process.stdout.write('result')"], cwd: f.workspace, env: process.env, timeoutMs: 3000, resources: [f.workspace, f.sibling], permits: f.permits };
  const first = await startResourceInvocation(options), result = await first.result;
  assert.equal(result.stdout, "result"); assert.equal(result.processGroupGone, true);
  await assert.rejects(f.permits.acquire([f.sibling], { timeoutMs: 0 }), /resource.*busy/);
  writeFileSync(path.join(f.sibling, "final.txt"), result.stdout);
  assert.equal(await first.release(), true);
  const next = await startResourceInvocation(options); await next.result; assert.equal(await next.release(), true);
});

test("a failed PID binding still returns lifecycle evidence and releases only after confirmed exit", async t => {
  const f = fixture(t), acquire = f.permits.acquire.bind(f.permits);
  t.mock.method(f.permits, "acquire", async (...args: Parameters<typeof acquire>) => {
    const permit = await acquire(...args);
    return { ...permit, bindProcess: async () => { throw new Error("injected bind failure"); } };
  });
  const call = await startResourceInvocation({ command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], cwd: f.workspace, env: process.env, timeoutMs: 3000, permits: f.permits });
  const result = await call.result;
  assert.equal(result.spawned, true);
  assert.equal(result.processGroupGone, true);
  assert.ok(result.diagnostics.error, "binding failure must prevent successful protocol commit");
  assert.equal(await call.release(), true);
  const next = await acquire([f.workspace], { timeoutMs: 0 }); await next.releaseUnspawned();
});

test("managed spawn failure and waiting cancellation do not leak unstarted permits", async t => {
  const f = fixture(t), options = { command: "/nonexistent/provider", args: [], cwd: f.workspace, env: process.env, timeoutMs: 1000, permits: f.permits };
  const first = await startResourceInvocation(options), result = await first.result;
  assert.equal(result.spawned, false); assert.equal(await first.release(), true);
  const blocker = await f.permits.acquire([f.workspace]), controller = new AbortController();
  const waiting = startResourceInvocation({ ...options, signal: controller.signal });
  controller.abort(); await assert.rejects(waiting, /abort/i); await blocker.releaseUnspawned();
  const free = await f.permits.acquire([f.workspace]); await free.releaseUnspawned();
});

test("managed cancellation confirms descendants have stopped before permit release", async t => {
  const f = fixture(t), controller = new AbortController();
  const script = "require('child_process').spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)\"],{stdio:'ignore'});setTimeout(()=>process.stdout.write('active'),100);setInterval(()=>{},1000)";
  const call = await startResourceInvocation({ command: process.execPath, args: ["-e", script], cwd: f.workspace, env: process.env, timeoutMs: 3000, killGraceMs: 50, signal: controller.signal, onStdout: () => controller.abort(), permits: f.permits });
  const result = await call.result;
  assert.equal(result.cancelled, true); assert.equal(result.processGroupGone, true);
  assert.equal(await call.release(), true);
});

test("retargeting cwd after spawn preparation cannot launch outside the acquired scope", async t => {
  const f = fixture(t), alias = path.join(f.root, "alias"), marker = path.join(f.sibling, "escaped"); symlinkSync(f.workspace, alias);
  const acquire = f.permits.acquire.bind(f.permits);
  t.mock.method(f.permits, "acquire", async (...args: Parameters<typeof acquire>) => {
    const permit = await acquire(...args), prepare = permit.prepareSpawn;
    permit.prepareSpawn = async () => { await prepare(); rmSync(alias); symlinkSync(f.sibling, alias); };
    return permit;
  });
  await assert.rejects(startResourceInvocation({ command: process.execPath, args: ["-e", "require('fs').writeFileSync('escaped','bad')"], cwd: alias, env: process.env, timeoutMs: 1000, permits: f.permits }), /resource.*changed/);
  assert.equal((await import("node:fs")).existsSync(marker), false);
});

test("a parent scope never hides the identity of an explicitly declared child that is moved outside", async t => {
  const f = fixture(t), first = await f.permits.acquire([f.workspace, f.child]);
  await first.prepareSpawn();
  const moved = path.join(f.root, "moved-child"); renameSync(f.child, moved);
  await assert.rejects(new InvocationResourcePermits({ directory: f.registry }).acquire([moved], { timeoutMs: 0 }), /resource.*changed/);
  await first.releaseUnspawned();
});

for (const failedBinding of [false, true]) test(`an owner can retry real exit reconciliation after unknown stop (failed binding: ${failedBinding})`, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  if (failedBinding) {
    const acquire = f.permits.acquire.bind(f.permits);
    t.mock.method(f.permits, "acquire", async (...args: Parameters<typeof acquire>) => {
      const permit = await acquire(...args);
      return { ...permit, bindProcess: async (pid: number) => {
        // Suppress the first stop as well as later group checks.
        targetPid = pid;
        throw new Error("injected bind failure");
      } };
    });
  }
  let targetPid: number | null = null;
  const kill = process.kill.bind(process);
  const mock = t.mock.method(process, "kill", ((pid: number, signal: any) => {
    if (targetPid !== null && pid === -targetPid) throw Object.assign(new Error("denied"), { code: "EPERM" });
    return kill(pid, signal);
  }) as typeof process.kill);
  const call = await startResourceInvocation({ command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], cwd: f.workspace, env: process.env, timeoutMs: 50, killGraceMs: 10, permits: f.permits });
  targetPid = call.pid;
  t.mock.timers.tick(50);
  t.mock.timers.tick(10);
  t.mock.timers.tick(2010);
  try {
    const result = await call.result; assert.equal(result.processGroupGone, false);
    assert.equal(await call.release(), false);
    t.mock.timers.reset(); mock.mock.restore(); kill(-call.pid!, "SIGKILL");
    const deadline = Date.now() + 3000; let released = false;
    while (!released && Date.now() < deadline) { released = await call.release(); if (!released) await new Promise(r => setTimeout(r, 20)); }
    assert.equal(released, true);
  } finally { t.mock.timers.reset(); mock.mock.restore(); try { kill(-call.pid!, "SIGKILL"); } catch {} }
});

test("ordinary async and synchronous calls share the same workspace permit", { timeout: 15000 }, async t => {
  const f = fixture(t), marker = path.join(f.workspace, "critical"), done = path.join(f.workspace, "done"), script = path.join(f.root, "provider.mjs");
  writeFileSync(script, `import fs from 'node:fs';const fd=fs.openSync(${JSON.stringify(marker)},'wx'); await new Promise(r=>setTimeout(r,150));fs.closeSync(fd);fs.unlinkSync(${JSON.stringify(marker)});fs.appendFileSync(${JSON.stringify(done)},'done\\n');`);
  const configPath = path.join(f.root, "config.toml");
  writeFileSync(configPath, `schema_version = 1\n[agents.writer]\nadapter = "command"\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(script)}]\n`);
  const module = new URL("../packages/runtime/src/adapters.js", import.meta.url).href;
  const code = `import {runAgentCallWithTiming} from ${JSON.stringify(module)}; const r=runAgentCallWithTiming(${JSON.stringify({ configPath, agentName: "writer", cwd: f.workspace })});process.exitCode=r.exitCode;`;
  const first = runAgentCallAsync({ configPath, agentName: "writer", cwd: f.workspace });
  const deadline = Date.now() + 5000;
  while (!existsSync(marker) && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
  assert.ok(existsSync(marker));
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "ignore", "pipe"] });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  let stderr = ""; child.stderr.on("data", c => { stderr += c; });
  const exited = once(child, "exit");
  assert.equal((await first).exitCode, 0); assert.equal((await exited)[0], 0, stderr);
  assert.equal(readFileSync(done, "utf8").trim().split("\n").length, 2);
});

test("positive acquisition deadline cannot publish a permit after registry contention expires it", async t => {
  const f = fixture(t), transactionModule = new URL("../packages/runtime/src/fs/transactions.js", import.meta.url).href;
  const marker = path.join(f.root, "locked");
  const code = `import fs from 'node:fs';import {withStorageTransaction} from ${JSON.stringify(transactionModule)};await withStorageTransaction(${JSON.stringify(f.registry)},()=>{fs.writeFileSync(${JSON.stringify(marker)},'yes');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,200)});`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "ignore" }); const exited = once(child, "exit");
  const deadline = Date.now() + 3000; while (!existsSync(marker) && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
  assert.ok(existsSync(marker));
  await assert.rejects(f.permits.acquire([f.workspace], { timeoutMs: 30 }), /deadline/);
  await exited;
  assert.equal(readdirSync(path.join(f.registry, "claims")).filter(n => n.endsWith(".json")).length, 0);
});

test("different working directories still conflict when calls declare the same external output root", async t => {
  const f = fixture(t), output = path.join(f.root, "output"); mkdirSync(output);
  const script = path.join(f.root, "stdout.mjs"), marker = path.join(output, "critical");
  writeFileSync(script, `import fs from 'node:fs';const fd=fs.openSync(${JSON.stringify(marker)},'wx');await new Promise(r=>setTimeout(r,80));fs.closeSync(fd);fs.unlinkSync(${JSON.stringify(marker)});process.stdout.write('result');`);
  const configPath = path.join(f.root, "config.toml"); writeFileSync(configPath, `schema_version = 1\n[agents.writer]\nadapter = "command"\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(script)}]\n`);
  const results = await Promise.all([f.workspace, f.sibling].map((cwd, i) => runAgentCallAsync({ cwd, configPath, agentName: "writer", outputFile: path.join(output, `${i}.txt`) })));
  for (const result of results) assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(readFileSync(path.join(output, "0.txt"), "utf8"), "result"); assert.equal(readFileSync(path.join(output, "1.txt"), "utf8"), "result");
});

for (const mode of ["sync", "async"] as const) test(`${mode} invocation rejects an output symlink without touching its target`, async t => {
  const f = fixture(t), target = path.join(f.sibling, "target.txt"), outputFile = path.join(f.workspace, "output.txt");
  writeFileSync(target, "keep"); symlinkSync(target, outputFile);
  const script = path.join(f.root, "stdout.mjs"), configPath = path.join(f.root, "config.toml");
  writeFileSync(script, "process.stdout.write('replace')");
  writeFileSync(configPath, `schema_version = 1\n[agents.writer]\nadapter = "command"\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(script)}]\n`);
  const options = { cwd: f.workspace, configPath, agentName: "writer", outputFile };
  if (mode === "sync") assert.throws(() => runAgentCallWithTiming(options), /symbolic link/);
  else await assert.rejects(runAgentCallAsync(options), /symbolic link/);
  assert.equal(readFileSync(target, "utf8"), "keep");
});

test("a provider cannot deadlock by synchronously nesting another writer in its own directory", { timeout: 10000 }, async t => {
  const f = fixture(t), script = path.join(f.root, "nested.mjs"), configPath = path.join(f.root, "config.toml");
  const module = new URL("../packages/runtime/src/adapters.js", import.meta.url).href;
  writeFileSync(script, `import {runAgentCallWithTiming} from ${JSON.stringify(module)};
try {runAgentCallWithTiming({configPath:${JSON.stringify(configPath)},agentName:'leaf',cwd:process.cwd()});process.stdout.write('incorrect');}
catch(error) {process.stdout.write(String(error));}`);
  writeFileSync(configPath, `schema_version = 1\n[agents.parent]\nadapter="command"\ncommand=${JSON.stringify(process.execPath)}\nargs=[${JSON.stringify(script)}]\n[agents.leaf]\nadapter="command"\ncommand=${JSON.stringify(process.execPath)}\nargs=["-e","process.stdout.write('leaf')"]\n`);
  const result = await runAgentCallAsync({ configPath, cwd: f.workspace, agentName: "parent", timeoutSecs: 3 });
  assert.equal(result.exitCode, 0); assert.match(result.stdout!, /nested.*resource/);
});

test("nested A to B to A rejects an ancestor conflict without releasing A", { timeout: 10000 }, async t => {
  const f = fixture(t), configPath = path.join(f.root, "config.toml"), a = path.join(f.root, "a.mjs"), b = path.join(f.root, "b.mjs");
  const module = new URL("../packages/runtime/src/adapters.js", import.meta.url).href;
  writeFileSync(a, `import {runAgentCallWithTiming} from ${JSON.stringify(module)};runAgentCallWithTiming({configPath:${JSON.stringify(configPath)},agentName:'b',cwd:${JSON.stringify(f.sibling)}});`);
  writeFileSync(b, `import {runAgentCallWithTiming} from ${JSON.stringify(module)};try {runAgentCallWithTiming({configPath:${JSON.stringify(configPath)},agentName:'leaf',cwd:${JSON.stringify(f.workspace)}});}catch(e){process.stdout.write(String(e));}`);
  writeFileSync(configPath, `schema_version=1\n[agents.a]\nadapter="command"\ncommand=${JSON.stringify(process.execPath)}\nargs=[${JSON.stringify(a)}]\n[agents.b]\nadapter="command"\ncommand=${JSON.stringify(process.execPath)}\nargs=[${JSON.stringify(b)}]\n[agents.leaf]\nadapter="command"\ncommand=${JSON.stringify(process.execPath)}\nargs=["-e","process.stdout.write('incorrect')"]\n`);
  const result = await runAgentCallAsync({ configPath, cwd: f.workspace, agentName: "a", timeoutSecs: 4 });
  assert.equal(result.exitCode, 0); assert.match(result.stdout!, /nested.*ancestor resource/);
});

for (const mode of ["sync", "async"] as const) test(`${mode} file-arg output rejects a dangling symlink before provider execution`, async t => {
  const f = fixture(t), target = path.join(f.sibling, "not-created.txt"), outputFile = path.join(f.workspace, "dangling"), script = path.join(f.root, "file.mjs");
  symlinkSync(target, outputFile);
  writeFileSync(script, "require('fs').writeFileSync(process.argv[process.argv.indexOf('--output')+1],'bad')");
  const configPath = path.join(f.root, "config.toml"); writeFileSync(configPath, `schema_version=1\n[agents.writer]\nadapter="command"\ncommand=${JSON.stringify(process.execPath)}\nargs=[${JSON.stringify(script)}]\noutput_file_arg="--output"\n`);
  const options = { configPath, cwd: f.workspace, agentName: "writer", outputFile };
  if (mode === "sync") assert.throws(() => runAgentCallWithTiming(options), /symbolic link/);
  else await assert.rejects(runAgentCallAsync(options), /symbolic link/);
  assert.equal(existsSync(target), false);
});

test("an explicitly releasing unknown result is retired on late exit even while its runtime owner lives", async t => {
  const f = fixture(t), permit = await f.permits.acquire([f.workspace]); await permit.prepareSpawn();
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" }); const exited = once(child, "exit");
  t.after(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch {} });
  await permit.bindProcess(child.pid!); assert.equal(await permit.releaseExited(), false);
  process.kill(-child.pid!, "SIGKILL"); await exited;
  const next = await f.permits.acquire([f.workspace]); await next.releaseUnspawned();
  assert.equal(await permit.releaseExited(), true);
});

test("SIGTERM on an async caller stops its detached provider before releasing the directory", { timeout: 10000 }, async t => {
  const f = fixture(t), script = path.join(f.root, "live.mjs"), marker = path.join(f.workspace, "pid"), configPath = path.join(f.root, "config.toml");
  writeFileSync(script, `import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(marker)},String(process.pid));process.on('SIGTERM',()=>{});setInterval(()=>{},1000);`);
  writeFileSync(configPath, `schema_version=1\n[agents.live]\nadapter="command"\ncommand=${JSON.stringify(process.execPath)}\nargs=[${JSON.stringify(script)}]\n`);
  const module = new URL("../packages/runtime/src/adapters.js", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `import {runAgentCallAsync} from ${JSON.stringify(module)}; await runAgentCallAsync(${JSON.stringify({ configPath, cwd: f.workspace, agentName: "live" })});`], { stdio: "ignore" });
  const exited = once(child, "exit");
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); if (existsSync(marker)) { try { process.kill(-Number(readFileSync(marker, "utf8")), "SIGKILL"); } catch {} } });
  const deadline = Date.now() + 5000; while (!existsSync(marker) && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
  assert.ok(existsSync(marker)); const pid = Number(readFileSync(marker, "utf8")); child.kill("SIGTERM"); await exited;
  assert.throws(() => process.kill(-pid, 0), (e: any) => e.code === "ESRCH");
  const next = await new InvocationResourcePermits().acquire([f.workspace], { timeoutMs: 1000 }); await next.releaseUnspawned();
});

test("a synchronous helper stops its provider after its caller dies", { timeout: 10000 }, async t => {
  const f = fixture(t), marker = path.join(f.workspace, "pid"), script = path.join(f.root, "live.mjs"), configPath = path.join(f.root, "config.toml");
  writeFileSync(script, `import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(marker)},String(process.pid));setInterval(()=>{},1000);`);
  writeFileSync(configPath, `schema_version=1\n[agents.live]\nadapter="command"\ncommand=${JSON.stringify(process.execPath)}\nargs=[${JSON.stringify(script)}]\n`);
  const module = new URL("../packages/runtime/src/adapters.js", import.meta.url).href;
  const parent = spawn(process.execPath, ["--input-type=module", "-e", `import {runAgentCallWithTiming} from ${JSON.stringify(module)};runAgentCallWithTiming(${JSON.stringify({ configPath, cwd: f.workspace, agentName: "live" })});`], { stdio: "ignore" });
  const exited = once(parent, "exit");
  t.after(() => { if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL"); if (existsSync(marker)) { try { process.kill(-Number(readFileSync(marker, "utf8")), "SIGKILL"); } catch {} } });
  let deadline = Date.now() + 5000; while (!existsSync(marker) && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
  assert.ok(existsSync(marker)); const pid = Number(readFileSync(marker, "utf8")); parent.kill("SIGKILL"); await exited;
  let gone = false; deadline = Date.now() + 4000;
  while (!gone && Date.now() < deadline) { try { process.kill(-pid, 0); } catch (e) { gone = (e as NodeJS.ErrnoException).code === "ESRCH"; } if (!gone) await new Promise(r => setTimeout(r, 25)); }
  assert.equal(gone, true);
  const next = await new InvocationResourcePermits().acquire([f.workspace], { timeoutMs: 1000 }); await next.releaseUnspawned();
});
