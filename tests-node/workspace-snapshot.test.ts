import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Variable import keeps the red phase compilable before the collector exists.
const modulePath = "../packages/runtime/src/invocations/workspace-snapshot.js";
const { captureWorkspaceSnapshot: capture, WorkspaceSnapshotSchema } = await import(modulePath) as typeof import("../packages/runtime/src/invocations/workspace-snapshot.js");
function fixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentmesh-snapshot-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function git(root: string, ...args: string[]) { return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } }).trim(); }
function init(root: string) { git(root, "init", "--quiet"); git(root, "config", "user.email", "snapshot@example.invalid"); git(root, "config", "user.name", "Snapshot Test"); }
function seed(root: string) { fs.writeFileSync(path.join(root, "tracked"), "first"); git(root, "add", "."); git(root, "commit", "--quiet", "-m", "initial"); }

test("snapshot includes hidden, ignored and empty directories and excludes only root metadata", t => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, "empty"));
  fs.mkdirSync(path.join(root, "nested"));
  fs.mkdirSync(path.join(root, "nested", ".agentmesh"));
  fs.mkdirSync(path.join(root, ".agentmesh"));
  fs.writeFileSync(path.join(root, ".agentmesh", "run"), "runtime");
  fs.writeFileSync(path.join(root, ".hidden"), "hidden");
  fs.writeFileSync(path.join(root, ".gitignore"), "ignored\n");
  fs.writeFileSync(path.join(root, "ignored"), "included");
  const a = capture(root);
  assert.equal(WorkspaceSnapshotSchema.safeParse(a).success, true);
  assert.equal(a.git, null);
  assert.deepEqual(a.scope.excludes, [".agentmesh", ".git"]);
  assert.deepEqual(a.entries.map(e => e.path), [".gitignore", ".hidden", "empty", "ignored", "nested", "nested/.agentmesh"]);
  assert.equal(a.entries.find(e => e.path === "empty")?.kind, "directory");
  assert.equal(a.root.path, fs.realpathSync(root));
  assert.deepEqual(capture(root), a);
  fs.writeFileSync(path.join(root, ".agentmesh", "run"), "changed runtime");
  assert.equal(capture(root).fingerprint, a.fingerprint);
});

test("content, deletion, creation and permissions change the fingerprint", t => {
  const root = fixture(t); const file = path.join(root, "file");
  fs.writeFileSync(file, "one"); let previous = capture(root).fingerprint;
  for (const mutate of [() => fs.writeFileSync(file, "two"), () => fs.chmodSync(file, 0o600), () => fs.unlinkSync(file), () => fs.writeFileSync(path.join(root, "new"), "new")]) {
    mutate(); const next = capture(root).fingerprint; assert.notEqual(next, previous); previous = next;
  }
});

test("Git captures HEAD, index-only, untracked and ignored changes", t => {
  const root = fixture(t); init(root); seed(root);
  const first = capture(root); assert.ok(first.git?.head);
  fs.writeFileSync(path.join(root, "tracked"), "second"); git(root, "add", "tracked"); fs.writeFileSync(path.join(root, "tracked"), "first");
  const index = capture(root); assert.notEqual(index.fingerprint, first.fingerprint); assert.notEqual(index.git?.stagedDiffHash, first.git?.stagedDiffHash);
  git(root, "reset", "--hard", "HEAD"); git(root, "commit", "--allow-empty", "--quiet", "-m", "head only");
  const head = capture(root); assert.notEqual(head.git?.head, first.git?.head); assert.notEqual(head.fingerprint, first.fingerprint);
  fs.writeFileSync(path.join(root, "untracked"), "u"); const untracked = capture(root); assert.notEqual(untracked.fingerprint, head.fingerprint);
  fs.writeFileSync(path.join(root, ".gitignore"), "ignored\n"); fs.writeFileSync(path.join(root, "ignored"), "i"); const ignored = capture(root);
  fs.writeFileSync(path.join(root, "ignored"), "j"); assert.notEqual(capture(root).fingerprint, ignored.fingerprint);
});

test("Git supports unborn repositories and rejects a subtree of an outer repository", t => {
  const root = fixture(t); init(root); fs.writeFileSync(path.join(root, "untracked"), "u");
  assert.equal(capture(root).git?.head, null);
  fs.mkdirSync(path.join(root, "child")); assert.throws(() => capture(path.join(root, "child")), /snapshot.*(scope|root|repository)/i);
});

