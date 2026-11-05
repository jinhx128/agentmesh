import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { InvocationResourcePermits } from "../packages/runtime/src/invocations/resource-permits.js";
import { WorkspaceCheckpointService } from "../packages/runtime/src/invocations/workspace-checkpoint.js";

async function fixture(t: any, script = "console.log('private-output-token')") {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "workspace-check-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "authority"), target = path.join(root, "target"), registry = path.join(root, "registry");
  for (const directory of [workspace, target, registry]) mkdirSync(directory);
  writeFileSync(path.join(target, "input.txt"), "original");
  const scriptFile = path.join(target, "check.cjs"); writeFileSync(scriptFile, script);
  const permits = new InvocationResourcePermits({ directory: registry });
  const service = new WorkspaceCheckpointService(target, { permits, storageWorkspace: workspace });
  const checkpoint = await service.capture();
  const modulePath = "../packages/runtime/src/invocations/workspace-check.js";
  const { runWorkspaceCheck, WorkspaceCheckResultSchema } = await import(modulePath);
  const registration = { id: "test-suite", command: process.execPath, args: [scriptFile], timeoutMs: 3000 };
  const options = { workspace, target, checkpointId: checkpoint.id, registration, permits, authorize: async () => {} };
  return { root, workspace, target, registry, permits, service, checkpoint, registration, options, runWorkspaceCheck, WorkspaceCheckResultSchema };
}

test("registered check passes with immutable checkpoint-bound metadata and only hashes output", async t => {
  const f = await fixture(t), result = await f.runWorkspaceCheck(f.options);
  assert.equal(result.status, "passed"); assert.equal(result.registeredCheckId, "test-suite");
  assert.equal(result.requestedCheckpointId, f.checkpoint.id); assert.equal(result.beforeCheckpoint.id, f.checkpoint.id);
  assert.equal(result.exitCode, 0); assert.equal(result.processGroupGone, true);
  assert.equal(result.afterCheckpoint.id, result.afterCheckpointId);
  assert.notEqual(result.afterCheckpointId, f.checkpoint.id);
  assert.equal(result.afterCheckpoint.snapshot.fingerprint, f.checkpoint.snapshot.fingerprint);
  const raw = readFileSync(path.join(f.workspace, ".agentmesh", "workspace-checks", result.id + ".json"), "utf8");
  const stored = f.WorkspaceCheckResultSchema.parse(JSON.parse(raw));
  assert.equal(stored.registrationHash, result.registrationHash); assert.match(stored.registrationHash, /^[a-f0-9]{64}$/);
  assert.ok(stored.diagnostics.stdout.bytes > 0); assert.match(stored.diagnostics.stdout.hash, /^[a-f0-9]{64}$/);
  assert.ok(!raw.includes("private-output-token")); assert.ok(!JSON.stringify(result).includes("private-output-token"));
  assert.deepEqual(readdirSync(path.join(f.registry, "claims")), []);
  await assert.rejects(f.service.withCurrent(f.checkpoint.id, () => true), /generation|write/);
});

test("nonzero exit records failed and never passes", async t => {
  const f = await fixture(t, "console.error('private-failure-token');process.exitCode=7"), result = await f.runWorkspaceCheck(f.options);
  assert.equal(result.status, "failed"); assert.equal(result.exitCode, 7); assert.ok(result.afterCheckpoint);
  assert.ok(!JSON.stringify(result).includes("private-failure-token"));
});

test("a writing check returns a fresh after checkpoint without accepting it", async t => {
  const f = await fixture(t, "require('fs').writeFileSync('input.txt','checked')"), result = await f.runWorkspaceCheck(f.options);
  assert.equal(result.status, "passed"); assert.notEqual(result.afterCheckpointId, f.checkpoint.id);
  assert.notEqual(result.afterCheckpoint.snapshot.fingerprint, f.checkpoint.snapshot.fingerprint);
  assert.equal(readFileSync(path.join(f.target, "input.txt"), "utf8"), "checked");
});

test("preexisting drift prevents authorization and process execution", async t => {
  const f = await fixture(t, "require('fs').writeFileSync('ran','yes')"); let authorized = false;
  writeFileSync(path.join(f.target, "input.txt"), "drift");
  await assert.rejects(f.runWorkspaceCheck({ ...f.options, authorize: async () => { authorized = true; } }), /drift|checkpoint|generation/);
  assert.equal(authorized, false); assert.equal(existsSync(path.join(f.target, "ran")), false);
});

test("drift during authorization is rejected before spawn", async t => {
  const f = await fixture(t, "require('fs').writeFileSync('ran','yes')");
  await assert.rejects(f.runWorkspaceCheck({ ...f.options, authorize: async () => { writeFileSync(path.join(f.target, "input.txt"), "drift"); } }), /drift|checkpoint|generation/);
  assert.equal(existsSync(path.join(f.target, "ran")), false);
});

