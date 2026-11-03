import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createStudioServer } from "../packages/app-server/src/server.js";
import { readRoomHistory } from "../packages/app-server/src/room-events.js";
import { RoomContextService } from "../packages/runtime/src/rooms/context.js";
import { RoomService } from "../packages/runtime/src/rooms/service.js";
import { RoomStore } from "../packages/runtime/src/rooms/store.js";
import { createRoomScaleFixture } from "./fixtures/rooms/scale.js";

test("ten rooms with eight members and ten thousand events retain bounded pages and prompt bodies across restart", { timeout: 300000 }, async t => {
  const workspace = mkdtempSync(path.join(tmpdir(), "room-scale-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const fixture = await createRoomScaleFixture(workspace);
  class MeasuredStore extends RoomStore {
    reads = 0; bytes = 0;
    override readBlob(roomId: string, ref: string) { const body = super.readBlob(roomId, ref); this.reads++; this.bytes += body.length; return body; }
    reset() { this.reads = 0; this.bytes = 0; }
  }
  const store = new MeasuredStore(workspace), service = new RoomService(store);
  const samples: object[] = [];
  for (const [number, room] of fixture.rooms.entries()) {
    const index = store.readIndex(room.id);
    assert.equal(index.room.sequence, 10000); assert.equal(index.collections.members.length, 8);
    assert.equal(index.collections.turns.length, 80); assert.equal(index.collections.reviews.length, 20);
    const messageRefs = new Set(index.collections.messages), read = store.readBlob.bind(store);
    store.readBlob = (id, ref) => { assert.ok(!messageRefs.has(ref), "overview must not read historical message bodies"); return read(id, ref); };
    store.reset(); const start = performance.now(), overview = service.readRoomOverview(room.id);
    samples.push({ room: number + 1, overviewMs: performance.now() - start, overviewReads: store.reads, overviewBytes: store.bytes });
    assert.equal(overview.members.length, 8); assert.equal(overview.cursor, 10000); assert.equal(overview.revision, index.room.revision);
    store.readBlob = read;
    for (const after of [0, 498, 500, 4998, 9800, 9999, 10000]) for (const limit of [1, 100, 500]) {
      store.reset(); const page = readRoomHistory(store, room.id, after, limit);
      assert.equal(page.events.length, Math.min(limit, 10000 - after));
      assert.deepEqual(page.events.map(e => e.sequence), Array.from({ length: page.events.length }, (_, i) => after + i + 1));
      assert.equal(page.hasMore, page.cursor < 10000);
      assert.deepEqual(page.messages.map(m => m.id), page.events.filter(e => e.type === "message.sent").map(e => e.entityId));
      assert.ok(page.messages.every(m => m.body.startsWith(`群${number + 1}消息`)));
      assert.ok(store.reads <= Math.ceil(Math.log2(room.messageCount)) + page.messages.length + 1, `message probes should be logarithmic + page size, got ${store.reads}`);
    }
    const restarted = new RoomStore(workspace);
    assert.deepEqual(new RoomService(restarted).readRoomOverview(room.id), overview);
    assert.deepEqual(readRoomHistory(restarted, room.id, 9800, 200), readRoomHistory(store, room.id, 9800, 200));
    store.reset(); const contextStart = performance.now(), memoryBefore = process.memoryUsage().heapUsed;
    const prepared = new RoomContextService(store, { maxBytes: 64 * 1024 }).prepare(room.id, { memberId: room.memberId, goalId: room.goalId, taskId: room.taskId, triggerMessageIds: ["message-9990"] });
    samples.push({ room: number + 1, prepareMs: performance.now() - contextStart, prepareReads: store.reads, prepareBytes: store.bytes, heapDeltaBytes: process.memoryUsage().heapUsed - memoryBefore, promptBytes: prepared.snapshot.inputBytes });
    assert.equal(prepared.snapshot.inputBytes, Buffer.byteLength(prepared.body)); assert.ok(prepared.snapshot.inputBytes <= 64 * 1024);
    assert.ok(prepared.body.includes("硬约束：不得把固定样例声称为真实模型证据")); assert.ok(prepared.body.includes(`群${number + 1}消息9990`));
    assert.equal(prepared.snapshot.bodyRef, createHash("sha256").update(prepared.body).digest("hex"));
    assert.ok(prepared.snapshot.omitted.some(o => o.reason === "budget"));
    const included = new Set(prepared.snapshot.sourceRefs.filter(r => r.kind === "message").map(r => r.messageId));
    for (const omission of prepared.snapshot.omitted.filter(o => o.reason === "budget" && o.ref.startsWith("message:"))) assert.ok(!included.has(omission.ref.slice(8)));
    assert.equal(new RoomContextService(restarted, { maxBytes: 64 * 1024 }).preview(room.id, { memberId: room.memberId, goalId: room.goalId, taskId: room.taskId, triggerMessageIds: ["message-9990"] }).body, prepared.body);
  }
  const configPath = path.join(workspace, "config.toml"); writeFileSync(configPath, "schema_version = 1\n");
  const open = async () => {
    const server = createStudioServer({ cwd: workspace, configPath, authToken: "scale-test", rooms: { autoStart: false, registryPath: path.join(workspace, "registry.json") } });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { get: async (route: string) => { const response = await fetch(url + route, { headers: { Authorization: "Bearer scale-test" } }); assert.equal(response.status, 200); return await response.json() as any; }, close: async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } };
  };
  const first = await open(); let baseline: any;
  try {
    const list = await first.get("/api/rooms?scope=current"); assert.equal(list.rooms.length, 10);
    const route = `/api/rooms/${fixture.rooms[0].id}`, started = performance.now();
    const overview = await first.get(route + "/overview"), history = await first.get(route + `/history?after=${overview.cursor - 200}&limit=200`);
    assert.equal(overview.turns.length, 80); assert.equal(overview.reviews.length, 20); assert.equal(overview.activity.length, 8);
    assert.ok(!JSON.stringify(overview).includes("固定资料讨论")); assert.ok(Buffer.byteLength(JSON.stringify(overview)) < 256 * 1024);
    assert.equal(history.events.length, 200); assert.equal(history.events[0].sequence, 9801); assert.equal(history.cursor, 10000);
    samples.push({ httpFirstViewMs: performance.now() - started, overviewPayloadBytes: Buffer.byteLength(JSON.stringify(overview)), historyPayloadBytes: Buffer.byteLength(JSON.stringify(history)) });
    baseline = { overview, history };
  } finally { await first.close(); }
  const second = await open();
  try {
    const route = `/api/rooms/${fixture.rooms[0].id}`;
    const overview = await second.get(route + "/overview");
    // Workspace discovery timestamps belong to this server session, not the
    // persisted Room revision. Compare the stable workspace identity separately.
    const stable = ({ workspace: w, ...room }: any) => ({ ...room, workspace: { id: w.id, path: w.path, label: w.label, enabled: w.enabled } });
    assert.deepEqual(stable(overview), stable(baseline.overview));
    assert.deepEqual(await second.get(route + "/history?after=9800&limit=200"), baseline.history);
  } finally { await second.close(); }
  t.diagnostic(JSON.stringify({ seedMs: fixture.seedMs, rooms: 10, membersPerRoom: 8, eventsPerRoom: 10000, messagesPerRoom: fixture.rooms[0].messageCount, samples }));
});
