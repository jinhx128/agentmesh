import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { InvocationResourcePermits } from "./resource-permits.js";
import type { LegacyInvocationOutcome, LegacyInvocationRequest } from "./legacy-call.js";

export function executeLegacyInvocationSync(request: LegacyInvocationRequest, env: NodeJS.ProcessEnv): LegacyInvocationOutcome {
  const originalRaw = Boolean(process.stdin.isRaw);
  let result: ReturnType<typeof spawnSync> | undefined;
  try { result = spawnSync(process.execPath, [fileURLToPath(new URL("./sync-call-helper.js", import.meta.url))], {
    cwd: request.cwd, env,
    input: JSON.stringify({ ...request, terminalInputWasRaw: request.terminalInputWasRaw ?? Boolean(process.stdin.isRaw), permitDirectory: request.permitDirectory ?? new InvocationResourcePermits().directory }),
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    stdio: ["pipe", "inherit", "inherit", 0, "pipe"],
  }); } finally {
    // The helper can be killed before its finally runs. The surviving parent
    // still owns the outer terminal and must restore its original mode.
    // A normal helper restores before releasing its terminal permit. Do not
    // restore again after that release: another invocation may already own it.
    if ((!result || result.error || result.signal || !result.output?.[4]) && request.stdio.stdin === "inherit" && process.stdin.isTTY) process.stdin.setRawMode(originalRaw);
  }
  if (result.error) throw result.error;
  let response: { ok: boolean; outcome?: LegacyInvocationOutcome; error?: string };
  try { response = JSON.parse(String(result.output[4] ?? "")); }
  catch { throw new Error("synchronous invocation helper exited without confirmed result; inspect resource permits"); }
  if (!response.ok || !response.outcome) throw new Error(response.error ?? "synchronous invocation helper failed");
  return response.outcome;
}
