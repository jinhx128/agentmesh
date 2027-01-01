import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

const runtimeModule = "../packages/runtime/src/service/index.js";
const hostModule = "../apps/studio-desktop/src/host.js";
const load = async (): Promise<any> => ({ ...await import(runtimeModule), ...await import(hostModule) });
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "desktop-runtime-")));
  const workspace = path.join(root, "workspace"), assetDir = path.join(root, "assets"), directory = path.join(root, "runtime");
  mkdirSync(workspace); mkdirSync(assetDir); mkdirSync(path.join(assetDir, "assets"));
  writeFileSync(path.join(assetDir, "index.html"), "<!doctype html><title>Runtime UI</title>");
  writeFileSync(path.join(assetDir, "assets", "app.js"), "console.log('ui');");
  return { root, workspace, assetDir, directory, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
function hostOptions(f: ReturnType<typeof fixture>, token = "desktop-test-token") {
  return { workspace: f.workspace, assetDir: f.assetDir, runtimeDirectory: f.directory, token, port: 0 };
}
function headers(host: any, write = false) {
  return { cookie: `agentmesh_studio_token=${host.token}`, ...(write ? { origin: host.serverUrl, "content-type": "application/json" } : {}) };
}
async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!await condition()) { assert.ok(Date.now() < deadline, "condition timed out"); await delay(20); }
}
function raw(url: string, header: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers: header }, response => { response.resume(); resolve(response.statusCode!); });
    req.on("error", reject); req.end();
  });
}

test("two Desktop proxies share runtime ownership; visibility and close detach only their own leases", async () => {
  const api = await load(), f = fixture(); let first: any, second: any;
  let workActive = true;
  const runtime = await api.runRuntimeService({ directory: f.directory, canIdle: () => !workActive });
  try {
    first = await api.startStudioDesktopHost(hostOptions(f));
    second = await api.startStudioDesktopHost(hostOptions(f, "second-token"));
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).clients, 2);
    assert.equal(first.runtimeInstanceId, runtime.endpoint.instanceId);
    assert.equal(second.runtimeInstanceId, runtime.endpoint.instanceId);
    assert.equal(existsSync(path.join(f.workspace, ".agentmesh")), false, "UI does not create old Room storage/supervisors");
    await first.setVisible(false);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).clients, 1);
    await first.setVisible(true);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).clients, 2);
    await first.stop();
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).clients, 1);
    await second.stop();
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).clients, 0);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "running");
    assert.equal(workActive, true, "closing UI cannot cancel runtime work");
  } finally { await first?.stop(); await second?.stop(); workActive = false; await runtime.close(); f.cleanup(); }
});

test("proxy authenticates its own UI and forwards application traffic without browser credentials or control access", async () => {
  const api = await load(), f = fixture(); let host: any;
  let observed: any;
  const runtime = await api.runRuntimeService({ directory: f.directory, handler: async (request: any, response: any, context: any) => {
    observed = { headers: request.headers, scope: context.scope, url: request.url };
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
    response.writeHead(200, { "content-type": "application/json", "content-disposition": "inline", "x-content-type-options": "nosniff", "set-cookie": "untrusted=value" });
    response.end(JSON.stringify({ ok: true, body: Buffer.concat(chunks).toString() })); return true;
  } });
  try {
    host = await api.startStudioDesktopHost(hostOptions(f));
    assert.equal((await fetch(`${host.serverUrl}/api/v1/conversations`)).status, 401);
    assert.equal(await raw(`${host.serverUrl}/api/health`, { ...headers(host), host: "attacker.invalid" }), 403);
    assert.equal((await fetch(`${host.serverUrl}/api/v1/conversations`, { method: "POST", headers: { ...headers(host), "content-type": "application/json" }, body: "{}" })).status, 403);
    assert.equal((await fetch(`${host.serverUrl}/api/v1/conversations`, { method: "POST", headers: { ...headers(host, true), origin: "http://127.0.0.1:1" }, body: "{}" })).status, 403);
    const response = await fetch(`${host.serverUrl}/api/v1/conversations`, { method: "POST", headers: headers(host, true), body: '{"message":"hello"}' });
    assert.equal(response.status, 200); assert.deepEqual(await response.json(), { ok: true, body: '{"message":"hello"}' });
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("content-disposition"), "inline");
    assert.equal(observed.headers.cookie, undefined); assert.equal(observed.headers.origin, undefined);
    assert.notEqual(observed.headers.authorization, `Bearer ${host.token}`);
    assert.equal(observed.scope, "service");
    for (const route of ["/api/v1/service/status", "/api/v1/service/cli/dispatch", "/api/v1/service/stop"]) {
      assert.equal((await fetch(`${host.serverUrl}${route}`, { headers: headers(host) })).status, 403);
    }
    assert.equal((await fetch(`${host.serverUrl}/api/v1/service/cli/dispatch`, { method: "POST", headers: headers(host, true), body: "{}" })).status, 403);
  } finally { await host?.stop(); await runtime.close(); f.cleanup(); }
});

