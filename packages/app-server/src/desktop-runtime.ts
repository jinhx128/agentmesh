import { installStudioCommandLineTool, readStudioCommandLineTool } from "./integrations.js";
import { DesktopInbox, isInboxHead, type InboxAttention } from "./desktop-inbox.js";
import { readRuntimeInbox, statusRuntimeService, stopRuntimeService } from "@agentmesh/runtime/src/service/index.js";
import { timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import {
  attachDesktopRuntime,
  type DesktopRuntimeIdentity,
  type DesktopRuntimeImpact,
  type DesktopRuntimeStopResult,
} from "./runtime-host.js";

export type { DesktopRuntimeIdentity, DesktopRuntimeImpact, DesktopRuntimeStopResult } from "./runtime-host.js";
export interface DesktopRuntimeProxyOptions {
  workspace: string;
  assetDir: string;
  authToken: string;
  host?: "127.0.0.1";
  port?: number;
  runtimeDirectory?: string;
  /** The desktop shell restarts the sidecar on exit; a mismatch page uses this after stopping the old service. */
  exitOnRestart?: boolean;
  desktopApp?: boolean;
  dockBadge?: { cursorFile: string; display: (unread: number) => void; attention?: (notice: InboxAttention) => void };
}
const MAX_BODY = 1024 * 1024;
const MAX_ASSET = 16 * 1024 * 1024;
const APPLICATION_ROUTE = /^\/api\/(?:v1\/(?:workspaces|conversations|calls|runs|agents|settings|workflows|reviewer-sessions|update)(?:\/|$)|(?:catalog|compatibility|mutations)(?:\/|$)|recovery\/permits(?:\/(?:release|stop))?$|desktop\/integrations(?:\/|$))/;
const DEFAULT_RUNTIME_HEADER_TIMEOUT_MS = 10_000;
const DOCUMENT_PREVIEW_HEADER_TIMEOUT_MS = 75_000;
// Agent create/update/delete run model discovery and readiness probes before replying:
// model discovery (15s, opencode also probes --version 15s), provider-tool login-shell
// resolution (3s per probe), auth probe (30s, Codex 60s twice), help/version (5s each).
// Keep a margin above the worst-case sequential budget.
const AGENT_LIFECYCLE_HEADER_TIMEOUT_MS = 300_000;
function isAgentLifecycleWriteRoute(pathname: string): boolean {
  if (pathname === "/api/v1/agents") return true;
  if (pathname === "/api/v1/agents/models" || pathname.startsWith("/api/v1/agents/operations/")) return false;
  return /^\/api\/v1\/agents\/[^/]+$/.test(pathname);
}
/** Slow routes carry their own server-side deadline; the proxy must not time out first. */
export function desktopRuntimeHeaderTimeoutMs(target: URL, method = "GET"): number {
  if (target.pathname.endsWith("/files") && ["preview", "attachment"].includes(target.searchParams.get("operation") ?? "")) {
    return DOCUMENT_PREVIEW_HEADER_TIMEOUT_MS;
  }
  if (/^\/api\/v1\/(?:calls|runs)\/[^/]+\/artifacts$/.test(target.pathname) && target.searchParams.get("preview") === "1") {
    return DOCUMENT_PREVIEW_HEADER_TIMEOUT_MS;
  }
  if (["POST", "PUT", "DELETE"].includes(method) && isAgentLifecycleWriteRoute(target.pathname)) {
    return AGENT_LIFECYCLE_HEADER_TIMEOUT_MS;
  }
  return DEFAULT_RUNTIME_HEADER_TIMEOUT_MS;
}
function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}
function equal(value: string | undefined, token: string): boolean {
  if (value === undefined) return false;
  const supplied = Buffer.from(value), expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
function cookieToken(request: IncomingMessage): string | undefined {
  const value = request.headers.cookie?.split(";").map(part => part.trim()).find(part => part.startsWith("agentmesh_studio_token="));
  try { return value ? decodeURIComponent(value.slice("agentmesh_studio_token=".length)) : undefined; }
  catch { return undefined; }
}
function safePath(requestUrl: string): { pathname: string; url: URL } {
  if (!requestUrl.startsWith("/") || requestUrl.startsWith("//") || requestUrl.includes("\\")) throw new Error("Invalid request path.");
  const raw = requestUrl.split(/[?#]/, 1)[0], decoded = decodeURIComponent(raw);
  if (decoded.includes("\0") || decoded.includes("\\") || decoded.split("/").some(part => part === "." || part === "..")) throw new Error("Invalid request path.");
  const url = new URL(requestUrl, "http://127.0.0.1");
  return { pathname: decoded, url };
}
async function body(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    length += Buffer.byteLength(chunk);
    if (length > MAX_BODY) throw new Error("Desktop request body exceeds the size limit.");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}
function contentType(file: string): string {
  const extensions: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2" };
  return extensions[path.extname(file)] ?? "application/octet-stream";
}
function asset(root: string, pathname: string): { bytes: Buffer; type: string } | undefined {
  const candidate = path.resolve(root, `.${pathname === "/" ? "/index.html" : pathname}`);
  if (!candidate.startsWith(`${root}${path.sep}`)) return undefined;
  let fd: number | undefined;
  try {
    const actual = realpathSync(candidate);
    if (!actual.startsWith(`${root}${path.sep}`)) return undefined;
    fd = openSync(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_ASSET) return undefined;
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > stat.size) return undefined;
    return { bytes: buffer.subarray(0, length), type: contentType(actual) };
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** The UI host owns its bundled CLI and forwards workspace requests to the runtime. */
export async function startDesktopRuntimeProxy(options: DesktopRuntimeProxyOptions) {
  if (!options.authToken || Buffer.byteLength(options.authToken) > 4096) throw new Error("A bounded Desktop launch token is required.");
  if (options.host !== undefined && options.host !== "127.0.0.1") throw new Error("Desktop UI proxy requires literal loopback.");
  const workspace = realpathSync(options.workspace), assetRoot = realpathSync(options.assetDir);
  let runtime: Awaited<ReturnType<typeof attachDesktopRuntime>>;
  try {
    runtime = await attachDesktopRuntime({ directory: options.runtimeDirectory });
  } catch (error) {
    // A resident service from another build must not leave the window blank: serve the UI alone,
    // explain the mismatch and offer the explicit stop that lets a fresh service start.
    if (error instanceof Error && /version mismatch/i.test(error.message)) return startVersionMismatchHost(options, error.message);
    throw error;
  }
  const active = new Map<http.ClientRequest, ServerResponse>();
  let url = "", visible = true, closed = false;
  let closing: Promise<void> | undefined;
  const inbox = options.dockBadge && new DesktopInbox(options.dockBadge.cursorFile, options.dockBadge.display, options.dockBadge.attention);
  let poll: NodeJS.Timeout | undefined;
  const pollInbox = async () => {
    if (!inbox || closed) return;
    try {
      const rows = await readRuntimeInbox({ directory: options.runtimeDirectory ?? process.env.AGENTMESH_RUNTIME_DIRECTORY }, head => inbox.after(head));
      if (rows && !closed) inbox.observe(rows);
    } catch { /* Keep the last badge across runtime restarts. */ }
    if (!closed) poll = setTimeout(() => void pollInbox(), 2500).unref();
  };
  const endConnections = () => {
    for (const [upstream, downstream] of active) { upstream.destroy(); downstream.end(); }
    active.clear();
  };
  const forward = async (request: IncomingMessage, response: ServerResponse, target: URL, retryRead = true, buffered?: Buffer): Promise<void> => {
    if (!visible) { json(response, 503, { error: "Desktop window is detached from the runtime." }); return; }
    const data = buffered ?? await body(request);
    if (!visible || closed) { json(response, 503, { error: "Desktop window is detached from the runtime." }); return; }
    const connection = runtime.connection();
    target.searchParams.delete("token");
    const headers: Record<string, string> = { ...connection.headers, "x-agentmesh-ui-entrypoint": "desktop" };
    for (const name of ["accept", "content-type", "last-event-id"] as const) {
      const value = request.headers[name]; if (typeof value === "string") headers[name] = value;
    }
    headers["content-length"] = String(data.length);
    const upstream = http.request(`${connection.url}${target.pathname}${target.search}`, { method: request.method, headers });
    active.set(upstream, response);
    const headerDeadline = setTimeout(() => upstream.destroy(new Error("Runtime response headers timed out.")), desktopRuntimeHeaderTimeoutMs(target, request.method ?? "GET"));
    upstream.once("response", incoming => {
      clearTimeout(headerDeadline);
      incoming.once("error", () => { if (!response.writableEnded) response.end(); });
      if (response.destroyed || response.writableEnded) { incoming.destroy(); return; }
      if (incoming.headers["x-agentmesh-instance-id"] !== connection.instanceId
          || incoming.headers["x-agentmesh-epoch"] !== String(connection.epoch)
          || incoming.headers["x-agentmesh-protocol-version"] !== connection.headers["x-agentmesh-protocol-version"]
          || incoming.headers["x-agentmesh-data-version"] !== connection.headers["x-agentmesh-data-version"]) {
        incoming.destroy(); json(response, 502, { error: "Runtime identity handshake failed; reconnect the window." }); return;
      }
      if ((incoming.statusCode ?? 500) >= 300 && incoming.statusCode! < 400) {
        incoming.resume(); json(response, 502, { error: "Runtime redirects are not allowed." }); return;
      }
      const forwarded: Record<string, string> = { "cache-control": "no-store" };
      for (const name of ["content-type", "content-disposition", "x-content-type-options"] as const) {
        const value = incoming.headers[name]; if (typeof value === "string") forwarded[name] = value;
      }
      response.writeHead(incoming.statusCode ?? 502, forwarded);
      incoming.pipe(response);
    });
    upstream.once("error", () => {
      clearTimeout(headerDeadline);
      active.delete(upstream);
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) { response.end(); return; }
      // Repair the attachment immediately; only safe reads may be retried.
      // A write can have been accepted before the response connection failed.
      const unavailable = () => { if (!response.destroyed && !response.writableEnded) json(response, 503, { code: "RUNTIME_CONNECTION_UNAVAILABLE", error: "正在重新连接本地服务。刚才的操作未收到确认，请连接恢复后核对状态。" }); };
      if (!retryRead) { unavailable(); return; }
      void runtime.reconnect().then(async () => {
        if (response.destroyed || response.writableEnded) return;
        if (["GET", "HEAD"].includes(request.method ?? "GET")) await forward(request, response, target, false, data);
        else unavailable();
      }).catch(unavailable);
    });
    response.once("close", () => { clearTimeout(headerDeadline); active.delete(upstream); upstream.destroy(); });
    upstream.end(data);
  };
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    let target: ReturnType<typeof safePath>;
    try { target = safePath(request.url ?? "/"); }
    catch { json(response, 400, { error: "Invalid request path." }); return; }
    const expected = new URL(url);
    if (request.headers.host !== expected.host || request.headers.origin !== undefined && request.headers.origin !== expected.origin
        || request.headers["sec-fetch-site"] === "cross-site") { json(response, 403, { error: "Forbidden Desktop host or origin." }); return; }
    const bearer = request.headers.authorization?.startsWith("Bearer ") ? request.headers.authorization.slice(7) : undefined;
    const bearerValid = equal(bearer, options.authToken);
    const authorized = bearerValid || equal(cookieToken(request), options.authToken)
      || target.pathname === "/" && equal(target.url.searchParams.get("token") ?? undefined, options.authToken);
    if (!authorized) { json(response, 401, { error: "Desktop launch authentication required." }); return; }
    const method = request.method ?? "GET";
    if (!["GET", "HEAD", "OPTIONS"].includes(method) && request.headers.origin !== expected.origin && !bearerValid) {
      json(response, 403, { error: "Same-origin confirmation required for Desktop writes." }); return;
    }
    if (method === "OPTIONS") { response.writeHead(204); response.end(); return; }
    const pathname = target.pathname;
    if (pathname === "/api/v1/service" || pathname.startsWith("/api/v1/service/")) {
      json(response, 403, { error: "Raw runtime management is not exposed to the Desktop UI." }); return;
    }
    if (pathname === "/api/desktop/inbox" && method === "GET") { json(response, 200, { conversations: inbox?.counts() ?? [] }); return; }
    if (inbox && pathname === "/api/desktop/inbox/read" && method === "POST") {
      const cursor: unknown = JSON.parse((await body(request)).toString("utf8"));
      if (!isInboxHead(cursor)) { json(response, 400, { error: "Invalid read cursor." }); return; }
      inbox.read(cursor); json(response, 200, { ok: true }); return;
    }
    if (pathname === "/api/health" && method === "GET") { json(response, 200, { ok: true }); return; }
    if (pathname === "/api/bootstrap" && method === "GET") {
      json(response, 200, { schema_version: 1, authenticated: true, workspace, api_base_url: "" }); return;
    }
    if (pathname === "/api/desktop/runtime" && method === "GET") { json(response, 200, await runtime.inspectImpact()); return; }
    if (pathname === "/api/desktop/runtime/stop" && method === "POST") {
      let expectedIdentity: DesktopRuntimeIdentity;
      try {
        const parsed = JSON.parse((await body(request)).toString("utf8"));
        if (!parsed || Object.keys(parsed).sort().join(",") !== "epoch,instanceId" || typeof parsed.instanceId !== "string"
            || !Number.isSafeInteger(parsed.epoch) || parsed.epoch < 1) throw new Error();
        expectedIdentity = parsed;
      } catch { json(response, 400, { error: "Expected runtime instanceId and epoch." }); return; }
      try { json(response, 200, await runtime.stopRuntime(expectedIdentity)); }
      catch (error) {
        const stale = error instanceof Error && /inspect|identity|instance/.test(error.message);
        json(response, stale ? 409 : 503, { error: stale ? "Runtime identity changed; inspect before stopping." : "Runtime drain remains unconfirmed; its owner was retained." });
      }
      return;
    }
    // The shared runtime may have been started by a different npm or desktop build.
    // Only the authenticated App host knows which Node and CLI ship in this App.
    if (pathname === "/api/desktop/integrations/command-line-tool") {
      const context = { cwd: workspace, entrypoint: options.desktopApp ? "desktop" : "studio" };
      try {
        if (method === "GET") {
          json(response, 200, await readStudioCommandLineTool({ ...context, checkCliRegistry: target.url.searchParams.get("checkCli") !== "false" }));
        } else if (method === "POST" && options.desktopApp) {
          const input: unknown = JSON.parse((await body(request)).toString("utf8"));
          json(response, 200, await installStudioCommandLineTool(input, context));
        } else json(response, 405, { error: "仅桌面应用支持管理 CLI。" });
      } catch (error) {
        json(response, 400, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    if (APPLICATION_ROUTE.test(pathname)) { await forward(request, response, target.url); return; }
    if (pathname.startsWith("/api/")) { json(response, 404, { error: "Unknown Desktop application route." }); return; }
    if (method !== "GET" && method !== "HEAD") { json(response, 405, { error: "Method not allowed." }); return; }
    const file = asset(assetRoot, pathname);
    if (!file) { json(response, 404, { error: "Built Desktop asset not found." }); return; }
    response.writeHead(200, { "content-type": file.type, "cache-control": "no-store", "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      "x-content-type-options": "nosniff",
      ...(pathname === "/" ? { "set-cookie": `agentmesh_studio_token=${encodeURIComponent(options.authToken)}; Path=/; HttpOnly; SameSite=Strict` } : {}) });
    response.end(method === "HEAD" ? undefined : file.bytes);
  };
  const server = http.createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) json(response, 503, { code: "RUNTIME_CONNECTION_UNAVAILABLE", error: "正在重新连接本地服务，连接恢复后会自动更新。" });
      else response.end();
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Desktop proxy did not bind loopback.");
    url = `http://127.0.0.1:${address.port}`;
  } catch (error) {
    await runtime.detach().catch((detachError: unknown) => {
      process.stderr.write(`desktop runtime detach failed: ${detachError instanceof Error ? detachError.message : String(detachError)}\n`);
    });
    await runtime.requestIdleShutdown().catch((shutdownError: unknown) => {
      process.stderr.write(`desktop runtime idle shutdown failed: ${shutdownError instanceof Error ? shutdownError.message : String(shutdownError)}\n`);
    });
    throw error;
  }
  if (inbox) poll = setTimeout(() => void pollInbox(), 0).unref();
  return {
    server, url, identity: runtime.identity,
    inspectImpact: (): Promise<DesktopRuntimeImpact> => runtime.inspectImpact(),
    stopRuntime: (identity: DesktopRuntimeIdentity): Promise<DesktopRuntimeStopResult> => runtime.stopRuntime(identity),
    async setVisible(next: boolean): Promise<void> {
      if (closed) return;
      visible = next;
      if (!next) endConnections();
      await runtime.setVisible(next);
    },
    close(): Promise<void> {
      if (closing) return closing;
      closed = true; clearTimeout(poll); visible = false; endConnections();
      closing = (async () => {
        await runtime.detach();
        // The shared runtime stops soon after the last desktop window exits only
        // if it is idle; new CLI requests or another client cancel that grace.
        await runtime.requestIdleShutdown().catch(() => {});
        if (!server.listening) return;
        await new Promise<void>((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve());
          server.closeIdleConnections(); server.closeAllConnections();
        });
      })();
      return closing;
    },
  };
}

/** Serves the UI alone while a resident service from another build is running. */
async function startVersionMismatchHost(options: DesktopRuntimeProxyOptions, reason: string) {
  const assetRoot = realpathSync(options.assetDir);
  const status = await statusRuntimeService({ directory: options.runtimeDirectory });
  const owner = { instanceId: status.instanceId ?? null, epoch: status.epoch ?? null, dataVersion: status.dataVersion ?? null,
    ...(status.build ? { build: status.build } : {}) };
  let closed = false;
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const { pathname } = safePath(request.url ?? "/");
    const method = request.method ?? "GET";
    const authorized = equal(cookieToken(request), options.authToken)
      || equal((request.headers.authorization ?? "").replace(/^Bearer /, ""), options.authToken);
    if (pathname.startsWith("/api/") && !authorized) { json(response, 401, { error: "unauthorized" }); return; }
    if (pathname === "/api/desktop/runtime-status" && method === "GET") {
      json(response, 200, { state: "mismatch", reason, owner }); return;
    }
    if (pathname === "/api/desktop/runtime/stop-mismatch" && method === "POST") {
      try {
        const stopped = await stopRuntimeService({ directory: options.runtimeDirectory });
        json(response, 200, { stopped });
        // The desktop shell starts a fresh sidecar. A plain library user keeps the page.
        if (stopped && options.exitOnRestart) setTimeout(() => process.exit(0), 300).unref();
      } catch (error) { json(response, 503, { error: error instanceof Error ? error.message : "无法停止旧后台服务。" }); }
      return;
    }
    if (pathname === "/api/health" && method === "GET") { json(response, 200, { ok: true }); return; }
    if (pathname.startsWith("/api/")) { json(response, 503, { code: "RUNTIME_VERSION_MISMATCH", error: "后台服务版本不匹配，请先停止旧后台服务。" }); return; }
    if (method !== "GET" && method !== "HEAD") { json(response, 405, { error: "Method not allowed." }); return; }
    const file = asset(assetRoot, pathname);
    if (!file) { json(response, 404, { error: "Built Desktop asset not found." }); return; }
    response.writeHead(200, { "content-type": file.type, "cache-control": "no-store", "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      "x-content-type-options": "nosniff",
      ...(pathname === "/" ? { "set-cookie": `agentmesh_studio_token=${encodeURIComponent(options.authToken)}; Path=/; HttpOnly; SameSite=Strict` } : {}) });
    response.end(method === "HEAD" ? undefined : file.bytes);
  };
  const server = http.createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) json(response, 503, { code: "RUNTIME_VERSION_MISMATCH", error: "后台服务版本不匹配，请先停止旧后台服务。" });
      else response.end();
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Desktop proxy did not bind loopback.");
    const url = `http://127.0.0.1:${address.port}`;
    const refused = async (): Promise<never> => { throw new Error("后台服务版本不匹配，请先停止旧后台服务。"); };
    return {
      server, url,
      identity: () => ({ instanceId: typeof owner.instanceId === "string" ? owner.instanceId : "", epoch: owner.epoch ?? 0 }),
      inspectImpact: refused as () => Promise<DesktopRuntimeImpact>,
      stopRuntime: refused as (identity: DesktopRuntimeIdentity) => Promise<DesktopRuntimeStopResult>,
      async setVisible(): Promise<void> { /* the mismatch page stays visible */ },
      async close(): Promise<void> {
        if (closed) return;
        closed = true;
        await new Promise<void>((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve());
          server.closeAllConnections();
        });
      },
    };
  } catch (error) {
    await new Promise<void>(resolve => server.close(() => resolve()));
    throw error;
  }
}
