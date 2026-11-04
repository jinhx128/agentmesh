import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { inspect } from "node:util";
import test from "node:test";
import { RoomStateSchema } from "../packages/core/src/index.js";
import * as sdk from "../packages/sdk/src/index.js";

type Client = {
  list(options?: { scope?: string; workspaceId?: string }): Promise<any>;
  overview(roomId: string, workspaceId?: string): Promise<any>;
  history(roomId: string, options?: { after?: number; limit?: number; workspaceId?: string }): Promise<any>;
  command(roomId: string, request: unknown, workspaceId?: string): Promise<any>;
  memberCommand(roomId: string, request: unknown, workspaceId?: string): Promise<any>;
};
function client(options: { url: string; token?: string; fetch?: typeof fetch; timeoutMs?: number }): Client {
  const Constructor = Reflect.get(sdk, "RoomClient");
  assert.equal(typeof Constructor, "function", "RoomClient must be exported by SDK");
  return new Constructor(options) as Client;
}
function fakeFetch(handler: (url: URL, init: RequestInit) => Response | Promise<Response>): typeof fetch {
  return ((input: string | URL | Request, init: RequestInit = {}) => Promise.resolve(handler(new URL(String(input)), init))) as typeof fetch;
}
const request = { idempotencyKey: "idem-1", goalId: null, goalGeneration: null, command: { type: "room.archive" } };
const receipt = { id: "receipt-1", attemptId: null, actionId: "idem-1", status: "accepted", revision: 2, entityId: null, entityRevision: null, reason: "" };
const commandResponse = { schemaVersion: 1, roomId: "room-1", revision: 2, cursor: 3, replayed: false, receipt };
function readFixtures() {
  const fixture = JSON.parse(readFileSync("tests-node/fixtures/rooms/general-team.json", "utf8"));
  const state = RoomStateSchema.parse(fixture.state), overview = fixture.overview;
  state.room.id = "room-1"; overview.roomId = "room-1";
  const workspace = { id: "ws-1", path: state.room.workspacePath, label: "Research" };
  const runtime = { status: "online", error: null };
  return {
    list: { schemaVersion: 1, rooms: [{ ...overview, workspaceId: workspace.id, runtime }], workspaces: [workspace], diagnostics: [], marker: "direct" },
    overview: { ...state, roomId: "room-1", revision: state.room.revision, cursor: state.room.sequence, overview, workspace, runtime, artifacts: state.artifactVersions, activity: [], completionIssues: {} },
    history: { schemaVersion: 1, roomId: "room-1", revision: state.room.revision, cursor: state.room.sequence, hasMore: false, events: [], messages: state.messages },
  };
}
function json(value: unknown, status = 200): Response { return Response.json(value, { status }); }
async function serve(handler: RequestListener): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { server, url: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }) };
}
function errorCode(code: string, status?: number): (error: unknown) => boolean {
  return error => { assert.ok(error instanceof Error); assert.equal(Reflect.get(error, "code"), code); if (status !== undefined) assert.equal(Reflect.get(error, "status"), status); return true; };
}

test("room SDK exports HTTP-only list, overview and history with workspace scoping", async () => {
  const seen: string[] = [];
  const c = client({ url: "http://127.0.0.1:8080", fetch: fakeFetch((url, init) => {
    seen.push(url.pathname + url.search); assert.equal(init.method, "GET"); assert.equal(init.redirect, "manual");
    assert.equal(new Headers(init.headers).get("authorization"), null);
    const fixtures = readFixtures();
    return json(url.pathname.endsWith("history") ? fixtures.history : url.pathname.endsWith("overview") ? fixtures.overview : fixtures.list);
  }) });
  assert.equal((await c.list({ scope: "current" })).marker, "direct");
  await c.list({ scope: "workspace", workspaceId: "ws-1" });
  await c.overview("room-1", "ws-1");
  const history = await c.history("room-1", { after: 10, limit: 50, workspaceId: "ws-1" });
  assert.equal(history.hasMore, false);
  assert.deepEqual(seen, ["/api/rooms?scope=current", "/api/rooms?scope=workspace&workspace_id=ws-1", "/api/rooms/room-1/overview?workspace_id=ws-1", "/api/rooms/room-1/history?workspace_id=ws-1&after=10&limit=50"]);
});