test("built UI assets are bounded to the asset root, and absent runtime application routes fail usefully", async () => {
  const api = await load(), f = fixture(); let host: any;
  const runtime = await api.runRuntimeService({ directory: f.directory });
  try {
    writeFileSync(path.join(f.root, "secret.txt"), "secret");
    symlinkSync(path.join(f.root, "secret.txt"), path.join(f.assetDir, "assets", "escape.txt"));
    host = await api.startStudioDesktopHost(hostOptions(f));
    const page = await fetch(`${host.serverUrl}/?token=${host.token}`);
    assert.equal(page.status, 200); assert.match(page.headers.get("set-cookie")!, /HttpOnly.*SameSite=Strict/);
    assert.match(page.headers.get("content-security-policy")!, /script-src 'self'/);
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.match(await page.text(), /Runtime UI/);
    assert.equal((await fetch(`${host.serverUrl}/assets/app.js`, { headers: headers(host) })).status, 200);
    assert.equal((await fetch(`${host.serverUrl}/assets/escape.txt`, { headers: headers(host) })).status, 404);
    assert.equal((await fetch(`${host.serverUrl}/assets/%2e%2e%2fsecret.txt`, { headers: headers(host) })).status, 400);
    const missing = await fetch(`${host.serverUrl}/api/v1/conversations`, { headers: headers(host) });
    assert.equal(missing.status, 404); assert.match((await missing.json()).error, /route/i);
    for (const route of ["/api/runs", "/api/calls", "/api/runs/run-1", "/api/calls/call-1"]) {
      const legacy = await fetch(`${host.serverUrl}${route}`, { headers: headers(host) });
      assert.equal(legacy.status, 404, `${route} must not reach the runtime through Desktop`);
      assert.match((await legacy.json()).error, /Unknown Desktop application route/);
    }
    assert.equal(existsSync(path.join(f.workspace, ".agentmesh")), false);
  } finally { await host?.stop(); await runtime.close(); f.cleanup(); }
});

test("desktop proxy marks forwarded settings requests as desktop entrypoint", async () => {
  const api = await load(), f = fixture(); let host: any, observed: any;
  const runtime = await api.runRuntimeService({ directory: f.directory, handler: async (request: any, response: any) => {
    observed = request.headers["x-agentmesh-ui-entrypoint"];
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
    return true;
  } });
  try {
    host = await api.startStudioDesktopHost(hostOptions(f));
    const response = await fetch(`${host.serverUrl}/api/desktop/integrations?checkCli=false`, { headers: headers(host) });
    assert.equal(response.status, 200);
    assert.equal(observed, "desktop");
  } finally { await host?.stop(); await runtime.close(); f.cleanup(); }
});

