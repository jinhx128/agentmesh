import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createStudioApiClient } from "../apps/studio-web/src/api/client.js";
import * as model from "../apps/studio-web/src/features/rooms/model.js";
import * as streams from "../apps/studio-web/src/api/room-events.js";

function operation(source: object, name: string): (...args: any[]) => any {
  const fn = Reflect.get(source, name); assert.equal(typeof fn, "function", `${name} must be exported`); return fn;
}

test("room discovery diagnostics group repeated failures and bound visible text", () => {
  const summarize = operation(model, "roomDiscoveryDiagnostics");
  const diagnostics = Array.from({ length: 40 }, () => ({ error: "Error: 目录读取繁忙，请稍后刷新" }));
  const summary = summarize(diagnostics);
  assert.equal(summary.total, 40);
  assert.deepEqual(summary.items, [{ message: "目录读取繁忙，请稍后刷新", count: 40 }]);
  const varied = summarize(Array.from({ length: 10 }, (_, i) => ({ error: `${i}:` + "x".repeat(10000) })));
  assert.equal(varied.items.length, 3); assert.equal(varied.remaining, 7);
  assert.ok(varied.items.every((item: {message:string}) => item.message.length <= 181));
});

test("room overview presents explicit owners, waiting targets and unknown timing without provider conflation", () => {
  const fixture = JSON.parse(readFileSync("tests-node/fixtures/rooms/general-team.json", "utf8"));
  const rows = operation(model, "roomMemberRows")({ overview: fixture.overview, tasks: fixture.state.tasks, members: fixture.state.members, turns: fixture.state.turns });
  assert.equal(rows.length, 3); assert.notEqual(rows[1].id, rows[2].id);
  assert.ok(rows[1].work.includes("compare")); assert.ok(rows[1].waiting.includes("复核员"));
  assert.ok(rows[2].waiting.includes("决策")); assert.equal(rows[1].startedAt, null);
  assert.equal(rows[1].actualModel, null);
});

test("room history merges reconnect duplicates and older pages without losing distinct messages", () => {
  const merge = operation(model, "mergeRoomHistory");
  const event = (sequence: number) => ({ id: `e${sequence}`, sequence, revision: sequence, type: "message.sent" });
  const message = (sequence: number) => ({ id: `m${sequence}`, sequence, body: `正文${sequence}` });
  const page = (ids: number[]) => ({ schemaVersion: 1, roomId: "room", revision: 5, cursor: ids.at(-1), hasMore: false, events: ids.map(event), messages: ids.map(message) });
  let state = merge(null, page([3, 4])); state = merge(state, page([4, 5])); state = merge(state, page([1, 2]));
  assert.deepEqual(state.events.map((e: any) => e.sequence), [1, 2, 3, 4, 5]);
  assert.equal(state.messages.length, 5); assert.equal(state.cursor, 5);
  assert.throws(() => merge(state, { ...page([1]), roomId: "foreign" }), /团队|room/);
});

test("persistent pending commands reuse their identity after a lost acknowledgement", () => {
  const values = new Map<string, string>(), storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) };
  const prepare = operation(model, "prepareRoomSubmission"), clear = operation(model, "clearRoomSubmission");
  const request = { goalId: "g", goalGeneration: 1, command: { type: "message.send", to: "m", body: "保留的草稿" } };
  const first = prepare(storage, "room", request), retry = prepare(storage, "room", request);
  assert.equal(first.idempotencyKey, retry.idempotencyKey);
  assert.throws(() => prepare(storage, "room", { ...request, command: { ...request.command, body: "改过的草稿" } }), /确认|未确认/);
  clear(storage, "room", first.idempotencyKey);
  assert.notEqual(prepare(storage, "room", request).idempotencyKey, first.idempotencyKey);
});

