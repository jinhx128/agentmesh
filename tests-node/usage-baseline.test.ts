import assert from "node:assert/strict";
import test from "node:test";
import { parseUsageOutput } from "../packages/runtime/src/calls/usage.js";
import { claudeCallUsage, claudeSpend, noteClaudeCall } from "../packages/runtime/src/conversations/native/usage.js";
import { summarizeRunUsage } from "../packages/runtime/src/flow/usage-summary.js";
import { combineCallUsage } from "../packages/runtime/src/calls/usage.js";

test("direct Claude usage uses the same cumulative and cached-token rules as conversation turns", () => {
  const messages = [
    { type: "assistant", message: { id: "msg-1", usage: { input_tokens: 10, cache_read_input_tokens: 1200, cache_creation_input_tokens: 300, output_tokens: 40 } } },
    { type: "assistant", message: { id: "msg-1", usage: { input_tokens: 10, cache_read_input_tokens: 1200, cache_creation_input_tokens: 300, output_tokens: 40 } } },
    { type: "assistant", message: { id: "msg-2", usage: { input_tokens: 20, cache_read_input_tokens: 1500, cache_creation_input_tokens: 100, output_tokens: 25 } } },
    { type: "result", is_error: false, result: "done" },
  ];
  const direct = parseUsageOutput("claude-stream-json", messages.map(value => JSON.stringify(value)).join("\n")).usage!;
  const calls = new Map();
  for (const row of messages.filter(row => row.type === "assistant") as Array<{ message: { id: string; usage: Record<string, number> } }>) {
    const call = claudeCallUsage(row.message.usage)!;
    noteClaudeCall(calls, row.message.id, call);
  }
  const member = claudeSpend(calls)!;
  assert.equal(direct.input_total, (member.spentInputTokens ?? member.inputTokens));
  assert.equal(direct.cache_read, [...calls.values()].reduce((sum, value) => sum + (value.cachedTokens ?? 0), 0));
  assert.equal(member.cachedTokens, 1500);
  assert.equal(direct.model_requests, calls.size);
  assert.equal(direct.context_peak, Math.max(1510, 1620));
  assert.equal(direct.context_last, 1620);
});

test("Codex direct usage never promotes cumulative input into a final context snapshot", () => {
  const usage = parseUsageOutput("codex-jsonl", [
    { type: "item.completed", item: { type: "agent_message", text: "ok" } },
    { type: "turn.completed", usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 50 } },
  ].map(value => JSON.stringify(value)).join("\n")).usage!;
  assert.equal(usage.input_total, 3000);
  assert.equal(usage.cache_read, 2000);
  assert.equal(usage.context_peak, null);
  assert.equal(usage.context_last, null);
});

test("Run summaries keep observed attempts separate from a complete total", () => {
  const complete = (input: number, output: number) => ({
    input_total: input, output_total: output, cache_read: null, cache_write: null, output_reasoning: null,
    context_peak: null, context_last: null, window: null, model_requests: 1, tools: null,
    billed_cost: null, source: "provider_events" as const,
    coverage: { input_total: "complete" as const, output_total: "complete" as const, cache_read: "unknown" as const, cache_write: "unknown" as const, billed_cost: "unknown" as const },
  });
  assert.deepEqual(
    { recorded_attempts: 2, measured: 1, total: null, coverage: "partial" },
    (() => { const value = summarizeRunUsage({ plan: [{ usage: complete(10, 2) }, { usage: undefined }] }); return { recorded_attempts: value.recorded_attempts, measured: value.measured_attempts, total: value.input_total, coverage: value.input_coverage }; })(),
  );
});


test("failed and retried attempts each add their measured consumption while unstarted attempts remain unmeasured rows", () => {
  const usage = (input: number, output: number) => ({
    input_total: input, output_total: output, cache_read: null, cache_write: null, output_reasoning: null,
    context_peak: null, context_last: null, window: null, model_requests: 1, tools: null,
    billed_cost: null, source: "provider_events" as const,
    coverage: { input_total: "complete" as const, output_total: "complete" as const, cache_read: "unknown" as const, cache_write: "unknown" as const, billed_cost: "unknown" as const },
  });
  const value = summarizeRunUsage({ plan: [{ status: "failed", usage: usage(40, 4) }, { status: "completed", usage: usage(60, 6) }, { status: "not_spawned" }] });
  assert.equal(value.recorded_attempts, 3);
  assert.equal(value.measured_attempts, 2);
  assert.equal(value.input_total, null, "an unmeasured row prevents a whole-run complete total");
  assert.equal(value.input_coverage, "partial");
  const allMeasured = summarizeRunUsage({ plan: [{ status: "failed", usage: usage(40, 4) }, { status: "completed", usage: usage(60, 6) }] });
  assert.equal(allMeasured.input_total, 100);
  assert.equal(allMeasured.output_total, 10);
});

test("run usage separates auxiliary and publish attempts from primary coverage", () => {
  const usage = (input: number, output: number) => ({
    input_total: input, output_total: output, cache_read: null, cache_write: null, output_reasoning: null,
    context_peak: null, context_last: null, window: null, model_requests: 1, tools: null,
    billed_cost: null, source: "provider_events" as const,
    coverage: { input_total: "complete" as const, output_total: "complete" as const, cache_read: "unknown" as const, cache_write: "unknown" as const, billed_cost: "unknown" as const },
  });
  const value = summarizeRunUsage({
    review: [
      { lane_id: "review:a", status: "completed", usage: usage(100, 10) },
      { lane_id: "review:b", status: "completed", usage: usage(200, 20) },
      { lane_id: "review:stage-summary", status: "completed", usage: usage(30, 3) },
      { lane_id: "review:a", status: "failed", error_kind: "publish_failed", attempt_kind: "publish" },
    ],
  });
  assert.equal(value.recorded_attempts, 2);
  assert.equal(value.measured_attempts, 2);
  assert.equal(value.input_total, 300);
  assert.equal(value.output_total, 30);
  assert.equal(value.input_coverage, "complete");
  assert.equal(value.auxiliary_recorded_attempts, 1);
  assert.equal(value.auxiliary_input_total, 30);
  assert.equal(value.auxiliary_output_total, 3);
  assert.equal(value.auxiliary_input_coverage, "complete");
  assert.equal(value.publish_attempts, 1);
});

test("one review stage attempt aggregates every Provider retry or fallback call", () => {
  const usage = (input: number, output: number) => ({
    input_total: input, output_total: output, cache_read: 2, cache_write: 1, output_reasoning: null,
    context_peak: input, context_last: input, window: 1000, model_requests: 1, tools: null,
    billed_cost: null, source: "provider_events" as const,
    coverage: { input_total: "complete" as const, output_total: "complete" as const, cache_read: "complete" as const, cache_write: "complete" as const, billed_cost: "unknown" as const },
  });
  assert.equal(combineCallUsage([null, undefined]), undefined);
  const combined = combineCallUsage([usage(100, 10), null, usage(80, 5)])!;
  assert.equal(combined.input_total, null);
  assert.equal(combined.coverage.input_total, "partial");
  assert.equal(combined.model_requests, null);
  assert.equal(combined.context_peak, 100);
  assert.equal(combined.context_last, 80);
  const complete = combineCallUsage([usage(100, 10), usage(80, 5)])!;
  assert.equal(complete.input_total, 180);
  assert.equal(complete.output_total, 15);
  assert.equal(complete.model_requests, 2);
  assert.equal(complete.coverage.input_total, "complete");
  assert.equal(complete.coverage.output_total, "complete");
});