test("CLI management is authenticated and stays with the desktop host when the runtime is older", async () => {
  const api = await load(), f = fixture(); let host: any, forwarded = false;
  const runtime = await api.runRuntimeService({ directory: f.directory, handler: async (_request: any, response: any) => {
    forwarded = true;
    response.writeHead(404); response.end(); return true;
  } });
  try {
    host = await api.startStudioDesktopHost(hostOptions(f));
    const url = host.serverUrl + "/api/desktop/integrations/command-line-tool?checkCli=false";
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { method: "POST", headers: headers(host), body: "{}" })).status, 403);
    const invalid = await fetch(url, { method: "POST", headers: headers(host, true), body: '{"action":"switch","path":"bad"}' });
    assert.equal(invalid.status, 400);
    const response = await fetch(url, { headers: headers(host) });
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.supported, true);
    assert.ok(Array.isArray(report.installations));
    assert.equal(forwarded, false);
  } finally { await host?.stop(); await runtime.close(); f.cleanup(); }
});

test("desktop integration requests report and repair skills as the desktop app", async () => {
  const api = await load(), f = fixture(); let host: any;
  const home = path.join(f.root, "home");
  mkdirSync(path.join(home, ".agents", "skills", "agentmesh"), { recursive: true });
  writeFileSync(path.join(home, ".agents", "skills", "agentmesh", "SKILL.md"), "stale skill\n");
  const previousHome = process.env.HOME, previousPath = process.env.PATH, previousShell = process.env.SHELL;
  process.env.HOME = home; process.env.PATH = ""; process.env.SHELL = path.join(f.root, "missing-shell");
  try {
    host = await api.startStudioDesktopHost(hostOptions(f));
    const reportResponse = await fetch(`${host.serverUrl}/api/desktop/integrations?checkCli=false`, { headers: headers(host) });
    assert.equal(reportResponse.status, 200);
    const report = await reportResponse.json() as any;
    assert.equal(report.entrypoint, "desktop");
    assert.equal(report.command_line_tool.supported, true);
    assert.equal(report.skills.targets.find((target: any) => target.target === "codex").status, "content_mismatch");
    const installResponse = await fetch(`${host.serverUrl}/api/desktop/integrations/skills`, {
      method: "POST", headers: headers(host, true), body: JSON.stringify({ targets: ["codex"], force: true }),
    });
    const installText = await installResponse.text();
    assert.equal(installResponse.status, 200, installText);
    const installed = JSON.parse(installText) as any;
    assert.equal(installed.installed_targets[0].target, "codex");
    assert.equal(installed.installed_targets[0].ok, true);
    assert.equal(installed.skills.targets.find((target: any) => target.target === "codex").status, "ok");
    assert.equal(existsSync(path.join(home, ".agents", "skills", "agentmesh", "SKILL.md")), true);
    const skill = readFileSync(path.join(home, ".agents", "skills", "agentmesh", "SKILL.md"), "utf-8");
    assert.match(skill, /# AgentMesh Skill/);
    assert.doesNotMatch(skill, /stale skill/);
  } finally {
    await host?.stop();
    await api.stopRuntimeService({ directory: f.directory }).catch(() => {});
    process.env.HOME = previousHome;
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousShell === undefined) delete process.env.SHELL; else process.env.SHELL = previousShell;
    f.cleanup();
  }
});

test("proxy streams SSE and disconnecting a window leaves the runtime alive", async () => {
  const api = await load(), f = fixture(); let host: any;
  const streams = new Set<any>();
  const runtime = await api.runRuntimeService({ directory: f.directory, handler: (request: any, response: any) => {
    if (request.url !== "/api/v1/conversations/example/events") return false;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("id: 1\ndata: ready\n\n"); streams.add(response); response.on("close", () => streams.delete(response)); return true;
  }, onStop: () => { for (const stream of streams) stream.end(); } });
  try {
    host = await api.startStudioDesktopHost(hostOptions(f));
    const response = await fetch(`${host.serverUrl}/api/v1/conversations/example/events`, { headers: headers(host) });
    assert.equal(response.status, 200); const reader = response.body!.getReader();
    assert.match(Buffer.from((await reader.read()).value!).toString(), /data: ready/);
    await host.setVisible(false); await reader.cancel();
    await until(() => streams.size === 0);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "running");
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).clients, 0);
  } finally { await host?.stop(); await runtime.close(); f.cleanup(); }
});

