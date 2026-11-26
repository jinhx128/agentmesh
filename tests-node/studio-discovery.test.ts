import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { StudioDiscovery } from "../packages/app-server/src/discovery.js";

test("completed discovery releases its worker slot before the next sequential directory read", async t => {
  const workspace = mkdtempSync(path.join(tmpdir(), "studio-discovery-sequence-"));
  const entry = path.join(workspace, "reader.mjs");
  writeFileSync(entry, `import {parentPort,workerData} from 'node:worker_threads';
parentPort.postMessage({ok:true,value:[workerData.input.workspace]});
setTimeout(()=>parentPort.close(),50);`);
  const discovery = new StudioDiscovery({ timeoutMs: 2000, maxWorkers: 1, workerUrl: pathToFileURL(entry) });
  t.after(() => { discovery.close(); rmSync(workspace, { recursive: true, force: true }); });
  for (let i = 0; i < 8; i++) assert.deepEqual(await discovery.read("rooms", { workspace: `directory-${i}` }), [`directory-${i}`]);
});

for (const kind of ["runs", "calls", "rooms"] as const) {
  test(`a synchronously blocked ${kind} discovery does not block HTTP health`, { timeout: 15000 }, async t => {
    const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "studio-discovery-")));
    const blocked = path.join(workspace, ".agentmesh", kind), marker = path.join(workspace, "blocked");
    mkdirSync(blocked, { recursive: true });
    const preload = path.join(workspace, "slow-read.mjs"), entry = path.join(workspace, "server.mjs");
    // Loaded by the server and inherited by real discovery workers. Blocking
    // happens inside fs rather than in a fake async Promise on the main thread.
    writeFileSync(preload, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readdirSync;
fs.readdirSync = function (directory, ...args) {
  if (String(directory) === ${JSON.stringify(blocked)}) {
    fs.writeFileSync(${JSON.stringify(marker)}, 'blocked');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  }
  return read.call(this, directory, ...args);
};
syncBuiltinESMExports();
`);
    writeFileSync(entry, `import { createStudioServer } from ${JSON.stringify(new URL("../packages/app-server/src/server.js", import.meta.url).href)};
const server = createStudioServer({ cwd: ${JSON.stringify(workspace)}, rooms: { autoStart: ${kind === "rooms"}, registryPath: ${JSON.stringify(path.join(workspace, "registry.json"))} } });
server.prependOnceListener('listening', () => process.stdout.write('URL:http://127.0.0.1:' + server.address().port + '\\n'));
server.listen(0, '127.0.0.1');
`);
    const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, entry], { stdio: ["ignore", "pipe", "pipe"] });
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await once(child, "exit"); } rmSync(workspace, { recursive: true, force: true }); });
    let output = "", errors = ""; child.stderr.on("data", chunk => { errors += String(chunk); });
    const url = await new Promise<string>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`server did not listen: ${errors}`)), 5000);
      child.stdout.on("data", chunk => { output += String(chunk); const match = /URL:(http:\/\/[^\s]+)/.exec(output); if (match) { clearTimeout(deadline); resolve(match[1]); } });
      child.on("error", error => { clearTimeout(deadline); reject(error); });
    });
    const request = kind === "rooms" ? null : fetch(`${url}/api/${kind}?scope=current`).then(r => r.status, () => 0);
    const deadline = Date.now() + 5000;
    while (!existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(existsSync(marker), "the real filesystem reader must have entered the blocking call");
    const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(500) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    if (request) assert.equal(await request, 200);
  });
}

test("discovery bounds concurrent reads, coalesces refreshes and ignores timed-out results", async t => {
  const workspace = mkdtempSync(path.join(tmpdir(), "studio-discovery-limits-"));
  const entry = path.join(workspace, "reader.mjs"), marker = path.join(workspace, "started");
  writeFileSync(entry, `import fs from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
fs.appendFileSync(${JSON.stringify(marker)}, workerData.input.workspace + '\\n');
if (workerData.input.workspace === 'slow') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
parentPort.postMessage(workerData.input.workspace === 'denied' ? {ok:false,error:'EACCES: fixture access denied'} : {ok:true,value:[workerData.input.workspace]});
parentPort.close();
`);
  const discovery = new StudioDiscovery({ timeoutMs: 500, maxWorkers: 1, workerUrl: pathToFileURL(entry) });
  t.after(() => { discovery.close(); rmSync(workspace, { recursive: true, force: true }); });
  const first = discovery.read("rooms", { workspace: "slow" });
  const repeated = discovery.read("rooms", { workspace: "slow" });
  const timedOut = assert.rejects(first, /目录读取超时/);
  const repeatTimedOut = assert.rejects(repeated, /目录读取超时/);
  await assert.rejects(discovery.read("rooms", { workspace: "another" }), /目录读取仍在等待/);
  await Promise.all([timedOut, repeatTimedOut]);
  assert.equal((await import("node:fs")).readFileSync(marker, "utf8"), "slow\n");
  // terminate is asynchronous; the reader becomes reusable only after exit.
  let result: string[] | undefined;
  const deadline = Date.now() + 3000;
  while (!result && Date.now() < deadline) {
    try { result = await discovery.read("rooms", { workspace: "healthy" }); }
    catch (error) { assert.match(String(error), /目录读取仍在等待/); await new Promise(resolve => setTimeout(resolve, 10)); }
  }
  assert.deepEqual(result, ["healthy"]);
  await new Promise(resolve => setTimeout(resolve, 30));
  await assert.rejects(discovery.read("rooms", { workspace: "denied" }), /EACCES/);
});

test("closing discovery rejects reads immediately but drains a running CLI before acknowledging stop", async t => {
  const workspace = mkdtempSync(path.join(tmpdir(), "studio-discovery-close-"));
  const entry = path.join(workspace, "reader.mjs");
  const started = path.join(workspace, "started"), finished = path.join(workspace, "finished");
  const cli = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(started)}, '');
    setTimeout(() => fs.writeFileSync(${JSON.stringify(finished)}, ''), 500);`;
  writeFileSync(entry, `import { spawnSync } from 'node:child_process'; spawnSync(process.execPath, ['-e', ${JSON.stringify(cli)}]);`);
  const discovery = new StudioDiscovery({ timeoutMs: 60000, workerUrl: pathToFileURL(entry) });
  t.after(() => { discovery.close(); rmSync(workspace, { recursive: true, force: true }); });
  const pending = discovery.read("rooms", { workspace });
  const rejected = assert.rejects(pending, /discovery is closed/);
  const deadline = Date.now() + 5000;
  while (!existsSync(started) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(existsSync(started));
  const drained = discovery.close();
  await rejected;
  await assert.rejects(discovery.read("rooms", { workspace }), /discovery is closed/);
  await drained;
  assert.ok(existsSync(finished), "shutdown must wait for the synchronous CLI to finish");
});
