import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

test("benchmark defaults to an offline paired plan and refuses over-budget or paid runs", () => {
  const script = path.join(process.cwd(), "scripts/benchmark-call-sessions.mjs");
  const run = (args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf-8" });
  const planned = run([]);
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.equal(plan.offline, true); assert.equal(plan.calls, 12);
  assert.deepEqual(plan.samples.map((sample: { group: string }) => sample.group), ["A", "B", "S-short", "S-long"]);
  assert.notEqual(run(["--max-calls", "5"]).status, 0);
  assert.notEqual(run(["--real"]).status, 0);
  const minimal = run(["--include-minimal"]); assert.equal(minimal.status, 0, minimal.stderr);
  assert.equal(JSON.parse(minimal.stdout).calls, 14);
});
