import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstatSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { claimOwner, endpointFor, publishOwner, releaseOwner, runtimeDirectory, readWriter, writerMatches } from "./storage.js";
import type { RunRuntimeServiceOptions, RuntimeServiceContext, RuntimeServiceHandle, RuntimeServiceScope } from "./types.js";

const PREFIX = "/api/v1/service";
const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_LEASE_MS = 60_000;
interface ClientLease { token: string; expiresAt: number; ttlMs: number }
function equalToken(actual: string, expected: string): boolean {
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
function reply(response: ServerResponse, code: number, body: unknown): void {
  if (code >= 400 && body && typeof body === "object" && !("code" in body)) body = { ...body, code: `HTTP_${code}` };
  response.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}
function responseFinished(response: ServerResponse): Promise<void> {
  if (response.writableFinished || response.destroyed) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => { response.off("finish", finish); response.off("close", finish); resolve(); };
    response.once("finish", finish); response.once("close", finish);
  });
}
async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += Buffer.byteLength(chunk);
    if (size > MAX_BODY_BYTES) throw new Error("Request body exceeds the size limit.");
    chunks.push(Buffer.from(chunk));
  }
  if (!size) return {};
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("Invalid JSON body."); }
  if (!body || Array.isArray(body) || typeof body !== "object") throw new Error("Expected a JSON object.");
  return body as Record<string, unknown>;
}
function positiveDuration(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid ${name}.`);
  return value;
}
async function bounded<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Runtime shutdown drain timed out; owner retained.")), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

/** Owns the loopback HTTP server. Business routes run within this same owner. */
export async function runRuntimeService(options: RunRuntimeServiceOptions = {}): Promise<RuntimeServiceHandle> {
  const idleTimeoutMs = positiveDuration(options.idleTimeoutMs ?? 5 * 60_000, "idle timeout");
  const idleShutdownGraceMs = positiveDuration(options.idleShutdownGraceMs ?? 3_000, "idle shutdown grace");
  const drainTimeoutMs = positiveDuration(options.drainTimeoutMs ?? 10_000, "drain timeout");
  const directory = runtimeDirectory(options.directory, true), directoryIdentity = lstatSync(directory);
  const record = await claimOwner(directory);
  const clients = new Map<string, ClientLease>();
  let activeRequests = 0, lastActivity = performance.now(), stopping = false;
  let activityGeneration = 0, idleShutdownAt: number | undefined;
  let preparing: Promise<void> | undefined, closing: Promise<void> | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>(resolve => { resolveClosed = resolve; });
  const purgeLeases = () => {
    const now = performance.now();
    for (const [id, lease] of clients) if (lease.expiresAt <= now) clients.delete(id);
  };
  const identity = { instanceId: record.instanceId, epoch: record.epoch, protocolVersion: record.protocolVersion, dataVersion: record.dataVersion,
    ...(record.build ? { build: record.build } : {}) };
  const status = () => {
    purgeLeases();
    return { ...identity, state: "running", url: record.url, pid: record.owner.pid, clients: clients.size, stopping };
  };
  const prepareStop = (): Promise<void> => {
    stopping = true;
    if (!preparing) preparing = (async () => {
      await options.onStop?.();
      while (activeRequests > 0) await delay(10);
    })().catch(error => {
      // Only a settled failure permits a new drain. A timed-out but live
      // operation stays shared, so explicit retries cannot overlap onStop.
      preparing = undefined;
      throw error;
    });
    return bounded(preparing, drainTimeoutMs);
  };
  const finishStop = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      clearInterval(idleTimer);
      // Stop accepting before releasing the record. Connections already accepted
      // are rejected by stopping; no second owner can accept overlapping work.
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeIdleConnections();
        server.closeAllConnections();
      });
      await releaseOwner(directory, record, directoryIdentity);
      resolveClosed();
    })();
    return closing;
  };
  const close = async () => { await prepareStop(); await finishStop(); };
  const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader("x-agentmesh-instance-id", record.instanceId);
    response.setHeader("x-agentmesh-epoch", String(record.epoch));
    response.setHeader("x-agentmesh-protocol-version", String(record.protocolVersion));
    response.setHeader("x-agentmesh-data-version", String(record.dataVersion));
    const authorization = request.headers.authorization;
    const bearer = typeof authorization === "string" && authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const scope = (["service", "control", "read"] as const).find(candidate => equalToken(bearer, record.tokens[candidate]));
    if (!scope) { reply(response, 401, { error: "Runtime authentication required." }); return; }
    if (request.headers["x-agentmesh-instance-id"] !== record.instanceId
        || request.headers["x-agentmesh-epoch"] !== String(record.epoch)
        || request.headers["x-agentmesh-protocol-version"] !== String(record.protocolVersion)
        || request.headers["x-agentmesh-data-version"] !== String(record.dataVersion)) {
      reply(response, 409, { error: "Runtime identity or version handshake mismatch." }); return;
    }
    // P2.1 accepts native/CLI clients only. Desktop same-origin UI access needs
    // the explicit trusted bridge planned for P2.2; never enable broad CORS.
    // Browser origins and cross-origin preflights are never trusted local clients.
    if (request.headers.origin !== undefined) { reply(response, 403, { error: "Browser origins are not authorized." }); return; }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const route = url.pathname, method = request.method ?? "GET";
    if (route === `${PREFIX}/status` && method === "GET") { reply(response, 200, status()); return; }
    // Observing delivered messages must not acquire a lease or reset the idle clock.
    if (route === `${PREFIX}/inbox` && method === "GET" && options.inboxHeads) {
      reply(response, 200, { conversations: options.inboxHeads() }); return;
    }
    if (route === `${PREFIX}/inbox/range` && method === "GET" && options.inboxRange) {
      const after = Number(url.searchParams.get("after") ?? NaN), through = Number(url.searchParams.get("through") ?? NaN);
      if (!Number.isSafeInteger(after) || !Number.isSafeInteger(through) || after < 0 || through < after) { reply(response, 400, { error: "Invalid inbox range." }); return; }
      const sequences = options.inboxRange(url.searchParams.get("workspaceId") ?? "", url.searchParams.get("conversationId") ?? "", after, through);
      if (!sequences) { reply(response, 404, { error: "Conversation not found." }); return; }
      reply(response, 200, { sequences }); return;
    }
    if (route === `${PREFIX}/impact` && method === "GET") {
      if (scope === "read") { reply(response, 403, { code: "SERVICE_SCOPE_REQUIRED" }); return; }
      try {
        const work = await options.inspectImpact?.() ?? { workspaces: [], activeCalls: 0, unknownCalls: 0 };
        const count = (value: number) => Number.isSafeInteger(value) && value >= 0;
        if (!count(work.activeCalls) || !count(work.unknownCalls) || work.workspaces.length > 1024
            || work.workspaces.some(w => typeof w.path !== "string" || !count(w.activeCalls) || !count(w.unknownCalls))) throw new Error("Invalid work impact.");
        reply(response, 200, { ...identity, clients: status().clients, stopping,
          activeCalls: work.activeCalls, unknownCalls: work.unknownCalls,
          workspaces: work.workspaces.map(w => ({ path: w.path, activeCalls: w.activeCalls, unknownCalls: w.unknownCalls })),
        });
      } catch { reply(response, 503, { error: "Runtime impact cannot be verified." }); }
      return;
    }
    if (route === `${PREFIX}/stop` && method === "POST") {
      if (scope !== "control") { reply(response, 403, { error: "Control capability required." }); return; }
      try {
        await prepareStop();
        const finished = responseFinished(response);
        reply(response, 200, { ...identity, stopped: true });
        // Flush the acknowledgement before closing leftover management sockets.
        await finished;
        void finishStop().catch(() => {});
      } catch { reply(response, 503, { error: "Runtime drain failed; owner retained." }); }
      return;
    }
    if (route === `${PREFIX}/idle-shutdown` && method === "POST") {
      if (scope === "read") { reply(response, 403, { error: "Service capability required." }); return; }
      if (stopping) { reply(response, 200, { armed: false, reason: "stopping" }); return; }
      purgeLeases();
      if (clients.size || activeRequests) { reply(response, 200, { armed: false, reason: "busy" }); return; }
      const generation = activityGeneration;
      let safe = false;
      try { safe = await (options.canIdle?.() ?? true); } catch {}
      purgeLeases();
      if (!safe || clients.size || activeRequests || stopping || generation !== activityGeneration) {
        reply(response, 200, { armed: false, reason: "busy" }); return;
      }
      idleShutdownAt = performance.now() + idleShutdownGraceMs;
      reply(response, 200, { armed: true, graceMs: idleShutdownGraceMs });
      return;
    }
    const leaseRoute = /^\/api\/v1\/service\/clients\/([0-9a-f-]{36})(\/heartbeat)?$/.exec(route);
    if (route === `${PREFIX}/clients` || leaseRoute) {
      if (scope !== "service") { reply(response, 403, { error: "Service capability required." }); return; }
      if (stopping) { reply(response, 503, { error: "Runtime service is draining." }); return; }
      if (route === `${PREFIX}/clients` && method === "POST") {
        const body = await readBody(request), ttlMs = body.ttlMs ?? DEFAULT_LEASE_MS;
        if (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs < 100 || ttlMs > 300_000) {
          reply(response, 400, { error: "Client lease ttlMs must be between 100 and 300000." }); return;
        }
        purgeLeases();
        if (clients.size >= 4096) { reply(response, 503, { error: "Runtime client lease limit reached." }); return; }
        const clientId = randomUUID(), leaseToken = randomBytes(32).toString("hex");
        clients.set(clientId, { token: leaseToken, ttlMs, expiresAt: performance.now() + ttlMs });
        lastActivity = performance.now();
        activityGeneration++;
        idleShutdownAt = undefined;
        reply(response, 201, { clientId, leaseToken, ttlMs }); return;
      }
      if (leaseRoute && (method === "DELETE" && !leaseRoute[2] || method === "POST" && leaseRoute[2])) {
        const body = await readBody(request);
        purgeLeases();
        const lease = clients.get(leaseRoute[1]);
        if (!lease || typeof body.leaseToken !== "string" || !equalToken(body.leaseToken, lease.token)) {
          reply(response, 403, { error: "Client lease authentication failed." }); return;
        }
        if (method === "DELETE") clients.delete(leaseRoute[1]);
        else lease.expiresAt = performance.now() + lease.ttlMs;
        lastActivity = performance.now();
        reply(response, 200, { clientId: leaseRoute[1], released: method === "DELETE" }); return;
      }
      reply(response, 405, { error: "Unsupported client lease method." }); return;
    }
    // The CLI worker is the only extensible service route in this protocol.
    if ((route === PREFIX || route.startsWith(`${PREFIX}/`)) && route !== `${PREFIX}/cli/dispatch`) {
      reply(response, 404, { error: "Unknown service route." }); return;
    }
    if (stopping) { reply(response, 503, { error: "Runtime service is draining." }); return; }
    if (scope === "control" || scope === "read" && method !== "GET" && method !== "HEAD") {
      reply(response, 403, { error: "Capability does not allow this request." }); return;
    }
    if (!writerMatches(readWriter(directory), record)) {
      reply(response, 409, { error: "Runtime writer ownership changed." }); return;
    }
    const context: RuntimeServiceContext = { ...identity, scope: scope as RuntimeServiceScope };
    activeRequests++;
    const finished = responseFinished(response);
    lastActivity = performance.now();
    activityGeneration++;
    idleShutdownAt = undefined;
    try {
      const handled = await options.handler?.(request, response, Object.freeze(context));
      if (!handled && !response.writableEnded) reply(response, 404, { error: "Unknown runtime route." });
      await finished;
    } finally { activeRequests--; lastActivity = performance.now(); }
  };
  const server = http.createServer((request, response) => {
    void handleRequest(request, response).catch(error => {
      if (!response.headersSent) reply(response, error instanceof Error && /JSON|body/.test(error.message) ? 400 : 500, { error: "Runtime request failed." });
      else if (!response.writableEnded) response.end();
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 1000;
  try {
    await options.onStart?.(Object.freeze(identity));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Runtime did not bind a loopback port.");
    await publishOwner(directory, record, `http://127.0.0.1:${address.port}`);
  } catch (error) {
    server.close();
    await releaseOwner(directory, record, directoryIdentity);
    throw error;
  }
  let checkingIdle = false;
  idleTimer = setInterval(() => {
    if (checkingIdle || stopping) return;
    checkingIdle = true;
    void (async () => {
      purgeLeases();
      const now = performance.now();
      const due = idleShutdownAt !== undefined ? now >= idleShutdownAt : now - lastActivity >= idleTimeoutMs;
      if (clients.size || activeRequests || !due) return;
      let safe = false;
      try { safe = await (options.canIdle?.() ?? true); } catch { return; }
      // Recheck after the async work/unknown-execution guard: a client may have
      // registered or started business work, cancelling a pending idle shutdown.
      purgeLeases();
      const recheck = performance.now();
      const stillDue = idleShutdownAt !== undefined ? recheck >= idleShutdownAt : recheck - lastActivity >= idleTimeoutMs;
      if (safe && !clients.size && !activeRequests && stillDue && !stopping) await close();
    })().catch(() => {}).finally(() => { checkingIdle = false; });
  }, Math.max(10, Math.min(1000, idleTimeoutMs / 3, idleShutdownGraceMs / 3)));
  return { endpoint: endpointFor(record, "service"), closed, close };
}
