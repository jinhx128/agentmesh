import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const modulePath = "../packages/runtime/src/rooms/server-discovery.js";
interface Published { id: string; close(): void }
interface Options { workspace: string; directory?: string }
interface Discovery {
  publishRoomServer(options: Options & { url: string; token: string }): Published;
  discoverRoomServer(options: Options): { id: string; url: string; token: string };
}
const load = async (): Promise<Discovery> => import(modulePath);
function fixture() {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), "room-discovery-"));
  const workspace = path.join(root, "workspace"), other = path.join(root, "other");
  mkdirSync(workspace); mkdirSync(other);
  return { root, workspace, other, directory: path.join(root, "registry"), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
const options = (f: ReturnType<typeof fixture>) => ({ workspace: f.workspace, directory: f.directory });
const publishOptions = (f: ReturnType<typeof fixture>) => ({ ...options(f), url: "http://127.0.0.1:43127", token: "private-token-value" });
function record(f: ReturnType<typeof fixture>, id: string) { return path.join(f.directory, `${id}.json`); }
function mutate(f: ReturnType<typeof fixture>, id: string, update: (value: any) => void) {
  const file = record(f, id), value = JSON.parse(readFileSync(file, "utf8")); update(value);
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}

test("publishes private workspace-bound credentials and removes only its own record", async () => {
  const api = await load(), f = fixture();
  try {
    const server = api.publishRoomServer(publishOptions(f));
    assert.match(server.id, /^[0-9a-f-]{36}$/);
    assert.equal(lstatSync(f.directory).mode & 0o777, 0o700);
    assert.equal(lstatSync(record(f, server.id)).mode & 0o777, 0o600);
    assert.deepEqual(api.discoverRoomServer(options(f)), { id: server.id, url: "http://127.0.0.1:43127", token: "private-token-value" });
    assert.throws(() => api.discoverRoomServer({ ...options(f), workspace: f.other }), /no running.*room.*server/i);
    server.close(); server.close();
    assert.deepEqual(readdirSync(f.directory), []);
  } finally { f.cleanup(); }
});

test("canonicalizes workspace aliases and supports IPv6 loopback origins", async () => {
  const api = await load(), f = fixture();
  try {
    const alias = path.join(f.root, "alias"); symlinkSync(f.workspace, alias);
    const server = api.publishRoomServer({ ...publishOptions(f), workspace: alias, url: "http://[::1]:43127/" });
    assert.equal(api.discoverRoomServer(options(f)).url, "http://[::1]:43127"); server.close();
  } finally { f.cleanup(); }
});

test("nonexistent registry reports an actionable error without creating files", async () => {
  const api = await load(), f = fixture();
  try {
    assert.throws(() => api.discoverRoomServer(options(f)), /no running.*room.*server.*Studio/i);
    assert.throws(() => lstatSync(f.directory), { code: "ENOENT" });
  } finally { f.cleanup(); }
});

test("rejects nonliteral, nonlocal, credentialed and nonorigin URLs without leaking input", async () => {
  const api = await load(), f = fixture();
  try {
    for (const url of ["https://127.0.0.1:1234", "http://localhost:1234", "http://127.1:1234", "http://2130706433:1234", "http://127.0.0.2:1234", "http://user:private-token-value@127.0.0.1:1234", "http://127.0.0.1:1234/a", "http://127.0.0.1:1234/?secret", "http://127.0.0.1:1234/#secret", "http://127.0.0.1:99999"]) {
      assert.throws(() => api.publishRoomServer({ ...publishOptions(f), url }), (error: unknown) => error instanceof Error && /loopback.*origin/i.test(error.message) && !error.message.includes("private-token-value"));
    }
    for (const token of ["", "   ", "x".repeat(4097)]) assert.throws(() => api.publishRoomServer({ ...publishOptions(f), token }), /token/i);
  } finally { f.cleanup(); }
});

test("ignores stale PID and mismatched process identity without deleting their records", async () => {
  const api = await load(), f = fixture();
  try {
    const stale = api.publishRoomServer(publishOptions(f));
    mutate(f, stale.id, value => { value.owner.pid = 2147483647; });
    assert.throws(() => api.discoverRoomServer(options(f)), /no running/i);
    const reused = api.publishRoomServer(publishOptions(f));
    mutate(f, reused.id, value => { value.owner.start = "different-process-start"; });
    assert.throws(() => api.discoverRoomServer(options(f)), /no running/i);
    const unknown = api.publishRoomServer(publishOptions(f));
    mutate(f, unknown.id, value => { value.owner.start = null; });
    assert.throws(() => api.discoverRoomServer(options(f)), /no running/i);
    assert.equal(readdirSync(f.directory).length, 3);
  } finally { f.cleanup(); }
});

test("multiple live servers require explicit selection and never expose tokens", async () => {
  const api = await load(), f = fixture();
  try {
    const first = api.publishRoomServer(publishOptions(f));
    const second = api.publishRoomServer({ ...publishOptions(f), url: "http://127.0.0.1:43128" });
    assert.throws(() => api.discoverRoomServer(options(f)), (error: unknown) => error instanceof Error && /ambiguous.*explicit.*URL/i.test(error.message) && !error.message.includes("private-token-value"));
    second.close(); assert.equal(api.discoverRoomServer(options(f)).id, first.id); first.close();
  } finally { f.cleanup(); }
});

test("rejects registry symlinks including ancestor symlinks and loose directory permissions", async () => {
  const api = await load(), f = fixture();
  try {
    const actual = path.join(f.root, "actual"); mkdirSync(actual, { mode: 0o700 }); symlinkSync(actual, f.directory);
    assert.throws(() => api.publishRoomServer(publishOptions(f)), /symlink/i);
    assert.throws(() => api.discoverRoomServer(options(f)), /symlink/i);
    assert.throws(() => api.publishRoomServer({ ...publishOptions(f), directory: path.join(f.directory, "nested") }), /symlink/i);
    rmSync(f.directory); mkdirSync(f.directory, { mode: 0o755 });
    assert.throws(() => api.publishRoomServer(publishOptions(f)), /permission/i);
    assert.throws(() => api.discoverRoomServer(options(f)), /permission/i);
  } finally { f.cleanup(); }
});

test("rejects symlink records and insecure permissions before reading credentials", async () => {
  const api = await load(), f = fixture();
  try {
    const server = api.publishRoomServer(publishOptions(f)), file = record(f, server.id);
    chmodSync(file, 0o644); assert.throws(() => api.discoverRoomServer(options(f)), /permission/i);
    chmodSync(file, 0o600); renameSync(file, path.join(f.root, "secret.json")); symlinkSync(path.join(f.root, "secret.json"), file);
    assert.throws(() => api.discoverRoomServer(options(f)), /symlink|regular file/i);
    server.close(); assert.equal(lstatSync(file).isSymbolicLink(), true);
  } finally { f.cleanup(); }
});

test("malformed, oversized, and foreign-host records are ignored without cleanup", async () => {
  const api = await load(), f = fixture();
  try {
    const server = api.publishRoomServer(publishOptions(f)), file = record(f, server.id);
    writeFileSync(file, "{" ); assert.throws(() => api.discoverRoomServer(options(f)), /no running/i);
    writeFileSync(file, "x".repeat(65537)); assert.throws(() => api.discoverRoomServer(options(f)), /no running/i);
    const foreign = api.publishRoomServer(publishOptions(f));
    mutate(f, foreign.id, value => { value.owner.host = "another-host"; });
    assert.throws(() => api.discoverRoomServer(options(f)), /no running/i);
    assert.equal(readdirSync(f.directory).length, 2);
  } finally { f.cleanup(); }
});

test("close preserves replaced records, edited credentials and replacement directories", async () => {
  const api = await load(), f = fixture();
  try {
    const replaced = api.publishRoomServer(publishOptions(f)), file = record(f, replaced.id), original = readFileSync(file);
    renameSync(file, path.join(f.root, "previous")); writeFileSync(file, original, { mode: 0o600 });
    replaced.close(); assert.equal(readFileSync(file, "utf8"), original.toString());
    const edited = api.publishRoomServer(publishOptions(f)); mutate(f, edited.id, value => { value.token = "replacement"; });
    edited.close(); assert.equal(JSON.parse(readFileSync(record(f, edited.id), "utf8")).token, "replacement");
    const moved = api.publishRoomServer(publishOptions(f)), movedRecord = readFileSync(record(f, moved.id));
    renameSync(f.directory, path.join(f.root, "old-registry")); mkdirSync(f.directory, { mode: 0o700 }); writeFileSync(record(f, moved.id), movedRecord, { mode: 0o600 });
    moved.close(); assert.deepEqual(readFileSync(record(f, moved.id)), movedRecord);
  } finally { f.cleanup(); }
});

test("default registry stays outside workspace config and accepts user paths with spaces", async () => {
  const api = await load(), f = fixture(), previousHome = process.env.HOME;
  try {
    const home = path.join(f.root, "home with spaces"); mkdirSync(home);
    process.env.HOME = home;
    const server = api.publishRoomServer({ ...publishOptions(f), directory: undefined });
    const expected = path.join(home, ".local", "share", "agentmesh", "room-servers");
    assert.equal(lstatSync(expected).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(f.workspace), []);
    assert.equal(api.discoverRoomServer({ workspace: f.workspace, directory: undefined }).id, server.id);
    server.close(); assert.deepEqual(readdirSync(expected), []);
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    f.cleanup();
  }
});

test("discovery validates persisted URL, token, filename and version independently of publication", async () => {
  const api = await load(), f = fixture();
  try {
    for (const update of [
      (value: any) => { value.url = "http://attacker.example"; },
      (value: any) => { value.token = ""; },
      (value: any) => { value.id = "00000000-0000-4000-8000-000000000000"; },
      (value: any) => { value.version = 99; },
    ]) {
      const server = api.publishRoomServer(publishOptions(f)); mutate(f, server.id, update);
      assert.throws(() => api.discoverRoomServer(options(f)), /no running/i);
    }
    assert.equal(readdirSync(f.directory).length, 4);
  } finally { f.cleanup(); }
});
