import { parseStudioDesktopArgs } from "./options.js";
import {
  redactStudioUrlForLog,
  serializeStudioDesktopLaunchEvent,
  startStudioDesktopHost,
  type StartedStudioDesktopHost,
} from "./host.js";

const rawArgs = process.argv.slice(2);
const launchJson = rawArgs.includes("--launch-json");
const STARTUP_TIMEOUT_MS = 30_000;
let startupTimeout: NodeJS.Timeout | undefined;
try {
  const options = parseStudioDesktopArgs(rawArgs.filter(arg => arg !== "--launch-json"));
  // The parser stays attached while startup runs so commands following the
  // handshake in the same pipe chunk cannot be lost.
  const input = launchJson ? desktopInput() : undefined;
  // A hung host start must not leave the window on its splash forever; the Desktop
  // supervisor only relaunches after this process exits.
  startupTimeout = setTimeout(() => {
    reportError(new Error("Timed out starting the AgentMesh App Server."));
    exitAfterFailure();
  }, STARTUP_TIMEOUT_MS);
  startupTimeout.unref();
  const launchToken = await input?.token;
  const cursorFile = launchJson && process.platform === "darwin" && process.env.AGENTMESH_DOCK_CURSOR_FILE;
  const dockBadge = cursorFile ? { cursorFile, display: (unread: number) => console.log(JSON.stringify({ event: "agentmesh_dock_badge", unread })),
    // The shell shows a system notification and bounces the Dock icon when its window is not in front.
    attention: (notice: { id: string; title: string; body: string }) => console.log(JSON.stringify({ event: "agentmesh_attention", id: notice.id, title: notice.title, body: notice.body })) } : undefined;
  const started = await startStudioDesktopHost({ ...options, dockBadge, ...(launchToken ? { token: launchToken } : {}) });
  clearTimeout(startupTimeout);
  if (input) {
    console.log(serializeStudioDesktopLaunchEvent(started));
    input.attach(started);
  } else {
    console.log(`AgentMesh Desktop Studio: ${redactStudioUrlForLog(started.webviewUrl)}`);
    console.log(`Workspace: ${started.workspace}`);
    console.log(`Studio Assets: ${started.assetDir}`);
    console.log("Press Ctrl+C to detach the Desktop UI.");
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
    process.stdin.pause();
    void started.stop().then(() => process.stdin.destroy()).catch(reportError);
  });
} catch (error) { clearTimeout(startupTimeout); reportError(error); exitAfterFailure(); }

function exitAfterFailure(): void {
  process.exitCode = 1;
  // The launch handshake resumes stdin, which alone keeps the event loop alive.
  process.stdin.destroy();
  // A pending host start may still hold handles; a failed launch must exit.
  setTimeout(() => process.exit(1), 250).unref();
}

function reportError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(launchJson ? JSON.stringify({ schema_version: 1, event: "agentmesh_studio_error", message }) : message);
  process.exitCode = 1;
}
function desktopInput() {
  let buffer = "", handshakeRead = false, ended = false, failed = false;
  let desiredVisible = true;
  let host: StartedStudioDesktopHost | undefined;
  let sequence = Promise.resolve();
  let resolveToken!: (token: string) => void, rejectToken!: (error: Error) => void;
  const token = new Promise<string>((resolve, reject) => { resolveToken = resolve; rejectToken = reject; });
  const timeout = setTimeout(() => fail("Timed out waiting for Desktop launch handshake."), 5000);
  const queue = (operation: () => Promise<void>) => { sequence = sequence.then(operation).catch(reportError); };
  const detach = () => { if (host) queue(() => host!.stop()); };
  const fail = (message: string) => {
    if (failed) return;
    failed = true;
    clearTimeout(timeout);
    if (!handshakeRead) rejectToken(new Error(message));
    else { reportError(new Error(message)); detach(); }
    process.stdin.pause();
  };
  const line = (value: string) => {
    if (failed) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(value);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.schema_version !== 1) throw new Error();
    } catch { fail("Invalid Desktop input JSON."); return; }
    if (!handshakeRead) {
      if (typeof parsed.studio_token !== "string" || !parsed.studio_token.trim() || Buffer.byteLength(parsed.studio_token) > 4096) {
        fail("Invalid Desktop launch handshake."); return;
      }
      handshakeRead = true; clearTimeout(timeout); resolveToken(parsed.studio_token); return;
    }
    if (Object.keys(parsed).sort().join(",") !== "schema_version,type,visible" || parsed.type !== "visibility" || typeof parsed.visible !== "boolean") {
      fail("Unsupported Desktop input command."); return;
    }
    desiredVisible = parsed.visible;
    if (host) { const visible = desiredVisible; queue(() => host!.setVisible(visible)); }
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const content = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      if (Buffer.byteLength(content) > 8192) { fail("Desktop input line is too large."); return; }
      if (content.trim()) line(content);
    }
    if (Buffer.byteLength(buffer) > 8192) fail("Desktop input line is too large.");
  });
  process.stdin.once("end", () => {
    if (buffer.trim() && !failed) line(buffer);
    ended = true;
    if (!handshakeRead && !failed) fail("Desktop launch handshake was missing.");
    detach();
  });
  process.stdin.once("error", () => fail("Desktop parent input failed."));
  process.stdin.resume();
  return {
    token,
    attach(started: StartedStudioDesktopHost) {
      host = started;
      if (ended || failed) detach();
      else queue(() => started.setVisible(desiredVisible));
    },
  };
}
