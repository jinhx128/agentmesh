/** Public, non-sensitive usage shared by callers, Studio and records. */
export type UsageCoverage = "complete" | "partial" | "unknown";
export interface CallUsageCoverage {
  input_total: UsageCoverage;
  output_total: UsageCoverage;
  cache_read: UsageCoverage;
  cache_write: UsageCoverage;
  billed_cost: UsageCoverage;
  cost_estimate_usd: UsageCoverage;
}
export interface CallUsage {
  input_total: number | null;
  output_total: number | null;
  cache_read: number | null;
  cache_write: number | null;
  output_reasoning: number | null;
  context_peak: number | null;
  context_last: number | null;
  window: number | null;
  model_requests: number | null;
  tools: number | null;
  billed_cost: number | null;
  cost_estimate_usd: number | null;
  currency: "USD" | null;
  source: "provider_events";
  cost_source: "provider_report" | null;
  coverage: CallUsageCoverage;
}

export type UsageOutputFormat = "codex-jsonl" | "claude-stream-json" | "opencode-json";
export function adapterUsageFormat(adapterId: string): UsageOutputFormat | undefined {
  if (adapterId === "codex-cli") return "codex-jsonl";
  if (adapterId === "claude-code-cli") return "claude-stream-json";
  if (adapterId === "opencode-cli") return "opencode-json";
  return undefined;
}

interface ParsedProviderOutput {
  outputText?: string;
  usage?: CallUsage;
}

const unknownCoverage = (): CallUsageCoverage => ({
  input_total: "unknown", output_total: "unknown", cache_read: "unknown", cache_write: "unknown",
  billed_cost: "unknown", cost_estimate_usd: "unknown",
});
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const amount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function emptyUsage(source: CallUsage["source"]): CallUsage {
  return {
    input_total: null, output_total: null, cache_read: null, cache_write: null,
    output_reasoning: null, context_peak: null, context_last: null, window: null,
    model_requests: null, tools: null, billed_cost: null, cost_estimate_usd: null, currency: null,
    source, cost_source: null, coverage: unknownCoverage(),
  };
}

function jsonLines(text: string): Record<string, unknown>[] | undefined {
  const lines = text.split(/\r?\n/).filter(line => line.trim());
  if (lines.length === 0) return undefined;
  const parsed: Record<string, unknown>[] = [];
  for (const line of lines) {
    try {
      const value: unknown = JSON.parse(line);
      if (!record(value)) return undefined;
      parsed.push(value);
    } catch { return undefined; }
  }
  return parsed;
}

/**
 * Reads only documented provider output. Unrecognized or incomplete usage is
 * exposed as unknown; the answer text is left intact when parsing cannot prove it.
 */

/** Combines the Provider calls made inside one recorded stage attempt. */
export function combineCallUsage(records: Array<CallUsage | null | undefined>): CallUsage | undefined {
  if (records.length === 0 || records.every(value => value == null)) return undefined;
  const usage = emptyUsage("provider_events");
  const complete = (key: keyof CallUsageCoverage) => records.every(value => value?.coverage[key] === "complete");
  const sum = (key: "input_total" | "output_total" | "cache_read" | "cache_write" | "cost_estimate_usd") => {
    if (!complete(key as keyof CallUsageCoverage)) return null;
    return records.reduce((total, value) => total + (value?.[key] as number), 0);
  };
  usage.input_total = sum("input_total");
  usage.output_total = sum("output_total");
  usage.cache_read = complete("cache_read") ? sum("cache_read") : null;
  usage.cache_write = complete("cache_write") ? sum("cache_write") : null;
  usage.output_reasoning = records.every(value => value?.output_reasoning !== null && value?.output_reasoning !== undefined)
    ? records.reduce((total, value) => total + value!.output_reasoning!, 0) : null;
  usage.model_requests = records.every(value => value?.model_requests !== null && value?.model_requests !== undefined)
    ? records.reduce((total, value) => total + value!.model_requests!, 0) : null;
  usage.cost_estimate_usd = sum("cost_estimate_usd");
  usage.cost_source = complete("cost_estimate_usd") && records.every(value => value?.cost_source === "provider_report") ? "provider_report" : null;
  usage.currency = usage.cost_estimate_usd !== null ? "USD" : null;
  usage.coverage.input_total = complete("input_total") ? "complete" : records.some(value => value?.coverage.input_total === "complete") ? "partial" : "unknown";
  usage.coverage.output_total = complete("output_total") ? "complete" : records.some(value => value?.coverage.output_total === "complete") ? "partial" : "unknown";
  for (const key of ["cache_read", "cache_write"] as const) {
    usage.coverage[key] = complete(key) ? "complete" : records.some(value => value?.coverage[key] === "complete") ? "partial" : "unknown";
  }
  usage.coverage.cost_estimate_usd = complete("cost_estimate_usd") ? "complete" : records.some(value => value?.coverage.cost_estimate_usd === "complete") ? "partial" : "unknown";
  const peaks = records.map(value => value?.context_peak).filter((value): value is number => value !== null && value !== undefined);
  usage.context_peak = peaks.length ? Math.max(...peaks) : null;
  const last = [...records].reverse().find(value => value?.context_last !== null && value?.context_last !== undefined);
  usage.context_last = last?.context_last ?? null;
  usage.window = last?.window ?? null;
  return usage;
}

