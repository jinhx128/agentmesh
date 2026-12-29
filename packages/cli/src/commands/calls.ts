import { existsSync } from "node:fs";
import path from "node:path";
import { callsDirectory } from "@agentmesh/runtime/src/packet/location.js";

import {
  listCallResultEvents,
  markCallResult,
  selectCallResult,
} from "@agentmesh/runtime/src/calls/history.js";
import { readSummaryFile } from "@agentmesh/runtime/src/summary.js";
import { hasOptionWithoutValue, optionValue, positionalArgs } from "../flags.js";

export function callsMark(args: string[]): number {
  const positional = positionalArgs(args);
  const callId = positional[0];
  const status = optionValue(args, "--status");
  if (!callId || positional.length !== 1 || (status !== "accepted" && status !== "rejected")) {
    console.error("usage: agentmesh calls mark <call-id> --status accepted|rejected [--reason <text>] [--summary-file <path>] [--json]");
    return 2;
  }
  const callDir = resolveCallDirectory(callId, process.cwd());
  const summary = summaryInput(args);
  const updated = markCallResult({
    callDir,
    status,
    updatedByEntrypoint: "cli",
    ...(optionValue(args, "--reason") !== undefined
      ? { reason: safeText(optionValue(args, "--reason") ?? "") }
      : {}),
    ...summary,
  });
  return printResult(updated, callDir, args.includes("--json"));
}

export function callsSelect(args: string[]): number {
  const positional = positionalArgs(args);
  const callId = positional[0];
  if (!callId || positional.length !== 1) {
    console.error("usage: agentmesh calls select <call-id> [--reason <text>] [--summary-file <path>] [--json]");
    return 2;
  }
  const callDir = resolveCallDirectory(callId, process.cwd());
  const summary = summaryInput(args);
  const updated = selectCallResult({
    callDir,
    updatedByEntrypoint: "cli",
    ...(optionValue(args, "--reason") !== undefined
      ? { reason: safeText(optionValue(args, "--reason") ?? "") }
      : {}),
    ...summary,
  });
  return printResult(updated, callDir, args.includes("--json"));
}

function summaryInput(args: string[]): { summaryContent?: unknown; summaryWarning?: string } {
  const file = optionValue(args, "--summary-file");
  if (hasOptionWithoutValue(args, "--summary-file")) {
    return { summaryWarning: "summary file could not be read: missing path" };
  }
  if (file === undefined) return {};
  if (!file) return { summaryWarning: "summary file could not be read: missing path" };
  const parsed = readSummaryFile(path.resolve(process.cwd(), file));
  return parsed.content !== undefined
    ? { summaryContent: parsed.content }
    : { summaryWarning: parsed.warning ?? "invalid summary file" };
}

function printResult(updated: ReturnType<typeof markCallResult>, callDir: string, json: boolean): number {
  if (json) {
    console.log(JSON.stringify({
      call_id: updated.id,
      result_status: updated.result_status,
      ...(updated.summary ? { summary: updated.summary } : {}),
      ...(updated.summary_warning ? { summary_warning: updated.summary_warning } : {}),
      result_events: listCallResultEvents(callDir),
    }, null, 2));
  } else {
    console.log(`Updated call result: ${updated.id}`);
    console.log(`Status: ${updated.result_status}`);
    if (updated.summary_warning) console.log(`Summary warning: ${updated.summary_warning}`);
  }
  return 0;
}

function resolveCallDirectory(callId: string, cwd: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(callId)) throw new Error(`invalid call-id: ${callId}`);
  const callsDir = callsDirectory(cwd);
  const callDir = path.resolve(callsDir, callId);
  const relative = path.relative(callsDir, callDir);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`invalid call-id: ${callId}`);
  }
  if (!existsSync(path.join(callDir, "call.json"))) throw new Error(`call not found: ${callId}`);
  return callDir;
}

function safeText(value: string): string {
  if (value.includes("\0")) throw new Error("text values cannot contain null bytes");
  return value;
}
