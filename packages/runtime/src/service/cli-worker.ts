import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { ConversationStorage } from "../conversations/storage.js";
import { ActivityError, createActivityJournal, type ActivityRequest } from "./activity.js";
import { prepareActivityArtifactRevealPath, readActivityArtifact, readActivityArtifactBase64, readActivityAttachmentPreview } from "./artifacts.js";
import { startInvocationProcess, type InvocationProcessResult } from "../invocations/process.js";
import { assertNoLegacyWriters, inspectLegacyWriters } from "../invocations/legacy-writers.js";
import type { RuntimeCliWorkerCommand, RuntimeCliWorkerResult, RuntimeWorkImpact } from "./types.js";

const ROUTE = "/api/v1/service/cli/dispatch";
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024;
const COMMAND_ARGS: Record<RuntimeCliWorkerCommand, string[]> = {
  call: ["call"],
  "run.create": ["run", "create"], "run.dispatch": ["run", "dispatch"], "run.retry": ["run", "retry"], "run.resume": ["run", "resume"],
  "run.attach": ["run", "attach"], "run.prompt": ["run", "prompt"], "run.status": ["run", "status"], "run.events": ["run", "events"],
  "run.validate": ["run", "validate"], "run.artifacts": ["run", "artifacts"],
  "release-check.summary": ["release-check", "summary"], "calls.mark": ["calls", "mark"], "calls.select": ["calls", "select"],
};
export interface RuntimeCliWorkerOptions {
  authorityRoot?: string;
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
interface WorkerRequest extends ActivityRequest {}
interface RunningWorker {
  stop(): void;
  result: Promise<InvocationProcessResult>;
}
interface WorkerOwnership {
  workspace: string;
  process: RunningWorker;
  outcome?: InvocationProcessResult;
  stopRequested?: boolean;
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
  if (Object.keys(input).some(key => !["command", "args", "cwd", "configPath", "requestId", "conversationId", "workItemId"].includes(key))) throw new Error("Runtime CLI worker request contains unsupported fields.");
  for (const key of ["requestId", "conversationId", "workItemId"]) if (input[key] !== undefined && (typeof input[key] !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(input[key] as string))) throw new Error(`Invalid ${key}.`);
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
    requestId: input.requestId as string | undefined ?? randomUUID(),
    ...(input.conversationId ? { conversationId: input.conversationId as string } : {}),
    ...(input.workItemId ? { workItemId: input.workItemId as string } : {}),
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
function spawnBounded(options: RuntimeCliWorkerOptions, request: WorkerRequest, authority?: string, recordId?: string): RunningWorker {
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
  delete env.AGENTMESH_ACTIVITY_AUTHORITY;
  delete env.AGENTMESH_CALL_ID;
  if (authority) env.AGENTMESH_ACTIVITY_AUTHORITY = authority;
  if (recordId) env.AGENTMESH_CALL_ID = recordId;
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
  const store = options.authorityRoot ? new ConversationStorage({ root: options.authorityRoot }) : undefined;
  const journal = options.authorityRoot ? createActivityJournal(options.authorityRoot) : undefined;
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
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const recordsRoute = /^\/api\/v1\/(calls|runs)(?:\/([A-Za-z0-9._-]+))?$/.exec(url.pathname);
      const artifactRoute = /^\/api\/v1\/(calls|runs)\/([A-Za-z0-9._-]+)\/artifacts$/.exec(url.pathname);
      if (artifactRoute && request.method === "GET" && journal && store) {
        const workspaceId = url.searchParams.get("workspaceId"), relative = url.searchParams.get("path");
        if (!workspaceId || !relative) { json(response, 400, { code: "INVALID_ARTIFACT" }); return true; }
        const kind = artifactRoute[1] === "calls" ? "call" : "run";
        const records = await journal.records(kind, workspaceId, artifactRoute[2]);
        if (!records.length) { json(response, 404, { code: "NOT_FOUND" }); return true; }
        try {
          const authority = await store.activityRoot(workspaceId);
          if (url.searchParams.get("locate") === "1") {
            json(response, 200, { path: prepareActivityArtifactRevealPath(authority, kind, artifactRoute[2], relative) });
            return true;
          }
          if (url.searchParams.get("preview") === "1") {
            json(response, 200, await readActivityAttachmentPreview(authority, kind, artifactRoute[2], relative, {
              name: url.searchParams.get("name") ?? undefined,
              mimeType: url.searchParams.get("mimeType") ?? undefined,
            }));
            return true;
          }
          json(response, 200, url.searchParams.get("encoding") === "base64"
          ? readActivityArtifactBase64(authority, kind, artifactRoute[2], relative)
          : readActivityArtifact(authority, kind, artifactRoute[2], relative, { full: url.searchParams.get("full") === "1" })); }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          const invalid = error instanceof Error && error.message === "INVALID_ARTIFACT";
          const status = code === "ENOENT" ? 404 : invalid ? 400 : 500;
          json(response, status, { code: status === 404 ? "NOT_FOUND" : status === 400 ? "INVALID_ARTIFACT" : "ARTIFACT_READ_FAILED" });
        }
        return true;
      }
      if (recordsRoute && request.method === "GET" && journal) {
        const records = await journal.records(recordsRoute[1] === "calls" ? "call" : "run", url.searchParams.get("workspaceId") ?? undefined, recordsRoute[2]);
        json(response, recordsRoute[2] && !records.length ? 404 : 200, recordsRoute[2] && !records.length ? { code: "NOT_FOUND" } : { records }); return true;
      }
      if (recordsRoute && request.method === "DELETE" && journal) {
        const workspaceId = url.searchParams.get("workspaceId"), recordId = recordsRoute[2];
        if (!workspaceId || !recordId) { json(response, 400, { code: "INVALID_ACTIVITY" }); return true; }
        const kind = recordsRoute[1] === "calls" ? "call" : "run";
        try {
          await journal.remove(kind, workspaceId, recordId);
          json(response, 200, { deleted: true, kind, id: recordId, workspaceId });
        } catch (error) {
          const code = error instanceof ActivityError ? error.code : "DELETE_FAILED";
          json(response, code === "ACTIVITY_NOT_FOUND" ? 404 : code === "ACTIVITY_RUNNING" ? 409 : 400, { code });
        }
        return true;
      }
      if (![ROUTE, "/api/v1/calls/execute", "/api/v1/runs/execute"].includes(url.pathname)) return false;
      if (request.method !== "POST") { json(response, 405, { error: "Method not allowed." }); return true; }
      if (stopping) { json(response, 503, { error: "Runtime service is draining." }); return true; }
      let command: WorkerRequest;
      try {
        const body = await requestBody(request);
        command = parseRequest(body.value, body.bytes);
        if (url.pathname === "/api/v1/calls/execute" && command.command !== "call" && !command.command.startsWith("calls.") || url.pathname === "/api/v1/runs/execute" && (command.command === "call" || command.command.startsWith("calls."))) throw new Error("Command route scope mismatch.");
      } catch (error) {
        json(response, 400, { error: error instanceof Error ? error.message : "Invalid worker request." }); return true;
      }
      try { await (options.assertNoLegacyWriters ?? (workspace => assertNoLegacyWriters({ workspace })))(command.cwd); }
      catch { json(response, 409, { error: "Legacy writer evidence blocks this workspace execution." }); return true; }
      if (stopping) { json(response, 503, { error: "Runtime service is draining." }); return true; }
      const dispatch = async (command: WorkerRequest, authority?: string, recordId?: string): Promise<RuntimeCliWorkerResult> => {
        if (stopping) throw new ActivityError("NOT_SPAWNED");
        const id = randomUUID(), worker: WorkerOwnership = {
          workspace: command.cwd,
          process: (() => {
            // This non-PTY entry point throws only before a process handle exists.
            // Once a handle exists, its result carries the real spawn/exit evidence.
            try { return spawnBounded({ ...options, entrypoint }, command, authority, recordId); }
            catch { throw new ActivityError("NOT_SPAWNED"); }
          })(),
        };
        workers.set(id, worker);
        const result = await worker.process.result;
        worker.outcome = result;
        if (result.closeConfirmed && result.processGroupGone) await releaseCompleted(worker.workspace);
        const cancelled = worker.stopRequested === true;
        const confirmed = result.closeConfirmed && result.processGroupGone && !workers.has(id);
        return cancelled ? {
          stdout: JSON.stringify({ status: confirmed ? "cancelled" : "unknown", code: confirmed ? "SERVICE_STOPPED" : "WAITING_RECONCILE" }) + "\n",
          stderr: "", exitCode: confirmed ? 130 : 1, truncated: false,
          status: confirmed ? "cancelled" : "unknown", code: confirmed ? "SERVICE_STOPPED" : "WAITING_RECONCILE",
      } : { ...publicResult(result), status: confirmed ? "completed" : "unknown", ...(confirmed ? {} : { code: "WAITING_RECONCILE" }) };
      };
      try {
        const readOnly = ["run.status", "run.events", "run.prompt", "run.validate", "run.artifacts", "release-check.summary"].includes(command.command);
        let result: RuntimeCliWorkerResult;
        if (journal && !readOnly) result = await journal.execute(command, dispatch);
        else {
          const workspace = await store?.openWorkspace(command.cwd);
          const authority = workspace ? await store!.activityRoot(workspace.id) : undefined;
          result = await dispatch(command, authority);
          if (authority && workspace) {
            const ref = `agentmesh-artifact:${workspace.id}`;
            const relative = path.relative(command.cwd, authority);
            result = { ...result, stdout: result.stdout.replaceAll(authority, ref).replaceAll(relative, ref), stderr: result.stderr.replaceAll(authority, ref).replaceAll(relative, ref) };
            if (command.command === "run.prompt") result.stdout += `\nPrivate artifacts: agentmesh run read ${command.args[0]} --workspace-id ${workspace.id} --path <relative-artifact>\n`;
          }
        }
        json(response, 200, result);
      } catch (error) {
        if (error instanceof ActivityError) json(response, 409, { code: error.code });
        else throw error;
      }
      return true;
    },
    async stop() {
      stopping = true;
      const current = [...workers.values()];
      for (const worker of current) { worker.stopRequested = true; worker.process.stop(); }
      await Promise.all(current.map(async worker => { worker.outcome = await worker.process.result; }));
      for (const workspace of new Set(current.map(worker => worker.workspace))) await releaseCompleted(workspace);
      if (workers.size) {
        throw new Error("CLI worker shutdown remains unconfirmed; runtime owner retained.");
      }
    },
  };
}
