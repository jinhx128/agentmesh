import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createStudioServer } from "../packages/app-server/src/server.js";
import { RoomService } from "../packages/runtime/src/rooms/service.js";
import { RoomStore } from "../packages/runtime/src/rooms/store.js";
import { readRoomHistory } from "../packages/app-server/src/room-events.js";

async function setup(t: any) {
  const workspace = mkdtempSync(path.join(tmpdir(), "room-events-")), output = path.join(workspace, "output"); mkdirSync(output);
  const service = new RoomService(new RoomStore(workspace));
  const room = await service.createRoom({ title: "实时团队", outputPath: output, members: [{ agentId: "test", name: "主持", role: "coordinator", responsibility: "整理" }] });
  const server = createStudioServer({ cwd: workspace, authToken: "secret", rooms: { autoStart: false, registryPath: path.join(workspace, "registry.json"), eventPollIntervalMs: 10 } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/rooms/${room.room.id}`;
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(workspace, { recursive: true, force: true }); });
  const send = (body: string) => service.applyRoomCommand(room.room.id, { idempotencyKey: randomUUID(), goalId: null, goalGeneration: null, command: { type: "message.send", to: room.members[0].id, body } }, { kind: "user" });
  const subscribe = async (after: number) => {
    const response = await fetch(url + "/events?after=" + after, { headers: { Authorization: "Bearer secret" }, signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200); assert.match(response.headers.get("content-type")!, /text\/event-stream/);
    const reader = response.body!.getReader(), decoder = new TextDecoder(); let text = "";
    const page = async () => {
      while (true) {
        const end = text.indexOf("\n\n");
        if (end >= 0) {
          const frame = text.slice(0, end); text = text.slice(end + 2);
          const data = frame.split("\n").find(line => line.startsWith("data: "));
          if (data) return { id: frame.split("\n").find(line => line.startsWith("id: "))?.slice(4), payload: JSON.parse(data.slice(6)) };
          continue;
        }
        const chunk = await reader.read(); assert.equal(chunk.done, false, "stream ended before event"); text += decoder.decode(chunk.value, { stream: true });
      }
    };
    return { page, close: () => reader.cancel() };
  };
  return { service, room, server, url, send, subscribe };
}

test("SSE replays committed events then follows new commits, and reconnect starts after the acknowledged cursor", async t => {
  const c = await setup(t); await c.send("before subscription");
  const first = await c.subscribe(0), history = await first.page();
  assert.equal(Number(history.id), history.payload.cursor);
  assert.ok(history.payload.messages.some((m: any) => m.body === "before subscription"));
  await c.send("live event"); const live = await first.page();
  assert.ok(live.payload.events.every((e: any) => e.sequence > history.payload.cursor));
  await first.close();
  await c.send("during disconnection");
  const second = await c.subscribe(live.payload.cursor), replay = await second.page();
  assert.ok(replay.payload.events.every((e: any) => e.sequence > live.payload.cursor));
  assert.ok(replay.payload.messages.some((m: any) => m.body === "during disconnection"));
  const sequences = [...history.payload.events, ...live.payload.events, ...replay.payload.events].map(e => e.sequence);
  assert.equal(new Set(sequences).size, sequences.length);
  await second.close();
});

test("SSE authentication and invalid cursor errors occur before streaming headers", async t => {
  const c = await setup(t);
  const unauthenticated = await fetch(c.url + "/events?after=0&token=secret");
  assert.equal(unauthenticated.status, 401);
  const response = await fetch(c.url + "/events?after=999999", { headers: { Authorization: "Bearer secret" } });
  assert.equal(response.status, 409); assert.match(response.headers.get("content-type")!, /application\/json/);
  assert.equal((await response.json() as any).code, "cursor_reset_required");
  const bad = await fetch(c.url + "/events?after=-1", { headers: { Authorization: "Bearer secret" } }); assert.equal(bad.status, 400);
});

test("SSE redacts credentials in both replay and live messages without changing cursors", async t => {
  const c = await setup(t), secret = "sk-abcdefghijklmnopqrstuvwxyz1234567890";
  await c.send(`公开内容 api_key=${secret}`);
  const stream = await c.subscribe(0), replay = await stream.page();
  assert.ok(!JSON.stringify(replay.payload).includes(secret));
  assert.ok(replay.payload.messages.some((m: any) => m.body.includes("公开内容")));
  await c.send(`live password=${secret}`);
  const live = await stream.page(); assert.ok(!JSON.stringify(live.payload).includes(secret));
  assert.ok(live.payload.cursor > replay.payload.cursor); await stream.close();
});

test("server shutdown closes live event streams instead of hanging on subscribers", async t => {
  const c = await setup(t), subscription = await c.subscribe(0); await subscription.page();
  const closed = new Promise<void>(resolve => c.server.close(() => resolve()));
  const timer = setTimeout(() => { throw new Error("shutdown hung on SSE"); }, 3000);
  try { await closed; } finally { clearTimeout(timer); await subscription.close(); }
});

test("small history pages do not load the entire conversation body collection", async t => {
  const c = await setup(t);
  for (let i = 0; i < 8; i++) await c.send("message " + i);
  const store = c.service.store, original = store.readCollection.bind(store);
  store.readCollection = (roomId, index, collection) => {
    assert.notEqual(collection, "messages", "history must seek only the page's messages");
    return original(roomId, index, collection);
  };
  const cursor = store.readIndex(c.room.room.id).room.sequence;
  const page = readRoomHistory(store, c.room.room.id, cursor - 1, 1);
  assert.equal(page.messages.length, 1); assert.equal(page.messages[0].body, "message 7");
});
