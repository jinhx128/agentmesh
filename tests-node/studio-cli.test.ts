import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverService } from "../packages/sdk/src/discovery.js";

const entry = path.resolve("dist-node/packages/cli/src/cli.js");
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentmesh-studio-cli-")));
  const workspace = path.join(root, "workspace"), assets = path.join(root, "assets"), home = path.join(root, "home"), directory = path.join(root, "runtime");
  for (const dir of [workspace, assets, home]) mkdirSync(dir);
  writeFileSync(path.join(assets, "index.html"), '<!doctype html><title>AgentMesh</title><div id="root"></div>');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, AGENTMESH_RUNTIME_DIRECTORY: directory, AGENTMESH_STUDIO_ASSET_DIR: assets };
  delete env.AGENTMESH_CONFIG;
  const run = (args: string[], overrides = {}) => spawnSync(process.execPath, [entry, ...args], { cwd: workspace, env: { ...env, ...overrides }, encoding: "utf8", timeout: 15000 });
  return { root, workspace, directory, env, run, cleanup() { run(["service", "stop", "--json"]); rmSync(root, { recursive: true, force: true }); } };
}
async function launch(f: ReturnType<typeof fixture>, args: string[], overrides = {}) {
  const child = spawn(process.execPath, [entry, ...args], { cwd: f.workspace, env: { ...f.env, ...overrides }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error(`Studio start timed out: ${stderr}`)); }, 15000);
    child.stdout.on("data", chunk => { stdout += String(chunk); const match = stdout.match(/AgentMesh: (http:\/\/\S+)/); if (match && stdout.includes("Press Ctrl+C")) { clearTimeout(timer); resolve(match[1]); } });
    child.stderr.on("data", chunk => stderr += String(chunk));
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", () => { clearTimeout(timer); reject(new Error(`Studio exited: ${stderr}`)); });
  });
  return { url: new URL(url), stdout: () => stdout, stderr: () => stderr, async stop() { if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill(); await exited; } } };
}

test("studio is an authenticated UI proxy sharing the CLI owner; closing it detaches only the view", async () => {
  const f = fixture(); let host: Awaited<ReturnType<typeof launch>> | undefined;
  try {
    host = await launch(f, ["studio", "--host", "127.0.0.1", "--port", "0", "--no-open"]);
    assert.match(host.stdout(), /Browser open disabled/);
    const page = await fetch(host.url); assert.equal(page.status, 200); assert.match(await page.text(), /AgentMesh/);
    const headers = { authorization: `Bearer ${host.url.searchParams.get("token")}` };
    assert.equal((await fetch(`${host.url.origin}/api/v1/conversations`)).status, 401);
    const bootstrap = await (await fetch(`${host.url.origin}/api/bootstrap`, { headers })).json();
    assert.equal(bootstrap.authenticated, true); assert.equal(bootstrap.workspace, f.workspace);
    const before = await (await discoverService({ directory: f.directory })).serviceStatus();
    const conversations = await fetch(`${host.url.origin}/api/v1/conversations`, { headers });
    assert.equal(conversations.status, 200); assert.deepEqual(await conversations.json(), { conversations: [] });
    assert.equal(existsSync(path.join(f.workspace, ".agentmesh", "rooms")), false);
    await host.stop();
    const after = await (await discoverService({ directory: f.directory })).serviceStatus();
    assert.equal(after.instanceId, before.instanceId);
  } finally { await host?.stop(); f.cleanup(); }
});

test("studio uses the explicitly selected workspace without reading old packet records", async () => {
  const f = fixture(); let host: Awaited<ReturnType<typeof launch>> | undefined;
  const selected = path.join(f.root, "selected"); mkdirSync(selected);
  try {
    host = await launch(f, ["studio", "--workspace", selected, "--port", "0", "--no-open"]);
    const response = await fetch(`${host.url.origin}/api/bootstrap`, { headers: { authorization: `Bearer ${host.url.searchParams.get("token")}` } });
    assert.equal((await response.json()).workspace, selected);
  } finally { await host?.stop(); f.cleanup(); }
});

test("studio refuses unused config overlays and invalid ports before starting service", () => {
  const f = fixture();
  try {
    const overlay = f.run(["--config", "custom.toml", "studio", "--no-open"]);
    assert.equal(overlay.status, 2); assert.match(overlay.stderr, /shared runtime settings/);
    const port = f.run(["studio", "--port", "abc", "--no-open"]);
    assert.equal(port.status, 1); assert.match(port.stderr, /invalid --port/);
    assert.equal(existsSync(f.directory), false);
  } finally { f.cleanup(); }
});

test("studio reports missing React assets with a build hint", () => {
  const f = fixture();
  try {
    const result = f.run(["studio", "--port", "0", "--no-open"], { AGENTMESH_STUDIO_ASSET_DIR: path.join(f.root, "missing") });
    assert.equal(result.status, 1); assert.match(result.stderr, /npm run build:studio-frontend/);
  } finally { f.cleanup(); }
});

test("studio prints a copyable authenticated URL when opening the browser fails", async () => {
  const f = fixture(); let host: Awaited<ReturnType<typeof launch>> | undefined;
  try {
    host = await launch(f, ["studio", "--port", "0"], { AGENTMESH_STUDIO_OPEN_COMMAND: "agentmesh-no-such-browser" });
    assert.ok(host.url.searchParams.get("token")); assert.equal((await fetch(host.url)).status, 200);
  } finally { await host?.stop(); f.cleanup(); }
});
