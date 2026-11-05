import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { StudioDiscovery, StudioDiscoveryError } from "../packages/app-server/src/discovery.js";

for (const mode of ["startup", "overview", "catalog", "agents", "settings", "integrations"] as const) {
  test(`blocked configuration during ${mode} leaves health and bootstrap responsive`, { timeout: 15000 }, async t => {
    const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "studio-startup-io-")));
    const config = path.join(workspace, "config.toml"), marker = path.join(workspace, "blocked");
    const preload = path.join(workspace, "blocked-config.mjs"), entry = path.join(workspace, "server.mjs");
    mkdirSync(path.join(workspace, "output"));
    writeFileSync(config, "schema_version = 1\n");
    writeFileSync(preload, `import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import cp from 'node:child_process';
if (${JSON.stringify(mode === 'integrations')}) { const spawn = cp.spawnSync; cp.spawnSync = function(...args) { fs.writeFileSync(${JSON.stringify(marker)}, 'probe'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,3000); return spawn.apply(this,args); }; }
const read = fs.readFileSync;
fs.readFileSync = function(file, ...args) {
  if (String(file) === ${JSON.stringify(config)}) {
    fs.writeFileSync(${JSON.stringify(marker)}, 'entered');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
  }
  return read.call(this, file, ...args);
};
syncBuiltinESMExports();
`);
    writeFileSync(entry, `import {createStudioServer} from ${JSON.stringify(new URL("../packages/app-server/src/server.js", import.meta.url).href)};
import {RoomService} from ${JSON.stringify(new URL("../packages/runtime/src/rooms/service.js", import.meta.url).href)};
import {RoomStore} from ${JSON.stringify(new URL("../packages/runtime/src/rooms/store.js", import.meta.url).href)};
const service = new RoomService(new RoomStore(${JSON.stringify(workspace)}));
const state = await service.createRoom({title:'fixture', outputPath:${JSON.stringify(path.join(workspace, "output"))}, members:[
 {agentId:'fixture', name:'A', role:'coordinator', responsibility:'plan'},
 {agentId:'fixture', name:'B', role:'specialist', responsibility:'review'}]});
const server = createStudioServer({cwd:${JSON.stringify(workspace)}, configPath:${JSON.stringify(config)}, allowUnauthenticatedBootstrap:true,
 rooms:{autoStart:${mode === "startup"}, registryPath:${JSON.stringify(path.join(workspace, "registry.json"))}}});
server.prependOnceListener('listening',()=>process.stdout.write('READY:'+JSON.stringify({url:'http://127.0.0.1:'+server.address().port,id:state.room.id})+'\\n'));
server.listen(0,'127.0.0.1');
process.on('message', message => {if(message==='close') {server.closeAllConnections();server.close(()=>process.exit(0));}});
`);
    const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, entry], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await once(child, "exit"); }
      rmSync(workspace, { recursive: true, force: true });
    });
    let output = "", errors = "";
    child.stderr!.on("data", chunk => { errors += String(chunk); });
    const ready = await new Promise<{ url: string; id: string }>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`server did not start: ${errors}`)), 5000);
      child.stdout!.on("data", chunk => { output += String(chunk); const match = /READY:([^\n]+)/.exec(output); if (match) { clearTimeout(deadline); resolve(JSON.parse(match[1])); } });
      child.on("error", error => { clearTimeout(deadline); reject(error); });
    });
    const route = mode === "integrations" ? "/api/desktop/integrations?checkCli=false" : mode === "catalog" ? "/api/catalog" : mode === "agents" ? "/api/v1/agents" : mode === "settings" ? "/api/v1/settings/advanced" : `/api/rooms/${ready.id}/overview?scope=current`;
    const overview = mode === "startup" ? null : fetch(ready.url + route).then(r => r.status, () => 0);
    const deadline = Date.now() + 5000;
    while (!existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(existsSync(marker), "configuration reader entered the blocking filesystem call");
    for (const endpoint of ["health", "bootstrap"]) {
      const response = await fetch(`${ready.url}/api/${endpoint}`, { signal: AbortSignal.timeout(500) });
      assert.equal(response.status, 200);
      await response.json();
    }
    // Closing must reject the pending config read rather than wait for the
    // filesystem block to finish. Also proves worker termination on shutdown.
    const exited = once(child, "exit");
    child.send("close");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 1000);
    const [code, signal] = await exited;
    clearTimeout(timeout);
    assert.equal(signal, null, "shutdown must not require killing blocked config readers");
    assert.equal(code, 0);
    if (overview) await overview;
  });
}

