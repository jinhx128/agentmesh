import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createFlowRun, dispatchFlowStage, retryFlowStage } from "../packages/runtime/src/flow/index.js";
import { loadStatus, saveStatus } from "../packages/runtime/src/packet/io.js";
import { InvocationResourcePermits } from "../packages/runtime/src/invocations/resource-permits.js";

async function fixture(t: TestContext, script: string, assignments: Record<string, string[]> = { plan: ["writer"], execute: ["later"] }) {
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "flow-cancel-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => cwd);
  const provider = path.join(cwd, "provider.mjs"), configPath = path.join(cwd, "config.toml");
  writeFileSync(provider, script);
  writeFileSync(configPath, `schema_version=1\n${["writer", "later", "fallback"].map(name => `[agents.${name}]\nadapter="command"\ncommand=${JSON.stringify(process.execPath)}\nargs=[${JSON.stringify(provider)},${JSON.stringify(name)}]\nprompt_file_arg="--prompt"\ncapabilities=["plan","execute","review"]\n`).join("")}`);
  const runDir = await createFlowRun({ plan: null, execute: null, review: [], decide: null, stages: Object.keys(assignments), stageAssignments: assignments, task: "test cancellation", runId: "cancel-test", workflow: "w-f43236a0", releaseGate: false }, cwd);
  return { cwd, runDir, configPath, provider, options: { configPath, timeoutSecs: 4 } };
}
async function waitFor(file: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!existsSync(file) && Date.now() < deadline) await delay(10);
  assert.ok(existsSync(file), `missing marker ${file}`);
}

test("pre-aborted dispatch does not start a provider or change pending stage", async t => {
  const f = await fixture(t, "import fs from 'node:fs';fs.writeFileSync('spawned','yes');process.stdout.write('done');");
  const controller = new AbortController(); controller.abort(new Error("private-cancel-reason"));
  await assert.rejects(dispatchFlowStage(f.runDir, "all", { ...f.options, signal: controller.signal }, f.cwd), /abort|cancel/i);
  assert.equal(existsSync(path.join(f.cwd, "spawned")), false);
  assert.equal(loadStatus(f.runDir).stage_status.plan, "planned");
});

test("dispatch cancellation cleans descendants before releasing the permit, stops fallback and allows fresh retry", { timeout: 15000 }, async t => {
  const f = await fixture(t, `import fs from 'node:fs';import {spawn} from 'node:child_process';
const name=process.argv[2];fs.appendFileSync('calls',name+'\\n');
if(name==='writer' && !fs.existsSync('retry')) {
const child=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});require('fs').writeFileSync('descendant',String(process.pid));setTimeout(()=>require('fs').writeFileSync('late','bad'),2500);setInterval(()=>{},1000)"],{stdio:'ignore'});
fs.writeFileSync('leader',String(process.pid));setTimeout(()=>process.exit(9),3000);
} else process.stdout.write('done');`);
  const status = loadStatus(f.runDir);
  status.stage_failure_policies.plan = { mode: "allow" } as typeof status.stage_failure_policies.plan;
  status.stage_fallbacks.plan = { agents: [{ agent: "fallback", timeout_seconds: 4 }], max_attempts_per_agent: 1 } as typeof status.stage_fallbacks.plan;
  saveStatus(f.runDir, status);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const pending = dispatchFlowStage(f.runDir, "all", { ...f.options, signal: controller.signal }, f.cwd);
  const rejected = assert.rejects(pending, /abort|cancel/i);
  await waitFor(path.join(f.cwd, "descendant"));
  const permits = new InvocationResourcePermits();
  await assert.rejects(permits.acquire([f.cwd], { timeoutMs: 0 }), /busy/);
  controller.abort(new Error("private-cancel-reason"));
  t.mock.timers.tick(1500);
  let settled = false;
  void rejected.then(() => { settled = true; }, () => { settled = true; });
  const settleDeadline = Date.now() + 5000;
  while (!settled && Date.now() < settleDeadline) {
    await delay(20);
    t.mock.timers.tick(20);
  }
  assert.equal(settled, true, "cancelled dispatch must settle");
  await rejected;
  t.mock.timers.reset();
  for (const file of ["leader", "descendant"]) assert.throws(() => process.kill(Number(readFileSync(path.join(f.cwd, file), "utf8")), 0), (e: NodeJS.ErrnoException) => e.code === "ESRCH");
  const next = await permits.acquire([f.cwd], { timeoutMs: 0 }); await next.releaseUnspawned();
  assert.equal(readFileSync(path.join(f.cwd, "calls"), "utf8"), "writer\n");
  assert.equal(existsSync(path.join(f.cwd, "late")), false);
  assert.equal(loadStatus(f.runDir).stage_status.plan, "failed");
  assert.equal(loadStatus(f.runDir).stage_status.execute, "planned");
  assert.doesNotMatch(readFileSync(path.join(f.runDir, "status.json"), "utf8") + readFileSync(path.join(f.runDir, "events.jsonl"), "utf8"), /private-cancel-reason/);
  writeFileSync(path.join(f.cwd, "retry"), "yes");
  await retryFlowStage(f.runDir, "plan", f.options, f.cwd);
  await dispatchFlowStage(f.runDir, "all", f.options, f.cwd);
  assert.equal(loadStatus(f.runDir).run_status, "completed");
});

