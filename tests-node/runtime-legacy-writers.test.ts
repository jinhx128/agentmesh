import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { processOwner } from "../packages/runtime/src/fs/transactions.js";
const modulePath = "../packages/runtime/src/invocations/legacy-writers.js";
async function fixture(t: any) {
  const api = await import(modulePath);
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runtime-legacy-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace"); mkdirSync(workspace, { mode: 0o700 });
  const options = { workspace, permitDirectory: path.join(root, "permits"), roomServerDirectory: path.join(root, "servers") };
  return { api, root, options };
}
function put(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}
function claim(workspace: string, phase = "starting") {
  const st = statSync(workspace);
  return { schemaVersion: 1, id: randomUUID(), owner: { ...processOwner(), pid: 2147483647 },
    resources: [{ path: workspace, dev: st.dev, ino: st.ino }], phase, process: null, createdAt: new Date().toISOString() };
}
test("legacy discovery never creates missing registries or reads business history", async t => {
  const { api, options } = await fixture(t);
  const result = await api.inspectLegacyWriters(options);
  assert.deepEqual(result.blockers, []); assert.equal(existsSync(options.permitDirectory), false);
  assert.equal(existsSync(path.join(options.workspace, ".agentmesh")), false);
});
test("unknown starting permit blocks overlapping workspace without changing evidence", async t => {
  const { api, options } = await fixture(t), value = claim(options.workspace);
  const file = path.join(options.permitDirectory, "claims", `${value.id}.json`); put(file, value);
  const before = readFileSync(file);
  const result = await api.inspectLegacyWriters(options);
  assert.equal(result.blockers[0].state, "unknown");
  await assert.rejects(api.assertNoLegacyWriters(options), /legacy|旧|reconcile/i);
  assert.deepEqual(readFileSync(file), before);
});
test("an active read-only claim still blocks legacy preflight because flags are not a sandbox", async t => {
  const { api, options } = await fixture(t);
  const value = { ...claim(options.workspace, "reserved"), mode: "read", owner: { ...processOwner(), pid: process.pid } };
  put(path.join(options.permitDirectory, "claims", `${value.id}.json`), value);
  const result = await api.inspectLegacyWriters(options);
  assert.equal(result.blockers.length, 1);
  assert.equal(result.blockers[0].source, "permit");
  assert.equal(result.blockers[0].state, "active");
  assert.match(result.blockers[0].reason, /只读/);
});
test("verified nonoverlapping permit does not prevent independent workspace use", async t => {
  const { api, root, options } = await fixture(t), other = path.join(root, "other"); mkdirSync(other);
  const value = claim(other); put(path.join(options.permitDirectory, "claims", `${value.id}.json`), value);
  assert.deepEqual((await api.inspectLegacyWriters(options)).blockers, []);
});
test("a permit whose resources are gone and owner is dead does not freeze unrelated workspaces", async t => {
  const { api, root, options } = await fixture(t), value = claim(options.workspace);
  value.resources = [{ path: path.join(root, "gone-scratch"), dev: 1, ino: 1 }];
  put(path.join(options.permitDirectory, "claims", `${value.id}.json`), value);
  assert.deepEqual((await api.inspectLegacyWriters(options)).blockers, []);
});
test("a live old Room service blocks its workspace while credential stays private", async t => {
  const { api, options } = await fixture(t), id = randomUUID(), token = "DO_NOT_RETURN_PROVIDER_OR_DISCOVERY_SECRET";
  const file = path.join(options.roomServerDirectory, `${id}.json`);
  put(file, { version: 1, id, workspace: options.workspace, owner: processOwner(), url: "http://127.0.0.1:4999", token });
  const result = await api.inspectLegacyWriters(options);
  assert.equal(result.blockers[0].state, "active"); assert.equal(JSON.stringify(result).includes(token), false);
  assert.equal(readFileSync(file, "utf8").includes(token), true);
});
test("invalid or symlinked old metadata fails closed without consuming outside bytes", async t => {
  const { api, root, options } = await fixture(t), file = path.join(options.permitDirectory, "claims", `${randomUUID()}.json`);
  put(file, { schemaVersion: 999 });
  assert.equal((await api.inspectLegacyWriters(options)).blockers[0].state, "unknown");
  rmSync(file); const outside = path.join(root, "outside"); writeFileSync(outside, "PRIVATE_TEXT"); symlinkSync(outside, file);
  const result = await api.inspectLegacyWriters(options);
  assert.equal(result.blockers[0].state, "unknown"); assert.equal(JSON.stringify(result).includes("PRIVATE_TEXT"), false);
});
test("supervisor discovery inspects only OWNER metadata and never reads room messages", async t => {
  const { api, options } = await fixture(t), room = path.join(options.workspace, ".agentmesh", "rooms", "old-room");
  put(path.join(room, "supervisor", "OWNER.json"), { ...processOwner(), token: randomUUID() });
  put(path.join(room, "state.json"), { messages: ["BUSINESS_PRIVATE_TEXT"] });
  const result = await api.inspectLegacyWriters(options);
  assert.equal(result.blockers.some((b: any) => b.source === "supervisor" && b.state === "active"), true);
  assert.equal(JSON.stringify(result).includes("BUSINESS_PRIVATE_TEXT"), false);
});
