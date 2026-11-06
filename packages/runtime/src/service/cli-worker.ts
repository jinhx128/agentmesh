import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { startInvocationProcess, type InvocationProcessResult } from "../invocations/process.js";
import { assertNoLegacyWriters, inspectLegacyWriters } from "../invocations/legacy-writers.js";
import type { RuntimeCliWorkerCommand, RuntimeCliWorkerResult, RuntimeWorkImpact } from "./types.js";

const ROUTE = "/api/v1/service/cli/dispatch";
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024;
const COMMAND_ARGS: Record<RuntimeCliWorkerCommand, string[]> = {
  call: ["call"],
  run: ["run"],
  "flow.run": ["flow", "run"],
  "flow.dispatch": ["flow", "dispatch"],
  "flow.retry": ["flow", "retry"],
  "flow.resume": ["flow", "resume"],
  "flow.attach": ["flow", "attach"],
  "flow.prompt": ["flow", "prompt"],
  "calls.mark": ["calls", "mark"],
  "calls.select": ["calls", "select"],
};

export interface RuntimeCliWorkerOptions {
  entrypoint: string;
  assertNoLegacyWriters?: (workspace: string) => void | Promise<void>;
  /** Trusted post-exit check for detached provider groups and unresolved permits. */
  canReleaseWorkspace?: (workspace: string) => boolean | Promise<boolean>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  killGraceMs?: number;
}
export interface RuntimeCliWorkerHandler {
  handle(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse): Promise<boolean>;
  stop(): Promise<void>;
  activeCount(): number;
  inspectImpact(): RuntimeWorkImpact;
}
interface WorkerRequest { command: RuntimeCliWorkerCommand; args: string[]; cwd: string; configPath?: string }
interface RunningWorker {
  stop(): void;
  result: Promise<InvocationProcessResult>;
}
interface WorkerOwnership {
  workspace: string;
  process: RunningWorker;
  outcome?: InvocationProcessResult;
}

function canonicalFile(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !path.isAbsolute(value)) throw new Error(`${name} must be an absolute path.`);
  const actual = realpathSync(value);
  if (actual !== value || !lstatSync(actual).isFile()) throw new Error(`${name} must be a canonical regular file.`);
  return actual;
}
function parseRequest(value: unknown, byteLength: number): WorkerRequest {
  if (byteLength > MAX_REQUEST_BYTES || !value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid runtime CLI worker request.");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !["command", "args", "cwd", "configPath"].includes(key))) throw new Error("Runtime CLI worker request contains unsupported fields.");
  const command = input.command;
  if (typeof command !== "string" || !Object.hasOwn(COMMAND_ARGS, command)) throw new Error("Runtime CLI command is not allowlisted.");
  if (!Array.isArray(input.args) || input.args.length > 256 || !input.args.every(argument => typeof argument === "string" && Buffer.byteLength(argument) <= 512 * 1024)) {
    throw new Error("Runtime CLI arguments are invalid.");
  }
  if (input.args.some(argument => argument.includes("\0"))) throw new Error("Runtime CLI arguments are invalid.");
  if (typeof input.cwd !== "string" || !path.isAbsolute(input.cwd)) throw new Error("Runtime CLI cwd must be an absolute path.");
  const cwd = realpathSync(input.cwd);
  if (cwd !== input.cwd || !lstatSync(cwd).isDirectory()) throw new Error("Runtime CLI cwd must be a canonical workspace directory.");
  return {
    command: command as RuntimeCliWorkerCommand,
    args: input.args as string[],
    cwd,
    ...(input.configPath === undefined ? {} : { configPath: canonicalFile(input.configPath, "Runtime CLI configPath")! }),
  };
}
function requestBody(request: import("node:http").IncomingMessage): Promise<{ value: unknown; bytes: number }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0, settled = false;
    request.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_REQUEST_BYTES && !settled) { settled = true; reject(new Error("Runtime CLI worker request exceeds the size limit."));  }
      else if (!settled) chunks.push(chunk);
    });
    request.once("error", reject);
    request.once("end", () => {
      if (settled) return;
      try { resolve({ value: JSON.parse(Buffer.concat(chunks).toString("utf8")), bytes }); }
      catch { reject(new Error("Runtime CLI worker request must be valid JSON.")); }
    });
  });
}
function json(response: import("node:http").ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}
function spawnBounded(options: RuntimeCliWorkerOptions, request: WorkerRequest): RunningWorker {
  // Recheck paths after the asynchronous legacy-owner inspection.
  if (realpathSync(request.cwd) !== request.cwd || !lstatSync(request.cwd).isDirectory()) throw new Error("Runtime CLI workspace identity changed.");
  canonicalFile(options.entrypoint, "Runtime CLI worker entrypoint");
  canonicalFile(request.configPath, "Runtime CLI configPath");
  const cliArgs = [...(request.configPath ? ["--config", request.configPath] : []), ...COMMAND_ARGS[request.command], ...request.args];
  const env: NodeJS.ProcessEnv = { ...process.env, AGENTMESH_RUNTIME_WORKER: "1" };
  // Runtime service discovery/control configuration is never inherited by CLI
  // workers; only the server has authority to dispatch and stop sibling work.
  delete env.AGENTMESH_RUNTIME_DIRECTORY;
  delete env.AGENTMESH_RUNTIME_WORKER_ENTRYPOINT;
  return startInvocationProcess({
    command: process.execPath, args: [options.entrypoint, ...cliArgs],
    cwd: request.cwd, env, timeoutMs: options.timeoutMs ?? 30 * 60_000,
    maxOutputBytes: options.maxOutputBytes ?? MAX_OUTPUT_BYTES,
    killGraceMs: options.killGraceMs ?? 1500,
  });
}
function publicResult(result: InvocationProcessResult): RuntimeCliWorkerResult {
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, truncated: result.overflow };
}

