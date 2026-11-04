import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { InvocationResourcePermits } from "./resource-permits.js";
import type { LegacyInvocationOutcome, LegacyInvocationRequest } from "./legacy-call.js";

export function executeLegacyInvocationSync(request: LegacyInvocationRequest, env: NodeJS.ProcessEnv): LegacyInvocationOutcome {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("./sync-call-helper.js", import.meta.url))], {
    cwd: request.cwd, env,
    input: JSON.stringify({ ...request, permitDirectory: request.permitDirectory ?? new InvocationResourcePermits().directory }),
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    stdio: ["pipe", "inherit", "inherit", 0, "pipe"],
  });
  if (result.error) throw result.error;
  let response: { ok: boolean; outcome?: LegacyInvocationOutcome; error?: string };
  try { response = JSON.parse(String(result.output[4] ?? "")); }
  catch { throw new Error("synchronous invocation helper exited without confirmed result; inspect resource permits"); }
  if (!response.ok || !response.outcome) throw new Error(response.error ?? "synchronous invocation helper failed");
  return response.outcome;
}
