import assert from "node:assert/strict";
import test from "node:test";
import { parseUsageOutput } from "../packages/runtime/src/calls/usage.js";
import { completeCallRecord, createCallRecord } from "../packages/runtime/src/calls/history.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { captureSideRuntimeCli } from "./helpers/cli-in-process.js";

test("Codex usage sums reported turns without counting cached tokens twice", () => {
  const parsed = parseUsageOutput("codex-jsonl", [
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "answer" } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 75, reasoning_output_tokens: 20 } }),
    "",
  ].join("\n"));
  assert.equal(parsed.outputText, "answer");
  assert.equal(parsed.usage?.input_total, 1200);
  assert.equal(parsed.usage?.cache_read, 800);
  assert.equal(parsed.usage?.output_total, 75);
  assert.equal(parsed.usage?.output_reasoning, 20);
  assert.equal(parsed.usage?.coverage.input_total, "complete");
});

test("Claude usage deduplicates one response and keeps cache categories separate", () => {
  const message = { type: "assistant", message: { id: "msg-1", usage: { input_tokens: 10, cache_read_input_tokens: 1200, cache_creation_input_tokens: 300, output_tokens: 40 } } };
  const parsed = parseUsageOutput("claude-stream-json", [message, message,
    { type: "result", is_error: false, result: "answer" },
  ].map(value => JSON.stringify(value)).join("\n"));
  assert.equal(parsed.outputText, "answer");
  assert.equal(parsed.usage?.input_total, 1510);
  assert.equal(parsed.usage?.cache_read, 1200);
  assert.equal(parsed.usage?.cache_write, 300);
  assert.equal(parsed.usage?.output_total, 40);
  assert.equal(parsed.usage?.model_requests, 1);
  assert.equal(parsed.usage?.source, "provider_events");
});

test("Claude usage takes the final result output total over zero streamed assistant snapshots", () => {
  const parsed = parseUsageOutput("claude-stream-json", [
    { type: "assistant", message: { id: "msg-1", usage: { input_tokens: 10, cache_read_input_tokens: 1200, cache_creation_input_tokens: 300, output_tokens: 0 } } },
    { type: "assistant", message: { id: "msg-2", usage: { input_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 50, output_tokens: 0 } } },
    { type: "result", is_error: false, result: "answer", usage: { input_tokens: 30, cache_read_input_tokens: 1300, cache_creation_input_tokens: 350, output_tokens: 1830 } },
  ].map(value => JSON.stringify(value)).join("\n"));
  assert.equal(parsed.outputText, "answer");
  assert.equal(parsed.usage?.output_total, 1830);
  assert.equal(parsed.usage?.coverage.output_total, "complete");
  assert.equal(parsed.usage?.model_requests, 2);
});

test("incomplete provider reports remain unknown rather than estimated from bytes", () => {
  const parsed = parseUsageOutput("claude-stream-json", JSON.stringify({ type: "assistant", message: { id: "m", usage: { input_tokens: 5, output_tokens: 2 } } }));
  assert.equal(parsed.usage?.input_total, null);
  assert.equal(parsed.usage?.output_total, 2);
  assert.equal(parsed.usage?.coverage.input_total, "unknown");
  assert.equal(parseUsageOutput("codex-jsonl", "plain answer").usage, undefined);
});

test("completed call records store only complete legacy totals and keep partial details", () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "agentmesh-call-usage-"));
  try {
    const created = createCallRecord({ workspace, cwd: workspace, agentId: "a", adapter: "codex-cli", promptSource: "inline", promptContent: "hello" });
    const usage = parseUsageOutput("codex-jsonl", [
      { type: "item.completed", item: { type: "agent_message", text: "ok" } },
      { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20 } },
    ].map(value => JSON.stringify(value)).join("\n")).usage!;
    const record = completeCallRecord(created, { status: "success", result: { exitCode: 0, timing: { config_load_ms: 0, adapter_spawn_ms: 0, agent_total_ms: 0, total_ms: 0 }, stdout: "ok", usage } });
    assert.equal(record.tokens_in, 100);
    assert.equal(record.tokens_out, 20);
    assert.equal(record.usage?.cache_read, 60);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

test("direct Call JSON, stdout file and call record share plain output and measured usage", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "agentmesh-call-usage-cli-"));
  try {
    mkdirSync(workspace, { recursive: true });
    const script = path.join(workspace, "codex.mjs");
    const output = path.join(workspace, "answer.md");
    // Imported lazily to keep this unit focused on the adapter/record contract.
    const { writeConfig } = await import("./helpers/write-side-runtime.js");
      // This provider ignores model flags and emits the documented JSONL frames.
      writeFileSync(script, `#!/usr/bin/env node\nimport fs from 'node:fs'; fs.readFileSync(0,'utf8');console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'plain answer'}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:50,cached_input_tokens:20,output_tokens:7}}));`, { mode: 0o755 });
      const config = writeConfig(workspace, `[agents.worker]\nadapter = "codex-cli"\ncommand = ${JSON.stringify(script)}\nargs = []\nmodel = "fixture"\ncapabilities = ["plan"]\n`);
      const result = await captureSideRuntimeCli(workspace, ["--config", config, "call", "--agent", "worker", "--prompt", "hello", "--output-file", output, "--json"]);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.output, "plain answer");
      assert.equal(payload.usage.input_total, 50);
    assert.equal(readFileSync(output, "utf8"), "plain answer");
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

