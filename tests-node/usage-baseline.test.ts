import assert from "node:assert/strict";
import test from "node:test";
import { parseUsageOutput } from "../packages/runtime/src/calls/usage.js";
import { claudeCallUsage, claudeSpend, noteClaudeCall } from "../packages/runtime/src/conversations/native/usage.js";
import { summarizeRunUsage } from "../packages/runtime/src/flow/usage-summary.js";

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
    billed_cost: null, cost_estimate_usd: null, currency: null, source: "provider_events" as const, cost_source: null,
    coverage: { input_total: "complete" as const, output_total: "complete" as const, cache_read: "unknown" as const, cache_write: "unknown" as const, billed_cost: "unknown" as const, cost_estimate_usd: "unknown" as const },
  });
  assert.deepEqual(
    { attempts: 2, measured: 1, total: null, coverage: "partial" },
    (() => { const value = summarizeRunUsage({ plan: [{ usage: complete(10, 2) }, { usage: undefined }] }); return { attempts: value.attempts, measured: value.measured_attempts, total: value.input_total, coverage: value.input_coverage }; })(),
  );
});