test("Desktop sidecar stdin visibility commands and EOF detach without stopping the runtime", async () => {
  const api = await load(), f = fixture(); let child: ReturnType<typeof spawn> | undefined;
  const runtime = await api.runRuntimeService({ directory: f.directory });
  try {
    const entrypoint = fileURLToPath(new URL("../apps/studio-desktop/src/main.js", import.meta.url));
    child = spawn(process.execPath, [entrypoint, "--launch-json", "--workspace", f.workspace, "--asset-dir", f.assetDir], {
      env: { ...process.env, AGENTMESH_RUNTIME_DIRECTORY: f.directory }, stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "", err = ""; child.stdout!.on("data", chunk => { out += String(chunk); }); child.stderr!.on("data", chunk => { err += String(chunk); });
    child.stdin!.write(`${JSON.stringify({ schema_version: 1, studio_token: "sidecar-token" })}\n${JSON.stringify({ schema_version: 1, type: "visibility", visible: false })}\n`);
    await until(() => out.includes("agentmesh_studio_ready"));
    await until(async () => (await api.statusRuntimeService({ directory: f.directory })).clients === 0);
    child.stdin!.write(`${JSON.stringify({ schema_version: 1, type: "visibility", visible: true })}\n`);
    await until(async () => (await api.statusRuntimeService({ directory: f.directory })).clients === 1);
    const exit = new Promise<number | null>(resolve => child!.once("exit", resolve));
    child.stdin!.end(); assert.equal(await exit, 0, err);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).clients, 0);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "running");
  } finally { child?.kill("SIGTERM"); await runtime.close(); f.cleanup(); }
});

test("Desktop quit lets an idle runtime stop after the idle grace", async () => {
  const api = await load(), f = fixture(); let child: ReturnType<typeof spawn> | undefined;
  const runtime = await api.runRuntimeService({ directory: f.directory, idleShutdownGraceMs: 120 });
  try {
    const entrypoint = fileURLToPath(new URL("../apps/studio-desktop/src/main.js", import.meta.url));
    child = spawn(process.execPath, [entrypoint, "--launch-json", "--workspace", f.workspace, "--asset-dir", f.assetDir], {
      env: { ...process.env, AGENTMESH_RUNTIME_DIRECTORY: f.directory }, stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "", err = ""; child.stdout!.on("data", chunk => { out += String(chunk); }); child.stderr!.on("data", chunk => { err += String(chunk); });
    child.stdin!.write(`${JSON.stringify({ schema_version: 1, studio_token: "sidecar-token" })}\n`);
    await until(() => out.includes("agentmesh_studio_ready"));
    await until(async () => (await api.statusRuntimeService({ directory: f.directory })).clients === 1);
    const exit = new Promise<number | null>(resolve => child!.once("exit", resolve));
    child.stdin!.end(); assert.equal(await exit, 0, err);
    await until(async () => (await api.statusRuntimeService({ directory: f.directory })).state === "absent");
    assert.equal(existsSync(path.join(f.directory, "OWNER.json")), false);
  } finally { child?.kill("SIGTERM"); await runtime.close().catch(() => {}); f.cleanup(); }
});

test("Desktop stop requires its inspected runtime instance and never targets a replacement owner", async () => {
  const api = await load(), f = fixture(); let host: any;
  const runtime = await api.runRuntimeService({ directory: f.directory, inspectImpact: () => ({ activeCalls: 0, unknownCalls: 0, workspaces: [] }) });
  try {
    host = await api.startStudioDesktopHost(hostOptions(f));
    const impact = await host.inspectImpact();
    assert.equal(impact.instanceId, runtime.endpoint.instanceId);
    await assert.rejects(host.stopRuntime({ instanceId: impact.instanceId, epoch: impact.epoch + 1 }), /identity|instance|stale|inspect/i);
    const bad = await fetch(`${host.serverUrl}/api/desktop/runtime/stop`, { method: "POST", headers: headers(host, true), body: JSON.stringify({ instanceId: "wrong", epoch: impact.epoch }) });
    assert.equal(bad.status, 409);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "running");
    const result = await host.stopRuntime({ instanceId: impact.instanceId, epoch: impact.epoch });
    assert.equal(result.stopped, true);
    await runtime.closed;
    await delay(50);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "absent");
  } finally { await host?.stop(); await runtime.close(); f.cleanup(); }
});

