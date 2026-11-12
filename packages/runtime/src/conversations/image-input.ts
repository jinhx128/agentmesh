import { existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import type { PreparedAdapterInvocation } from "../adapters/invocation.js";
import { readRoomFile, roomDirectory, roomProcessOwner, roomProcessOwnerIsLive, writeRoomFile } from "../rooms/transactions.js";
import { InvocationResourcePermits } from "../invocations/resource-permits.js";
import type { ConversationMaterial } from "./materials.js";

export interface ConversationImage { mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: string }
export const MAX_CONVERSATION_IMAGE_BYTES = 5 * 1024 * 1024;
/** Prioritize attachments on the current request. Remaining authorized history
 * is supplied in bounded batches on later turns, never acknowledged in advance. */
export function conversationImageBatch(materials: ConversationMaterial[], preferredIds: string[]) {
  const selected = new Set<ConversationMaterial>(), preferred = new Set(preferredIds);
  let count = 0, bytes = 0;
  for (const material of [...materials.filter(item => preferred.has(item.id)), ...materials.filter(item => !preferred.has(item.id))]) {
    if (!material.image) continue;
    const size = Buffer.byteLength(material.image.data, "base64");
    if (count < 8 && bytes + size <= 16 * 1024 * 1024) { selected.add(material); count++; bytes += size; }
  }
  return { materials: materials.filter(item => !item.image || selected.has(item)),
    deferred: materials.filter(item => item.image && !selected.has(item)).map(({ image, ...metadata }) => ({ ...metadata, status: "IMAGE_DEFERRED", reason: "本轮图片容量已满，尚未提供图像；后续回合分批补充，不得声称已看过。" })) };
}

/** A durable permit reference survives an unknown exit and runtime restart.
 * Absent/releasable permits are trusted exit evidence; invalid/starting/live
 * claims retain their files. This never releases a permit or resumes a turn. */
export async function reapConversationImageInputs(activityRoot: string): Promise<number> {
  const permitDirectory = path.join(activityRoot, "control-permits");
  if (!existsSync(permitDirectory)) return 0;
  const claims = new Map((await new InvocationResourcePermits({ directory: permitDirectory }).inspectRecovery()).claims.map(claim => [claim.id, claim]));
  let removed = 0;
  const children = (directory: string, match: RegExp) => {
    if (!existsSync(directory) || lstatSync(directory).isSymbolicLink() || realpathSync(directory) !== directory) return [];
    return readdirSync(directory).filter(name => match.test(name)).map(name => path.join(directory, name))
      .filter(child => lstatSync(child).isDirectory() && !lstatSync(child).isSymbolicLink());
  };
  for (const workspace of children(activityRoot, /^[a-zA-Z0-9_.:-]+$/))
    for (const binding of children(path.join(workspace, "conversation-sessions"), /^[a-f0-9]{64}$/))
      for (const staging of children(path.join(binding, "image-inputs"), /^turn-[a-zA-Z0-9]+$/)) {
        try {
          let lease;
          try { lease = JSON.parse(readRoomFile(path.join(staging, "permit.json")).toString("utf8")); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue;
            const marker = JSON.parse(readRoomFile(path.join(staging, "owner.json")).toString("utf8")), owner = marker.owner;
            if (marker.schemaVersion === 1 && Number.isSafeInteger(owner?.pid) && owner.pid > 0 && typeof owner.host === "string" && (owner.start === null || typeof owner.start === "string") && !roomProcessOwnerIsLive(owner)) {
              rmSync(staging, { recursive: true, force: false }); removed++;
            }
            continue;
          }
          if (lease.schemaVersion !== 1 || typeof lease.permitId !== "string" || !/^[a-f0-9-]{36}$/.test(lease.permitId)) continue;
          const claim = claims.get(lease.permitId);
          if (claim && !claim.canRelease) continue;
          // A new invocation may register after the async snapshot was taken.
          if (!claim && existsSync(path.join(permitDirectory, "claims", `${lease.permitId}.json`))) continue;
          rmSync(staging, { recursive: true, force: false }); removed++;
        } catch { /* Preserve missing/invalid ownership evidence for reconciliation. */ }
      }
  return removed;
}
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
  const registerPermit = (permitId: string) => { if (staging) writeRoomFile(path.join(staging, "permit.json"), JSON.stringify({ schemaVersion: 1, permitId })); };
  if (!images.length) return { invocation, cleanup, registerPermit };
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
      writeRoomFile(path.join(staging, "owner.json"), JSON.stringify({ schemaVersion: 1, owner: roomProcessOwner() }));
      const flags = images.flatMap((image, index) => {
        const extension = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }[image.mimeType];
        const file = path.join(staging!, `${index + 1}.${extension}`);
        writeRoomFile(file, bytes[index]);
        return [toolId === "codex-cli" ? "--image" : "--file", file];
      });
      prepared.command.splice(prepared.command.length - 1, 0, ...flags);
    } catch (error) { cleanup(); throw error; }
  } else throw new Error("IMAGE_INPUT_UNSUPPORTED");
  return { invocation: prepared, cleanup, registerPermit };
}
