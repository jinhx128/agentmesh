import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { captureExecutionBoundary as capture } from "../packages/runtime/src/invocations/execution-boundary.js";
function fixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentmesh-boundary-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "target"), authority = path.join(root, ".agentmesh");
  fs.mkdirSync(target); fs.mkdirSync(authority);
  const config = path.join(root, "config.json"); fs.writeFileSync(config, "{}");
  return { root, target, authority, config, options: { target, authorityPaths: [authority, config] } };
}
const rejection = /execution boundary/i;

test("disjoint child target accepts sibling authority and freezes its descriptor", t => {
  const f = fixture(t), b = capture(f.options);
  assert.equal(b.target, fs.realpathSync(f.target));
  assert.deepEqual(b.authorityPaths, f.options.authorityPaths.map(p => fs.realpathSync(p)));
  assert.equal(Object.isFrozen(b), true); assert.equal(Object.isFrozen(b.authorityPaths), true);
  fs.writeFileSync(path.join(f.target, "new"), "allowed"); b.assertCurrent();
  fs.writeFileSync(path.join(f.target, "new"), "updated"); b.assertCurrent();
});

test("same path and target containing authority are rejected", t => {
  const f = fixture(t);
  assert.throws(() => capture({ target: f.authority, authorityPaths: [f.authority] }), rejection);
  assert.throws(() => capture({ target: f.root, authorityPaths: [f.authority] }), rejection);
  assert.throws(() => capture({ target: f.root, authorityPaths: [f.config] }), rejection);
});

test("target inside an authority directory is rejected", t => {
  const f = fixture(t);
  assert.throws(() => capture({ target: f.target, authorityPaths: [f.root] }), rejection);
});

test("case-insensitive authority ancestor aliases are rejected by identity", t => {
  const f = fixture(t), alias = path.join(f.root, ".AGENTMESH"), child = path.join(f.authority, "child");
  if (!fs.existsSync(alias)) { t.skip("filesystem is case-sensitive"); return; }
  fs.mkdirSync(child);
  assert.throws(() => capture({ target: child, authorityPaths: [alias] }), rejection);
});

test("path-prefix siblings do not overlap", t => {
  const f = fixture(t), sibling = `${f.target}-authority`; fs.mkdirSync(sibling);
  capture({ target: f.target, authorityPaths: [sibling] }).assertCurrent();
});

test("missing authority and non-directory target fail closed", t => {
  const f = fixture(t);
  assert.throws(() => capture({ target: f.target, authorityPaths: [path.join(f.root, "missing")] }), rejection);
  assert.throws(() => capture({ target: f.config, authorityPaths: [f.authority] }), rejection);
});

test("target symlink root is rejected even when its referent is safe", t => {
  const f = fixture(t), alias = path.join(f.root, "alias"); fs.symlinkSync(f.target, alias);
  assert.throws(() => capture({ target: alias, authorityPaths: [f.authority] }), rejection);
});

test("target parent alias retargeting invalidates the captured boundary", t => {
  const f = fixture(t), alias = path.join(f.root, "alias"), other = path.join(f.root, "other");
  fs.mkdirSync(path.join(f.target, "child")); fs.mkdirSync(other); fs.mkdirSync(path.join(other, "child"));
  fs.symlinkSync(f.target, alias);
  const b = capture({ target: path.join(alias, "child"), authorityPaths: [f.authority] });
  fs.unlinkSync(alias); fs.symlinkSync(other, alias);
  assert.throws(() => b.assertCurrent(), rejection);
});

test("target parent replacement fails even when the original target inode moves back", t => {
  const f = fixture(t), parent = path.join(f.target, "parent"), child = path.join(parent, "child"), moved = path.join(f.target, "old-parent");
  fs.mkdirSync(child, { recursive: true }); const b = capture({ target: child, authorityPaths: [f.authority] });
  fs.renameSync(parent, moved); fs.mkdirSync(parent); fs.renameSync(path.join(moved, "child"), child);
  assert.throws(() => b.assertCurrent(), rejection);
});

test("authority replacement or removal invalidates capture", t => {
  const f = fixture(t), b = capture(f.options);
  fs.renameSync(f.config, `${f.config}.old`); fs.writeFileSync(f.config, "{}");
  assert.throws(() => b.assertCurrent(), rejection);
  const c = capture(f.options); fs.rmSync(f.authority, { recursive: true });
  assert.throws(() => c.assertCurrent(), rejection);
});

test("target root replacement invalidates capture", t => {
  const f = fixture(t), b = capture(f.options);
  fs.renameSync(f.target, `${f.target}-old`); fs.mkdirSync(f.target);
  assert.throws(() => b.assertCurrent(), rejection);
});

test("in-place authority updates remain allowed while path identities stay fixed", t => {
  const f = fixture(t), b = capture(f.options);
  fs.writeFileSync(f.config, "{\"updated\":true}"); fs.writeFileSync(path.join(f.authority, "state"), "updated");
  b.assertCurrent();
});

