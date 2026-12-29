import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const modulePath = "../packages/runtime/src/service/index.js";
const load = async (): Promise<any> => import(modulePath);
const fixturePath = fileURLToPath(new URL("./fixtures/runtime-service-child.js", import.meta.url));
const execute = promisify(execFile);
test("impact exposes scoped work counters and stopping rejects an obsolete instance", async () => {
  const api = await load(), f = fixture();
  let handle: any;
  try {
    handle = await api.runRuntimeService({ directory: f.directory, inspectImpact: () => ({
      workspaces: [{ path: f.root, activeCalls: 1, unknownCalls: 2 }], activeCalls: 1, unknownCalls: 2,
    }) });
    const impact = await api.requestRuntimeService(handle.endpoint, { path: "/api/v1/service/impact" });
    assert.equal(impact.instanceId, handle.endpoint.instanceId); assert.equal(impact.activeCalls, 1);
    assert.equal(impact.unknownCalls, 2); assert.equal(impact.workspaces[0].path, f.root);
    assert.equal(Object.hasOwn(impact, "token"), false);
    const old = { ...handle.endpoint, token: record(f.directory).tokens.control };
    await handle.close();
    handle = await api.runRuntimeService({ directory: f.directory });
    await assert.rejects(api.stopRuntimeServiceInstance(old, { directory: f.directory }));
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).instanceId, handle.endpoint.instanceId);
  } finally { await handle?.close(); f.cleanup(); }
});
function fixture() {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), "runtime-service-"));
  return { root, directory: path.join(root, "runtime"), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
function record(directory: string): any { return JSON.parse(readFileSync(path.join(directory, "OWNER.json"), "utf8")); }
function mutate(directory: string, change: (record: any) => void) {
  const value = record(directory); change(value);
  writeFileSync(path.join(directory, "OWNER.json"), JSON.stringify(value), { mode: 0o600 });
}
async function raw(endpoint: any, route: string, overrides: Record<string, string> = {}, method = "GET", body?: unknown) {
  const api = await load();
  return fetch(`${endpoint.url}${route}`, { method, headers: { ...api.runtimeServiceHeaders(endpoint), ...overrides }, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function until(condition: () => boolean | Promise<boolean>, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!await condition()) { assert.ok(Date.now() < end, "condition timed out"); await delay(20); }
}

test("service publishes private discovery, authenticates exact identity, and stops without exposing credentials", async () => {
  const api = await load(), f = fixture();
  let handle: any;
  try {
    handle = await api.runRuntimeService({ directory: f.directory });
    const status = await api.statusRuntimeService({ directory: f.directory });
    assert.equal(status.state, "running");
    assert.equal(status.instanceId, handle.endpoint.instanceId);
    assert.equal(lstatSync(f.directory).mode & 0o777, 0o700);
    assert.equal(lstatSync(path.join(f.directory, "OWNER.json")).mode & 0o777, 0o600);
    const persisted = record(f.directory);
    assert.ok(!JSON.stringify(status).includes(handle.endpoint.token));
    assert.ok(!JSON.stringify(status).includes(persisted.tokens.control));
    assert.equal((await fetch(`${handle.endpoint.url}/api/v1/service/status`)).status, 401);
    assert.equal((await raw(handle.endpoint, "/api/v1/service/status", { "x-agentmesh-instance-id": "wrong" })).status, 409);
    assert.equal((await raw(handle.endpoint, "/api/v1/service/status", { "x-agentmesh-epoch": "0" })).status, 409);
    assert.equal((await raw(handle.endpoint, "/api/v1/service/status", { "x-agentmesh-protocol-version": "2" })).status, 409);
    assert.equal((await raw(handle.endpoint, "/api/v1/service/status", { "x-agentmesh-data-version": String(handle.endpoint.dataVersion + 1) })).status, 409);
    assert.equal(await api.stopRuntimeService({ directory: f.directory }), true);
    await handle.closed;
    assert.equal(existsSync(path.join(f.directory, "OWNER.json")), false);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "absent");
    assert.equal(await api.stopRuntimeService({ directory: f.directory }), false);
  } finally { await handle?.close(); f.cleanup(); }
});

test("capability scope comes from bearer token and read clients cannot mutate or control", async () => {
  const api = await load(), f = fixture();
  let handle: any;
  const contexts: string[] = [];
  try {
    handle = await api.runRuntimeService({ directory: f.directory, handler: (request: any, response: any, context: any) => {
      contexts.push(context.scope); response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ scope: context.scope })); return true;
    } });
    const read = await api.ensureRuntimeService({ directory: f.directory, entrypoint: fixturePath, scope: "read" });
    assert.equal((await raw(read, "/api/v1/service/impact")).status, 403);
    assert.equal((await raw(read, "/business", { "x-agentmesh-scope": "service" }, "POST", { role: "user" })).status, 403);
    assert.equal((await raw(read, "/api/v1/service/stop", {}, "POST")).status, 403);
    const result = await raw(read, "/business");
    assert.equal(result.status, 200); assert.deepEqual(await result.json(), { scope: "read" });
    assert.equal((await raw(handle.endpoint, "/business", {}, "POST", { role: "control" })).status, 200);
    assert.deepEqual(contexts, ["read", "service"]);
    assert.equal((await raw(handle.endpoint, "/api/v1/service/stop", {}, "POST")).status, 403);
    assert.equal((await raw(read, "/business", {}, "OPTIONS")).status, 403);
    assert.equal((await raw(handle.endpoint, "/business", { origin: handle.endpoint.url }, "POST", {})).status, 403);
  } finally { await handle?.close(); f.cleanup(); }
});

