import { spawn } from "node:child_process";

const MAX_OUTPUT_BYTES = 1024 * 1024;

export interface AsyncCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export interface AsyncCommandOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  input?: string;
  timeoutMs: number;
  windowsHide?: boolean;
}

/** Non-blocking counterpart of spawnSync with the same timeout/error semantics. */
export function runCommandAsync(command: string[], options: AsyncCommandOptions): Promise<AsyncCommandResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    const terminate = (signal: NodeJS.Signals) => {
      if (!child) return;
      if (child.pid && process.platform !== "win32") {
        try { process.kill(-child.pid, signal); return; } catch { /* fall back to the direct child */ }
      }
      try { child.kill(signal); } catch { /* already exited */ }
    };
    const timeoutError = () => Object.assign(new Error(`spawn ${command[0]} ETIMEDOUT`), { code: "ETIMEDOUT" });
    const finish = (result: AsyncCommandResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };
    try {
      child = spawn(command[0], command.slice(1), {
        env: options.env,
        cwd: options.cwd,
        stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        windowsHide: options.windowsHide ?? true,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      resolve({ status: null, stdout: "", stderr: "", error: error instanceof Error ? error : new Error(String(error)) });
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      terminate("SIGTERM");
      killTimer = setTimeout(() => {
        terminate("SIGKILL");
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        child?.stdin?.destroy();
        finish({ status: null, stdout, stderr, error: timeoutError() });
      }, 1000);
    }, options.timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    const appendOutput = (stream: "stdout" | "stderr", chunk: string) => {
      if (settled) return;
      const bytes = (stream === "stdout" ? stdoutBytes : stderrBytes) + Buffer.byteLength(chunk);
      if (bytes > MAX_OUTPUT_BYTES) {
        terminate("SIGKILL");
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        finish({
          status: null,
          stdout,
          stderr,
          error: Object.assign(new Error(`spawn ${command[0]} ENOBUFS`), { code: "ENOBUFS" }),
        });
        return;
      }
      if (stream === "stdout") { stdoutBytes = bytes; stdout += chunk; } else { stderrBytes = bytes; stderr += chunk; }
    };
    child.stdout?.on("data", chunk => appendOutput("stdout", String(chunk)));
    child.stderr?.on("data", chunk => appendOutput("stderr", String(chunk)));
    // The child can exit before consuming stdin or when it is destroyed on timeout; an EPIPE or
    // ERR_STREAM_DESTROYED emitted by stdin must never become an uncaught stream error.
    child.stdin?.on("error", () => {});
    child.once("error", (error) => {
      finish({ status: null, stdout, stderr, error });
    });
    child.once("close", (code) => {
      if (timedOut) {
        finish({ status: null, stdout, stderr, error: timeoutError() });
        return;
      }
      finish({ status: code, stdout, stderr });
    });
    if (options.input !== undefined) {
      child.stdin?.end(options.input);
    }
  });
}