test("room SSE uses authenticated fetch and decodes split UTF-8 plus reconnect pages", async () => {
  const page = { schemaVersion: 1, roomId: "room", revision: 2, cursor: 2, hasMore: false, events: [{ id: "event", sequence: 2 }], messages: [{ id: "message", sequence: 2, body: "中文消息" }] };
  const bytes = new TextEncoder().encode(`: connected\n\nid: 2\nevent: room.events\ndata: ${JSON.stringify(page)}\n\n`);
  let init: RequestInit | undefined, url = "";
  const client = createStudioApiClient({ token: "private-token", fetch: async (input, options) => {
    url = input; init = options;
    return new Response(new ReadableStream({ start(controller) { for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7)); controller.close(); } }), { headers: { "Content-Type": "text/event-stream" } });
  } });
  const pages: any[] = [];
  await operation(streams, "consumeRoomEvents")(client, "/api/rooms/room/events?after=1", new AbortController().signal, (value: any) => pages.push(value));
  assert.equal(new Headers(init?.headers).get("authorization"), "Bearer private-token"); assert.ok(!url.includes("private-token"));
  assert.deepEqual(pages, [page]);
});

test("room SSE reports snapshot reset instead of treating a 409 response as live", async () => {
  const client = createStudioApiClient({ fetch: async () => new Response(JSON.stringify({ error: "游标重置", code: "cursor_reset_required" }), { status: 409 }) });
  await assert.rejects(operation(streams, "consumeRoomEvents")(client, "/events", new AbortController().signal, () => assert.fail("no live event")), (error: any) => error.status === 409);
});

test("late or retried acknowledgements clear only their submitted draft version even while the composer is unmounted", () => {
  const values = new Map<string, string>(), storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) };
  const edit = operation(model, "saveRoomDraft"), read = operation(model, "readRoomDraft"), ack = operation(model, "acknowledgeRoomSubmission");
  edit(storage, "room", "A");
  const request = { goalId: null, goalGeneration: null, command: { type: "message.send", to: "member", body: "A" } };
  const pending = model.prepareRoomSubmission(storage, "room", request as any);
  edit(storage, "room", "B"); ack(storage, "room", pending);
  assert.equal(read(storage, "room").body, "B");
  edit(storage, "room", "A"); const retryable = model.prepareRoomSubmission(storage, "room", request as any);
  const retry = model.prepareRoomSubmission(storage, "room", request as any); assert.equal(retry.idempotencyKey, retryable.idempotencyKey);
  ack(storage, "room", retry); assert.equal(read(storage, "room").body, "");
  assert.equal(model.readRoomSubmission(storage, "room"), null);
  edit(storage, "room", "A"); const next = model.prepareRoomSubmission(storage, "room", request as any);
  edit(storage, "room", "A"); ack(storage, "room", next);
  assert.equal(read(storage, "room").body, "A", "a separately edited identical draft has a distinct identity");
});

test("stale history pages cannot regress authoritative message delivery states", () => {
  const page = (revision: number, deliveryState: string) => ({ schemaVersion: 1, roomId: "room", revision, cursor: 1, hasMore: false, events: [{ id: "e1", sequence: 1 }], messages: [{ id: "m1", sequence: 1, deliveryState }] });
  const current = model.mergeRoomHistory(null, page(5, "responded") as any);
  assert.equal(model.mergeRoomHistory(current, page(2, "queued") as any).messages[0].deliveryState, "responded");
});

test("room filters survive remounts while remaining scoped to workspace, room, goal and view", () => {
  const values = new Map<string, string>(), storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const read = operation(model, "readRoomFilters"), save = operation(model, "saveRoomFilters");
  const scope = { workspaceId: "w1", roomId: "r1", goalId: "g1", view: "conversation" };
  save(storage, scope, { member: "m1", task: "t1" });
  assert.deepEqual(read(storage, scope), { member: "m1", task: "t1" });
  for (const patch of [{ workspaceId: "w2" }, { roomId: "r2" }, { goalId: "g2" }, { goalId: null }, { view: "timeline" }]) assert.deepEqual(read(storage, { ...scope, ...patch }), {});
  save(storage, scope, { member: null, task: "t1" });
  assert.deepEqual(read(storage, scope), { member: null, task: "t1" });
  const key = [...values.keys()][0]; values.set(key, '{broken'); assert.deepEqual(read(storage, scope), {});
  values.set(key, '{"member":{},"task":["t1"],"actor":"m2"}'); assert.deepEqual(read(storage, scope), { actor: "m2" });
  assert.deepEqual(read({ getItem() { throw new Error("storage denied"); } }, scope), {});
  assert.doesNotThrow(() => save({ setItem() { throw new Error("quota"); } }, scope, { member: "m1" }));
});