export function parseUsageOutput(format: UsageOutputFormat, stdout: string): ParsedProviderOutput {
  const records = jsonLines(stdout);
  if (!records) return {};
  if (format === "codex-jsonl") return parseCodex(records);
  if (format === "claude-stream-json") return parseClaude(records);
  return parseOpenCode(records);
}

function parseCodex(records: Record<string, unknown>[]): ParsedProviderOutput {
  const messages = records.filter(entry => entry.type === "item.completed" && record(entry.item)
    && entry.item.type === "agent_message" && typeof entry.item.text === "string");
  const completed = messages.at(-1);
  const outputText = completed && record(completed.item) && typeof completed.item.text === "string" ? completed.item.text : undefined;
  const reports = records.filter(entry => entry.type === "turn.completed").map(entry => entry.usage);
  if (reports.length === 0 || reports.some(entry => !record(entry) || !count(entry.input_tokens) || !count(entry.output_tokens))) return { outputText };
  const usage = emptyUsage("provider_events");
  usage.input_total = (reports as Record<string, number>[]).reduce((sum, entry) => sum + entry.input_tokens, 0);
  usage.output_total = (reports as Record<string, number>[]).reduce((sum, entry) => sum + entry.output_tokens, 0);
  usage.coverage.input_total = usage.coverage.output_total = "complete";
  usage.model_requests = reports.length;
  const cache = reports.map(entry => (entry as Record<string, unknown>).cached_input_tokens);
  if (cache.every(count)) {
    usage.cache_read = (cache as number[]).reduce((sum, value) => sum + value, 0);
    usage.coverage.cache_read = "complete";
  }
  const reasoning = reports.map(entry => (entry as Record<string, unknown>).reasoning_output_tokens);
  if (reasoning.every(count)) usage.output_reasoning = (reasoning as number[]).reduce((sum, value) => sum + value, 0);
  return { outputText, usage };
}

