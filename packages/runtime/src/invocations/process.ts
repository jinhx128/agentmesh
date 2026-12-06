import { execFileSync, spawn } from "node:child_process";
import os from "node:os";
import type { IPty } from "node-pty";
import { loadPty } from "./pty-native.js";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { ROOM_MAX_OUTPUT_BYTES } from "@agentmesh/core";

export type InvocationEvent =
  | { type: "started"; at: string; pid: number }
  | { type: "output"; at: string; channel: "stdout" | "stderr"; bytes: number }
  | { type: "stopping"; at: string; reason: string }
  | { type: "closed" | "stop_unconfirmed"; at: string };
export interface InvocationProcessOptions {
  command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; stdin?: string;
  /** Keep stdin open after the initial input so the caller can send more lines during the call. */
  interactive?: boolean;
  timeoutMs: number | null; maxOutputBytes?: number; killGraceMs?: number; signal?: AbortSignal;
  /** Legacy CLI streams may be inherited; Room calls always use bounded pipes. */
  stdio?: { stdin?: "inherit" | "pipe" | number; stdout?: "inherit" | "pipe"; stderr?: "inherit" | "pipe" };
  /** Explicit interactive transport; output is a single terminal stream. */
  terminal?: { columns: number; rows: number };
  onEvent?: (event: InvocationEvent) => void; onStdout?: (text: string) => void;
}
export interface InvocationProcessResult {
  pid: number | null; cwd: string; spawned: boolean; startedAt: string | null; exitedAt: string | null; settledAt: string;
  exitCode: number | null; signal: NodeJS.Signals | null; closeConfirmed: boolean; processGroupGone: boolean;
  stdout: string; stderr: string; timedOut: boolean; cancelled: boolean; overflow: boolean; observerFailed: boolean;
  stopReason: string | null; stopSignal: "SIGTERM" | "SIGKILL" | null; escalated: boolean;
  diagnostics: { stdout: { bytes: number; hash: string }; stderr: { bytes: number; hash: string }; error: { bytes: number; hash: string } | null };
}
export function invocationDiagnostic(value: string) {
  return { bytes: Buffer.byteLength(value), hash: createHash("sha256").update(value).digest("hex") };
}
/** Permission errors mean unknown/alive, never proof that a group has exited. */
export function invocationProcessGroupGone(pid: number): boolean {
  try { process.kill(-pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** One bounded lifecycle shared by probes and Room calls. No provider text is
 * persisted here, and output notifications never pretend to be text streaming.
 * POSIX process groups do not constrain a hostile process that deliberately
 * escapes its group; this is cancellation, not a host sandbox.
 */
export function startInvocationProcess(options: InvocationProcessOptions) {
  if (process.platform === "win32") throw new Error("controlled process groups are not verified on Windows");
  const limit = options.maxOutputBytes ?? ROOM_MAX_OUTPUT_BYTES, grace = options.killGraceMs ?? 1500;
  if (!Number.isSafeInteger(limit) || limit < 1 || (options.timeoutMs !== null && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1)) || !Number.isSafeInteger(grace) || grace < 1) throw new Error("invalid invocation process limits");
  const cwd = realpathSync(options.cwd), chunks: Record<"stdout" | "stderr", Buffer[]> = { stdout: [], stderr: [] };
  const hashes = { stdout: createHash("sha256"), stderr: createHash("sha256") }, sizes = { stdout: 0, stderr: 0 };
  let kept = 0, errorSummary: InvocationProcessResult["diagnostics"]["error"] = null;
  let child: ReturnType<typeof spawn> | undefined, pid: number | null = null, spawned = false, startedAt: string | null = null, exitedAt: string | null = null;
  let terminal: IPty | undefined;
  let exitCode: number | null = null, exitSignal: NodeJS.Signals | null = null, closeConfirmed = false;
  let cancelled = false, timedOut = false, overflow = false, observerFailed = false, stopReason: string | null = null;
  let stopSignal: "SIGTERM" | "SIGKILL" | null = null, escalated = false, finished = false;
  // The timeout can be held (e.g. while a person decides on an approval); held time is not counted.
  let timeoutLeft = options.timeoutMs, timeoutStarted = 0, holds = 0;
  let timeout: ReturnType<typeof setTimeout> | undefined, escalation: ReturnType<typeof setTimeout> | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
  let resolveResult!: (result: InvocationProcessResult) => void;
  const result = new Promise<InvocationProcessResult>(resolve => { resolveResult = resolve; });
  const gone = () => pid === null || invocationProcessGroupGone(pid);
  const rememberError = (error: unknown) => { errorSummary = invocationDiagnostic(String(error)); };
  const emit = (event: InvocationEvent) => {
    try { options.onEvent?.(event); }
    catch (error) { observerFailed = true; rememberError(error); stop("observer_error"); }
  };
  const abort = () => stop("cancelled");
  const armTimeout = () => {
    if (timeoutLeft === null || finished || holds > 0) return;
    timeoutStarted = Date.now(); timeout = setTimeout(() => stop("timeout"), Math.max(1, timeoutLeft));
  };
  const holdTimeout = () => {
    let released = false;
    if (holds++ === 0 && timeout !== undefined && timeoutLeft !== null) { clearTimeout(timeout); timeout = undefined; timeoutLeft = Math.max(1, timeoutLeft - (Date.now() - timeoutStarted)); }
    return () => { if (released) return; released = true; if (--holds === 0) armTimeout(); };
  };
  const handle = () => ({ pid, stop: () => stop("cancelled"), result, holdTimeout,
    /** Sends more input to an interactive process; false once its input is closed. */
    send: (data: string) => { if (finished || !options.interactive || !child?.stdin?.writable) return false; child.stdin.write(data); return true; },
    endInput: () => { if (options.interactive) child?.stdin?.end(); },
    write: (data: string | Buffer) => { if (!finished && terminal) terminal.write(data); },
    resize: (columns: number, rows: number) => { if (!finished && terminal && Number.isInteger(columns) && columns > 0 && Number.isInteger(rows) && rows > 0) terminal.resize(columns, rows); },
  });
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timeout); clearTimeout(escalation); clearTimeout(deadline);
    options.signal?.removeEventListener("abort", abort);
    if (spawned || closeConfirmed) emit({ type: closeConfirmed ? "closed" : "stop_unconfirmed", at: new Date().toISOString() });
    resolveResult({
      pid, cwd, spawned, startedAt, exitedAt, settledAt: new Date().toISOString(), exitCode, signal: exitSignal, closeConfirmed,
      processGroupGone: gone(), stdout: Buffer.concat(chunks.stdout).toString("utf8"), stderr: Buffer.concat(chunks.stderr).toString("utf8"),
      cancelled, timedOut, overflow, observerFailed, stopReason, stopSignal, escalated,
      diagnostics: { stdout: { bytes: sizes.stdout, hash: hashes.stdout.digest("hex") }, stderr: { bytes: sizes.stderr, hash: hashes.stderr.digest("hex") }, error: errorSummary },
    });
  };
  const send = (signal: "SIGTERM" | "SIGKILL") => {
    if (pid === null || gone()) return;
    try { process.kill(-pid, signal); stopSignal = signal; if (signal === "SIGKILL") escalated = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") rememberError(error); }
  };
  function stop(reason = "cancelled") {
    if (finished) return;
    // Cancellation/timeout remain true even when cleanup was already running.
    cancelled ||= reason === "cancelled"; timedOut ||= reason === "timeout";
    if (finished || stopReason) return;
    stopReason = reason;
    emit({ type: "stopping", at: new Date().toISOString(), reason });
    send("SIGTERM");
    escalation = setTimeout(() => {
      send("SIGKILL");
      // close may precede a grandchild's exit. Wait briefly for process-group
      // disappearance rather than releasing its permit on leader close alone.
      const check = () => {
        if (finished) return;
        if (closeConfirmed && gone()) { finish(); return; }
        deadline = setTimeout(check, 20);
      };
      check();
    }, grace);
    // A stuck/unverifiable descendant cannot hold this promise indefinitely;
    // the caller receives processGroupGone=false and must retain its permit.
    const hardDeadline = setTimeout(() => {
      child?.stdin?.destroy(); child?.stdout?.destroy(); child?.stderr?.destroy();
      finish();
    }, grace + 2000);
    result.then(() => clearTimeout(hardDeadline));
  }
  if (options.signal?.aborted) {
    cancelled = true; stopReason = "cancelled"; finish();
    return handle();
  }
  const output = (channel: "stdout" | "stderr", chunk: Buffer) => {
    if (finished) return;
    hashes[channel].update(chunk); sizes[channel] += chunk.length;
    if (sizes.stdout + sizes.stderr > limit) { overflow = true; stop("output_limit"); return; }
    kept += chunk.length; if (kept <= limit) chunks[channel].push(chunk);
    emit({ type: "output", at: new Date().toISOString(), channel, bytes: chunk.length });
    if (channel === "stdout") try { options.onStdout?.(chunk.toString("utf8")); }
    catch (error) { observerFailed = true; rememberError(error); stop("observer_error"); }
  };
  if (options.terminal) {
    const { columns, rows } = options.terminal;
    if (![columns, rows].every(n => Number.isInteger(n) && n > 0 && n <= 65535) || options.stdin !== undefined) throw new Error("invalid interactive terminal options");
    try {
      terminal = loadPty().spawn(options.command, options.args, { cwd, env: Object.fromEntries(Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), cols: columns, rows, encoding: "utf8" });
      pid = terminal.pid; spawned = true; startedAt = new Date().toISOString();
      terminal.onData(data => output("stdout", Buffer.from(data)));
      terminal.onExit(event => {
        exitCode = event.signal ? null : event.exitCode;
        exitSignal = Object.entries(os.constants.signals).find(([, value]) => value === event.signal)?.[0] as NodeJS.Signals | undefined ?? null;
        exitedAt = new Date().toISOString(); closeConfirmed = true;
        if (gone()) finish(); else stop("descendant_cleanup");
      });
      // node-pty 1.1.0 exposes native stream errors through its EventEmitter.
      (terminal as IPty & { on(event: "error", listener: (error: Error) => void): void }).on("error", error => { rememberError(error); stop("terminal_error"); });
      let pgid: string | undefined;
      try { pgid = execFileSync("/bin/ps", ["-p", String(pid), "-o", "pgid="], { encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] }).trim(); }
      catch (error) { if (!gone()) throw error; }
      if (pgid !== undefined && pgid !== String(pid)) throw new Error("PTY provider does not own its process group");
      queueMicrotask(() => emit({ type: "started", at: startedAt!, pid: pid! }));
    } catch (error) {
      rememberError(error);
      if (pid === null) { finish(); return handle(); }
      // A live PID is returned even on post-spawn failure so its caller binds
      // and reconciles the actual process instead of releasing as unspawned.
      stop("terminal_start_failed");
    }
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    armTimeout();
    return handle();
  }
  try {
    child = spawn(options.command, options.args, { cwd, env: options.env, detached: true, stdio: [options.stdio?.stdin ?? "pipe", options.stdio?.stdout ?? "pipe", options.stdio?.stderr ?? "pipe"] });
    pid = child.pid ?? null;
  } catch (error) { rememberError(error); finish(); return handle(); }
  child.on("spawn", () => {
    spawned = true; startedAt = new Date().toISOString();
    emit({ type: "started", at: startedAt, pid: pid! });
    if (stopReason) send("SIGTERM");
  });
  child.on("error", error => { rememberError(error); });
  child.on("exit", (code, signal) => {
    exitCode = code; exitSignal = signal; exitedAt = new Date().toISOString();
    if (!gone()) stop("descendant_cleanup");
  });
  child.on("close", (code, signal) => {
    exitCode = spawned ? code : null; exitSignal = signal; closeConfirmed = true;
    if (gone()) finish(); else stop("descendant_cleanup");
  });
  for (const channel of ["stdout", "stderr"] as const) child[channel]?.on("data", (chunk: Buffer) => {
    output(channel, chunk);
  });
  child.stdin?.on("error", error => { if ((error as NodeJS.ErrnoException).code !== "EPIPE") { rememberError(error); stop("stdin_error"); } });
  if (options.interactive) { if (options.stdin) child.stdin?.write(options.stdin); }
  else child.stdin?.end(options.stdin ?? "");
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  armTimeout();
  return handle();
}
