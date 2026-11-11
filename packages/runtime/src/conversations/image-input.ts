import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import type { PreparedAdapterInvocation } from "../adapters/invocation.js";
import { roomDirectory, writeRoomFile } from "../rooms/transactions.js";

export interface ConversationImage { mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: string }
export const MAX_CONVERSATION_IMAGE_BYTES = 5 * 1024 * 1024;
export function conversationImageMime(bytes: Buffer): ConversationImage["mimeType"] | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return undefined;
}

/** Structured image inputs, never base64 embedded in the text prompt. Only the
 * already-authorized bytes are staged; provider tools remain disabled. */
export function attachConversationImages(toolId: string, invocation: PreparedAdapterInvocation, images: ConversationImage[], bindingDirectory: string) {
  let staging: string | undefined;
  const cleanup = () => { if (staging) { rmSync(staging, { recursive: true, force: true }); staging = undefined; } };
  if (!images.length) return { invocation, cleanup };
  const bytes = images.map(image => Buffer.from(image.data, "base64"));
  if (images.length > 8 || bytes.some(content => content.length > MAX_CONVERSATION_IMAGE_BYTES) || bytes.reduce((sum, content) => sum + content.length, 0) > 16 * 1024 * 1024) throw new Error("IMAGE_INPUT_TOO_LARGE");
  if (bytes.some((content, index) => conversationImageMime(content) !== images[index].mimeType)) throw new Error("IMAGE_INPUT_INVALID");
  const prepared = { ...invocation, command: [...invocation.command] };
  if (toolId === "claude-code-cli") {
    prepared.command.push("--input-format", "stream-json");
    prepared.stdin = JSON.stringify({ type: "user", message: { role: "user", content: [
      { type: "text", text: invocation.stdin ?? "" },
      ...images.map(image => ({ type: "image", source: { type: "base64", media_type: image.mimeType, data: image.data } })),
    ] } }) + "\n";
  } else if (toolId === "antigravity-cli") {
    prepared.stdin = JSON.stringify({ ...JSON.parse(invocation.stdin!), images });
  } else if (toolId === "codex-cli" || toolId === "opencode-cli") {
    try {
      staging = mkdtempSync(path.join(roomDirectory(bindingDirectory, ["image-inputs"], true), "turn-"));
      const flags = images.flatMap((image, index) => {
        const extension = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }[image.mimeType];
        const file = path.join(staging!, `${index + 1}.${extension}`);
        writeRoomFile(file, bytes[index]);
        return [toolId === "codex-cli" ? "--image" : "--file", file];
      });
      prepared.command.splice(prepared.command.length - 1, 0, ...flags);
    } catch (error) { cleanup(); throw error; }
  } else throw new Error("IMAGE_INPUT_UNSUPPORTED");
  return { invocation: prepared, cleanup };
}