export function createRuntimeCliWorkerHandler(options: RuntimeCliWorkerOptions): RuntimeCliWorkerHandler {
  if ([options.timeoutMs ?? 30 * 60_000, options.maxOutputBytes ?? MAX_OUTPUT_BYTES, options.killGraceMs ?? 1500]
    .some(limit => !Number.isSafeInteger(limit) || limit < 1)) throw new Error("Invalid runtime CLI worker limits.");
  if ((options.maxOutputBytes ?? MAX_OUTPUT_BYTES) > MAX_OUTPUT_BYTES) throw new Error("Runtime CLI worker output limit is too large.");
  if (!options.entrypoint) throw new Error("Runtime CLI worker entrypoint is required.");
  const entrypoint = canonicalFile(options.entrypoint, "Runtime CLI worker entrypoint")!;
  const workers = new Map<string, WorkerOwnership>();
  const canReleaseWorkspace = options.canReleaseWorkspace
    ?? (async (workspace: string) => (await inspectLegacyWriters({ workspace })).blockers.length === 0);
  const releaseCompleted = async (workspace: string): Promise<boolean> => {
    // A worker owns only its own process group. Provider invocations may have
    // separate detached groups, whose durable permits require another check.
    let safe = false;
    try { safe = await canReleaseWorkspace(workspace); }
    catch { return false; }
    if (!safe) return false;
    for (const [id, worker] of workers) {
      if (worker.workspace === workspace && worker.outcome?.closeConfirmed && worker.outcome.processGroupGone) workers.delete(id);
    }
    return true;
  };
  let stopping = false;
  return {
    activeCount: () => workers.size,
    inspectImpact() {
      const roots = new Map<string, RuntimeWorkImpact["workspaces"][number]>();
      for (const worker of workers.values()) {
        let root = roots.get(worker.workspace);
        if (!root) { root = { path: worker.workspace, activeCalls: 0, unknownCalls: 0 }; roots.set(worker.workspace, root); }
        if (worker.outcome) root.unknownCalls++; else root.activeCalls++;
      }
      const workspaces = [...roots.values()];
      return { workspaces, activeCalls: workspaces.reduce((n, w) => n + w.activeCalls, 0), unknownCalls: workspaces.reduce((n, w) => n + w.unknownCalls, 0) };
    },
    async handle(request, response) {
      if (request.url?.split("?", 1)[0] !== ROUTE) return false;
      if (request.method !== "POST") { json(response, 405, { error: "Method not allowed." }); return true; }
      if (stopping) { json(response, 503, { error: "Runtime service is draining." }); return true; }
      let command: WorkerRequest;
      try {
        const body = await requestBody(request);
        command = parseRequest(body.value, body.bytes);
      } catch (error) {
        json(response, 400, { error: error instanceof Error ? error.message : "Invalid worker request." }); return true;
      }
      try { await (options.assertNoLegacyWriters ?? (workspace => assertNoLegacyWriters({ workspace })))(command.cwd); }
      catch { json(response, 409, { error: "Legacy writer evidence blocks this workspace execution." }); return true; }
      if (stopping) { json(response, 503, { error: "Runtime service is draining." }); return true; }
      const id = randomUUID(), worker: WorkerOwnership = {
        workspace: command.cwd,
        process: spawnBounded({ ...options, entrypoint }, command),
      };
      workers.set(id, worker);
      const result = await worker.process.result;
      worker.outcome = result;
      if (result.closeConfirmed && result.processGroupGone) await releaseCompleted(worker.workspace);
      json(response, 200, publicResult(result));
      return true;
    },
    async stop() {
      stopping = true;
      const current = [...workers.values()];
      for (const worker of current) worker.process.stop();
      await Promise.all(current.map(async worker => { worker.outcome = await worker.process.result; }));
      for (const workspace of new Set(current.map(worker => worker.workspace))) await releaseCompleted(workspace);
      if (workers.size) {
        throw new Error("CLI worker shutdown remains unconfirmed; runtime owner retained.");
      }
    },
  };
}
