import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { InvocationResourcePermits } from "../packages/runtime/src/invocations/resource-permits.js";
import { startResourceInvocation } from "../packages/runtime/src/invocations/resource-invocation.js";

async function fixture(t: any) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "workspace-checkpoint-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace"), registry = path.join(root, "registry");
  mkdirSync(workspace); mkdirSync(registry); writeFileSync(path.join(workspace, "input.txt"), "original");
  const modulePath = "../packages/runtime/src/invocations/workspace-checkpoint.js";
  const { WorkspaceCheckpointService } = await import(modulePath);
  const permits = new InvocationResourcePermits({ directory: registry });
  const service = new WorkspaceCheckpointService(workspace, { permits });
  return { workspace, registry, permits, service, WorkspaceCheckpointService };
}

test("immutable checkpoint survives restart and validates only while holding its resource permit", async t => {
  const f = await fixture(t), checkpoint = await f.service.capture();
  assert.match(checkpoint.id, /^[a-f0-9]{64}$/);
  const restarted = new f.WorkspaceCheckpointService(f.workspace, { permits: f.permits });
  assert.deepEqual(restarted.read(checkpoint.id), checkpoint);
  const current = await restarted.withCurrent(checkpoint.id, (evidence: any) => evidence.id);
  assert.equal(current, checkpoint.id);
  const before = JSON.stringify(checkpoint);
  writeFileSync(path.join(f.workspace, "input.txt"), "edited externally");
  await assert.rejects(restarted.withCurrent(checkpoint.id, () => assert.fail("stale review executed")), /drift|changed/);
  assert.equal(JSON.stringify(restarted.read(checkpoint.id)), before);
});

test("later invocation invalidates old review even when it restores identical bytes", async t => {
  const f = await fixture(t), checkpoint = await f.service.capture();
  const call = await startResourceInvocation({ command: process.execPath, args: ["-e", "const f=require('fs');f.writeFileSync('input.txt','changed');f.writeFileSync('input.txt','original')"], cwd: f.workspace, env: process.env, timeoutMs: 3000, permits: f.permits });
  await call.result;
  await assert.rejects(f.service.withCurrent(checkpoint.id, () => true, { timeoutMs: 0 }), /busy/);
  await call.release();
  assert.equal(readFileSync(path.join(f.workspace, "input.txt"), "utf8"), "original");
  await assert.rejects(f.service.withCurrent(checkpoint.id, () => true), /write|generation/);
  const next = await f.service.capture();
  assert.notEqual(next.id, checkpoint.id);
  assert.equal(await f.service.withCurrent(next.id, () => "valid"), "valid");
});

test("unknown spawn and runtime artifact writes cannot reuse an earlier checkpoint", async t => {
  const f = await fixture(t), checkpoint = await f.service.capture();
  const writer = await f.permits.acquire([f.workspace]); await writer.prepareSpawn();
  await assert.rejects(f.service.capture({ timeoutMs: 0 }), /busy/);
  await writer.releaseUnspawned();
  await assert.rejects(f.service.withCurrent(checkpoint.id, () => true), /write|generation/);
  const next = await f.service.capture(), output = await f.permits.acquire([f.workspace]);
  await output.markWriteAttempt(); await output.releaseUnspawned();
  await assert.rejects(f.service.withCurrent(next.id, () => true), /write|generation/);
});

test("corrupted persisted evidence and partial captures never validate a review", async t => {
  const f = await fixture(t), checkpoint = await f.service.capture();
  const file = path.join(f.workspace, ".agentmesh", "workspace-checkpoints", checkpoint.id + ".json");
  writeFileSync(file, JSON.stringify({ ...checkpoint, generation: "0".repeat(64) }));
  await assert.rejects(f.service.withCurrent(checkpoint.id, () => true), /corrupt|hash|invalid/);
  await assert.rejects(f.service.capture({ maxBytes: 1 }), /incomplete|limit/);
});

test("asynchronous checkpoint consumption retains the permit until all consumption finishes", async t => {
  const f = await fixture(t), checkpoint = await f.service.capture();
  let finish!: () => void, entered!: () => void;
  const gate = new Promise<void>(r => { finish = r; }), started = new Promise<void>(r => { entered = r; });
  const consuming = f.service.withCurrent(checkpoint.id, async () => { entered(); await gate; return "accepted"; });
  void consuming.catch(() => {});
  await started;
  try { await assert.rejects(f.permits.acquire([f.workspace], { timeoutMs: 0 }), /busy/); }
  finally { finish(); }
  assert.equal(await consuming, "accepted");
  const next = await f.permits.acquire([f.workspace], { timeoutMs: 0 }); await next.releaseUnspawned();
});
