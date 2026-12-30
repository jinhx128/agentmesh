import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { captureSideRuntimeCli } from "./helpers/cli-in-process.js";
import { makeWorkspace, writeConfig, writeExecutable } from "./helpers/write-side-runtime.js";

test("workflow attempts retain provider usage and write normalized stage output", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const provider = path.join(workspace, "codex-fixture.mjs");
  writeFileSync(provider, `#!/usr/bin/env node\nimport fs from 'node:fs';\nfs.readFileSync(0, 'utf8');\nfor (const row of [{type:'item.completed',item:{type:'agent_message',text:'# Plan\\n\\nDispatched.'}},{type:'turn.completed',usage:{input_tokens:1200,cached_input_tokens:800,output_tokens:75}}]) console.log(JSON.stringify(row));\n`, { mode: 0o755 });
  const config = writeConfig(workspace, `[agents.planner]\nadapter = "codex-cli"\ncommand = ${JSON.stringify(provider)}\nargs = []\nmodel = "fixture-model"\ncapabilities = ["plan"]\n`);
  const created = await captureSideRuntimeCli(workspace, ["--config", config, "run", "create", "--workflow", "w-f43236a0", "--assign", "plan=planner", "--assign", "execute=current", "--assign", "review=current", "--assign", "decide=current", "--task", "measure", "--run-id", "measure-usage"]);
  assert.equal(created.status, 0, created.stderr);
  const dispatched = await captureSideRuntimeCli(workspace, ["--config", config, "run", "dispatch", "measure-usage", "--node", "plan"]);
  assert.equal(dispatched.status, 0, dispatched.stderr);
  const status = await captureSideRuntimeCli(workspace, ["run", "status", "measure-usage", "--json"]);
  assert.equal(status.status, 0, status.stderr);
  const statusValue = JSON.parse(status.stdout);
  const attempt = statusValue.stage_attempts.plan[0];
  assert.equal(statusValue.usage_summary.recorded_attempts, 1);
  assert.equal(statusValue.usage_summary.input_total, 1200);
  assert.equal(attempt.status, "completed");
  assert.equal(attempt.usage.input_total, 1200);
  assert.equal(attempt.usage.cache_read, 800);
  assert.equal(attempt.usage.output_total, 75);
  assert.equal(attempt.usage.coverage.input_total, "complete");
});

test("run usage summary never presents partial observations as a whole-run total", async () => {
  const { summarizeRunUsage } = await import("../packages/runtime/src/flow/usage-summary.js");
  const usage = (input: number, cache: number, output: number) => ({
    input_total: input, output_total: output, cache_read: cache, cache_write: null, output_reasoning: null,
    context_peak: null, context_last: null, window: null, model_requests: 1, tools: null,
    billed_cost: null, source: "provider_events" as const,
    coverage: { input_total: "complete" as const, output_total: "complete" as const, cache_read: "complete" as const, cache_write: "unknown" as const, billed_cost: "unknown" as const },
  });
  const complete = summarizeRunUsage({ plan: [{ usage: usage(100, 60, 10) }, { usage: usage(80, 40, 8) }] });
  assert.equal(complete.input_total, 180); assert.equal(complete.output_total, 18); assert.equal(complete.input_coverage, "complete");
  const missing = summarizeRunUsage({ plan: [{ usage: usage(100, 60, 10) }, {}] });
  assert.equal(missing.input_total, null); assert.equal(missing.input_coverage, "partial"); assert.equal(missing.measured_attempts, 1);
  assert.equal(summarizeRunUsage({}).input_coverage, "unknown");
});