test("symlinks, nested Git management directories and FIFOs fail explicitly", t => {
  const root = fixture(t); fs.writeFileSync(path.join(root, "target"), "x");
  fs.symlinkSync("target", path.join(root, "link")); assert.throws(() => capture(root), /snapshot.*(symbolic|symlink|incomplete)/i); fs.unlinkSync(path.join(root, "link"));
  fs.mkdirSync(path.join(root, "child")); fs.mkdirSync(path.join(root, "child", ".git")); assert.throws(() => capture(root), /snapshot.*(nested|incomplete)/i); fs.rmSync(path.join(root, "child"), { recursive: true });
  if (process.platform !== "win32") { execFileSync("mkfifo", [path.join(root, "fifo")]); assert.throws(() => capture(root), /snapshot.*(special|incomplete)/i); }
});

test("file count, byte and invalid option limits fail without partial snapshots", t => {
  const root = fixture(t); fs.writeFileSync(path.join(root, "a"), "1234"); fs.writeFileSync(path.join(root, "b"), "5");
  assert.throws(() => capture(root, { maxFiles: 1 }), /snapshot.*limit/i);
  assert.throws(() => capture(root, { maxBytes: 4 }), /snapshot.*limit/i);
  assert.throws(() => capture(root, { maxFiles: -1 }), /snapshot.*(option|limit)/i);
});

test("read errors are explicit failures", t => {
  const root = fixture(t); fs.writeFileSync(path.join(root, "file"), "content");
  const original = fs.readSync;
  t.mock.method(fs, "readSync", () => { throw new Error("injected EIO"); }); syncBuiltinESMExports();
  try { assert.throws(() => capture(root), /snapshot.*(EIO|read|incomplete)/i); }
  finally { fs.readSync = original; syncBuiltinESMExports(); }
});

test("mutation during a file read fails even if the file length is unchanged", t => {
  const root = fixture(t); const file = path.join(root, "file"); fs.writeFileSync(file, "before"); const original = fs.readSync; let changed = false;
  t.mock.method(fs, "readSync", (...args: Parameters<typeof fs.readSync>) => {
    const result = Reflect.apply(original, fs, args) as number;
    if (!changed) { changed = true; fs.writeFileSync(file, "after!"); }
    return result;
  }); syncBuiltinESMExports();
  try { assert.throws(() => capture(root), /snapshot.*(changed|unstable|incomplete)/i); }
  finally { fs.readSync = original; syncBuiltinESMExports(); }
});

test("directory replacement during collection fails", t => {
  const root = fixture(t); const child = path.join(root, "child"); fs.mkdirSync(child); fs.writeFileSync(path.join(child, "file"), "content");
  const original = fs.readSync; let changed = false;
  t.mock.method(fs, "readSync", (...args: Parameters<typeof fs.readSync>) => {
    const result = Reflect.apply(original, fs, args) as number;
    if (!changed) { changed = true; fs.renameSync(child, path.join(root, "moved")); fs.mkdirSync(child); fs.writeFileSync(path.join(child, "file"), "content"); }
    return result;
  }); syncBuiltinESMExports();
  try { assert.throws(() => capture(root), /snapshot.*(changed|unstable|incomplete)/i); }
  finally { fs.readSync = original; syncBuiltinESMExports(); }
});

test("snapshot never runs repository clean filters while reading Git evidence", t => {
  const root = fixture(t); init(root); seed(root);
  const marker = path.join(fixture(t), "filter-ran");
  fs.writeFileSync(path.join(root, ".gitattributes"), "tracked filter=unsafe\n");
  git(root, "config", "filter.unsafe.clean", `touch '${marker}'; cat`);
  fs.writeFileSync(path.join(root, "tracked"), "new filtered content");
  assert.throws(() => capture(root), /filter.*unsupported|unsupported.*filter/i);
  assert.equal(fs.existsSync(marker), false);
});

test("linked Git worktrees bind their own root and HEAD", t => {
  const root = fixture(t); init(root); seed(root);
  const linked = path.join(fixture(t), "linked"); git(root, "worktree", "add", "--detach", linked, "HEAD");
  const snapshot = capture(linked);
  assert.equal(snapshot.root.path, fs.realpathSync(linked));
  assert.equal(snapshot.git?.head, git(linked, "rev-parse", "HEAD"));
});

test("hardlinked files cannot be certified under independent directory permits", t => {
  const root = fixture(t), sibling = fixture(t);
  fs.writeFileSync(path.join(root, "shared"), "content");
  fs.linkSync(path.join(root, "shared"), path.join(sibling, "alias"));
  assert.throws(() => capture(root), /hard.?link|multiple.*link/i);
});

test("ambiguous replacement-character names cannot hide undecodable directory entries", t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, "\uFFFD"), "visible");
  assert.throws(() => capture(root), /name|UTF|encoding/i);
});