test("startup does not scan unopened registered workspace directories", { timeout: 10000 }, async t => {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "studio-lazy-workspaces-")));
  const foreign = path.join(workspace, "unopened"), registry = path.join(workspace, "registry.json");
  const marker = path.join(workspace, "foreign-read"), preload = path.join(workspace, "watch.mjs"), entry = path.join(workspace, "server.mjs");
  mkdirSync(path.join(foreign, ".agentmesh", "rooms"), { recursive: true });
  const { registerWorkspace } = await import("../packages/runtime/src/workspaces/registry.js");
  registerWorkspace(foreign, { registryPath: registry });
  writeFileSync(preload, `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const read=fs.readdirSync;fs.readdirSync=function(file,...args){if(String(file)===${JSON.stringify(path.join(foreign, ".agentmesh", "rooms"))})fs.writeFileSync(${JSON.stringify(marker)},'read');return read.call(this,file,...args);};syncBuiltinESMExports();`);
  writeFileSync(entry, `import {createStudioServer} from ${JSON.stringify(new URL("../packages/app-server/src/server.js", import.meta.url).href)};
const server=createStudioServer({cwd:${JSON.stringify(workspace)},rooms:{registryPath:${JSON.stringify(registry)}}});
server.listen(0,'127.0.0.1',()=>process.stdout.write('ready\\n'));
process.on('message',m=>{if(m==='close'){server.closeAllConnections();server.close(()=>process.exit(0));}});`);
  const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, entry], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await once(child, "exit"); } rmSync(workspace, { recursive: true, force: true }); });
  await once(child.stdout!, "data");
  // Observe both the initial refresh and a subsequent refresh interval.
  await new Promise(resolve => setTimeout(resolve, 1400));
  assert.equal(existsSync(marker), false, "opening Studio must not enumerate every registered directory");
  const exited = once(child, "exit"); child.send("close"); await exited;
});

test("the complete first-page request burst fits the bounded discovery pool", async t => {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "studio-startup-burst-")));
  const configPath = path.join(workspace, "config.toml"); writeFileSync(configPath, "schema_version = 1\n");
  const { createStudioServer } = await import("../packages/app-server/src/server.js");
  const server = createStudioServer({ cwd: workspace, configPath, rooms: { autoStart: false, registryPath: path.join(workspace, "registry.json") } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(workspace, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  const routes = ["/api/runs?scope=current", "/api/calls?scope=current", "/api/catalog", "/api/v1/agents", "/api/v1/settings/advanced", "/api/rooms?scope=current"];
  const results = await Promise.all(routes.map(async route => ({ route, response: await fetch(url + route) })));
  for (const { route, response } of results) assert.equal(response.status, 200, route + ": " + await response.text());
});

test("configuration reads remain workspace scoped, do not cache enabled values, and expose failures", async t => {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "studio-config-scope-")));
  const configPath = path.join(workspace, "config.toml"), other = path.join(workspace, "other.toml");
  const discovery = new StudioDiscovery();
  t.after(() => { discovery.close(); chmodSync(configPath, 0o600); rmSync(workspace, { recursive: true, force: true }); });
  writeFileSync(configPath, "schema_version = 1\n[rooms]\nenabled = true\n");
  writeFileSync(other, "schema_version = 1\n[rooms]\nenabled = false\n");
  const input = { workspace, configPath };
  assert.deepEqual(await Promise.all([discovery.read("roomsEnabled", input), discovery.read("roomsEnabled", { workspace, configPath: other })]), [true, false]);
  writeFileSync(configPath, "schema_version = 1\n[rooms]\nenabled = false\n");
  assert.equal(await discovery.read("roomsEnabled", input), false);
  writeFileSync(configPath, '[rooms]\nenabled = "wrong"\n');
  await assert.rejects(discovery.read("roomsEnabled", input), error => error instanceof StudioDiscoveryError && error.code === "config_unavailable");
  writeFileSync(configPath, 'secret = "must-not-leak"\n[rooms\nenabled = true\n');
  await assert.rejects(discovery.read("roomsEnabled", input), error => error instanceof StudioDiscoveryError && /第\d+行/.test(error.message) && !error.message.includes("must-not-leak"));
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    chmodSync(configPath, 0o000);
    await assert.rejects(discovery.read("roomsEnabled", input), error => error instanceof StudioDiscoveryError && error.code === "io_permission");
    chmodSync(configPath, 0o600);
  }
  assert.equal(await discovery.read("roomsEnabled", { workspace, configPath: other }), false);
});

