import type { StudioApiClient } from "./client.js";
import { StudioApiError } from "./client.js";
import type { RoomHistoryPage } from "./rooms.js";

/** fetch keeps the existing header/cookie authentication; the token never
 * becomes part of a URL. Consumers retain the last applied cursor. */
export async function consumeRoomEvents(client: StudioApiClient, path: string, signal: AbortSignal, onPage: (page: RoomHistoryPage) => void | Promise<void>, onOpen?: () => void): Promise<void> {
  if (!client.openEventStream) throw new Error("当前客户端不支持事件订阅");
  const response = await client.openEventStream(path, signal);
  if (!response.body) throw new Error("事件订阅没有响应正文");
  if (!signal.aborted) onOpen?.();
  const reader = response.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        const lines = frame.split("\n"), field = (key: string) => lines.filter(line => line.startsWith(key + ":")).map(line => line.slice(key.length + 1).trimStart()).join("\n");
        const event = field("event"), data = field("data");
        if (!data) continue;
        if (event === "room.error") {
          const error = JSON.parse(data) as { code?: string };
          throw new StudioApiError({ kind: "http", message: "订阅已断开，请重新读取群状态", url: "", status: error.code === "cursor_reset_required" ? 409 : 503 });
        }
        if (event !== "room.events") continue;
        const page = JSON.parse(data) as RoomHistoryPage;
        if (page.schemaVersion !== 1 || !Number.isSafeInteger(page.cursor) || page.cursor < 0 || !Number.isSafeInteger(page.revision) || !Array.isArray(page.events) || !Array.isArray(page.messages) || field("id") !== String(page.cursor)) throw new Error("事件页或游标无效");
        await onPage(page);
      }
      if (buffer.length > 32 * 1024 * 1024) throw new Error("事件帧超过大小限制");
      if (done) { if (buffer.trim()) throw new Error("事件订阅帧未完成"); return; }
    }
  } finally { signal.removeEventListener("abort", cancel); await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
