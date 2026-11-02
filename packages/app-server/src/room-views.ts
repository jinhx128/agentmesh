import { redactRoomContext } from "@agentmesh/runtime/src/rooms/context.js";

/** Redact at the read boundary, including SSE; never rewrite stored evidence. */
export function serializeRoomView(payload: unknown): string {
  return JSON.stringify(payload, (_key, value) => typeof value === "string" ? redactRoomContext(value).content : value);
}
