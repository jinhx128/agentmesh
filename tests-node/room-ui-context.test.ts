import assert from "node:assert/strict";
import test from "node:test";
import * as model from "../apps/studio-web/src/features/rooms/model.js";
import React from "react";
import { MantineProvider } from "@mantine/core";
import { renderToStaticMarkup } from "react-dom/server";
import { SnapshotView } from "../apps/studio-web/src/features/rooms/ContextInspector.js";
import { SourceLinks } from "../apps/studio-web/src/features/rooms/SourceLinks.js";
import { createRoomApi } from "../apps/studio-web/src/api/rooms.js";
import { createStudioApiClient } from "../apps/studio-web/src/api/client.js";
function fn(name: string) { const value = Reflect.get(model, name); assert.equal(typeof value, "function"); return value; }
test("context heads preserve scope and only the latest version of each entry", () => {
  const entries = [{ id: "a", revision: 0, versionId: "v1", goalId: "old" }, { id: "a", revision: 1, versionId: "v2", goalId: "old", state: "superseded" }, { id: "b", revision: 0, versionId: "v3", goalId: null, state: "accepted" }, { id: "c", revision: 0, versionId: "v4", goalId: "new", state: "accepted" }];
  assert.deepEqual(fn("roomContextHeads")(entries, "new").map((e: any) => e.versionId), ["v3", "v4"]);
  assert.deepEqual(fn("roomContextHeads")(entries, "old").map((e: any) => e.versionId), ["v2", "v3"]);
});
test("request grants submit the stable request identity and reject unsupported actions", () => {
  const request = { id: "r", goalId: "g", requesterId: "m", state: "pending", capability: "task.manage", object: "task-1" };
  assert.deepEqual(fn("roomGrantForRequest")(request, 2), { type: "grant.approve", requestId: "r", maxUses: 2 });
  assert.throws(() => fn("roomGrantForRequest")({ ...request, capability: "workspace.write" }, 2), /未开放/);
  assert.throws(() => fn("roomGrantForRequest")({ ...request, state: "cancelled" }, 2), /变化/);
});
test("snapshot labels distinguish actual input from unknown host context and token usage", () => {
  assert.deepEqual(fn("roomSnapshotFacts")({ inputBytes: 200, provenanceComplete: true, hostContext: "unknown", tokenUsage: { kind: "unknown", value: null } }), { bytes: "200 bytes", tokens: "Token 用量未知", sources: "来源引用完整", host: "宿主附加上下文未知" });
});

test("actual context and preview render distinct provenance labels and never evaluate input HTML", () => {
  const view = { body: "<script>doNotExecute()</script>", redactions: [], snapshot: { inputBytes: 200, createdAt: null, tokenUsage: { kind: "unknown", value: null }, hostContext: "unknown", provenanceComplete: false, sourceRefs: [], inputRefs: [{ ref: "goal:g", layer: "goal", mandatory: true }], omitted: [{ ref: "context:old", reason: "source_changed" }] } } as any;
  const render = (preview: boolean) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(SnapshotView, { view, preview, onOpen: () => {} })));
  assert.match(render(false), /此回合的实际输入快照/); assert.doesNotMatch(render(false), /预览，尚未发送/);
  assert.match(render(true), /预览，尚未发送给成员/); assert.match(render(false), /宿主附加上下文未知/);
  assert.match(render(false), /来源引用不完整/); assert.match(render(false), /依据已变化/);
  assert.doesNotMatch(render(false), /<script>doNotExecute/); assert.match(render(false), /&lt;script&gt;/);
});

test("uncaptured sources render a clear limitation without a fabricated content link", () => {
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(SourceLinks, { sources: [{ kind: "self_reported", locator: "据成员自述", reportedBy: "m" }, { kind: "trace", traceId: "trace", contentHash: "a".repeat(64) }], onOpen: () => {} })));
  assert.match(html, /未完整捕获/); assert.doesNotMatch(html, /<button/);
});

test("material provision uses the durable command identity and exact target scope at the HTTP client", async () => {
  const requests: Array<{ url: string; body: any }> = [];
  const api = createRoomApi(createStudioApiClient({ fetch: async (url, init) => { requests.push({ url, body: JSON.parse(String(init?.body)) }); return new Response(JSON.stringify({ receipt: { status: "accepted" } }), { status: 200 }); } }), "room", "workspace");
  const request = { idempotencyKey: "retry-key", goalId: "goal", goalGeneration: 2, command: { type: "material.provide" as const, locators: ["source.txt"], memberId: "reader", maxUses: 1 } };
  await api.command(request); await api.command(request);
  assert.ok(requests[0].url.includes("/materials/provide?workspace_id=workspace"));
  assert.deepEqual(requests[0], requests[1]);
  assert.deepEqual(requests[0].body, { idempotencyKey: "retry-key", goalId: "goal", goalGeneration: 2, locators: ["source.txt"], memberId: "reader", maxUses: 1 });
});