test("caller mutation of the supplied authority array cannot change captured authorities", t => {
  const f = fixture(t), b = capture(f.options); f.options.authorityPaths.length = 0;
  fs.renameSync(f.config, `${f.config}.old`); fs.writeFileSync(f.config, "{}");
  assert.throws(() => b.assertCurrent(), rejection);
});

test("authority replacement during a target scan fails closed", t => {
  const f = fixture(t), original = fs.opendirSync;
  t.mock.method(fs, "opendirSync", (...args: Parameters<typeof fs.opendirSync>) => {
    const handle = Reflect.apply(original, fs, args);
    fs.renameSync(f.config, `${f.config}.old`); fs.writeFileSync(f.config, "{}");
    return handle;
  });
  syncBuiltinESMExports();
  try { assert.throws(() => capture(f.options), rejection); }
  finally { fs.opendirSync = original; syncBuiltinESMExports(); }
});

test("authority aliases are canonicalized and cannot point within target", t => {
  const f = fixture(t), alias = path.join(f.root, "authority-alias"); fs.symlinkSync(f.authority, alias);
  const b = capture({ target: f.target, authorityPaths: [alias] });
  assert.deepEqual(b.authorityPaths, [fs.realpathSync(f.authority)]);
  fs.unlinkSync(alias); fs.symlinkSync(f.target, alias);
  assert.throws(() => b.assertCurrent(), rejection);
  assert.throws(() => capture({ target: f.target, authorityPaths: [alias] }), rejection);
});

test("target file and directory symlinks fail at capture and subsequent assertions", t => {
  const f = fixture(t), b = capture(f.options), link = path.join(f.target, "link");
  fs.symlinkSync(f.config, link);
  assert.throws(() => b.assertCurrent(), rejection); assert.throws(() => capture(f.options), rejection);
  fs.unlinkSync(link); fs.symlinkSync(f.authority, link);
  assert.throws(() => capture(f.options), rejection);
});

test("hard links to authority files and unrelated files fail closed", t => {
  const f = fixture(t), b = capture(f.options), link = path.join(f.target, "link");
  fs.linkSync(f.config, link); assert.throws(() => b.assertCurrent(), rejection); assert.throws(() => capture(f.options), rejection);
  fs.unlinkSync(link); const unrelated = path.join(f.root, "unrelated"); fs.writeFileSync(unrelated, "x"); fs.linkSync(unrelated, link);
  assert.throws(() => capture(f.options), rejection);
});

test("target .agentmesh directories are scanned at capture and assertion", t => {
  const f = fixture(t), b = capture(f.options), local = path.join(f.target, ".agentmesh");
  fs.mkdirSync(local); fs.writeFileSync(path.join(local, "ordinary-data"), "allowed"); b.assertCurrent();
  fs.linkSync(f.config, path.join(local, "config-alias"));
  assert.throws(() => b.assertCurrent(), rejection); assert.throws(() => capture(f.options), rejection);
});

test("root and nested Git management markers fail closed", t => {
  const f = fixture(t), marker = path.join(f.target, ".git");
  fs.writeFileSync(marker, "gitdir: ../outside\n"); assert.throws(() => capture(f.options), rejection);
  fs.unlinkSync(marker); fs.mkdirSync(path.join(f.target, "nested", ".git"), { recursive: true });
  assert.throws(() => capture(f.options), rejection);
});

test("special files are rejected without opening them", { skip: process.platform === "win32" }, t => {
  const f = fixture(t); execFileSync("mkfifo", [path.join(f.target, "fifo")]);
  assert.throws(() => capture(f.options), rejection);
});

test("ambiguous replacement-character directory names fail closed", t => {
  const f = fixture(t); fs.writeFileSync(path.join(f.target, "\uFFFD"), "x");
  assert.throws(() => capture(f.options), rejection);
});

test("undecodable raw directory names fail closed", { skip: process.platform !== "linux" }, t => {
  const f = fixture(t); fs.writeFileSync(Buffer.concat([Buffer.from(`${f.target}/`), Buffer.from([0xff])]), "x");
  assert.throws(() => capture(f.options), rejection);
});

test("entry and depth bounds reject incomplete scans", t => {
  const f = fixture(t);
  for (let i = 0; i < 10001; i++) fs.writeFileSync(path.join(f.target, `f${i}`), "");
  assert.throws(() => capture(f.options), /execution boundary.*limit/i);
  const deep = path.join(f.root, "deep"); fs.mkdirSync(deep); let current = deep;
  for (let i = 0; i < 257; i++) { current = path.join(current, "d"); fs.mkdirSync(current); }
  assert.throws(() => capture({ target: deep, authorityPaths: [f.authority] }), /execution boundary.*limit/i);
});
