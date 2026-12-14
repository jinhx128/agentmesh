import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { bundleStudioDesktopSidecar } from "../apps/studio-desktop/src/sidecar-bundle.js";
import { validateStudioDesktopDistribution } from "../apps/studio-desktop/src/distribution-smoke.js";

function fixture(t: TestContext): string {
  const cwd = mkdtempSync(path.join(tmpdir(), "agentmesh-pty-bundle-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const file of ["dist-node/apps/studio-desktop/src/main.js", "dist-node/apps/studio-web/frontend/index.html", "fake-node"]) {
    put(cwd, file, "fixture");
  }
  put(cwd, "package-lock.json", JSON.stringify({ packages: { "node_modules/node-pty": {}, "node_modules/zod": {} } }));
  put(cwd, "node_modules/node-pty/package.json", JSON.stringify({ name: "node-pty" }));
  put(cwd, "node_modules/zod/package.json", JSON.stringify({ name: "zod" }));
  return cwd;
}

function put(cwd: string, relative: string, content: string | Buffer): string {
  const target = path.join(cwd, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, { mode: 0o644 });
  return target;
}

function nativePair(cwd: string, directory: string, arch: "arm64" | "x64" = "arm64"): void {
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(arch === "arm64" ? 0x0100000c : 0x01000007, 4);
  for (const name of ["pty.node", "spawn-helper"]) {
    put(cwd, `node_modules/node-pty/${directory}/${name}`, header);
  }
}

function bundle(cwd: string, targetTriple = "aarch64-apple-darwin") {
  return bundleStudioDesktopSidecar({ cwd, targetTriple, nodePath: path.join(cwd, "fake-node") });
}

test("sidecar keeps only target PTY native assets and fixes helper permissions in the copy", (t) => {
  const cwd = fixture(t);
  nativePair(cwd, "prebuilds/darwin-arm64");
  nativePair(cwd, "prebuilds/darwin-x64", "x64");
  put(cwd, "node_modules/node-pty/prebuilds/win32-x64/pty.node", "windows");
  put(cwd, "node_modules/node-pty/third_party/conpty/win10-x64/conpty.dll", "windows");
  const summary = bundle(cwd);
  const packagePath = path.join(summary.nodeModulesPath, "node-pty");
  assert.deepEqual(readdirSync(path.join(packagePath, "prebuilds")), ["darwin-arm64"]);
  assert.equal(existsSync(path.join(packagePath, "third_party")), false);
  const helper = path.join(packagePath, "prebuilds/darwin-arm64/spawn-helper");
  assert.equal(statSync(helper).mode & 0o777, 0o755);
  assert.equal(statSync(path.join(cwd, "node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper")).mode & 0o777, 0o644);
  assert.deepEqual(summary.bundledPtyNativeFiles, [path.join(packagePath, "prebuilds/darwin-arm64/pty.node"), helper]);
});

for (const directory of ["build/Release", "build/Debug"]) {
  test(`sidecar supports node-pty native assets in ${directory}`, (t) => {
    const cwd = fixture(t);
    nativePair(cwd, directory);
    const summary = bundle(cwd);
    assert.equal(statSync(path.join(summary.nodeModulesPath, "node-pty", directory, "spawn-helper")).mode & 0o111, 0o111);
    assert.equal(summary.bundledPtyNativeFiles.length, 2);
  });
}

test("sidecar removes an incompatible build that would shadow the target prebuild", (t) => {
  const cwd = fixture(t);
  nativePair(cwd, "build/Release", "x64");
  nativePair(cwd, "prebuilds/darwin-arm64");
  const summary = bundle(cwd);
  assert.equal(existsSync(path.join(summary.nodeModulesPath, "node-pty/build")), false);
  assert.equal(summary.bundledPtyNativeFiles[0], path.join(summary.nodeModulesPath, "node-pty/prebuilds/darwin-arm64/pty.node"));
});

test("sidecar inventories every remaining native build artifact", (t) => {
  const cwd = fixture(t);
  nativePair(cwd, "build/Release");
  put(cwd, "node_modules/node-pty/build/Release/obsolete.node", "stale binary");
  put(cwd, "node_modules/node-pty/build/Release/obj.target/pty.node", "intermediate binary");
  const summary = bundle(cwd);
  assert.deepEqual(readdirSync(path.join(summary.nodeModulesPath, "node-pty/build/Release")).sort(), ["pty.node", "spawn-helper"]);
});

test("sidecar selects the explicitly requested macOS architecture", (t) => {
  const cwd = fixture(t);
  nativePair(cwd, "prebuilds/darwin-arm64");
  nativePair(cwd, "prebuilds/darwin-x64", "x64");
  const summary = bundle(cwd, "x86_64-apple-darwin");
  assert.deepEqual(readdirSync(path.join(summary.nodeModulesPath, "node-pty/prebuilds")), ["darwin-x64"]);
});

for (const missing of ["pty.node", "spawn-helper"]) {
  test(`sidecar rejects a missing node-pty ${missing}`, (t) => {
    const cwd = fixture(t);
    nativePair(cwd, "prebuilds/darwin-arm64");
    rmSync(path.join(cwd, "node_modules/node-pty/prebuilds/darwin-arm64", missing));
    assert.throws(() => bundle(cwd), /node-pty.*native.*darwin-arm64/);
  });
}

test("sidecar rejects native assets with the wrong architecture", (t) => {
  const cwd = fixture(t);
  nativePair(cwd, "prebuilds/darwin-arm64", "x64");
  assert.throws(() => bundle(cwd), /node-pty.*native.*darwin-arm64/);
});

test("sidecar rejects a missing production node-pty dependency", (t) => {
  const cwd = fixture(t);
  rmSync(path.join(cwd, "node_modules/node-pty"), { recursive: true });
  assert.throws(() => bundle(cwd), /missing package node-pty/);
});

test("installed node-pty assets survive bundling byte-for-byte", { skip: process.platform !== "darwin" }, (t) => {
  const cwd = fixture(t);
  rmSync(path.join(cwd, "node_modules/node-pty"), { recursive: true, force: true });
  cpSync(path.join(process.cwd(), "node_modules/node-pty"), path.join(cwd, "node_modules/node-pty"), { recursive: true, dereference: true });
  const summary = bundle(cwd);
  for (const file of summary.bundledPtyNativeFiles) {
    const relative = path.relative(summary.nodeModulesPath, file);
    assert.deepEqual(readFileSync(file), readFileSync(path.join(cwd, "node_modules", relative)));
  }
});

test("sidecar dereferences pnpm links so the bundle survives a moved source tree", (t) => {
  const cwd = fixture(t);
  nativePair(cwd, "prebuilds/darwin-arm64");
  const store = path.join(cwd, "node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty");
  mkdirSync(path.dirname(store), { recursive: true });
  cpSync(path.join(cwd, "node_modules/node-pty"), store, { recursive: true });
  rmSync(path.join(cwd, "node_modules/node-pty"), { recursive: true, force: true });
  symlinkSync(store, path.join(cwd, "node_modules/node-pty"));
  const summary = bundle(cwd);
  rmSync(path.join(cwd, "node_modules/.pnpm"), { recursive: true, force: true });
  assert.equal(lstatSync(path.join(summary.nodeModulesPath, "node-pty")).isSymbolicLink(), false);
  assert.match(readFileSync(path.join(summary.nodeModulesPath, "node-pty/package.json"), "utf8"), /node-pty/);
});

test("signed distribution reports native signature failures even when secrets are present", (t) => {
  const cwd = fixture(t);
  nativePair(cwd, "prebuilds/darwin-arm64");
  bundle(cwd);
  const env = { APPLE_TEAM_ID: "ABCDEFGHIJ", APPLE_SIGNING_IDENTITY: "Developer ID Application: fixture", APPLE_ID: "fixture", APPLE_PASSWORD: "fixture", TAURI_SIGNING_PRIVATE_KEY: "fixture", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "fixture" };
  const summary = validateStudioDesktopDistribution({ cwd, mode: "signed", env });
  assert.equal(summary.ok, false);
  assert.match(summary.issues.join("\n"), /native code signature.*pty\.node/);
  assert.match(summary.issues.join("\n"), /native code signature.*spawn-helper/);
  assert.doesNotMatch(summary.issues.join("\n"), /invalid requirement specification/);
  const dryRun = validateStudioDesktopDistribution({ cwd, mode: "signed", env, dryRun: true });
  assert.match(dryRun.warnings.join("\n"), /native code signature/);
});

test("bundled native PTY can spawn an actual terminal with the bundled Node", { skip: process.platform !== "darwin" }, (t) => {
  const cwd = fixture(t);
  rmSync(path.join(cwd, "node_modules/node-pty"), { recursive: true, force: true });
  cpSync(path.join(process.cwd(), "node_modules/node-pty"), path.join(cwd, "node_modules/node-pty"), { recursive: true, dereference: true });
  const summary = bundleStudioDesktopSidecar({ cwd });
  const script = `const pty = require(${JSON.stringify(path.join(summary.nodeModulesPath, "node-pty"))});
    const child = pty.spawn('/bin/sh', ['-c', 'test -t 0 && test -t 1 && printf bundled-pty-ok'], { cols: 80, rows: 24, env: process.env });
    child.onData(data => process.stdout.write(data));
    child.onExit(({ exitCode }) => process.exit(exitCode));`;
  const result = spawnSync(summary.nodePath, ["-e", script], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, `${result.error ?? ""}${result.stderr}`);
  assert.match(result.stdout, /bundled-pty-ok/);
});