test("denied authorization performs no target writes and releases its reservation", async t => {
  const f = await fixture(t, "require('fs').writeFileSync('ran','yes')");
  await assert.rejects(f.runWorkspaceCheck({ ...f.options, authorize: async () => { throw new Error("denied"); } }), /denied/);
  assert.equal(existsSync(path.join(f.target, "ran")), false);
  assert.equal(await f.service.withCurrent(f.checkpoint.id, evidence => evidence.id), f.checkpoint.id);
  assert.deepEqual(readdirSync(path.join(f.registry, "claims")), []);
});

test("authority overlap and checkpoint-excluded metadata are rejected", async t => {
  const f = await fixture(t);
  await assert.rejects(f.runWorkspaceCheck({ ...f.options, target: f.workspace }), /overlap/);
  await assert.rejects(f.runWorkspaceCheck({ ...f.options, workspace: f.target }), /overlap/);
  assert.equal(existsSync(path.join(f.target, ".agentmesh")), false);
  mkdirSync(path.join(f.target, ".agentmesh"));
  await assert.rejects(f.runWorkspaceCheck(f.options), /reserved|metadata|excluded/);
});

test("timeout stops child process and cannot produce passed evidence", async t => {
  const f = await fixture(t, "setInterval(()=>{},1000)");
  const result = await f.runWorkspaceCheck({ ...f.options, registration: { ...f.registration, timeoutMs: 100 } });
  assert.equal(result.status, "interrupted"); assert.equal(result.lifecycle.timedOut, true); assert.equal(result.processGroupGone, true);
  assert.deepEqual(readdirSync(path.join(f.registry, "claims")), []);
});

test("host cancellation stops the actual check process", async t => {
  const f = await fixture(t, "setInterval(()=>{},1000)"), controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300); t.after(() => clearTimeout(timer));
  const result = await f.runWorkspaceCheck({ ...f.options, signal: controller.signal });
  assert.equal(result.status, "interrupted"); assert.equal(result.lifecycle.cancelled, true); assert.equal(result.processGroupGone, true);
});

test("shell strings and missing explicit authorization are rejected", async t => {
  const f = await fixture(t);
  await assert.rejects(f.runWorkspaceCheck({ ...f.options, registration: { ...f.registration, command: "node check.cjs" } }), /absolute|registration|Invalid/);
  await assert.rejects(f.runWorkspaceCheck({ ...f.options, authorize: undefined }), /authorization/);
});

test("output overflow is interrupted and persisted output stays hash-only", async t => {
  const f = await fixture(t, "process.stdout.write('private-overflow-token'.repeat(500000));setInterval(()=>{},1000)");
  const result = await f.runWorkspaceCheck(f.options);
  assert.equal(result.status, "interrupted"); assert.equal(result.lifecycle.overflow, true); assert.equal(result.processGroupGone, true);
  assert.ok(result.diagnostics.stdout.bytes > 8 * 1024 * 1024);
  assert.ok(!JSON.stringify(result).includes("private-overflow-token"));
});

test("executable replacement during authorization is detected before launch", async t => {
  const f = await fixture(t), executable = path.join(f.workspace, "registered-executable");
  copyFileSync("/bin/echo", executable);
  await assert.rejects(f.runWorkspaceCheck({ ...f.options, registration: { ...f.registration, command: executable }, authorize: async () => { writeFileSync(executable, "changed"); } }), /executable changed/);
  assert.deepEqual(readdirSync(path.join(f.registry, "claims")), []);
});

test("registration arguments are bound before awaiting host authorization", async t => {
  const f = await fixture(t, "if(process.argv[2]!=='expected')process.exitCode=9");
  f.registration.args.push("expected");
  const result = await f.runWorkspaceCheck({ ...f.options, authorize: async () => { f.registration.args[1] = "changed"; } });
  assert.equal(result.status, "passed");
});

test("result schema rejects contradictory passed evidence", async t => {
  const f = await fixture(t), result = await f.runWorkspaceCheck(f.options);
  const { beforeCheckpoint: _before, afterCheckpoint: _after, ...stored } = result;
  assert.equal(f.WorkspaceCheckResultSchema.safeParse({ ...stored, exitCode: 3 }).success, false);
  assert.equal(f.WorkspaceCheckResultSchema.safeParse({ ...stored, processGroupGone: false }).success, false);
  assert.equal(f.WorkspaceCheckResultSchema.safeParse({ ...stored, lifecycle: { ...stored.lifecycle, timedOut: true } }).success, false);
  assert.equal(f.WorkspaceCheckResultSchema.safeParse({ ...stored, afterCheckpointId: null }).success, false);
});
