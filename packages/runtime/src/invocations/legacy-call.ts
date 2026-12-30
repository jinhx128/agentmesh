import { closeSync, constants, existsSync, fstatSync, ftruncateSync, lstatSync, openSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { startResourceInvocation } from "./resource-invocation.js";
import type { InvocationProcessResult } from "./process.js";
import { DEFAULT_PERMIT_WAIT_MS, InvocationResourcePermits } from "./resource-permits.js";
import { registerInvocationTermination } from "./termination.js";
import { createTerminalBridge } from "./terminal-bridge.js";

export interface LegacyInvocationRequest {
  command: string[]; cwd: string; stdin?: string; outputFile?: string;
  captureStdout: boolean; timeoutMs: number | null;
  /** Read-only claims share the workspace; write claims are exclusive. */
  mode?: "read" | "write";
  /** Leave stdout in memory for adapter text normalization after process exit. */
  deferCapturedOutput?: boolean;
  permitDirectory?: string;
  waitTimeoutMs?: number;
  /** Original caller's mode, carried across the synchronous helper boundary. */
  terminalInputWasRaw?: boolean;
  stdio: { stdin: "inherit" | "pipe" | number; stdout: "inherit" | "pipe"; stderr: "inherit" | "pipe" };
}
export interface LegacyInvocationOutcome {
  process: InvocationProcessResult;
  firstOutputMs?: number;
  permitWaitMs?: number;
  error?: string;
}

/** Legacy Run/Call adapters are potential writers regardless of stage name.
 * Capture writes are part of the protected lifecycle, including output roots
 * outside cwd. Explicit output symlinks are rejected rather than followed. */
export async function executeLegacyInvocation(request: LegacyInvocationRequest, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<LegacyInvocationOutcome> {
  let output: string | undefined;
  const resources: string[] = [];
  if (request.outputFile && request.mode !== "read") {
    const source = path.resolve(request.outputFile), parent = realpathSync(path.dirname(source));
    assertOutputFile(source);
    output = path.join(parent, path.basename(source)); resources.push(parent);
  }
  const started = performance.now(); let firstOutputMs: number | undefined;
  const command = request.command.map(arg => request.outputFile && arg === request.outputFile ? output! : arg);
  const permits = new InvocationResourcePermits({ directory: request.permitDirectory });
  const terminal = createTerminalBridge(request, permits.directory);
  if (terminal) resources.push(terminal.resource);
  const termination = registerInvocationTermination();
  try {
  const call = await startResourceInvocation({
    command: command[0], args: command.slice(1), cwd: request.cwd, env, stdin: request.stdin,
    timeoutMs: request.timeoutMs, maxOutputBytes: 8 * 1024 * 1024, stdio: request.stdio,
    terminal: terminal?.terminal,
    signal: AbortSignal.any([termination.signal, ...(signal ? [signal] : []), ...(terminal ? [terminal.signal] : [])]),
    resources, waitTimeoutMs: request.waitTimeoutMs ?? DEFAULT_PERMIT_WAIT_MS, permits, permitMode: request.mode ?? "write",
    beforeSpawn: () => {
      if (request.outputFile && output) {
        if (realpathSync(path.dirname(path.resolve(request.outputFile))) !== path.dirname(output)) throw new Error("invocation output directory changed");
        assertOutputFile(output);
      }
      terminal?.open();
    },
    onUnspawned: () => terminal?.close(),
    onStdout: terminal ? text => terminal.output(text) : undefined,
    onEvent: event => { if (event.type === "output") firstOutputMs ??= Math.max(0, Math.round(performance.now() - started)); },
  });
  try { terminal?.attach(call); } catch { call.stop(); }
  const result = await call.result;
  let error: string | undefined;
  try {
    if (!result.spawned) error = "agent invocation spawn failed";
    else if (!result.closeConfirmed || !result.processGroupGone) error = "agent invocation stop remains unconfirmed; resource permit retained";
    else if (result.overflow) error = "agent invocation output exceeds byte limit";
    else if (result.observerFailed || result.diagnostics.error) error = "agent invocation lifecycle failed";
    else if (request.captureStdout && !request.deferCapturedOutput && output && result.stdout && !result.timedOut && !result.cancelled) {
      call.assertResources();
      assertOutputFile(output);
      const fd = openSync(output, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try {
        if (!fstatSync(fd).isFile()) throw new Error("invocation output must be a regular file");
        // Truncate only after checking the opened descriptor is a regular file.
        ftruncateSync(fd);
        writeFileSync(fd, result.stdout, { encoding: "utf8" });
      } finally { closeSync(fd); }
    }
  } catch (failure) { error = failure instanceof Error ? failure.message : String(failure); }
  finally {
    // Restore terminal modes before another caller can acquire this terminal.
    try { terminal?.close(); }
    catch (failure) { error ??= `terminal restoration failed: ${String(failure)}`; }
    finally { if (!(await call.release())) error ??= "agent invocation stop remains unconfirmed; resource permit retained"; }
  }
  return { process: result, permitWaitMs: call.permitWaitMs, ...(firstOutputMs === undefined ? {} : { firstOutputMs }), ...(error ? { error } : {}) };
  } finally { try { terminal?.close(); } finally { termination.release(); } }
}

function assertOutputFile(file: string) {
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("invocation output file must be regular and not a symbolic link");
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
