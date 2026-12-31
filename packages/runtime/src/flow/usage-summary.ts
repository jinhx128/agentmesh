import type { CallUsage } from "../calls/usage.js";

export interface RunUsageSummary {
  recorded_attempts: number;
  measured_attempts: number;
  input_total: number | null;
  output_total: number | null;
  cache_read: number | null;
  cache_write: number | null;
  input_coverage: "complete" | "partial" | "unknown";
  output_coverage: "complete" | "partial" | "unknown";
  auxiliary_recorded_attempts: number;
  auxiliary_measured_attempts: number;
  auxiliary_input_total: number | null;
  auxiliary_output_total: number | null;
  auxiliary_input_coverage: "complete" | "partial" | "unknown";
  auxiliary_output_coverage: "complete" | "partial" | "unknown";
  publish_attempts: number;
}

type Attempt = { usage?: CallUsage | null; [key: string]: unknown };

function attemptKind(attempt: Attempt): "main" | "auxiliary" | "publish" {
  if (attempt.attempt_kind === "publish" || attempt.error_kind === "publish_failed") return "publish";
  const laneId = typeof attempt.lane_id === "string" ? attempt.lane_id : "";
  if (laneId.endsWith(":stage-summary") || laneId.endsWith(":synthesis")) return "auxiliary";
  return "main";
}

function summarizeAttempts(attempts: Attempt[]) {
  const usages = attempts.map(attempt => attempt.usage);
  const inputCoverage = coverage(usages, "input_total");
  const outputCoverage = coverage(usages, "output_total");
  return {
    recorded_attempts: attempts.length,
    measured_attempts: usages.filter(Boolean).length,
    input_total: total(usages, "input_total", "input_total"),
    output_total: total(usages, "output_total", "output_total"),
    cache_read: total(usages, "cache_read", "cache_read"),
    cache_write: total(usages, "cache_write", "cache_write"),
    input_coverage: inputCoverage,
    output_coverage: outputCoverage,
  };
}

function coverage(values: Array<CallUsage | null | undefined>, key: "input_total" | "output_total"): "complete" | "partial" | "unknown" {
  const known = values.filter(value => value?.coverage[key] === "complete" && value[key] !== null).length;
  if (values.length === 0 || known === 0) return "unknown";
  return known === values.length ? "complete" : "partial";
}

function total(values: Array<CallUsage | null | undefined>, key: "input_total" | "output_total" | "cache_read" | "cache_write", coverageKey: keyof CallUsage["coverage"]): number | null {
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
  const mainAttempts = attempts.filter(attempt => attemptKind(attempt) === "main");
  const auxiliaryAttempts = attempts.filter(attempt => attemptKind(attempt) === "auxiliary");
  const publishAttempts = attempts.filter(attempt => attemptKind(attempt) === "publish").length;
  const mainSummary = summarizeAttempts(mainAttempts);
  const auxiliarySummary = summarizeAttempts(auxiliaryAttempts);
  return {
    ...mainSummary,
    auxiliary_recorded_attempts: auxiliarySummary.recorded_attempts,
    auxiliary_measured_attempts: auxiliarySummary.measured_attempts,
    auxiliary_input_total: auxiliarySummary.input_total,
    auxiliary_output_total: auxiliarySummary.output_total,
    auxiliary_input_coverage: auxiliarySummary.input_coverage,
    auxiliary_output_coverage: auxiliarySummary.output_coverage,
    publish_attempts: publishAttempts,
  };
}
