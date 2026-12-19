import type { CallUsage } from "../calls/usage.js";

export interface RunUsageSummary {
  recorded_attempts: number;
  measured_attempts: number;
  input_total: number | null;
  output_total: number | null;
  cache_read: number | null;
  cache_write: number | null;
  cost_estimate_usd: number | null;
  input_coverage: "complete" | "partial" | "unknown";
  output_coverage: "complete" | "partial" | "unknown";
}

type Attempt = { usage?: CallUsage | null; [key: string]: unknown };

function coverage(values: Array<CallUsage | null | undefined>, key: "input_total" | "output_total"): "complete" | "partial" | "unknown" {
  const known = values.filter(value => value?.coverage[key] === "complete" && value[key] !== null).length;
  if (values.length === 0 || known === 0) return "unknown";
  return known === values.length ? "complete" : "partial";
}

function total(values: Array<CallUsage | null | undefined>, key: "input_total" | "output_total" | "cache_read" | "cache_write" | "cost_estimate_usd", coverageKey: keyof CallUsage["coverage"]): number | null {
  if (values.length === 0 || values.some(value => !value || value.coverage[coverageKey] !== "complete" || value[key] === null)) return null;
  return values.reduce((sum, value) => sum + (value![key] as number), 0);
}

/**
 * Recorded attempts are durable stage attempt rows. Each row may contain zero
 * Provider starts or several in-attempt retry/fallback calls aggregated into
 * one usage object. Failed and retried rows remain in the total because every
 * reported Provider call consumed work. A partial subtotal never becomes a
 * whole-run total.
 */
export function summarizeRunUsage(stageAttempts: Record<string, Attempt[]>): RunUsageSummary {
  const attempts = Object.values(stageAttempts).flat();
  const usages = attempts.map(attempt => attempt.usage);
  const measured = usages.filter(Boolean).length;
  const inputCoverage = coverage(usages, "input_total");
  const outputCoverage = coverage(usages, "output_total");
  return {
    recorded_attempts: attempts.length,
    measured_attempts: measured,
    input_total: total(usages, "input_total", "input_total"),
    output_total: total(usages, "output_total", "output_total"),
    cache_read: total(usages, "cache_read", "cache_read"),
    cache_write: total(usages, "cache_write", "cache_write"),
    cost_estimate_usd: total(usages, "cost_estimate_usd", "cost_estimate_usd"),
    input_coverage: inputCoverage,
    output_coverage: outputCoverage,
  };
}