test("a room list observes configuration once per workspace and keeps records when it fails", async t => {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "studio-list-config-")));
  const { RoomService } = await import("../packages/runtime/src/rooms/service.js");
  const { RoomStore } = await import("../packages/runtime/src/rooms/store.js");
  const { StudioRooms } = await import("../packages/app-server/src/rooms.js");
  const { createServer } = await import("node:http");
  const output = path.join(workspace, "output"); mkdirSync(output);
  const service = new RoomService(new RoomStore(workspace)); const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const state = await service.createRoom({ title: `room ${i}`, outputPath: output, members: [{ agentId: "fixture", name: "A", role: "coordinator", responsibility: "plan" }] });
    ids.push(state.room.id);
  }
  const marker = path.join(workspace, "observations"), reader = path.join(workspace, "reader.mjs");
  writeFileSync(reader, `import fs from 'node:fs';import {parentPort,workerData} from 'node:worker_threads';
fs.appendFileSync(${JSON.stringify(marker)},workerData.kind+'\\n');
parentPort.postMessage(workerData.kind==='rooms'?{ok:true,value:${JSON.stringify(ids)}}:{ok:false,error:'configuration unavailable',code:'config_unavailable'});parentPort.close();`);
  const discovery = new StudioDiscovery({ workerUrl: pathToFileURL(reader) });
  const rooms = new StudioRooms(workspace, { autoStart: false, registryPath: path.join(workspace, "registry.json") }, discovery);
  const server = createServer((request, response) => { void rooms.handle(request, response, new URL(request.url!, "http://local")); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await rooms.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(workspace, { recursive: true, force: true }); });
  const response = await fetch(`http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/rooms?scope=current`);
  const payload = await response.json() as { rooms: Array<{ runtime: { status: string; code: string } }>; diagnostics: unknown[] };
  assert.equal(response.status, 200); assert.equal(payload.rooms.length, 3); assert.equal(payload.diagnostics.length, 0);
  assert.ok(payload.rooms.every(room => room.runtime.status === "error" && room.runtime.code === "config_unavailable"));
  const { readFileSync } = await import("node:fs");
  assert.equal(readFileSync(marker, "utf8").split('\n').filter(line => line === "roomsEnabled").length, 1);
});

test("per-kind integration timeout does not consume the short configuration timeout", async t => {
  const workspace = mkdtempSync(path.join(tmpdir(), "studio-kind-timeout-"));
  const reader = path.join(workspace, "reader.mjs");
  writeFileSync(reader, `import {parentPort,workerData} from 'node:worker_threads';setTimeout(()=>{parentPort.postMessage({ok:true,value:workerData.kind==='roomsEnabled'?true:{schema_version:1}});parentPort.close();},250);`);
  const discovery = new StudioDiscovery({ workerUrl: pathToFileURL(reader), timeoutMs: 100, kindTimeoutMs: { integrations: 2000 } });
  t.after(() => { discovery.close(); rmSync(workspace, { recursive: true, force: true }); });
  await assert.rejects(discovery.read("roomsEnabled", { workspace }), error => error instanceof StudioDiscoveryError && error.code === "io_timeout");
  assert.equal((await discovery.read("integrations", { cwd: workspace, entrypoint: "desktop" })).schema_version, 1);
});
