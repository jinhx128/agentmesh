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
  source: "provider_events" | "provider_report";
  cost_source: "provider_report" | null;
  coverage: CallUsageCoverage;
}

export type UsageOutputFormat = "codex-jsonl" | "claude-stream-json";
export function adapterUsageFormat(adapterId: string): UsageOutputFormat | undefined {
  if (adapterId === "codex-cli") return "codex-jsonl";
  if (adapterId === "claude-code-cli") return "claude-stream-json";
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
export function parseUsageOutput(format: UsageOutputFormat, stdout: string): ParsedProviderOutput {
  const records = jsonLines(stdout);
  if (!records) return {};
  return format === "codex-jsonl" ? parseCodex(records) : parseClaude(records);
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