test("ten genuine concurrent clients elect one detached runtime owner and preserve increasing epochs", async () => {
  const api = await load(), f = fixture();
  try {
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => execute(process.execPath, [fixturePath, "ensure", f.directory], { timeout: 20000 })));
    const results = outcomes.map(outcome => JSON.parse(outcome.stdout));
    assert.equal(new Set(results.map(value => value.instanceId)).size, 1);
    assert.equal(new Set(results.map(value => value.epoch)).size, 1);
    const owner = record(f.directory);
    assert.notEqual(owner.owner.pid, process.pid);
    assert.equal(owner.instanceId, results[0].instanceId);
    assert.equal(await api.stopRuntimeService({ directory: f.directory }), true);
    const second = await api.ensureRuntimeService({ directory: f.directory, entrypoint: fixturePath });
    assert.ok(second.epoch > owner.epoch);
    assert.notEqual(second.instanceId, owner.instanceId);
  } finally { await api.stopRuntimeService({ directory: f.directory }).catch(() => {}); f.cleanup(); }
});

test("live and unknown owner records block takeover, while a proven dead owner can be replaced", async () => {
  const api = await load(), f = fixture();
  let handle: any;
  try {
    handle = await api.runRuntimeService({ directory: f.directory });
    const original = readFileSync(path.join(f.directory, "OWNER.json"), "utf8");
    mutate(f.directory, value => { value.protocolVersion = 2; });
    await assert.rejects(api.ensureRuntimeService({ directory: f.directory, entrypoint: fixturePath }), /version/i);
    assert.equal(record(f.directory).instanceId, handle.endpoint.instanceId);
    writeFileSync(path.join(f.directory, "OWNER.json"), original);
    mutate(f.directory, value => { value.dataVersion = handle.endpoint.dataVersion - 1; });
    await assert.rejects(api.ensureRuntimeService({ directory: f.directory, entrypoint: fixturePath }), /version/i);
    assert.equal(record(f.directory).instanceId, handle.endpoint.instanceId);
    writeFileSync(path.join(f.directory, "OWNER.json"), original);
    mutate(f.directory, value => { value.owner.start = null; value.url = null; });
    await assert.rejects(api.ensureRuntimeService({ directory: f.directory, entrypoint: fixturePath, timeoutMs: 150 }), /owner|identity|unavailable/i);
    await assert.rejects(api.runRuntimeService({ directory: f.directory }), /owner|running/i);
    writeFileSync(path.join(f.directory, "OWNER.json"), original);
    await handle.close(); handle = null;
    const stale = JSON.parse(original); stale.owner.pid = 2147483647;
    writeFileSync(path.join(f.directory, "OWNER.json"), JSON.stringify(stale), { mode: 0o600 });
    handle = await api.runRuntimeService({ directory: f.directory });
    assert.ok(handle.endpoint.epoch > stale.epoch);
  } finally { await handle?.close(); f.cleanup(); }
});

