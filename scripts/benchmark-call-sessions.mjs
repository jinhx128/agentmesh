#!/usr/bin/env node
/**
 * Plans Call token experiments without contacting a Provider. Real execution
 * stays outside the default command and requires an independently approved
 * harness; this script freezes pair identities and enforces the request budget.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const GROUPS = Object.freeze({
  A: { label: "lean fresh full input", callsPerPair: 3 },
  B: { label: "lean fresh stable template", callsPerPair: 3 },
  C: { label: "explicit native resume", callsPerPair: 3 },
  D: { label: "incremental resume", callsPerPair: 3 },
  E: { label: "minimal self-contained single turn", callsPerPair: 2 },
  "S-short": { label: "independent short interruption switching baseline", callsPerPair: 3 },
  "S-long": { label: "independent long topic switching baseline", callsPerPair: 3 },
});

export function buildBenchmarkPlan({ pairsPerGroup = 1, includeMinimal = false } = {}) {
  if (!Number.isSafeInteger(pairsPerGroup) || pairsPerGroup < 1) throw new Error("pairsPerGroup must be a positive integer");
  const groups = includeMinimal ? ["A", "B", "E", "S-short", "S-long"] : ["A", "B", "S-short", "S-long"];
  const samples = groups.flatMap(group => Array.from({ length: pairsPerGroup }, (_, index) => ({
    group, pair: `${group}-${String(index + 1).padStart(3, "0")}`, calls: GROUPS[group].callsPerPair, status: "planned",
  })));
  return { schema_version: 1, offline: true, samples, calls: samples.reduce((sum, sample) => sum + sample.calls, 0) };
}

export function assertBudget(plan, maxCalls) {
  if (!Number.isSafeInteger(maxCalls) || maxCalls < 0) throw new Error("max-calls must be a non-negative integer");
  if (plan.calls > maxCalls) throw new Error(`planned ${plan.calls} calls exceed max-calls ${maxCalls}`);
}

export function writePlanLedger(plan, output) {
  mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  writeFileSync(output, `${JSON.stringify(plan, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes("--real")) throw new Error("real Provider execution is not enabled by this offline plan command");
  const value = (flag, fallback) => {
    const index = args.indexOf(flag);
    if (index === -1) return fallback;
    const raw = args[index + 1];
    if (!raw || raw.startsWith("--")) throw new Error(`${flag} requires a value`);
    return raw;
  };
  const plan = buildBenchmarkPlan({
    pairsPerGroup: Number(value("--pairs", "1")),
    includeMinimal: args.includes("--include-minimal"),
  });
  const maxCalls = Number(value("--max-calls", "14"));
  assertBudget(plan, maxCalls);
  const output = value("--ledger", undefined);
  if (output) writePlanLedger(plan, output);
  console.log(JSON.stringify(plan, null, 2));
}
