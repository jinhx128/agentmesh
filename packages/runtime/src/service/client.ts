import { spawn } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { compatible, endpointFor, missing, ownerState, readOwner, readWriter, runtimeDirectory, writerMatches } from "./storage.js";
import { RUNTIME_DATA_VERSION, RUNTIME_PROTOCOL_VERSION, type EnsureRuntimeServiceOptions, type RuntimeCliWorkerCommand, type RuntimeCliWorkerResult, type RuntimeOwnerRecord, type RuntimeServiceEndpoint, type RuntimeServiceLocation, type RuntimeServiceScope, type RuntimeServiceStatus } from "./types.js";

export function runtimeServiceHeaders(endpoint: RuntimeServiceEndpoint): Record<string, string> {
  return {
    authorization: `Bearer ${endpoint.token}`,
    "content-type": "application/json",
    "x-agentmesh-instance-id": endpoint.instanceId,
    "x-agentmesh-epoch": String(endpoint.epoch),
    "x-agentmesh-protocol-version": String(endpoint.protocolVersion),
    "x-agentmesh-data-version": String(endpoint.dataVersion),
  };
}
function duration(value: number | undefined): number {
  const timeout = value ?? 5000;
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("Invalid runtime request timeout.");
  return Math.max(1, Math.min(0xffffffff, Math.ceil(timeout)));
}
function sameIdentity(value: Record<string, unknown>, endpoint: RuntimeServiceEndpoint): boolean {
  return value.instanceId === endpoint.instanceId && value.epoch === endpoint.epoch
    && value.protocolVersion === endpoint.protocolVersion && value.dataVersion === endpoint.dataVersion;
}
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** The request was sent in full but its answer never came back, so whether the work ran is not known. */
export class RuntimeOutcomeUnknownError extends Error {
  constructor(message: string, options?: { cause?: unknown }) { super(message, options); this.name = "RuntimeOutcomeUnknownError"; }
}
/** One request over node:http, for calls whose answer comes only when their work ends. Node's built-in fetch gives up on a request
 * that has no response headers after 300 s, so a long call was reported as failed while it kept running; node:http has no such
 * limit and the caller's signal is the only deadline. One connection per request. The identity headers are checked before any of
 * the body is read, and a redirect is refused. Failures after the request was sent are reported as an unknown outcome. */
