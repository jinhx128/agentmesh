import { createHash, randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readStorageFile, replaceStorageFile, writeStorageFile } from "../fs/transactions.js";

/** The private record of what one native session has already been sent. Scoped to the exact
 * owned session and its service route, so a replacement session never inherits an old receipt. */
export const DeliveryReceiptSchema = z.strictObject({
  /** 1: released format. 2 and 3 were written only by unreleased intermediate builds that let a text-shaped task confirm
   *  records, so their ids are never trusted. 4: only a message the runtime marked as a read result confirms its records. */
  schemaVersion: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]), bindingHash: z.string().regex(/^[a-f0-9]{64}$/),
  messageIds: z.array(z.string().min(1)).max(10000), materialHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(10000),
  lastTurnId: z.string().min(1),
  stateKeys: z.array(z.string().max(256)).max(10000).optional(),
  /** Delivered turns in this native session, and the turn at which each fixed instruction block was sent. */
  turns: z.number().int().nonnegative().optional(),
  protocol: z.record(z.string().max(200), z.number().int().nonnegative()).optional(),
});
export type DeliveryReceipt = z.infer<typeof DeliveryReceiptSchema>;

export const deliveryReceiptHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const deliveryReceiptBinding = (identity: { key: string; epoch: number; sessionId: string; configHash: string; contextGeneration?: number }) =>
  deliveryReceiptHash([identity.key, identity.epoch, identity.sessionId, identity.configHash, ...(identity.contextGeneration && identity.contextGeneration > 1 ? [identity.contextGeneration] : [])]);
export const deliveryReceiptFile = (directory: string) => path.join(directory, "context-delivery.json");

/** A session whose service route was accepted as a continuation keeps the receipt it earned under
 * the old route identity; otherwise the whole history would be sent again. */
export function migrateDeliveryReceipt(directory: string, identity: { key: string; epoch: number; sessionId: string; contextGeneration?: number }, fromHash: string, toHash: string): boolean {
  const file = deliveryReceiptFile(directory);
  let text: Buffer;
  try { text = readStorageFile(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  const receipt = DeliveryReceiptSchema.parse(JSON.parse(text.toString("utf8")));
  if (receipt.bindingHash !== deliveryReceiptBinding({ ...identity, configHash: fromHash })) return false;
  const next = DeliveryReceiptSchema.parse({ ...receipt, bindingHash: deliveryReceiptBinding({ ...identity, configHash: toHash }) });
  const temporary = path.join(directory, `.context-${randomUUID()}`);
  let owned = false;
  try {
    writeStorageFile(temporary, JSON.stringify(next), () => { owned = true; });
    replaceStorageFile(temporary, file); owned = false;
  } finally { if (owned) unlinkSync(temporary); }
  return true;
}
