import type { ServerResponse } from "node:http";
import type { RoomStore } from "@agentmesh/runtime/src/rooms/store.js";
import { serializeRoomView } from "./room-views.js";

export class RoomHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export function roomInteger(value: string | null, fallback: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > maximum) throw new RoomHttpError(400, "invalid_cursor", "游标或分页参数无效");
  return Number(value);
}

/** Events are immutable and never pruned in v1. A cursor ahead of the local
 * committed history (e.g. a restored backup) requires a fresh snapshot. */
export function readRoomHistory(store: RoomStore, roomId: string, after: number, limit: number) {
  const index = store.readIndex(roomId);
  if (after > index.room.sequence) throw new RoomHttpError(409, "cursor_reset_required", "游标超出当前历史，请重新获取概览后订阅");
  if (limit < 1) throw new RoomHttpError(400, "invalid_limit", "分页数量必须大于零");
  // Another process can commit between reads. Bound this page to the captured
  // index so its message bodies, revision and cursor share one snapshot.
  const events = after === index.room.sequence ? [] : store.readEvents(roomId, after, Math.min(limit, index.room.sequence - after)).events;
  const cursor = events.at(-1)?.sequence ?? after;
  const ids = new Set(events.filter(e => e.type === "message.sent").map(e => e.entityId));
  const messages = ids.size ? store.readMessageRange(roomId, index, after, cursor).filter(m => ids.has(m.id)) : [];
  return { schemaVersion: 1 as const, roomId, revision: index.room.revision, cursor, hasMore: cursor < index.room.sequence, events, messages };
}

export function streamRoomEvents(response: ServerResponse, read: (after: number) => ReturnType<typeof readRoomHistory>, after: number, options: { pollIntervalMs?: number; onClose?: () => void } = {}): () => void {
  let cursor = after, closed = false, blocked = false, idle = 0;
  // Validate before headers so a stale cursor remains a JSON 409 response.
  let initial: ReturnType<typeof readRoomHistory> | null = read(cursor);
  response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  response.flushHeaders();
  const close = () => { if (closed) return; closed = true; clearInterval(timer); response.off("drain", drain); response.off("close", close); options.onClose?.(); if (!response.destroyed) response.end(); };
  const write = (text: string) => { blocked = !response.write(text); };
  const pump = () => {
    if (closed || blocked) return;
    try {
      const page = initial ?? read(cursor); initial = null;
      if (page.events.length) {
        cursor = page.cursor; idle = 0;
        write(`id: ${cursor}\nevent: room.events\ndata: ${serializeRoomView(page)}\n\n`);
      } else if (++idle >= 30) { idle = 0; write(": heartbeat\n\n"); }
    } catch (error) {
      write(`event: room.error\ndata: ${JSON.stringify({ code: error instanceof RoomHttpError ? error.code : "room_unavailable", message: "事件订阅已断开，请重新读取概览" })}\n\n`);
      close();
    }
  };
  const drain = () => { blocked = false; pump(); };
  const timer = setInterval(pump, options.pollIntervalMs ?? 500); timer.unref();
  response.on("drain", drain); response.once("close", close);
  write(": connected\n\n");
  pump();
  return close;
}