test("a stop approved for an exited owner does not launch or stop any replacement runtime", async () => {
  const api = await load(), f = fixture(); let host: any;
  const runtime = await api.runRuntimeService({ directory: f.directory });
  try {
    host = await api.startStudioDesktopHost(hostOptions(f));
    const impact = await host.inspectImpact();
    await runtime.close();
    await assert.rejects(host.stopRuntime({ instanceId: impact.instanceId, epoch: impact.epoch }), /instance|identity|inspect/i);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "absent");
  } finally {
    await host?.stop(); await runtime.close();
    await api.stopRuntimeService({ directory: f.directory }).catch(() => {});
    f.cleanup();
  }
});

test("a failed stop keeps the visible client's heartbeat available for normal reconnection", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const api = await load(), f = fixture(); let host: any, replacement: any;
  const runtime = await api.runRuntimeService({ directory: f.directory });
  try {
    host = await api.startStudioDesktopHost(hostOptions(f));
    const impact = await host.inspectImpact();
    await runtime.close();
    await assert.rejects(host.stopRuntime(impact), /instance|identity|inspect/i);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "absent");
    replacement = await api.runRuntimeService({ directory: f.directory });
    t.mock.timers.tick(20_000);
    await until(async () => (await api.statusRuntimeService({ directory: f.directory })).clients === 1, 5000);
    assert.equal(host.runtimeInstanceId, replacement.endpoint.instanceId);
  } finally { t.mock.timers.reset(); await host?.stop(); await runtime.close(); await replacement?.close(); f.cleanup(); }
});

test("successful Desktop stop is terminal for that attachment and cannot start a heartbeat-less owner", async () => {
  const api = await load(), f = fixture(); let host: any;
  const runtime = await api.runRuntimeService({ directory: f.directory });
  try {
    host = await api.startStudioDesktopHost(hostOptions(f));
    const impact = await host.inspectImpact(); await host.stopRuntime(impact);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "absent");
    await host.setVisible(true);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "absent");
  } finally { await host?.stop(); await runtime.close().catch(() => {}); await api.stopRuntimeService({ directory: f.directory }).catch(() => {}); f.cleanup(); }
});

test("Desktop can refresh draining impact and explicitly retry after the original cleanup completes", async () => {
  const api = await load(), f = fixture(); let host: any, release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const runtime = await api.runRuntimeService({ directory: f.directory, drainTimeoutMs: 30, onStop: () => pending });
  try {
    host = await api.startStudioDesktopHost(hostOptions(f)); const impact = await host.inspectImpact();
    await assert.rejects(host.stopRuntime(impact), /503/);
    assert.equal((await host.inspectImpact()).stopping, true);
    release(); await delay(10);
    assert.equal((await host.stopRuntime(impact)).stopped, true);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "absent");
  } finally { release(); await host?.stop(); await runtime.close().catch(() => {}); f.cleanup(); }
});

test("visible Desktop reconnects to a restarted service without replaying application writes", async () => {
  const api = await load(), f = fixture(); let host: any;
  let writes = 0;
  const runtime = await api.runRuntimeService({ directory: f.directory, handler: (request: any, response: any) => {
    writes++; response.writeHead(200, { "content-type": "application/json" }); response.end('{"accepted":true}'); return true;
  } });
  try {
    host = await api.startStudioDesktopHost(hostOptions(f));
    const response = await fetch(`${host.serverUrl}/api/v1/conversations`, { method: "POST", headers: headers(host, true), body: "{}" });
    assert.equal(response.status, 200);
    await host.setVisible(false); await runtime.close();
    await host.setVisible(true);
    const status = await api.statusRuntimeService({ directory: f.directory });
    assert.equal(status.state, "running"); assert.notEqual(status.instanceId, runtime.endpoint.instanceId);
    assert.equal(status.clients, 1); assert.equal(host.runtimeInstanceId, status.instanceId);
    assert.equal(writes, 1);
  } finally { await host?.stop(); await runtime.close(); await api.stopRuntimeService({ directory: f.directory }).catch(() => {}); f.cleanup(); }
});

