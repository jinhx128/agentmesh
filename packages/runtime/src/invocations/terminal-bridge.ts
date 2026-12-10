import { createHash } from "node:crypto";
import { fstatSync } from "node:fs";
import { isatty, ReadStream } from "node:tty";
import type { LegacyInvocationRequest } from "./legacy-call.js";
import { storageDirectory } from "../fs/transactions.js";

type TerminalHandle = { write(data: string | Buffer): void; resize(columns: number, rows: number): void };
/** One terminal stream is meaningful only for inherited, interactive stdio.
 * Captured output and prompt-pipe invocations retain separate ordinary pipes. */
export function createTerminalBridge(request: LegacyInvocationRequest, registry: string) {
  const fd = request.stdio.stdin === "inherit" ? 0 : request.stdio.stdin;
  if (process.platform === "win32" || typeof fd !== "number" || request.stdin !== undefined || request.captureStdout
    || request.stdio.stdout !== "inherit" || request.stdio.stderr !== "inherit" || !isatty(fd) || !isatty(1) || !isatty(2)) return null;
  const stat = fstatSync(fd), key = createHash("sha256").update(`${stat.dev}:${stat.rdev}:${stat.ino}`).digest("hex");
  const resource = storageDirectory(registry, ["terminals", key], true);
  const controller = new AbortController();
  let input: ReadStream | undefined, handle: TerminalHandle | undefined, polling: ReturnType<typeof setInterval> | undefined;
  let wasRaw = false, wasPaused = true, pending: Buffer[] = [], pendingBytes = 0, size = "";
  const dimensions = () => ({ columns: process.stdout.columns || 80, rows: process.stdout.rows || 24 });
  const resize = () => {
    try { const { columns, rows } = dimensions(); const next = `${columns}:${rows}`; if (size !== next) { size = next; handle?.resize(columns, rows); } }
    catch { controller.abort(); }
  };
  const fail = () => controller.abort();
  const receive = (data: Buffer | string) => {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    // Both keys end this managed invocation; never leave a stopped provider
    // holding a write permit while the shell appears available for new work.
    if (bytes.includes(3) || bytes.includes(26)) { controller.abort(); return; }
    if (handle) { try { handle.write(bytes); } catch { fail(); } }
    else { pendingBytes += bytes.length; if (pendingBytes > 65536) fail(); else pending.push(bytes); }
  };
  return {
    resource, signal: controller.signal, terminal: dimensions(),
    open() {
      input = fd === 0 ? process.stdin : new ReadStream(fd);
      wasRaw = request.terminalInputWasRaw ?? input.isRaw; wasPaused = input.isPaused();
      input.setRawMode(true); input.on("data", receive); input.on("error", fail); input.on("end", fail); input.resume();
    },
    attach(next: TerminalHandle) {
      handle = next;
      for (const data of pending) handle.write(data);
      pending = []; pendingBytes = 0;
      resize(); process.stdout.on("resize", resize);
      polling = setInterval(resize, 250); polling.unref();
    },
    output(text: string) { process.stdout.write(text); },
    close() {
      clearInterval(polling); process.stdout.off("resize", resize);
      pending = []; handle = undefined;
      if (input) {
        const stream = input;
        input = undefined;
        stream.off("data", receive); stream.off("error", fail); stream.off("end", fail);
        try { stream.setRawMode(Boolean(wasRaw)); }
        finally { if (fd !== 0) stream.destroy(); else if (wasPaused) stream.pause(); }
      }
    },
  };
}
