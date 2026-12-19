import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { requestRuntimeService, RuntimeOutcomeUnknownError, type RuntimeServiceEndpoint } from "../packages/runtime/src/service/index.js";
import { ConversationClient } from "../packages/sdk/src/client.js";

const identity = { instanceId: "inst-1", epoch: 3, protocolVersion: 1, dataVersion: 2 };
const idHeaders = { "x-agentmesh-instance-id": "inst-1", "x-agentmesh-epoch": "3", "x-agentmesh-protocol-version": "1", "x-agentmesh-data-version": "2", "content-type": "application/json" };

/** A loopback stand-in for the runtime that answers however the test says. */
async function serve(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const endpoint: RuntimeServiceEndpoint = { url, token: "t", scope: "service", ...identity };
  return { server, endpoint, close: () => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); } };
}
const dispatch = (endpoint: RuntimeServiceEndpoint, timeoutMs = 20_000) => requestRuntimeService<{ stdout: string }>(endpoint, { path: "/api/v1/service/cli/dispatch", method: "POST", body: { command: "call" }, timeoutMs, longRunning: true });

test("a long-running request waits for a late answer and returns its body", async () => {
  const f = await serve((request, response) => { request.resume(); setTimeout(() => { response.writeHead(200, idHeaders); response.end(JSON.stringify({ stdout: "late" })); }, 400); });
  try { assert.deepEqual(await dispatch(f.endpoint), { stdout: "late" }); } finally { await f.close(); }
});

test("a long-running request keeps the deadline, the identity check, the size limit and the no-redirect rule", async () => {
  // The caller's deadline still ends the wait; the request was already sent, so the outcome is unknown and the cause names the deadline.
  const silent = await serve(request => { request.resume(); });
  try { await assert.rejects(dispatch(silent.endpoint, 200), (error: Error) => error instanceof RuntimeOutcomeUnknownError && (error.cause as Error)?.name === "TimeoutError"); } finally { await silent.close(); }
  // Another server answering on a reused port is refused before its body is read.
  let bodyRead = false;
  const stranger = await serve((request, response) => { request.resume(); response.writeHead(200, { ...idHeaders, "x-agentmesh-instance-id": "someone-else" }); response.write("{"); setTimeout(() => { bodyRead = true; response.end("}"); }, 50); });
  try { await assert.rejects(dispatch(stranger.endpoint), /Runtime identity handshake mismatch/); } finally { await delay(80); await stranger.close(); }
  assert.equal(bodyRead, true, "the stand-in was still writing, so the client stopped before reading it");
  const big = await serve((request, response) => { request.resume(); response.writeHead(200, idHeaders); response.end(JSON.stringify({ stdout: "x".repeat(4 * 1024 * 1024 + 10) })); });
  try { await assert.rejects(dispatch(big.endpoint), /Runtime response exceeds the size limit/); } finally { await big.close(); }
  const moved = await serve((request, response) => { request.resume(); response.writeHead(302, { ...idHeaders, location: "http://127.0.0.1:1/" }); response.end("{}"); });
  try { await assert.rejects(dispatch(moved.endpoint), /redirected/); } finally { await moved.close(); }
  // A refusal the runtime itself gives keeps its code; it is a clear answer, never an unknown outcome.
  const refused = await serve((request, response) => { request.resume(); response.writeHead(409, idHeaders); response.end(JSON.stringify({ code: "REQUEST_ID_CONFLICT" })); });
  try { await assert.rejects(dispatch(refused.endpoint), (error: Error) => /Runtime request rejected \(409\): REQUEST_ID_CONFLICT/.test(error.message) && !(error instanceof RuntimeOutcomeUnknownError)); } finally { await refused.close(); }
});

test("a connection lost after the request was sent is an unknown outcome, one that never connected is not", async () => {
  // The runtime accepts the request and then the connection dies before any answer.
  const before = await serve((request, response) => { request.resume(); request.once("end", () => response.destroy()); });
  try { await assert.rejects(dispatch(before.endpoint), (error: Error) => error instanceof RuntimeOutcomeUnknownError); } finally { await before.close(); }
  // The connection dies in the middle of the body.
  const middle = await serve((request, response) => { request.resume(); response.writeHead(200, { ...idHeaders, "content-length": "1000" }); response.write("{\"stdout\":"); setTimeout(() => response.destroy(), 30); });
  try { await assert.rejects(dispatch(middle.endpoint), (error: Error) => error instanceof RuntimeOutcomeUnknownError); } finally { await middle.close(); }
  // Nothing is listening: the request was never sent, so it is a plain connection error and the task cannot be running.
  const gone = await serve(() => undefined); const endpoint = gone.endpoint; await gone.close();
  await assert.rejects(dispatch(endpoint), (error: Error) => !(error instanceof RuntimeOutcomeUnknownError) && (error as NodeJS.ErrnoException).code === "ECONNREFUSED");
});

test("the SDK's execute rides the same long path: a late answer arrives, a lost connection says the outcome is unknown", async () => {
  const late = await serve((request, response) => { request.resume(); setTimeout(() => { response.writeHead(200, idHeaders); response.end(JSON.stringify({ stdout: "sdk-late", stderr: "", exitCode: 0, truncated: false })); }, 300); });
  try {
    const client = new ConversationClient({ url: late.endpoint.url, token: "t", ...identity });
    assert.equal((await client.execute("call", ["--agent", "a"], "/tmp", { requestId: "r1" })).stdout, "sdk-late");
  } finally { await late.close(); }
  const dropped = await serve((request, response) => { request.resume(); request.once("end", () => response.destroy()); });
  try {
    const client = new ConversationClient({ url: dropped.endpoint.url, token: "t", ...identity });
    await assert.rejects(client.execute("call", ["--agent", "a"], "/tmp", { requestId: "r2" }), /OUTCOME_UNKNOWN/);
  } finally { await dropped.close(); }
  const stranger = await serve((request, response) => { request.resume(); response.writeHead(200, { ...idHeaders, "x-agentmesh-epoch": "9" }); response.end("{}"); });
  try { await assert.rejects(new ConversationClient({ url: stranger.endpoint.url, token: "t", ...identity }).execute("run.status", [], "/tmp"), /IDENTITY_MISMATCH/); } finally { await stranger.close(); }
});

// Node's built-in fetch gives up on a request without response headers after 300 s; this is the case the long path exists for.
// It takes over five minutes, so it only runs when asked for: AGENTMESH_SLOW_TRANSPORT=1.
test("a request answered after 310 s still returns its body", { skip: process.env.AGENTMESH_SLOW_TRANSPORT !== "1", timeout: 400_000 }, async () => {
  const f = await serve((request, response) => { request.resume(); setTimeout(() => { response.writeHead(200, idHeaders); response.end(JSON.stringify({ stdout: "after-310s" })); }, 310_000); });
  try {
    const started = Date.now();
    assert.deepEqual(await dispatch(f.endpoint, 400_000), { stdout: "after-310s" });
    assert.ok(Date.now() - started >= 309_000);
  } finally { await f.close(); }
});