test("application reads immediately reconnect to a replacement runtime before the heartbeat", async () => {
  const api = await load(), f = fixture(); let host: any, replacement: any;
  const runtime = await api.runRuntimeService({ directory: f.directory });
  try {
    host = await api.startStudioDesktopHost(hostOptions(f));
    await runtime.close();
    replacement = await api.runRuntimeService({ directory: f.directory, handler: (_request: any, response: any) => {
      response.writeHead(200, { "content-type": "application/json" }); response.end('{"reconnected":true}'); return true;
    } });
    const response = await fetch(`${host.serverUrl}/api/v1/conversations`, { headers: headers(host) });
    assert.equal(response.status, 200, "selection reads should repair the attachment immediately");
    assert.equal((await response.json()).reconnected, true);
    assert.equal(host.runtimeInstanceId, replacement.endpoint.instanceId);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).clients, 1);
  } finally { await host?.stop(); await runtime.close(); await replacement?.close(); f.cleanup(); }
});

test("ambiguous proxy write failures reconnect without replaying the write and return a Chinese status", async () => {
  const api = await load(), f = fixture(); let host: any, writes = 0;
  const runtime = await api.runRuntimeService({ directory: f.directory, handler: (request: any, response: any) => {
    if (request.method === "POST") { writes++; request.socket.destroy(); return true; }
    response.writeHead(200, { "content-type": "application/json" }); response.end('{"ok":true}'); return true;
  } });
  try {
    host = await api.startStudioDesktopHost(hostOptions(f));
    const response = await fetch(`${host.serverUrl}/api/v1/conversations/c/commands`, { method: "POST", headers: headers(host, true), body: '{"requestId":"only-once"}' });
    assert.equal(response.status, 503);
    const failure = await response.json();
    assert.equal(failure.code, "RUNTIME_CONNECTION_UNAVAILABLE");
    assert.match(failure.error, /重新连接/);
    assert.equal((await fetch(`${host.serverUrl}/api/v1/conversations`, { headers: headers(host) })).status, 200);
    assert.equal(writes, 1, "a response lost after acceptance must never duplicate the command");
  } finally { await host?.stop(); await runtime.close(); f.cleanup(); }
});

test("a failed explicit drain leaves its exact runtime owner visible and inspectable", async () => {
  const api = await load(), f = fixture(); let host: any, other: any;
  const serviceModule = new URL("../packages/runtime/src/service/index.js", import.meta.url).href;
  const source = `const {runRuntimeService}=await import(${JSON.stringify(serviceModule)});const handle=await runRuntimeService({directory:process.env.AGENTMESH_RUNTIME_DIRECTORY,inspectImpact:()=>({activeCalls:0,unknownCalls:1,workspaces:[]}),onStop:()=>{throw new Error('unconfirmed provider');}});await handle.closed;`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], { env: { ...process.env, AGENTMESH_RUNTIME_DIRECTORY: f.directory }, stdio: "ignore" });
  try {
    await until(async () => (await api.statusRuntimeService({ directory: f.directory })).state === "running");
    host = await api.startStudioDesktopHost(hostOptions(f));
    other = await api.startStudioDesktopHost(hostOptions(f, "other-window"));
    const impact = await host.inspectImpact(); assert.equal(impact.unknownCalls, 1);
    const stopped = await fetch(`${host.serverUrl}/api/desktop/runtime/stop`, { method: "POST", headers: headers(host, true), body: JSON.stringify({ instanceId: impact.instanceId, epoch: impact.epoch }) });
    assert.equal(stopped.status, 503); assert.match((await stopped.json()).error, /unconfirmed|retained/);
    const status = await api.statusRuntimeService({ directory: f.directory });
    assert.equal(status.state, "running"); assert.equal(status.instanceId, impact.instanceId);
    assert.equal(status.stopping, true); assert.equal(existsSync(path.join(f.directory, "WRITER.json")), true);
    const again = await host.inspectImpact(); assert.equal(again.instanceId, impact.instanceId);
    const retry = await fetch(`${host.serverUrl}/api/desktop/runtime/stop`, { method: "POST", headers: headers(host, true), body: JSON.stringify({ instanceId: again.instanceId, epoch: again.epoch }) });
    assert.equal(retry.status, 503); assert.match((await retry.json()).error, /drain|retained|unconfirmed/);
    const firstInspection = await other.inspectImpact();
    const otherStop = await fetch(`${other.serverUrl}/api/desktop/runtime/stop`, { method: "POST", headers: headers(other, true), body: JSON.stringify({ instanceId: firstInspection.instanceId, epoch: firstInspection.epoch }) });
    assert.equal(otherStop.status, 503); assert.match((await otherStop.json()).error, /drain|retained|unconfirmed/);
  } finally {
    await host?.stop(); await other?.stop();
    const exit = new Promise<void>(resolve => child.once("exit", () => resolve())); child.kill("SIGTERM"); await exit;
    f.cleanup();
  }
});

