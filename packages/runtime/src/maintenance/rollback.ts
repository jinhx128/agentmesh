import { constants, closeSync, fchmodSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { ConversationSchema } from "@agentmesh/core";
import { syncStorageDirectory, withStorageTransaction } from "../fs/transactions.js";

/** A path the rollback had to change and could not. The caller must stop and report it, never start the older binary. */
export class RollbackError extends Error {
  constructor(readonly file: string, message: string) { super(`${message}: ${file}`); this.name = "RollbackError"; }
}

/** The receipt versions the current runtime writes; anything else here is not a receipt this build produced. */
const Receipt = z.strictObject({
  schemaVersion: z.number().int(), bindingHash: z.string().regex(/^[a-f0-9]{64}$/),
  messageIds: z.array(z.string().min(1)).max(10000), materialHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(10000),
  lastTurnId: z.string().min(1),
  stateKeys: z.array(z.string().max(256)).max(10000).optional(),
  turns: z.number().int().nonnegative().optional(),
  protocol: z.record(z.string().max(200), z.number().int().nonnegative()).optional(),
});
const tempName = /^(\.?)([a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}\.json|context-delivery\.json)\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.tmp$/;

const syncDirectory = (directory: string) => {
  try { if (syncStorageDirectory(directory)) return; } catch (error) { throw new RollbackError(directory, `cannot sync ${(error as Error).message}`); }
  throw new RollbackError(directory, "filesystem does not support durable directory synchronization");
};

const expectDirectory = (directory: string) => {
  let stat;
  try { stat = lstatSync(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw new RollbackError(directory, `cannot stat ${(error as Error).message}`); }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new RollbackError(directory, "expected a directory");
  return true;
};

const writeDurably = (file: string, text: string, mode: number) => {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  const buffer = Buffer.from(text);
  const handle = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    // writeSync may write fewer bytes than requested: a short write must never replace the original with a fragment.
    for (let offset = 0; offset < buffer.length;) offset += writeSync(handle, buffer, offset);
    fchmodSync(handle, mode);
    fsyncSync(handle);
  } catch (error) {
    closeSync(handle); try { unlinkSync(temporary); } catch { /* nothing to clean */ } throw error;
  }
  closeSync(handle);
  try { renameSync(temporary, file); }
  catch (error) { try { unlinkSync(temporary); } catch { /* nothing to clean */ } throw new RollbackError(file, `cannot replace ${(error as Error).message}`); }
};

/** Converts one conversation file in place; returns whether a message marker was removed. */
const convertConversation = (file: string) => {
  let value: unknown;
  try { value = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { throw new RollbackError(file, `cannot read ${(error as Error).message}`); }
  const parsed = ConversationSchema.safeParse(value);
  if (!parsed.success) throw new RollbackError(file, `not a conversation: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  // Edit the stored JSON, not the parsed copy: the schema may normalize fields the older reader expects as written.
  let removed = 0;
  for (const message of (value as { transport?: { messages: Record<string, unknown>[] } }).transport?.messages ?? []) if ("runtime" in message) { delete message.runtime; removed++; }
  if (removed) writeDurably(file, JSON.stringify(value), lstatSync(file).mode & 0o777);
  return removed;
};

/** Converts one receipt file; version 2 ids were never proof of delivery and are dropped for the older reader. */
const convertReceipt = (file: string) => {
  let value: unknown;
  try { value = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { throw new RollbackError(file, `cannot read ${(error as Error).message}`); }
  const parsed = Receipt.safeParse(value);
  if (!parsed.success || ![1, 2, 3].includes(parsed.data.schemaVersion)) throw new RollbackError(file, "not a delivery receipt this build wrote");
  if (parsed.data.schemaVersion === 1) return false;
  const next = { ...parsed.data, schemaVersion: 1, messageIds: parsed.data.schemaVersion === 2 ? [] : parsed.data.messageIds };
  writeDurably(file, JSON.stringify(next), lstatSync(file).mode & 0o777);
  return true;
};

/**
 * Rolls data written by runtime-marked read results back to the shape an older binary can read: conversation
 * files under `workspaces/<ws>/conversations` lose the optional `runtime` marker and
 * `activity/<ws>/conversation-sessions/<key>/context-delivery.json` receipts are written as version 1 again
 * (version 2 ids are dropped, because they were never proof of delivery). Only those locations are touched;
 * stale write temps in them are removed. Any failure is reported so the caller never starts the older binary.
 */
export async function rollbackRuntimeMarkers(root: string) {
  // Re-running always re-syncs the touched directories, so a rename whose directory sync failed is made durable by the retry.
  const dataRoot = path.resolve(root);
  if (!expectDirectory(dataRoot)) throw new RollbackError(dataRoot, "data root does not exist");
  const counts = { conversations: 0, messages: 0, receipts: 0, files: 0 };
  const workspaces = path.join(dataRoot, "workspaces");
  if (expectDirectory(workspaces)) {
    // All conversation writers share the transaction lock in the authority root's parent.
    await withStorageTransaction(path.dirname(dataRoot), () => {
      for (const workspace of readdirSync(workspaces)) {
        const directory = path.join(workspaces, workspace, "conversations");
        if (!expectDirectory(directory)) continue;
        for (const name of readdirSync(directory)) {
          const file = path.join(directory, name);
          if (tempName.test(name)) { unlinkSync(file); continue; }
          if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}\.json$/.test(name)) continue;
          const stat = lstatSync(file);
          if (stat.isSymbolicLink() || !stat.isFile()) throw new RollbackError(file, "expected a regular conversation file");
          counts.files++;
          const removed = convertConversation(file);
          if (removed) { counts.conversations++; counts.messages += removed; }
        }
        syncDirectory(directory);
      }
    });
  }
  const activity = path.join(dataRoot, "activity");
  if (expectDirectory(activity)) {
    for (const workspace of readdirSync(activity)) {
      const sessions = path.join(activity, workspace, "conversation-sessions");
      if (!expectDirectory(sessions)) continue;
      for (const key of readdirSync(sessions)) {
        const directory = path.join(sessions, key);
        if (!expectDirectory(directory)) continue;
        const file = path.join(directory, "context-delivery.json");
        const entries = readdirSync(directory);
        // Receipt writers lock the claim directory itself, so no matching temp here can still be live.
        await withStorageTransaction(directory, () => {
          for (const name of entries) if (tempName.test(name)) unlinkSync(path.join(directory, name));
          if (entries.includes("context-delivery.json")) {
            const stat = lstatSync(file);
            if (stat.isSymbolicLink() || !stat.isFile()) throw new RollbackError(file, "expected a regular receipt file");
            counts.files++;
            if (convertReceipt(file)) counts.receipts++;
          }
          syncDirectory(directory);
        });
      }
    }
  }
  return counts;
}