test("invalid structured provider output fails without leaking events or writing the answer file", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "agentmesh-call-invalid-output-"));
  try {
    mkdirSync(workspace, { recursive: true });
    const script = path.join(workspace, "codex-invalid.mjs"), output = path.join(workspace, "answer.md");
    writeFileSync(script, `#!/usr/bin/env node\nimport fs from 'node:fs'; fs.readFileSync(0,'utf8'); console.log('{"hidden_event":true}');`, { mode: 0o755 });
    const { writeConfig } = await import("./helpers/write-side-runtime.js");
    const config = writeConfig(workspace, `[agents.worker]\nadapter = "codex-cli"\ncommand = ${JSON.stringify(script)}\nargs = []\nmodel = "fixture"\ncapabilities = ["plan"]\n`);
    const result = await captureSideRuntimeCli(workspace, ["--config", config, "call", "--agent", "worker", "--prompt", "hello", "--output-file", output, "--json"]);
    assert.notEqual(result.status, 0);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.output, "");
    assert.doesNotMatch(result.stdout, /hidden_event/);
    assert.throws(() => readFileSync(output), /ENOENT/);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

test("timed out structured output is recorded as timeout without writing partial JSON", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "agentmesh-call-timeout-output-"));
  try {
    mkdirSync(workspace, { recursive: true });
    const script = path.join(workspace, "codex-timeout.mjs"), output = path.join(workspace, "answer.md");
    writeFileSync(script, `#!/usr/bin/env node\nimport fs from 'node:fs'; fs.readFileSync(0,'utf8'); console.log('{"type":"item.completed","item":'); await new Promise(resolve => setTimeout(resolve, 5000));`, { mode: 0o755 });
    const { writeConfig } = await import("./helpers/write-side-runtime.js");
    const config = writeConfig(workspace, `[agents.worker]\nadapter = "codex-cli"\ncommand = ${JSON.stringify(script)}\nargs = []\nmodel = "fixture"\ncapabilities = ["plan"]\n`);
    const result = await captureSideRuntimeCli(workspace, ["--config", config, "call", "--agent", "worker", "--prompt", "hello", "--timeout-secs", "1", "--output-file", output, "--json"]);
    assert.notEqual(result.status, 0);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.status, "timeout");
    assert.equal(payload.output, "");
    assert.throws(() => readFileSync(output), /ENOENT/);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

test("OpenCode usage sums step reports without double-counting cached input", () => {
  const parsed = parseUsageOutput("opencode-json", [
    { type: "step_start" },
    { type: "text", part: { type: "text", text: "answer" } },
    { type: "step_finish", part: { reason: "stop", cost: 0.02, tokens: { input: 100, output: 10, reasoning: 2, cache: { read: 40, write: 5 } } } },
  ].map(value => JSON.stringify(value)).join("\n"));
  assert.equal(parsed.outputText, "answer");
  assert.equal(parsed.usage?.input_total, 145);
  assert.equal(parsed.usage?.output_total, 12);
  assert.equal(parsed.usage?.output_reasoning, 2);
  assert.equal(parsed.usage?.cache_read, 40);
  assert.equal(parsed.usage?.cache_write, 5);
  assert.equal(parsed.usage?.context_peak, 145);
  assert.equal(parsed.usage?.context_last, 145);
  assert.equal(parsed.usage?.model_requests, 1);
  assert.equal(parsed.usage?.source, "provider_events");
});

test("OpenCode multi-step usage sums all steps and keeps peak and last context separate", () => {
  const parsed = parseUsageOutput("opencode-json", [
    { type: "step_start" },
    { type: "text", part: { type: "text", text: "first" } },
    { type: "step_finish", part: { reason: "tool-calls", cost: 0.01, tokens: { input: 100, output: 10, reasoning: 4, cache: { read: 20, write: 5 } } } },
    { type: "step_start" },
    { type: "text", part: { type: "text", text: "second" } },
    { type: "step_finish", part: { reason: "stop", tokens: { input: 250, output: 8, reasoning: 6, cache: { read: 30, write: 2 } } } },
  ].map(value => JSON.stringify(value)).join("\n"));
  assert.equal(parsed.outputText, "first\nsecond");
  assert.equal(parsed.usage?.input_total, 407);
  assert.equal(parsed.usage?.output_total, 28);
  assert.equal(parsed.usage?.output_reasoning, 10);
  assert.equal(parsed.usage?.cache_read, 50);
  assert.equal(parsed.usage?.cache_write, 7);
  assert.equal(parsed.usage?.context_peak, 282);
  assert.equal(parsed.usage?.context_last, 282);
  assert.equal(parsed.usage?.model_requests, 2);
  assert.equal(parsed.usage?.coverage.input_total, "complete");
  assert.equal(parsed.usage?.coverage.output_total, "complete");
});