test("room SDK commands preserve idempotency and use scoped bearer headers without actor fields", async () => {
  const seen: Array<{ path: string; body: unknown }> = [];
  const c = client({ url: "http://127.0.0.1:8080/", token: "member-secret", fetch: fakeFetch((url, init) => {
    assert.equal(init.method, "POST"); assert.equal(new Headers(init.headers).get("authorization"), "Bearer member-secret");
    assert.equal(new Headers(init.headers).get("content-type"), "application/json");
    assert.equal(url.href.includes("member-secret"), false);
    seen.push({ path: url.pathname, body: JSON.parse(String(init.body)) }); return json(commandResponse);
  }) });
  assert.deepEqual(await c.command("room-1", request), commandResponse);
  assert.deepEqual(await c.memberCommand("room-1", request, "ws-1"), commandResponse);
  assert.deepEqual(seen, [{ path: "/api/rooms/room-1/commands", body: request }, { path: "/api/rooms/room-1/member-commands", body: request }]);
  assert.doesNotMatch(inspect(c, { showHidden: true }), /member-secret/);
  assert.doesNotMatch(JSON.stringify(c), /member-secret/);
});

test("room SDK rejects unsafe endpoints before sending credentials", () => {
  for (const url of ["https://127.0.0.1:8080", "http://example.com", "http://localhost:8080", "http://127.0.0.2:8080", "http://0.0.0.0", "http://127.0.0.1.evil.test", "http://user:secret@127.0.0.1", "http://127.0.0.1/api", "http://127.0.0.1?token=secret", "http://127.0.0.1#secret", "http://127.0.0.1/a/..", "http://127.0.0.1?", "not-a-url"]) {
    assert.throws(() => client({ url, token: "secret" }), errorCode("invalid_url"));
  }
  assert.doesNotThrow(() => client({ url: "http://[::1]:8080" }));
});

test("room SDK rejects invalid IDs, paging and commands before fetch", async () => {
  let calls = 0;
  const c = client({ url: "http://127.0.0.1", fetch: fakeFetch(() => { calls++; return json({}); }) });
  for (const id of ["", "..", "../escape", "a/b", "a?token=secret", "x".repeat(161)]) await assert.rejects(c.overview(id), errorCode("invalid_request"));
  await assert.rejects(c.overview("room-1", "../ws"), errorCode("invalid_request"));
  await assert.rejects(c.list({ scope: "bad" }), errorCode("invalid_request"));
  await assert.rejects(c.list({ scope: "workspace" }), errorCode("invalid_request"));
  for (const options of [{ after: -1 }, { after: 0.5 }, { after: Number.MAX_SAFE_INTEGER + 1 }, { limit: 0 }, { limit: 501 }]) await assert.rejects(c.history("room-1", options), errorCode("invalid_request"));
  for (const input of [{ ...request, actor: { kind: "user" } }, { ...request, command: { type: "unknown" } }, { ...request, goalId: "goal-1" }]) {
    await assert.rejects(c.command("room-1", input), errorCode("invalid_request"));
    await assert.rejects(c.memberCommand("room-1", input), errorCode("invalid_request"));
  }
  assert.equal(calls, 0);
});

test("room SDK preserves rejected command receipt envelopes", async () => {
  const rejected = { ...commandResponse, receipt: { ...receipt, status: "rejected", reason: "stale", failureCode: "stale_revision" } };
  const c = client({ url: "http://127.0.0.1", fetch: fakeFetch(() => json(rejected, 409)) });
  assert.deepEqual(await c.command("room-1", request), rejected);
});

test("room SDK errors never expose token, untrusted server body or transport errors", async () => {
  const token = "secret-do-not-print";
  for (const response of [() => json({ code: token, error: token }, 401), () => new Response(token, { status: 200 }), () => { throw new Error(token); }]) {
    const c = client({ url: "http://127.0.0.1", token, fetch: fakeFetch(response) });
    await assert.rejects(c.list(), error => { assert.ok(error instanceof Error); assert.doesNotMatch(inspect(error, { showHidden: true }), /secret-do-not-print/); return true; });
  }
  const c = client({ url: "http://127.0.0.1", fetch: fakeFetch(() => json({ code: "invalid_request", error: token }, 400)) });
  await assert.rejects(c.list(), errorCode("invalid_request", 400));
});