function parseOpenCode(records: Record<string, unknown>[]): ParsedProviderOutput {
  const textParts = records.filter(entry => entry.type === "text" && record(entry.part) && entry.part.type === "text" && typeof entry.part.text === "string");
  const outputText = textParts.length ? textParts.map(entry => (entry.part as { text: string }).text).join("\n") : undefined;
  const finishes = records.filter(entry => entry.type === "step_finish" && record(entry.part));
  if (finishes.length === 0) return { outputText };
  const parts = finishes.map(entry => entry.part as Record<string, unknown>);
  const allCounts = (read: (tokens: Record<string, unknown>) => unknown): number[] | undefined => {
    const values: number[] = [];
    for (const part of parts) {
      const tokens = part.tokens;
      if (!record(tokens)) return undefined;
      const value = read(tokens);
      if (!count(value)) return undefined;
      values.push(value);
    }
    return values;
  };
  // Each metric degrades independently. Verified against the local OpenCode
  // v2.5.1 binary: AI.Usage.visibleOutputTokens returns outputTokens -
  // reasoningTokens, and the CLI token mapper emits output as visible output
  // and reasoning separately. tokens.input is non-cached input, so total input
  // is input + cache.read + cache.write and total output is output + reasoning.
  // A missing cache.write keeps input_total unknown because omitting it would
  // under-report total input; cache_read and output can still be complete.
  const inputs = allCounts(tokens => tokens.input);
  const cacheRead = allCounts(tokens => record(tokens.cache) ? tokens.cache.read : undefined);
  const cacheWrite = allCounts(tokens => record(tokens.cache) ? tokens.cache.write : undefined);
  const visibleOutput = allCounts(tokens => tokens.output);
  const reasoning = allCounts(tokens => tokens.reasoning);
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  const usage = emptyUsage("provider_events");
  usage.model_requests = parts.length;
  if (inputs && cacheRead && cacheWrite) {
    const contexts = parts.map((_, index) => inputs[index] + cacheRead[index] + cacheWrite[index]);
    usage.input_total = sum(contexts);
    usage.context_peak = Math.max(...contexts);
    usage.context_last = contexts.at(-1)!;
    usage.coverage.input_total = "complete";
  }
  if (cacheRead) {
    usage.cache_read = sum(cacheRead);
    usage.coverage.cache_read = "complete";
  }
  if (cacheWrite) {
    usage.cache_write = sum(cacheWrite);
    usage.coverage.cache_write = "complete";
  }
  if (reasoning) usage.output_reasoning = sum(reasoning);
  if (visibleOutput && reasoning) {
    usage.output_total = sum(visibleOutput) + sum(reasoning);
    usage.coverage.output_total = "complete";
  }
  // OpenCode's CLI cost mixes provider reports with local price-table estimates
  // and omits the source and rate version. Only verified costs may populate
  // cost_estimate_usd, so OpenCode cost stays unknown here.
  return { outputText, usage };
}

function parseClaude(records: Record<string, unknown>[]): ParsedProviderOutput {
  const result = records.at(-1);
  const outputText = result?.type === "result" && result.is_error === false && typeof result.result === "string" ? result.result : undefined;
  const byId = new Map<string, { input: number; output: number; read?: number; write?: number }>();
  for (const entry of records) {
    if (entry.type !== "assistant" || !record(entry.message) || !record(entry.message.usage)) continue;
    const id = typeof entry.message.id === "string" && entry.message.id ? entry.message.id : undefined;
    if (!id) return { outputText };
    const raw = entry.message.usage, input = raw.input_tokens, output = raw.output_tokens;
    if (!count(input) || !count(output)) return { outputText };
    const read = raw.cache_read_input_tokens, write = raw.cache_creation_input_tokens;
    const prior = byId.get(id);
    const next = { input, output, ...(count(read) ? { read } : {}), ...(count(write) ? { write } : {}) };
    if (prior && JSON.stringify(prior) !== JSON.stringify(next)) return { outputText };
    byId.set(id, next);
  }
  if (byId.size === 0) return { outputText };
  const values = [...byId.values()];
  const usage = emptyUsage("provider_events");
  usage.output_total = values.reduce((sum, value) => sum + value.output, 0);
  usage.coverage.output_total = "complete";
  usage.model_requests = values.length;
  if (values.every(value => value.read !== undefined && value.write !== undefined)) {
    usage.cache_read = values.reduce((sum, value) => sum + value.read!, 0);
    usage.cache_write = values.reduce((sum, value) => sum + value.write!, 0);
    usage.input_total = values.reduce((sum, value) => sum + value.input + value.read! + value.write!, 0);
    usage.coverage.cache_read = usage.coverage.cache_write = usage.coverage.input_total = "complete";
    usage.context_peak = Math.max(...values.map(value => value.input + value.read! + value.write!));
    usage.context_last = values.at(-1)!.input + values.at(-1)!.read! + values.at(-1)!.write!;
  } else {
    usage.coverage.input_total = usage.coverage.cache_read = usage.coverage.cache_write = "unknown";
    usage.cache_read = usage.cache_write = null;
  }
  if (result?.type === "result" && amount(result.total_cost_usd)) {
    usage.cost_estimate_usd = result.total_cost_usd;
    usage.currency = "USD";
    usage.coverage.cost_estimate_usd = "complete";
    usage.cost_source = "provider_report";
  }
  return { outputText, usage };
}