function exchange(url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }, endpoint: RuntimeServiceEndpoint): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    let sent = false;
    const headers = init.body === undefined ? init.headers : { ...init.headers, "content-length": String(Buffer.byteLength(init.body)) };
    // A deadline reports itself (TimeoutError), as it did through fetch, rather than as a generic abort or reset.
    const lost = (error: unknown) => {
      const cause = init.signal.aborted ? init.signal.reason ?? error : error;
      return sent ? new RuntimeOutcomeUnknownError(`Runtime connection lost before the answer arrived: ${cause instanceof Error ? cause.message : String(cause)}`, { cause }) : cause;
    };
    const request = http.request(url, { method: init.method, headers, agent: false, signal: init.signal }, response => {
      const status = response.statusCode ?? 0, received = response.headers;
      const fail = (error: Error) => { response.destroy(); reject(error); };
      if (status >= 300 && status < 400) return fail(new Error("Runtime request was redirected."));
      if (received["x-agentmesh-instance-id"] !== endpoint.instanceId || received["x-agentmesh-epoch"] !== String(endpoint.epoch)
          || received["x-agentmesh-protocol-version"] !== String(endpoint.protocolVersion) || received["x-agentmesh-data-version"] !== String(endpoint.dataVersion)) {
        return fail(new Error("Runtime identity handshake mismatch."));
      }
      // Bound discovery/control response parsing even if the port was reused.
      const chunks: Buffer[] = [];
      let length = 0;
      response.on("data", (chunk: Buffer) => {
        length += chunk.byteLength;
        if (length > MAX_RESPONSE_BYTES) return fail(new Error("Runtime response exceeds the size limit."));
        chunks.push(chunk);
      });
      response.once("end", () => resolve({ status, body: Buffer.concat(chunks) }));
      response.once("error", error => reject(lost(error)));
      response.once("close", () => { if (!response.complete) reject(lost(new Error("Runtime response ended early."))); });
    });
    request.once("finish", () => { sent = true; });
    request.once("error", error => reject(lost(error)));
    request.end(init.body);
  });
}
export async function requestRuntimeService<T = any>(endpoint: RuntimeServiceEndpoint, options: {
  path: string; method?: string; body?: unknown; timeoutMs?: number; foreignVersion?: boolean;
  /** For a call that answers only when its work ends; it must not run on fetch's fixed 300 s wait for response headers. */
  longRunning?: boolean;
}): Promise<T> {
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(endpoint.url) || new URL(endpoint.url).origin !== endpoint.url
      || !options.path.startsWith("/") || options.path.startsWith("//") || options.path.includes("#") || options.path.includes("\\")
      || new URL(`${endpoint.url}${options.path}`).origin !== endpoint.url) {
    throw new Error("Runtime requests require a literal loopback origin and relative route.");
  }
  // Only stopping an owner of another version may talk to it; the endpoint still mirrors its record.
  if (!options.foreignVersion && (endpoint.protocolVersion !== RUNTIME_PROTOCOL_VERSION || endpoint.dataVersion !== RUNTIME_DATA_VERSION)) throw new Error("Runtime service version mismatch.");
  if (options.longRunning) {
    const { status, body } = await exchange(`${endpoint.url}${options.path}`, {
      method: options.method ?? "GET", headers: runtimeServiceHeaders(endpoint),
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(duration(options.timeoutMs)),
    }, endpoint);
    const result = JSON.parse(body.toString("utf8"));
    if (status < 200 || status >= 300) throw new Error(`Runtime request rejected (${status})${typeof result.code === "string" ? `: ${result.code}` : ""}.`);
    return result as T;
  }
  const response = await fetch(`${endpoint.url}${options.path}`, {
    method: options.method ?? "GET", headers: runtimeServiceHeaders(endpoint),
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(duration(options.timeoutMs)), redirect: "error",
  });
  if (response.headers.get("x-agentmesh-instance-id") !== endpoint.instanceId
      || response.headers.get("x-agentmesh-epoch") !== String(endpoint.epoch)
      || response.headers.get("x-agentmesh-protocol-version") !== String(endpoint.protocolVersion)
      || response.headers.get("x-agentmesh-data-version") !== String(endpoint.dataVersion)) {
    await response.body?.cancel();
    throw new Error("Runtime identity handshake mismatch.");
  }
  // Bound discovery/control response parsing even if the port was reused.
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Runtime response body is missing.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 4 * 1024 * 1024) throw new Error("Runtime response exceeds the size limit.");
      chunks.push(value);
    }
    const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!response.ok) throw new Error(`Runtime request rejected (${response.status})${typeof result.code === "string" ? `: ${result.code}` : ""}.`);
    return result as T;
  } finally { await reader.cancel().catch(() => {}); }
}
function discovery(options: RuntimeServiceLocation): RuntimeOwnerRecord | null {
  try {
    const directory = runtimeDirectory(options.directory), record = readOwner(directory);
    if (!record) {
      const writer = readWriter(directory);
      if (writer && ownerState(writer) !== "dead") throw new Error("Runtime owner exists but discovery is unavailable.");
    }
    return record;
  }
  catch (error) { if (missing(error)) return null; throw error; }
}
async function handshake(record: RuntimeOwnerRecord, timeoutMs?: number, foreign = false): Promise<RuntimeServiceStatus> {
  if (!foreign) compatible(record);
  if (ownerState(record) !== "live") throw new Error("Runtime owner process identity cannot be verified.");
  const endpoint = endpointFor(record, "read");
  const status = await requestRuntimeService<RuntimeServiceStatus>(endpoint, { path: "/api/v1/service/status", timeoutMs, foreignVersion: foreign });
  if (status.state !== "running" || !sameIdentity(status as unknown as Record<string, unknown>, endpoint)
      || status.pid !== record.owner.pid || status.url !== record.url || !Number.isSafeInteger(status.clients) || status.clients! < 0) {
    throw new Error("Runtime identity handshake mismatch.");
  }
  // Do not pass arbitrary server fields or credentials into public status.
  return { state: "running", instanceId: record.instanceId, epoch: record.epoch, protocolVersion: record.protocolVersion,
    dataVersion: record.dataVersion, url: endpoint.url, pid: record.owner.pid, clients: status.clients, stopping: status.stopping === true,
    ...(record.build ? { build: record.build } : {}) };
}
/** Observe an existing owner without starting a runtime or registering a lease. */
type InboxHead = { workspaceId: string; conversationId: string; sequence: number };
export async function readRuntimeInbox(options: RuntimeServiceLocation = {}, after?: (head: InboxHead) => number): Promise<(InboxHead & { incoming?: number[] })[] | undefined> {
  const record = discovery(options);
  if (!record) return undefined;
  compatible(record);
  const { conversations } = await requestRuntimeService<{ conversations: { workspaceId: string; conversationId: string; sequence: number }[] }>(endpointFor(record, "read"), { path: "/api/v1/service/inbox" });
  if (!after) return conversations;
  const rows = [];
  for (const head of conversations) {
    const cursor = after(head);
    let incoming: number[] = [];
    if (head.sequence > cursor) {
      const query = new URLSearchParams({ workspaceId: head.workspaceId, conversationId: head.conversationId, after: String(cursor), through: String(head.sequence) });
      const range = await requestRuntimeService<{ sequences: number[] }>(endpointFor(record, "read"), { path: "/api/v1/service/inbox/range?" + query });
      incoming = range.sequences;
      if (!Array.isArray(incoming) || incoming.at(-1) !== head.sequence || !incoming.every((n, i) => Number.isSafeInteger(n) && n > (i ? incoming[i - 1] : cursor))) throw new Error("Invalid incoming message range.");
    }
    rows.push({ ...head, incoming });
  }
  return rows;
}
export async function statusRuntimeService(options: RuntimeServiceLocation = {}): Promise<RuntimeServiceStatus> {
  let record: RuntimeOwnerRecord | null;
  try { record = discovery(options); }
  catch { return { state: "unavailable", reason: "Runtime owner discovery cannot be safely verified." }; }
  if (!record) return { state: "absent" };
  try { return await handshake(record, options.timeoutMs); }
  catch { return { state: "unavailable", instanceId: record.instanceId, epoch: record.epoch, dataVersion: record.dataVersion,
    reason: "Runtime owner could not complete the authenticated identity/version handshake.",
    ...(record.build ? { build: record.build } : {}) }; }
}
function checkedEntrypoint(entrypoint: string, label: string): string {
  if (!path.isAbsolute(entrypoint)) throw new Error(`${label} must be an absolute path.`);
  let resolved: string;
  try { resolved = realpathSync(entrypoint); } catch { throw new Error(`${label} must be an existing regular file.`); }
  if (resolved !== entrypoint || !lstatSync(resolved).isFile()) throw new Error(`${label} must be a canonical regular file path.`);
  return resolved;
}
export async function ensureRuntimeService(options: EnsureRuntimeServiceOptions): Promise<RuntimeServiceEndpoint> {
  const timeoutMs = duration(options.timeoutMs ?? 15_000), deadline = performance.now() + timeoutMs;
  const scope = options.scope ?? "service";
  if (!["service", "control", "read"].includes(scope)) throw new Error("Invalid runtime capability scope.");
  const directory = runtimeDirectory(options.directory, true);
  let launched = false, launchError = false;
  while (performance.now() < deadline) {
    const record = readOwner(directory), writer = readWriter(directory);
    if (writer && ownerState(writer) !== "dead") compatible(writer);
    if (record && ownerState(record) !== "dead") compatible(record);
    if (writer && ownerState(writer) !== "dead" && (!record || !writerMatches(writer, record))) {
      if (record) throw new Error("Runtime writer owner identity differs from discovery; no owner was replaced.");
      await delay(Math.min(25, Math.max(1, deadline - performance.now())));
      continue;
    }
    if (record && ownerState(record) !== "dead") {
      compatible(record);
      if (record.url) {
        // A verified live owner that fails its handshake must not be replaced.
        const status = await handshake(record, Math.max(1, deadline - performance.now()));
        if (status.stopping) throw new Error("Runtime service is draining; no new client can attach.");
        return endpointFor(record, scope);
      }
    } else if (!launched) {
      const entrypoint = checkedEntrypoint(options.entrypoint, "Runtime service entrypoint");
      const workerEntrypoint = options.workerEntrypoint === undefined ? undefined : checkedEntrypoint(options.workerEntrypoint, "Runtime CLI worker entrypoint");
      const env: NodeJS.ProcessEnv = { ...process.env, AGENTMESH_RUNTIME_DIRECTORY: directory };
      delete env.AGENTMESH_RUNTIME_WORKER_ENTRYPOINT;
      if (workerEntrypoint) env.AGENTMESH_RUNTIME_WORKER_ENTRYPOINT = workerEntrypoint;
      const child = spawn(process.execPath, [entrypoint], {
        detached: true, stdio: "ignore", windowsHide: true,
        env,
      });
      child.once("error", () => { launchError = true; });
      child.unref();
      launched = true;
    }
    if (launchError) throw new Error("Runtime service launch failed.");
    await delay(Math.min(25, Math.max(1, deadline - performance.now())));
  }
  throw new Error("Runtime owner unavailable: startup/identity acquisition timed out; no live owner was replaced.");
}
export async function dispatchRuntimeCliCommand(
  endpoint: RuntimeServiceEndpoint,
  command: RuntimeCliWorkerCommand,
  args: string[],
  cwd: string,
  configPath?: string,
  identity: { requestId?: string; conversationId?: string; workItemId?: string } = {},
): Promise<RuntimeCliWorkerResult> {
  if (!["call", "run", "flow.run", "flow.dispatch", "flow.retry", "flow.resume", "flow.attach", "flow.prompt", "flow.status", "flow.events", "calls.mark", "calls.select", "packet.validate", "packet.status", "packet.events", "packet.artifacts", "release-check.summary"].includes(command)) {
    throw new Error("Runtime CLI command is not allowlisted.");
  }
  return requestRuntimeService(endpoint, {
    path: "/api/v1/service/cli/dispatch", method: "POST", timeoutMs: 24 * 60 * 60_000, longRunning: true,
    body: { command, args, cwd, ...identity, ...(configPath === undefined ? {} : { configPath }) },
  });
}
export async function stopRuntimeService(options: RuntimeServiceLocation = {}): Promise<boolean> {
  const record = discovery(options);
  if (!record) return false;
  // An explicit stop is the upgrade escape hatch: a version-mismatched owner is still stopped,
  // because otherwise a detached old service would keep running the previous build.
  const foreign = record.protocolVersion !== RUNTIME_PROTOCOL_VERSION || record.dataVersion !== RUNTIME_DATA_VERSION;
  await handshake(record, options.timeoutMs, foreign);
  const result = await requestRuntimeService<{ stopped: boolean }>(endpointFor(record, "control"), {
    path: "/api/v1/service/stop", method: "POST", timeoutMs: options.timeoutMs ?? 15_000, foreignVersion: foreign,
  });
  if (result.stopped !== true) throw new Error("Runtime stop handshake failed.");
  const deadline = performance.now() + duration(options.timeoutMs);
  while (performance.now() < deadline) {
    const current = discovery(options);
    if (!current || current.instanceId !== record.instanceId || current.epoch !== record.epoch) return true;
    await delay(10);
  }
  throw new Error("Runtime stop drain did not release its owner record.");
}
/** Stop only the instance whose impact the caller inspected. Never retarget a new owner. */
export async function stopRuntimeServiceInstance(endpoint: RuntimeServiceEndpoint, options: RuntimeServiceLocation = {}): Promise<{ stopped: true; instanceId: string; epoch: number }> {
  const current = discovery(options);
  if (!current || current.instanceId !== endpoint.instanceId || current.epoch !== endpoint.epoch) throw new Error("Runtime instance changed; refresh its work impact before stopping.");
  const result = await requestRuntimeService<{ stopped: boolean; instanceId: string; epoch: number }>(endpoint, {
    path: "/api/v1/service/stop", method: "POST", timeoutMs: options.timeoutMs ?? 15_000,
  });
  if (!result.stopped || result.instanceId !== endpoint.instanceId || result.epoch !== endpoint.epoch) throw new Error("Runtime stop identity mismatch.");
  const deadline = performance.now() + duration(options.timeoutMs);
  while (performance.now() < deadline) {
    const owner = discovery(options);
    if (!owner || owner.instanceId !== endpoint.instanceId || owner.epoch !== endpoint.epoch) return { stopped: true, instanceId: endpoint.instanceId, epoch: endpoint.epoch };
    await delay(10);
  }
  throw new Error("Runtime drain did not release the inspected owner.");
}
export async function registerRuntimeServiceClient(endpoint: RuntimeServiceEndpoint, options: { ttlMs?: number } = {}): Promise<{
  clientId: string; heartbeat(): Promise<void>; close(): Promise<void>;
}> {
  const lease = await requestRuntimeService<{ clientId: string; leaseToken: string }>(endpoint, {
    path: "/api/v1/service/clients", method: "POST", body: options,
  });
  return {
    clientId: lease.clientId,
    async heartbeat() { await requestRuntimeService(endpoint, { path: `/api/v1/service/clients/${lease.clientId}/heartbeat`, method: "POST", body: { leaseToken: lease.leaseToken } }); },
    async close() { await requestRuntimeService(endpoint, { path: `/api/v1/service/clients/${lease.clientId}`, method: "DELETE", body: { leaseToken: lease.leaseToken } }); },
  };
}