test("port reuse and edited process identity cannot authenticate status or stop an unrelated server", async () => {
  const api = await load(), f = fixture();
  let handle: any, received = 0;
  const other = http.createServer((_request, response) => { received++; response.end(JSON.stringify({ state: "running", instanceId: "wrong", epoch: 1, protocolVersion: 1, dataVersion: 1 })); });
  await new Promise<void>(resolve => other.listen(0, "127.0.0.1", resolve));
  try {
    handle = await api.runRuntimeService({ directory: f.directory });
    const original = readFileSync(path.join(f.directory, "OWNER.json"), "utf8");
    mutate(f.directory, value => { value.url = `http://127.0.0.1:${(other.address() as any).port}`; });
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "unavailable");
    await assert.rejects(api.stopRuntimeService({ directory: f.directory }), /identity|handshake/i);
    assert.ok(received > 0);
    writeFileSync(path.join(f.directory, "OWNER.json"), original);
    mutate(f.directory, value => { value.owner.start = "different-process-start"; });
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "unavailable");
    await assert.rejects(api.stopRuntimeService({ directory: f.directory }), /identity|owner/i);
    writeFileSync(path.join(f.directory, "OWNER.json"), original);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "running");
  } finally { await handle?.close(); await new Promise<void>(resolve => other.close(() => resolve())); f.cleanup(); }
});

test("idle shutdown respects active leases, in-flight work and unknown execution checks; explicit stop drains", async () => {
  const api = await load(), f = fixture();
  let handle: any, idleSafe = false, drained = false;
  try {
    handle = await api.runRuntimeService({ directory: f.directory, idleTimeoutMs: 90, canIdle: () => idleSafe, onStop: async () => { await delay(30); drained = true; } });
    await delay(160);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "running");
    const registration = await api.requestRuntimeService(handle.endpoint, { path: "/api/v1/service/clients", method: "POST", body: { ttlMs: 1000 } });
    idleSafe = true;
    await delay(160);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "running");
    const read = await api.ensureRuntimeService({ directory: f.directory, entrypoint: fixturePath, scope: "read" });
    await assert.rejects(api.requestRuntimeService(read, { path: `/api/v1/service/clients/${registration.clientId}`, method: "DELETE", body: { leaseToken: registration.leaseToken } }), /403/);
    await api.requestRuntimeService(handle.endpoint, { path: `/api/v1/service/clients/${registration.clientId}`, method: "DELETE", body: { leaseToken: registration.leaseToken } });
    await handle.closed;
    assert.equal(drained, true);
    assert.equal(existsSync(path.join(f.directory, "OWNER.json")), false);
  } finally { await handle?.close(); f.cleanup(); }
});

test("desktop idle shutdown stops an idle runtime after grace and is cancelled by new clients", async () => {
  const api = await load(), f = fixture();
  let handle: any, idleSafe = false;
  try {
    handle = await api.runRuntimeService({ directory: f.directory, idleTimeoutMs: 60_000, idleShutdownGraceMs: 120, canIdle: () => idleSafe });
    const read = await api.ensureRuntimeService({ directory: f.directory, entrypoint: fixturePath, scope: "read" });
    assert.equal((await raw(read, "/api/v1/service/idle-shutdown", {}, "POST")).status, 403);
    const busyWork = await (await raw(handle.endpoint, "/api/v1/service/idle-shutdown", {}, "POST")).json();
    assert.equal(busyWork.armed, false); assert.equal(busyWork.reason, "busy");
    idleSafe = true;
    const lease = await api.requestRuntimeService(handle.endpoint, { path: "/api/v1/service/clients", method: "POST", body: { ttlMs: 1000 } });
    const busyClient = await (await raw(handle.endpoint, "/api/v1/service/idle-shutdown", {}, "POST")).json();
    assert.equal(busyClient.armed, false); assert.equal(busyClient.reason, "busy");
    await api.requestRuntimeService(handle.endpoint, { path: `/api/v1/service/clients/${lease.clientId}`, method: "DELETE", body: { leaseToken: lease.leaseToken } });
    const armed = await (await raw(handle.endpoint, "/api/v1/service/idle-shutdown", {}, "POST")).json();
    assert.equal(armed.armed, true); assert.equal(armed.graceMs, 120);
    await delay(50);
    const next = await api.requestRuntimeService(handle.endpoint, { path: "/api/v1/service/clients", method: "POST", body: { ttlMs: 1000 } });
    await delay(140);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "running");
    await api.requestRuntimeService(handle.endpoint, { path: `/api/v1/service/clients/${next.clientId}`, method: "DELETE", body: { leaseToken: next.leaseToken } });
    assert.equal((await (await raw(handle.endpoint, "/api/v1/service/idle-shutdown", {}, "POST")).json()).armed, true);
    await Promise.race([handle.closed, delay(2000).then(() => { throw new Error("desktop idle shutdown did not close the runtime"); })]);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "absent");
  } finally { await handle?.close().catch(() => {}); f.cleanup(); }
});

