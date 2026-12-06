import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { readRoomFile, roomProcessOwnerIsLive } from "../rooms/transactions.js";
import { InvocationResourcePermits } from "../invocations/resource-permits.js";
import { conversationImageMime } from '../file-content/image-type.js';
export { conversationImageMime } from '../file-content/image-type.js';
import type { ConversationMaterial } from "./materials.js";

export interface ConversationImage { mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: string }
export const MAX_CONVERSATION_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGE_ORIGINAL_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_COUNT = 8, MAX_TURN_IMAGE_BYTES = 16 * 1024 * 1024;
export const MODEL_IMAGE_TARGET = MAX_TURN_IMAGE_BYTES / MAX_IMAGE_COUNT;

/** Called only for large originals. Decode the first frame with bounded resources;
 * never transcode the stored attachment or rely on an external executable. */
export async function prepareImagePreview(bytes: Buffer, mimeType: ConversationImage["mimeType"]) {
  if (bytes.length > MAX_IMAGE_ORIGINAL_BYTES) throw new Error("IMAGE_INPUT_ORIGINAL_TOO_LARGE");
  const { default: sharp } = await import("sharp").catch(() => { throw new Error("IMAGE_INPUT_PROCESSOR_UNAVAILABLE"); });
  try {
    const source = sharp(bytes, { pages: 1, limitInputPixels: 64 * 1024 * 1024, failOn: "error" });
    const metadata = await source.metadata();
    const firstFrameOnly = (metadata.pages ?? 1) > 1;
    let edge = Math.min(4096, Math.max(metadata.width, metadata.pageHeight ?? metadata.height));
    for (let pass = 0; pass < 4; pass++) {
      const resized = source.clone().autoOrient().resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true }).timeout({ seconds: 15 });
      if (mimeType === "image/png" && pass === 0) {
        const png = await resized.clone().png().toBuffer();
        if (png.length <= MODEL_IMAGE_TARGET) return { image: { mimeType, data: png.toString("base64") }, firstFrameOnly };
      }
      const format = metadata.hasAlpha ? "image/webp" : "image/jpeg";
      const copy = await (metadata.hasAlpha ? resized.webp({ quality: 85, effort: 2 }) : resized.jpeg({ quality: 85 })).toBuffer();
      if (copy.length <= MODEL_IMAGE_TARGET) return { image: { mimeType: format as ConversationImage['mimeType'], data: copy.toString("base64") }, firstFrameOnly };
      edge = Math.max(1, Math.floor(edge * Math.sqrt(MODEL_IMAGE_TARGET / copy.length) * 0.9));
    }
  } catch (error) {
    throw new Error("IMAGE_INPUT_PREVIEW_FAILED", { cause: error });
  }
  throw new Error("IMAGE_INPUT_PREVIEW_FAILED");
}
/** Prioritize attachments on the current request. Remaining authorized history
 * is supplied in bounded batches on later turns, never acknowledged in advance. */
export function conversationImageBatch(materials: ConversationMaterial[], preferredIds: string[]) {
  const selected = new Set<ConversationMaterial>(), preferred = new Set(preferredIds);
  let count = 0, bytes = 0;
  for (const material of [...materials.filter(item => preferred.has(item.id)), ...materials.filter(item => !preferred.has(item.id))]) {
    if (!material.image) continue;
    const size = Buffer.byteLength(material.image.data, "base64");
    if (count < MAX_IMAGE_COUNT && bytes + size <= MAX_TURN_IMAGE_BYTES) { selected.add(material); count++; bytes += size; }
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


/** Images go to the member's worker as structured inputs, never as base64 inside the text prompt. */
export function validateConversationImages(images: ConversationImage[]) {
  if (!images.length) return;
  const bytes = images.map(image => Buffer.from(image.data, "base64"));
  if (images.length > MAX_IMAGE_COUNT || bytes.some(content => content.length > MAX_CONVERSATION_IMAGE_BYTES) || bytes.reduce((sum, content) => sum + content.length, 0) > MAX_TURN_IMAGE_BYTES) throw new Error("IMAGE_INPUT_TOO_LARGE");
  if (bytes.some((content, index) => conversationImageMime(content) !== images[index].mimeType)) throw new Error("IMAGE_INPUT_INVALID");
}
