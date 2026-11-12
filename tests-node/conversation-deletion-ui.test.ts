import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createStudioApiClient, StudioApiError, type StudioApiClient } from "../apps/studio-web/src/api/client.js";
import { createDeletionAttempt, deletionErrorMessage, deletionNeedsRefresh, readDeletionSnapshot } from "../apps/studio-web/src/features/workspaces/conversation-deletion.js";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient, type ConversationView, type Receipt } from "../packages/sdk/src/client.js";

test("deletion reads fresh state over HTTP and retains CAS after confirmation", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-delete-ui-")));
  mkdirSync(path.join(root, "workspace"));
  const api = createConversationApi({ root: path.join(root, "authority") });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const sdk = new ConversationClient(service.endpoint), workspace = await sdk.openWorkspace(path.join(root, "workspace"));
    const client = createStudioApiClient({ baseUrl: service.endpoint.url, token: service.endpoint.token, fetch: (url, init) => {
      const headers = new Headers(init?.headers), endpoint = service.endpoint;
      headers.set("x-agentmesh-instance-id", endpoint.instanceId);
      headers.set("x-agentmesh-epoch", String(endpoint.epoch));
      headers.set("x-agentmesh-protocol-version", String(endpoint.protocolVersion));
      headers.set("x-agentmesh-data-version", String(endpoint.dataVersion));
      return fetch(url, { ...init, headers });
    } });
    const create = async (title: string) => {
      const receipt = await sdk.create({ workspaceId: workspace.id, title, mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "p", name: "A" }] });
      return { workspaceId: workspace.id, conversationId: receipt.conversationId, title };
    };
    const stale = await create("stale list"), old = await readDeletionSnapshot(client, stale);
    await sdk.command(workspace.id, stale.conversationId, { kind: "pause" }, "pause-stale", old.revision);
    const latest = await readDeletionSnapshot(client, stale);
    assert.ok(latest.revision > old.revision);
    assert.equal((await createDeletionAttempt(client, latest)()).controlState, "deleted");
    await assert.rejects(readDeletionSnapshot(client, stale), error => error instanceof StudioApiError && error.status === 404);

    const changing = await create("concurrent change"), confirmed = await readDeletionSnapshot(client, changing);
    const attempt = createDeletionAttempt(client, confirmed);
    await sdk.command(workspace.id, changing.conversationId, { kind: "pause" }, "pause-confirmed", confirmed.revision);
    await assert.rejects(attempt(), /REVISION_CONFLICT/);
    assert.equal((await sdk.show(workspace.id, changing.conversationId)).title, changing.title, "a conflict must preserve the conversation");
    const refreshed = await readDeletionSnapshot(client, changing);
    assert.equal((await createDeletionAttempt(client, refreshed)()).controlState, "deleted");
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("network retry is explicit and preserves request identity and confirmed revision", async () => {
  const bodies: unknown[] = [];
  const client = { postJson: async (_path: string, body: unknown) => {
    bodies.push(structuredClone(body));
    if (bodies.length === 1) throw new StudioApiError({ kind: "network", message: "offline", url: "" });
    return { conversationId: "c", revision: 8, sequence: 3, controlState: "deleted" };
  } } as unknown as StudioApiClient;
  const snapshot = { id: "c", workspaceId: "w", title: "T", revision: 7 } as ConversationView;
  const attempt = createDeletionAttempt(client, snapshot);
  await assert.rejects(attempt(), /offline/);
  assert.equal(bodies.length, 1, "never retry a destructive command automatically");
  snapshot.revision++;
  assert.equal((await attempt()).controlState, "deleted");
  assert.deepEqual(bodies[1], bodies[0]);
  assert.equal((bodies[1] as { expectedRevision: number }).expectedRevision, 7);
});

test("deletion preserves stopping receipts rather than reporting completed removal", async () => {
  const receipt: Receipt = { conversationId: "c", revision: 8, sequence: 3, controlState: "stopping" };
  const client = { postJson: async () => receipt } as unknown as StudioApiClient;
  const result = await createDeletionAttempt(client, { id: "c", workspaceId: "w", revision: 7 } as ConversationView)();
  assert.equal(result.controlState, "stopping");
  assert.notEqual(result.controlState, "deleted");
});

test("deletion errors explain conflicts, unknown calls and connection failures in Chinese", () => {
  for (const code of ["REVISION_CONFLICT", "WAITING_RECONCILE", "EXECUTION_CHANGE_PENDING", "CONVERSATION_DELETING", "OTHER_ERROR"]) {
    const error = new StudioApiError({ kind: "http", message: code, status: 409, url: "" });
    assert.equal(deletionNeedsRefresh(error), true);
    assert.match(deletionErrorMessage(error), /[\u4e00-\u9fff]/);
    assert.equal(deletionErrorMessage(error).includes(code), false);
  }
  const error = new StudioApiError({ kind: "network", message: "offline", url: "" });
  assert.equal(deletionNeedsRefresh(error), false);
  assert.match(deletionErrorMessage(error), /同一请求/);
  for (const status of [408, 500, 502, 503]) {
    const failure = new StudioApiError({ kind: "http", message: `HTTP ${status}`, status, url: "" });
    assert.equal(deletionNeedsRefresh(failure), false, "ambiguous HTTP failures retain the original request");
    assert.match(deletionErrorMessage(failure), /同一请求/);
  }
});
