import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { detectAgentMeshCli, manageAgentMeshCli } from "../packages/runtime/src/cli-management.js";
import { appLauncher, launcherTarget } from "../packages/runtime/src/cli-launcher.js";
import { installStudioCommandLineTool } from "../packages/app-server/src/integrations.js";

function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "cli owner's home-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, ".local/bin");
  mkdirSync(bin, { recursive: true });
  const launcher = path.join(bin, "agentmesh");
  const cliEntrypoint = path.join(home, "bundled.cjs");
  writeFileSync(cliEntrypoint, 'console.log("agentmesh 2.1.0")');
  const prefix = path.join(home, "global");
  const npmBin = path.join(prefix, "bin");
  const root = path.join(prefix, "lib/node_modules/@jinhx128/agentmesh");
  const shellEnv = { PATH: [bin, npmBin, "/usr/bin", "/bin"].join(":") };
  const options = {
    workspace: home,
    discovery: { homeDir: home, wellKnownPaths: [] as string[], shellEnv },
    bundle: { cliEntrypoint, nodePath: process.execPath },
    registryFetch: async () => new Response(JSON.stringify({ version: "2.1.1" })),
  };
  function npm(version: string, actual = version) {
    mkdirSync(npmBin, { recursive: true });
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@jinhx128/agentmesh", version, bin: { agentmesh: "cli" } }));
    const target = path.join(root, "cli");
    writeFileSync(target, "#!/bin/sh\necho agentmesh " + actual + "\n", { mode: 0o755 });
    symlinkSync(target, path.join(npmBin, "agentmesh"));
  }
  const install = () => manageAgentMeshCli({ action: "install" }, options);
  return { options, launcher, npm, npmBin, prefix, home, root, shellEnv, install };
}

test("CLI inventory keeps equal versions distinct and switches both ways without changing npm", async t => {
  const f = fixture(t);
  f.npm("2.1.0");
  f.shellEnv.PATH += ":" + f.npmBin;
  const first = await f.install();
  const [app, npm] = first.report.installations;
  assert.equal(first.report.installations.length, 2);
  assert.equal(app.active, true);
  assert.notEqual(app.id, npm.id);
  const next = await manageAgentMeshCli({ action: "switch", id: npm.id }, f.options);
  assert.equal(next.report.app_managed, false);
  assert.equal(next.report.installations.find(row => row.active)?.id, npm.id);
  assert.equal(launcherTarget(readFileSync(f.launcher, "utf8"))?.npm, npm.path);
  await assert.rejects(manageAgentMeshCli({ action: "uninstall", id: npm.id }, f.options), /先将另一份/);
  const restored = await manageAgentMeshCli({ action: "switch", id: app.id }, f.options);
  assert.equal(restored.report.app_managed, true);
  assert.equal(readFileSync(f.launcher, "utf8"), appLauncher(f.options.bundle));
  assert.equal(restored.report.installations[1].id, npm.id);
});

test("CLI inventory checks the registry only for npm and scopes update status to its row", async t => {
  const f = fixture(t);
  let checks = 0;
  f.options.registryFetch = async () => { checks++; return new Response('{"version":"2.1.1"}'); };
  await f.install();
  assert.equal((await detectAgentMeshCli(f.options)).status, "current");
  assert.equal(checks, 0);
  f.npm("1.0.13");
  const report = await detectAgentMeshCli(f.options);
  assert.equal(checks, 1);
  assert.equal(report.status, "current");
  assert.equal(report.latest_version, "unknown");
  assert.equal(report.installations[0].latest_version, undefined);
  assert.equal(report.installations[1].update_available, true);
});

test("CLI launcher rolls back a package whose command reports the wrong version", async t => {
  const f = fixture(t);
  f.npm("1.0.13", "2.1.0");
  const { report } = await f.install();
  const original = readFileSync(f.launcher);
  await assert.rejects(manageAgentMeshCli({ action: "switch", id: report.installations[1].id }, f.options), /已恢复/);
  assert.deepEqual(readFileSync(f.launcher), original);
});

test("CLI launcher refuses a false switch when a different PATH entry wins", async t => {
  const f = fixture(t);
  f.npm("1.0.13");
  f.shellEnv.PATH = f.npmBin + ":" + f.shellEnv.PATH;
  const { report } = await f.install();
  assert.equal(report.path_shadowed, true);
  assert.equal(report.installations.find(row => row.active)?.kind, "npm");
  await assert.rejects(manageAgentMeshCli({ action: "switch", id: report.installations[0].id }, f.options), /PATH.*已恢复/);
  assert.equal(readFileSync(f.launcher, "utf8"), appLauncher(f.options.bundle));
});