test("OpenCode usage context_last follows the final step when context shrinks", () => {
  const parsed = parseUsageOutput("opencode-json", [
    { type: "step_finish", part: { reason: "tool-calls", cost: 0.01, tokens: { input: 200, output: 5, reasoning: 1, cache: { read: 30, write: 4 } } } },
    { type: "step_finish", part: { reason: "stop", cost: 0.01, tokens: { input: 110, output: 3, reasoning: 2, cache: { read: 10, write: 0 } } } },
  ].map(value => JSON.stringify(value)).join("\n"));
  assert.equal(parsed.usage?.context_peak, 234);
  assert.equal(parsed.usage?.context_last, 120);
  assert.equal(parsed.usage?.input_total, 354);
  assert.equal(parsed.usage?.model_requests, 2);
});

test("OpenCode incomplete step fields degrade independently while keeping the answer text", () => {
  const parsed = parseUsageOutput("opencode-json", [
    { type: "text", part: { type: "text", text: "answer" } },
    { type: "step_finish", part: { reason: "tool-calls", tokens: { input: 100, output: 10, reasoning: 2, cache: { read: 20, write: 5 } } } },
    { type: "step_finish", part: { reason: "stop", tokens: { input: 120, output: 7, cache: { read: 10, write: 0 } } } },
  ].map(value => JSON.stringify(value)).join("\n"));
  assert.equal(parsed.outputText, "answer");
  assert.equal(parsed.usage?.input_total, 255);
  assert.equal(parsed.usage?.cache_read, 30);
  assert.equal(parsed.usage?.cache_write, 5);
  assert.equal(parsed.usage?.context_peak, 130);
  assert.equal(parsed.usage?.context_last, 130);
  assert.equal(parsed.usage?.output_total, null);
  assert.equal(parsed.usage?.output_reasoning, null);
  assert.equal(parsed.usage?.model_requests, 2);
  assert.equal(parsed.usage?.coverage.input_total, "complete");
  assert.equal(parsed.usage?.coverage.output_total, "unknown");
});

test("OpenCode missing cache.write keeps input_total unknown while preserving other complete metrics", () => {
  const parsed = parseUsageOutput("opencode-json", [
    { type: "text", part: { type: "text", text: "answer" } },
    { type: "step_finish", part: { reason: "stop", tokens: { input: 100, output: 10, reasoning: 2, cache: { read: 20 } } } },
  ].map(value => JSON.stringify(value)).join("\n"));
  assert.equal(parsed.outputText, "answer");
  assert.equal(parsed.usage?.input_total, null);
  assert.equal(parsed.usage?.cache_read, 20);
  assert.equal(parsed.usage?.cache_write, null);
  assert.equal(parsed.usage?.context_peak, null);
  assert.equal(parsed.usage?.context_last, null);
  assert.equal(parsed.usage?.output_total, 12);
  assert.equal(parsed.usage?.output_reasoning, 2);
  assert.equal(parsed.usage?.model_requests, 1);
  assert.equal(parsed.usage?.coverage.input_total, "unknown");
  assert.equal(parsed.usage?.coverage.cache_read, "complete");
  assert.equal(parsed.usage?.coverage.cache_write, "unknown");
  assert.equal(parsed.usage?.coverage.output_total, "complete");
});

test("OpenCode missing tokens keeps every token metric unknown without losing text", () => {
  const parsed = parseUsageOutput("opencode-json", [
    { type: "text", part: { type: "text", text: "answer" } },
    { type: "step_finish", part: { reason: "tool-calls", tokens: { input: 100, output: 10, reasoning: 2, cache: { read: 20, write: 5 } } } },
    { type: "step_finish", part: { reason: "stop" } },
  ].map(value => JSON.stringify(value)).join("\n"));
  assert.equal(parsed.outputText, "answer");
  assert.equal(parsed.usage?.model_requests, 2);
  assert.equal(parsed.usage?.input_total, null);
  assert.equal(parsed.usage?.output_total, null);
  assert.equal(parsed.usage?.cache_read, null);
  assert.equal(parsed.usage?.cache_write, null);
  assert.equal(parsed.usage?.context_peak, null);
  assert.equal(parsed.usage?.context_last, null);
  assert.equal(parsed.usage?.coverage.input_total, "unknown");
  assert.equal(parsed.usage?.coverage.output_total, "unknown");
});
