import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import type { LegacyInvocationRequest } from "./legacy-call.js";

/** Existing Windows Run/Call behavior is retained until its process-tree
 * capability is verified. This path does not claim shared-directory protection
 * and cannot enable Room native execution on Windows. */
export function runWindowsCallSync(request: LegacyInvocationRequest, env: NodeJS.ProcessEnv) {
  const result = spawnSync(request.command[0], request.command.slice(1), {
    cwd: request.cwd, env, input: request.stdin, encoding: "utf8", timeout: request.timeoutMs ?? undefined,
    stdio: [request.stdin === undefined ? "inherit" : "pipe", request.captureStdout ? "pipe" : "inherit", "inherit"],
  });
  if (result.error) throw result.error;
  if (request.captureStdout && !request.deferCapturedOutput && request.outputFile && result.stdout) writeFileSync(request.outputFile, result.stdout, "utf8");
  return result.status ?? 1;
}

export async function runWindowsCallAsync(request: LegacyInvocationRequest, env: NodeJS.ProcessEnv) {
  const started = performance.now(); let firstOutputMs: number | undefined, stdout = "", stderr = "", timedOut = false;
  const child = spawn(request.command[0], request.command.slice(1), { cwd: request.cwd, env, stdio: [request.stdin === undefined ? "inherit" : "pipe", "pipe", "pipe"] });
  let force: ReturnType<typeof setTimeout> | undefined;
  const timeout = request.timeoutMs === null ? undefined : setTimeout(() => { timedOut = true; child.kill("SIGTERM"); force = setTimeout(() => child.kill("SIGKILL"), 1000); }, request.timeoutMs);
  child.stdin?.end(request.stdin);
  child.stdout!.on("data", chunk => { firstOutputMs ??= Math.max(0, Math.round(performance.now() - started)); stdout += chunk; });
  child.stderr!.on("data", chunk => { firstOutputMs ??= Math.max(0, Math.round(performance.now() - started)); stderr += chunk; });
  try {
    const exitCode = await new Promise<number>((resolve, reject) => { child.once("error", reject); child.once("close", code => resolve(code ?? 1)); });
    if (!timedOut && request.captureStdout && !request.deferCapturedOutput && request.outputFile && stdout) writeFileSync(request.outputFile, stdout, "utf8");
    return { exitCode, stdout, stderr, timedOut, firstOutputMs };
  } catch (error) {
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { stdout, stderr, timedOut, firstOutputMs });
  } finally { clearTimeout(timeout); clearTimeout(force); }
}