test("business activity during desktop idle grace cancels shutdown", async () => {
  const api = await load(), f = fixture();
  let handle: any;
  try {
    handle = await api.runRuntimeService({ directory: f.directory, idleTimeoutMs: 60_000, idleShutdownGraceMs: 120, handler: (_request: any, response: any) => {
      response.writeHead(200, { "content-type": "text/plain" }); response.end("ok"); return true;
    } });
    assert.equal((await (await raw(handle.endpoint, "/api/v1/service/idle-shutdown", {}, "POST")).json()).armed, true);
    const response = await raw(handle.endpoint, "/work");
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "ok");
    await delay(160);
    const status = await api.statusRuntimeService({ directory: f.directory });
    assert.equal(status.state, "running"); assert.equal(status.clients, 0);
    assert.equal((await (await raw(handle.endpoint, "/api/v1/service/idle-shutdown", {}, "POST")).json()).armed, true);
    await Promise.race([handle.closed, delay(2000).then(() => { throw new Error("desktop idle shutdown did not close the runtime"); })]);
  } finally { await handle?.close().catch(() => {}); f.cleanup(); }
});

test("discovery fails closed on symlinks, public permissions, oversized metadata and replacement ownership", async () => {
  const api = await load(), f = fixture();
  let handle: any;
  try {
    handle = await api.runRuntimeService({ directory: f.directory });
    const file = path.join(f.directory, "OWNER.json"), original = readFileSync(file, "utf8");
    chmodSync(file, 0o644);
    await assert.rejects(api.ensureRuntimeService({ directory: f.directory, entrypoint: fixturePath }), /private|permission/i);
    chmodSync(file, 0o600);
    writeFileSync(file, "x".repeat(65537));
    await assert.rejects(api.ensureRuntimeService({ directory: f.directory, entrypoint: fixturePath }), /limit|large|size/i);
    writeFileSync(file, original);
    mutate(f.directory, value => { value.instanceId = "12345678-1234-4234-8234-123456789012"; });
    await handle.close();
    assert.equal(existsSync(file), true);
    rmSync(file);
    symlinkSync(path.join(f.root, "target"), file);
    await assert.rejects(api.runRuntimeService({ directory: f.directory }), /regular|symlink/i);
  } finally { await handle?.close(); f.cleanup(); }
});

test("request client rejects URL escape before exposing a capability to another origin", async () => {
  const api = await load(), f = fixture();
  let handle: any, leaked = false;
  const other = http.createServer((_request, response) => { leaked = true; response.end("{}"); });
  await new Promise<void>(resolve => other.listen(0, "127.0.0.1", resolve));
  try {
    handle = await api.runRuntimeService({ directory: f.directory });
    const port = (other.address() as any).port;
    await assert.rejects(api.requestRuntimeService(handle.endpoint, { path: `/\\127.0.0.1:${port}/capture` }), /relative route/i);
    assert.equal(leaked, false);
  } finally { await handle?.close(); await new Promise<void>(resolve => other.close(() => resolve())); f.cleanup(); }
});

test("open business responses block idle exit and explicit drain can close them before owner release", async () => {
  const api = await load(), f = fixture();
  let handle: any, stream: http.ServerResponse | undefined, drained = false;
  try {
    handle = await api.runRuntimeService({ directory: f.directory, idleTimeoutMs: 60, handler: (_request: any, response: any) => {
      stream = response; response.writeHead(200); response.write("stream-open"); return true;
    }, onStop: () => { drained = true; stream?.end(); } });
    const response = await raw(handle.endpoint, "/events");
    await delay(150);
    assert.equal(drained, false);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "running");
    assert.equal(await api.stopRuntimeService({ directory: f.directory }), true);
    await response.text(); await handle.closed;
    assert.equal(drained, true);
  } finally { stream?.end(); await handle?.close(); f.cleanup(); }
});