test("CLI launcher protects modified scripts, symlinks and untrusted requests", async t => {
  const f = fixture(t);
  const text = appLauncher(f.options.bundle) + "# customized\n";
  writeFileSync(f.launcher, text, { mode: 0o755 });
  const record = await detectAgentMeshCli(f.options);
  assert.equal(record.launcher_blocked, true);
  assert.equal(record.installations[0].kind, "unknown");
  await assert.rejects(f.install(), /其他命令/);
  await assert.rejects(manageAgentMeshCli({ action: "uninstall", id: record.installations[0].id }, f.options), /来源未知/);
  assert.equal(readFileSync(f.launcher, "utf8"), text);
  rmSync(f.launcher);
  symlinkSync(path.join(f.home, "missing"), f.launcher);
  await assert.rejects(f.install(), /其他命令/);
  for (const request of [null, [], { action: "install", path: "x" }, { action: "uninstall" }, { action: "switch", id: "../../bad" }]) {
    await assert.rejects(installStudioCommandLineTool(request, { cwd: f.home, entrypoint: "desktop", integrations: f.options }), /无效/);
  }
});

test("CLI management pins the selected global prefix, rejects stale IDs and uninstalls only npm", async t => {
  const f = fixture(t);
  f.npm("1.0.13");
  const { report } = await f.install();
  const [, npm] = report.installations;
  const shim = readFileSync(f.launcher);
  const log = path.join(f.home, "arguments");
  writeFileSync(path.join(f.npmBin, "npm"), [
    "#!/usr/bin/env bash", "set -Eeuo pipefail",
    'printf "%s\\n" "$@" > arguments',
    'root="$4/lib/node_modules/@jinhx128/agentmesh"',
    'if [[ $1 == install ]]; then',
    '  sed "s/1.0.13/2.1.1/g" "$root/package.json" > tmp && mv tmp "$root/package.json"',
    '  sed "s/1.0.13/2.1.1/g" "$root/cli" > tmp && mv tmp "$root/cli" && chmod +x "$root/cli"',
    'else', '  rm "$4/bin/agentmesh"', 'fi', "",
  ].join("\n"), { mode: 0o755 });
  await assert.rejects(manageAgentMeshCli({ action: "update", id: npm.id, version: "2.1.0" }, f.options), /最新版本已变化/);
  assert.equal(existsSync(log), false);
  const next = await manageAgentMeshCli({ action: "update", id: npm.id, version: "2.1.1" }, f.options);
  assert.deepEqual(readFileSync(log, "utf8").split("\n").slice(0, 5),
    ["install", "--global", "--prefix", f.prefix, "@jinhx128/agentmesh@2.1.1"]);
  assert.equal(next.report.installations[1].version, "2.1.1");
  await assert.rejects(manageAgentMeshCli({ action: "uninstall", id: npm.id }, f.options), /记录已变化/);
  const removed = await manageAgentMeshCli({ action: "uninstall", id: next.report.installations[1].id }, f.options);
  assert.equal(removed.report.installations.length, 1);
  assert.equal(removed.report.app_managed, true);
  assert.deepEqual(readFileSync(f.launcher), shim);
  assert.equal(existsSync(npm.path), false);
});

test("App built-in CLI stays managed by the App and cannot be uninstalled from settings", async t => {
  const f = fixture(t);
  const { report } = await f.install();
  const app = report.installations.find(row => row.kind === "app")!;
  const appLauncherText = readFileSync(f.launcher);
  await assert.rejects(manageAgentMeshCli({ action: "uninstall", id: app.id }, f.options), /不支持卸载/);
  assert.deepEqual(readFileSync(f.launcher), appLauncherText);
  f.npm("1.0.13");
  const both = await detectAgentMeshCli({ ...f.options, checkRegistry: false });
  const npm = both.installations.find(row => row.kind === "npm")!;
  await manageAgentMeshCli({ action: "switch", id: npm.id }, f.options);
  const switched = readFileSync(f.launcher);
  await assert.rejects(manageAgentMeshCli({ action: "uninstall", id: app.id }, f.options), /不支持卸载/);
  assert.deepEqual(readFileSync(f.launcher), switched);
  assert.ok(existsSync(npm.path));
});