test("fanout synthesis remains asynchronously cancellable and never completes the stage", { timeout: 10000 }, async t => {
  const f = await fixture(t, `import fs from 'node:fs';
const prompt=process.argv[process.argv.indexOf('--prompt')+1];
if(prompt.endsWith('synthesis.md')) {fs.writeFileSync('synthesis','started');setTimeout(()=>process.stdout.write('wrong-complete'),2000);} else process.stdout.write('lane output');`, { plan: ["writer", "later"] });
  const controller = new AbortController();
  const pending = dispatchFlowStage(f.runDir, "plan", { ...f.options, signal: controller.signal }, f.cwd);
  const rejected = assert.rejects(pending, /abort|cancel/i);
  await waitFor(path.join(f.cwd, "synthesis")); controller.abort(); await rejected;
  assert.equal(loadStatus(f.runDir).stage_status.plan, "failed");
  assert.doesNotMatch(readFileSync(path.join(f.runDir, "events.jsonl"), "utf8"), /"event":"stage.completed"/);
});

test("cancelled fanout never starts the next lane and does not cancel an unrelated dispatch", { timeout: 10000 }, async t => {
  const first = await fixture(t, `import fs from 'node:fs';fs.appendFileSync('calls',process.argv[2]+'\\n');fs.writeFileSync('active','yes');setTimeout(()=>process.stdout.write('done'),1500);`, { plan: ["writer", "later"] });
  const second = await fixture(t, `import fs from 'node:fs';fs.writeFileSync('active','yes');setTimeout(()=>process.stdout.write('done'),200);`, { plan: ["writer"] });
  const controller = new AbortController();
  const cancelled = assert.rejects(dispatchFlowStage(first.runDir, "all", { ...first.options, signal: controller.signal }, first.cwd), /abort|cancel/i);
  const unrelated = dispatchFlowStage(second.runDir, "all", second.options, second.cwd);
  await waitFor(path.join(first.cwd, "active")); controller.abort();
  await Promise.all([cancelled, unrelated]);
  assert.equal(readFileSync(path.join(first.cwd, "calls"), "utf8"), "writer\n");
  assert.equal(loadStatus(second.runDir).stage_status.plan, "completed");
  const completed = readFileSync(path.join(second.runDir, "plan.md"), "utf8");
  await assert.rejects(dispatchFlowStage(second.runDir, "all", { ...second.options, signal: controller.signal }, second.cwd), /abort|cancel/i);
  assert.equal(loadStatus(second.runDir).stage_status.plan, "completed");
  assert.equal(readFileSync(path.join(second.runDir, "plan.md"), "utf8"), completed);
});

test("invocation admission rejection stops fallback even if a later admission could succeed", async t => {
  const f = await fixture(t, `import fs from 'node:fs';fs.appendFileSync('calls',process.argv[2]+'\\n');if(process.argv[2]==='writer') process.exit(9);process.stdout.write('done');`, { plan: ["writer"] });
  const status = loadStatus(f.runDir);
  status.stage_failure_policies.plan = { mode: "allow" };
  status.stage_fallbacks.plan = { agents: [{ agent: "fallback", timeout_seconds: 4 }, { agent: "later", timeout_seconds: 4 }], max_attempts_per_agent: 1 } as typeof status.stage_fallbacks.plan;
  saveStatus(f.runDir, status);
  let attempts = 0;
  await assert.rejects(dispatchFlowStage(f.runDir, "all", { ...f.options, beforeInvocation: async () => { if (++attempts === 2) throw new Error("budget exhausted"); } }, f.cwd), /admission/);
  assert.equal(attempts, 2);
  assert.equal(readFileSync(path.join(f.cwd, "calls"), "utf8"), "writer\n");
  assert.equal(loadStatus(f.runDir).stage_status.plan, "failed");
});

test("cancellation while waiting for another writer's permit never spawns or releases its claim", { timeout: 5000 }, async t => {
  const f = await fixture(t, "import fs from 'node:fs';fs.writeFileSync('spawned','yes');process.stdout.write('done');", { plan: ["writer"] });
  const permits = new InvocationResourcePermits(), blocker = await permits.acquire([f.cwd]);
  try {
    const controller = new AbortController();
    const rejected = assert.rejects(dispatchFlowStage(f.runDir, "plan", { ...f.options, signal: controller.signal }, f.cwd), /abort|cancel/i);
    await delay(30); controller.abort(); await rejected;
    assert.equal(existsSync(path.join(f.cwd, "spawned")), false);
    await assert.rejects(permits.acquire([f.cwd], { timeoutMs: 0 }), /busy/);
  } finally { await blocker.releaseUnspawned(); }
});