test("room SDK rejects redirects without forwarding bearer credentials", async t => {
  let targetHits = 0;
  const target = await serve((_req, res) => { targetHits++; res.end("{}"); }); t.after(target.close);
  const origin = await serve((req, res) => { assert.equal(req.headers.authorization, "Bearer scoped-secret"); res.writeHead(307, { location: target.url }); res.end(); }); t.after(origin.close);
  await assert.rejects(client({ url: origin.url, token: "scoped-secret" }).list(), errorCode("redirect_rejected", 307));
  assert.equal(targetHits, 0);
});

test("room SDK bounds both response headers and streamed bytes", async () => {
  const oversized = 8 * 1024 * 1024 + 1;
  const declared = client({ url: "http://127.0.0.1", fetch: fakeFetch(() => new Response("{}", { headers: { "content-length": String(oversized) } })) });
  await assert.rejects(declared.list(), errorCode("response_too_large"));
  let cancelled = false;
  const streamed = client({ url: "http://127.0.0.1", fetch: fakeFetch(() => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(oversized)); }, cancel() { cancelled = true; },
  }))) });
  await assert.rejects(streamed.list(), errorCode("response_too_large")); assert.equal(cancelled, true);
});

test("room SDK timeout covers stalled fetch and stalled response bodies", async () => {
  for (const fetchImpl of [fakeFetch(() => new Promise<Response>(() => {})), fakeFetch(() => new Response(new ReadableStream<Uint8Array>({ start() {} })))]) {
    const start = Date.now();
    await assert.rejects(client({ url: "http://127.0.0.1", timeoutMs: 20, fetch: fetchImpl }).list(), errorCode("timeout"));
    assert.ok(Date.now() - start < 1000);
  }
  for (const timeoutMs of [0, -1, Infinity, 120001]) assert.throws(() => client({ url: "http://127.0.0.1", timeoutMs }), errorCode("invalid_request"));
});

test("room SDK validates receipt responses and preserves unsupported replay results", async () => {
  const unsupported = { ...commandResponse, replayed: true, receipt: { ...receipt, status: "unsupported", reason: "capability unavailable" } };
  assert.deepEqual(await client({ url: "http://127.0.0.1", fetch: fakeFetch(() => json(unsupported, 422)) }).memberCommand("room-1", request), unsupported);
  for (const response of [{ ...commandResponse, roomId: "other-room" }, { ...commandResponse, receipt: {} }, { ...commandResponse, revision: -1 }]) {
    await assert.rejects(client({ url: "http://127.0.0.1", fetch: fakeFetch(() => json(response)) }).command("room-1", request), errorCode("invalid_response", 200));
  }
});

test("room SDK rejects malformed successful read envelopes and mismatched room identity", async () => {
  const fixtures = readFixtures();
  const cases: Array<["list" | "overview" | "history", unknown]> = [
    ["list", {}], ["list", { ...fixtures.list, schemaVersion: 2 }], ["list", { ...fixtures.list, rooms: [{}] }],
    ["list", { ...fixtures.list, workspaces: [{ id: "ws-1" }] }], ["list", { ...fixtures.list, diagnostics: [{ error: 5 }] }],
    ["overview", fixtures.list], ["overview", { ...fixtures.overview, roomId: "wrong" }],
    ["overview", { ...fixtures.overview, overview: { ...fixtures.overview.overview, roomId: "wrong" } }],
    ["overview", { ...fixtures.overview, revision: fixtures.overview.revision + 1 }],
    ["overview", { ...fixtures.overview, cursor: fixtures.overview.cursor + 1 }],
    ["overview", { ...fixtures.overview, members: [{}] }],
    ["history", { ...fixtures.history, roomId: "wrong" }], ["history", { ...fixtures.history, schemaVersion: 2 }],
    ["history", { ...fixtures.history, events: [{}] }], ["history", { ...fixtures.history, messages: [{}] }],
  ];
  for (const [method, payload] of cases) {
    const c = client({ url: "http://127.0.0.1", fetch: fakeFetch(() => json(payload)) });
    await assert.rejects(method === "list" ? c.list() : c[method]("room-1"), errorCode("invalid_response", 200));
  }
});

test("room SDK accepts core read fixtures while retaining extra server envelope fields", async () => {
  const fixtures = readFixtures();
  for (const method of ["list", "overview", "history"] as const) {
    const payload = { ...fixtures[method], futureField: { enabled: true } };
    const c = client({ url: "http://127.0.0.1", fetch: fakeFetch(() => json(payload)) });
    assert.deepEqual(method === "list" ? await c.list() : await c[method]("room-1"), payload);
  }
});