test("lease authentication blocks forged revocation and heartbeats extend only the authenticated client", async () => {
  const api = await load(), f = fixture();
  let handle: any;
  try {
    handle = await api.runRuntimeService({ directory: f.directory });
    const first = await api.requestRuntimeService(handle.endpoint, { path: "/api/v1/service/clients", method: "POST", body: { ttlMs: 120 } });
    const second = await api.requestRuntimeService(handle.endpoint, { path: "/api/v1/service/clients", method: "POST", body: { ttlMs: 1000 } });
    await assert.rejects(api.requestRuntimeService(handle.endpoint, { path: `/api/v1/service/clients/${first.clientId}`, method: "DELETE", body: { leaseToken: second.leaseToken } }), /403/);
    await delay(60);
    await api.requestRuntimeService(handle.endpoint, { path: `/api/v1/service/clients/${first.clientId}/heartbeat`, method: "POST", body: { leaseToken: first.leaseToken } });
    await delay(70);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).clients, 2);
    await delay(100);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).clients, 1);
    await assert.rejects(api.requestRuntimeService(handle.endpoint, { path: `/api/v1/service/clients/${first.clientId}/heartbeat`, method: "POST", body: { leaseToken: first.leaseToken } }), /403/);
  } finally { await handle?.close(); f.cleanup(); }
});

test("deleting discovery cannot release a live service writer or elect a second owner", async () => {
  const api = await load(), f = fixture();
  let handle: any, contender: any;
  try {
    handle = await api.runRuntimeService({ directory: f.directory });
    rmSync(path.join(f.directory, "OWNER.json"));
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "unavailable");
    await assert.rejects(api.stopRuntimeService({ directory: f.directory }), /owner|unavailable/i);
    await assert.rejects(api.runRuntimeService({ directory: f.directory }).then((value: any) => { contender = value; return value; }), /owner|running/i);
    await assert.rejects(api.ensureRuntimeService({ directory: f.directory, entrypoint: fixturePath, timeoutMs: 150 }), /owner|unavailable/i);
    const response = await raw(handle.endpoint, "/api/v1/service/status");
    assert.equal(response.status, 200);
    assert.equal((await response.json()).instanceId, handle.endpoint.instanceId);
  } finally { await contender?.close(); await handle?.close(); f.cleanup(); }
});

test("a bounded shutdown failure retains the writer and never signals a PID from metadata", async () => {
  const api = await load(), f = fixture();
  const child = spawn(process.execPath, [fixturePath, "blocking-drain", f.directory], { stdio: "ignore" });
  try {
    await until(() => existsSync(path.join(f.directory, "OWNER.json")) && record(f.directory).url !== null);
    const original = record(f.directory);
    await assert.rejects(api.stopRuntimeService({ directory: f.directory, timeoutMs: 1000 }), /503/);
    assert.equal(record(f.directory).instanceId, original.instanceId);
    assert.equal(existsSync(path.join(f.directory, "WRITER.json")), true);
    await assert.rejects(api.runRuntimeService({ directory: f.directory }), /owner|running/i);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "running");
  } finally {
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
    child.kill("SIGTERM"); await exited;
    f.cleanup();
  }
});

test("draining owners remain inspectable and reject new ensure clients", async () => {
  const api = await load(), f = fixture();
  const child = spawn(process.execPath, [fixturePath, "blocking-drain", f.directory], { stdio: "ignore" });
  try {
    await until(() => existsSync(path.join(f.directory, "OWNER.json")) && record(f.directory).url !== null);
    await assert.rejects(api.stopRuntimeService({ directory: f.directory, timeoutMs: 1000 }), /503/);
    const status = await api.statusRuntimeService({ directory: f.directory });
    assert.equal(status.state, "running"); assert.equal(status.stopping, true);
    await assert.rejects(api.ensureRuntimeService({ directory: f.directory, entrypoint: fixturePath }), /drain/i);
  } finally {
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
    child.kill("SIGTERM"); await exited; f.cleanup();
  }
});

test("a timed-out drain can finish on explicit retry without running overlapping onStop operations", async () => {
  const api = await load(), f = fixture();
  let release!: () => void, calls = 0;
  const draining = new Promise<void>(resolve => { release = resolve; });
  const handle = await api.runRuntimeService({ directory: f.directory, drainTimeoutMs: 30, onStop: async () => { calls++; await draining; } });
  try {
    await assert.rejects(api.stopRuntimeService({ directory: f.directory, timeoutMs: 1000 }), /503/);
    await assert.rejects(api.stopRuntimeService({ directory: f.directory, timeoutMs: 1000 }), /503/);
    assert.equal(calls, 1); assert.equal(existsSync(path.join(f.directory, "WRITER.json")), true);
    release(); await delay(10);
    assert.equal(await api.stopRuntimeService({ directory: f.directory, timeoutMs: 1000 }), true);
    assert.equal(calls, 1); assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "absent");
  } finally { release(); await handle.close().catch(() => {}); f.cleanup(); }
});