test("Desktop quit detaches its window while an in-flight CLI worker keeps running and completes", async () => {
  const api = await load(), f = fixture(); let child: ReturnType<typeof spawn> | undefined;
  const workerEntrypoint = fileURLToPath(new URL("./fixtures/runtime-cli-worker-child.js", import.meta.url));
  const worker = api.createRuntimeCliWorkerHandler({ entrypoint: workerEntrypoint, assertNoLegacyWriters: async () => {}, canReleaseWorkspace: async () => true, killGraceMs: 50 });
  const runtime = await api.runRuntimeService({ directory: f.directory, handler: worker.handle, onStop: worker.stop, canIdle: () => worker.activeCount() === 0 });
  let settled = false;
  const releaseFile = path.join(f.workspace, ".release-worker");
  const result = api.dispatchRuntimeCliCommand(runtime.endpoint, "run.create", ["--wait-for", releaseFile], f.workspace);
  void result.then(() => { settled = true; }, () => { settled = true; });
  let completed: Awaited<typeof result> | undefined;
  try {
    await until(() => worker.activeCount() === 1);
    const entrypoint = fileURLToPath(new URL("../apps/studio-desktop/src/main.js", import.meta.url));
    child = spawn(process.execPath, [entrypoint, "--launch-json", "--workspace", f.workspace, "--asset-dir", f.assetDir], {
      env: { ...process.env, AGENTMESH_RUNTIME_DIRECTORY: f.directory }, stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "", err = ""; child.stdout!.on("data", chunk => { out += String(chunk); }); child.stderr!.on("data", chunk => { err += String(chunk); });
    child.stdin!.write(`${JSON.stringify({ schema_version: 1, studio_token: "sidecar-token" })}\n`);
    await until(() => out.includes("agentmesh_studio_ready"));
    await until(async () => (await api.statusRuntimeService({ directory: f.directory })).clients === 1);
    const exit = new Promise<number | null>(resolve => child!.once("exit", resolve));
    child.stdin!.end(); assert.equal(await exit, 0, err);
    const status = await api.statusRuntimeService({ directory: f.directory });
    assert.equal(status.state, "running");
    assert.equal(status.clients, 0);
    assert.equal(worker.activeCount(), 1, "the CLI worker must survive the Desktop window detaching");
    assert.equal(settled, false, "the CLI caller must not receive SERVICE_STOPPED from a Desktop quit");
    writeFileSync(releaseFile, "");
    completed = await result;
    assert.equal(completed.exitCode, 0, completed.stderr);
    assert.match(completed.stdout, /--wait-for/, "the caller receives the worker's own result");
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "running");
  } finally {
    child?.kill("SIGTERM");
    await runtime.close();
    if (!completed) await result.catch(() => undefined);
    f.cleanup();
  }
});