test("admission applies to every fanout lane and synthesis, and a fresh dispatch has no denied scope", async t => {
  const f = await fixture(t, "import fs from 'node:fs';fs.appendFileSync('calls',process.argv[2]+'\\n');process.stdout.write('done');", { plan: ["writer", "later"] });
  let attempts = 0;
  await assert.rejects(dispatchFlowStage(f.runDir, "plan", { ...f.options, beforeInvocation: async () => { if (++attempts === 3) throw new Error("private-budget-detail"); } }, f.cwd), /admission/);
  assert.equal(attempts, 3);
  assert.equal(readFileSync(path.join(f.cwd, "calls"), "utf8"), "writer\nlater\n");
  assert.equal(loadStatus(f.runDir).stage_status.plan, "failed");
  assert.doesNotMatch(readFileSync(path.join(f.runDir, "events.jsonl"), "utf8"), /private-budget-detail/);
  await retryFlowStage(f.runDir, "plan", f.options, f.cwd);
  assert.equal(loadStatus(f.runDir).stage_status.plan, "completed");
  assert.equal(readFileSync(path.join(f.cwd, "calls"), "utf8"), "writer\nlater\nwriter\n");
});

test("an asynchronous admission gate that aborts the dispatch prevents the provider spawn", async t => {
  const f = await fixture(t, "import fs from 'node:fs';fs.writeFileSync('spawned','yes');process.stdout.write('done');", { review: ["writer"] });
  const controller = new AbortController();
  await assert.rejects(dispatchFlowStage(f.runDir, "review", { ...f.options, signal: controller.signal, beforeInvocation: async () => { await delay(10); controller.abort(); } }, f.cwd), /abort|cancel/i);
  assert.equal(existsSync(path.join(f.cwd, "spawned")), false);
  assert.equal(loadStatus(f.runDir).stage_status.review, "failed");
});

test("cancellation during permit preparation never persists the caller's private reason", async t => {
  const f = await fixture(t, "import fs from 'node:fs';fs.writeFileSync('spawned','yes');process.stdout.write('done');", { plan: ["writer"] });
  const controller = new AbortController();
  const acquire = InvocationResourcePermits.prototype.acquire;
  t.mock.method(InvocationResourcePermits.prototype, "acquire", async function (this: InvocationResourcePermits, ...args: Parameters<typeof acquire>) {
    const permit = await acquire.apply(this, args);
    const prepareSpawn = permit.prepareSpawn;
    return { ...permit, prepareSpawn: async () => {
      await prepareSpawn();
      controller.abort(new Error("private-permit-preparation-secret"));
    } };
  });
  await assert.rejects(dispatchFlowStage(f.runDir, "plan", { ...f.options, signal: controller.signal }, f.cwd), /cancel/);
  assert.equal(existsSync(path.join(f.cwd, "spawned")), false);
  assert.equal(loadStatus(f.runDir).stage_status.plan, "failed");
  const packet = readFileSync(path.join(f.runDir, "status.json"), "utf8") + readFileSync(path.join(f.runDir, "events.jsonl"), "utf8");
  assert.doesNotMatch(packet, /private-permit-preparation-secret/);
  assert.match(packet, /agent invocation cancelled/);
  const next = await new InvocationResourcePermits().acquire([f.cwd], { timeoutMs: 0 });
  await next.releaseUnspawned();
});

test("real provider dispatch produces integer first output timing readable by SDK and Studio", async t => {
  const f = await fixture(t, "process.stdout.write('completed output');", { execute: ["writer"] });
  await dispatchFlowStage(f.runDir, "execute", { ...f.options, timeoutSecs: 30 }, f.cwd);
  const { getRun } = await import("../packages/sdk/src/index.js");
  const { readStudioRun } = await import("../packages/app-server/src/packet-browser.js");
  const sdk = getRun(f.runDir, { cwd: f.cwd });
  const studio = readStudioRun(path.basename(f.runDir), { cwd: f.cwd });
  const firstOutputMs = loadStatus(f.runDir).agent_timing.execute.writer.first_output_ms;
  assert.ok(Number.isInteger(firstOutputMs), "first output timing must use packet integer milliseconds");
  assert.ok(firstOutputMs! >= 0);
  assert.equal(sdk.summary.run_status, "completed");
  assert.equal(studio.summary.run_status, "completed");
  assert.deepEqual(sdk.status.agent_timing, studio.status.agent_timing);
});

for (const channel of ["stdout", "stderr"] as const) test(`Windows compatibility producer uses integer first ${channel} timing`, async t => {
  const f = await fixture(t, "", { plan: ["writer"] });
  const { runWindowsCallAsync } = await import("../packages/runtime/src/invocations/windows-call.js");
  const result = await runWindowsCallAsync({
    command: [process.execPath, "-e", `process.${channel}.write('output')`],
    cwd: f.cwd, captureStdout: true, timeoutMs: 3000,
    stdio: { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  }, process.env);
  assert.equal(result.exitCode, 0);
  assert.ok(Number.isInteger(result.firstOutputMs));
  assert.ok(result.firstOutputMs! >= 0);
});
