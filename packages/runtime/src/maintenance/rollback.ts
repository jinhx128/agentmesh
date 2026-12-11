import { constants, closeSync, fchmodSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { ConversationSchema } from "@agentmesh/core";
import { syncStorageDirectory, withStorageTransaction } from "../fs/transactions.js";

/** A path the rollback had to change and could not. The caller must stop and report it, never start the older binary. */
export class RollbackError extends Error {
  constructor(readonly file: string, message: string) { super(`${message}: ${file}`); this.name = "RollbackError"; }
}

const Receipt = z.strictObject({
  schemaVersion: z.number().int(), bindingHash: z.string().regex(/^[a-f0-9]{64}$/),
  messageIds: z.array(z.string().min(1)).max(10000), materialHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(10000),
  lastTurnId: z.string().min(1),
  stateKeys: z.array(z.string().max(256)).max(10000).optional(),
  turns: z.number().int().nonnegative().optional(),
  protocol: z.record(z.string().max(200), z.number().int().nonnegative()).optional(),
});
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
/** Write temps use `.<name>.<uuid>.tmp`; the earlier script wrote `<name>.<uuid>.tmp` without the dot. */
const temporaryOf = (target: RegExp | string, name: string) => {
  const match = new RegExp(`^\\.?(.+)\\.${uuid}\\.tmp$`).exec(name);
  return !!match && (typeof target === "string" ? match[1] === target : target.test(match[1]));
};
const conversationName = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}\.json$/;
const claimKey = /^[a-f0-9]{64}$/;

const fail = (file: string, action: string, error: unknown): never => {
  if (error instanceof RollbackError) throw error;
  throw new RollbackError(file, `cannot ${action} ${(error as Error).message}`);
};
/** Same identity rules as the authority store (`secureDir` / `secureFile`): a real entry, owned by us, private. */
const inspect = (file: string, kind: "directory" | "file"): Stats | null => {
  let stat: Stats;
  try { stat = lstatSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; return fail(file, "stat", error); }
  if (stat.isSymbolicLink() || (kind === "directory" ? !stat.isDirectory() : !stat.isFile())) throw new RollbackError(file, `expected a regular ${kind}`);
  if ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw new RollbackError(file, `${kind} is not private to this user, which the authority store also rejects`);
  return stat;
};
const list = (directory: string) => { try { return readdirSync(directory); } catch (error) { return fail(directory, "list", error); } };
const syncDirectory = (directory: string) => {
  try { if (syncStorageDirectory(directory)) return; } catch (error) { fail(directory, "sync", error); }
  throw new RollbackError(directory, "filesystem does not support durable directory synchronization");
};
const readJson = (file: string): unknown => {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch (error) { return fail(file, "read", error); }
};
const removeTemporary = (file: string) => { try { unlinkSync(file); } catch (error) { fail(file, "remove", error); } };

const writeDurably = (file: string, text: string, mode: number) => {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  const buffer = Buffer.from(text);
  let handle: number;
  try { handle = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error) { return fail(file, "create a temporary file for", error); }
  try {
    // writeSync may write fewer bytes than requested: a short write must never replace the original with a fragment.
    for (let offset = 0; offset < buffer.length;) offset += writeSync(handle, buffer, offset);
    fchmodSync(handle, mode);
    fsyncSync(handle);
  } catch (error) {
    closeSync(handle); try { unlinkSync(temporary); } catch { /* nothing to clean */ }
    return fail(file, "write", error);
  }
  closeSync(handle);
  try { renameSync(temporary, file); }
  catch (error) { try { unlinkSync(temporary); } catch { /* nothing to clean */ } fail(file, "replace", error); }
};

/** Removes the runtime marker; the stored JSON is edited, not the parsed copy, so nothing else is normalized. */
const convertConversation = (file: string, workspace: string, stat: Stats) => {
  const value = readJson(file);
  const parsed = ConversationSchema.safeParse(value);
  if (!parsed.success) throw new RollbackError(file, `not a conversation (${parsed.error.issues[0]?.message ?? "invalid"})`);
  if (parsed.data.id !== path.basename(file, ".json") || parsed.data.workspaceId !== workspace) throw new RollbackError(file, "conversation does not belong to this file name or workspace directory");
  let removed = 0;
  for (const message of (value as { transport?: { messages: Record<string, unknown>[] } }).transport?.messages ?? []) if ("runtime" in message) { delete message.runtime; removed++; }
  if (removed) writeDurably(file, JSON.stringify(value), stat.mode & 0o777);
  return removed;
};

/** Version 4 ids are proven; versions 2 and 3 came from unreleased builds whose ids may never have been sent. */
const convertReceipt = (file: string, stat: Stats) => {
  const parsed = Receipt.safeParse(readJson(file));
  if (!parsed.success || ![1, 2, 3, 4].includes(parsed.data.schemaVersion)) throw new RollbackError(file, "not a delivery receipt this build wrote");
  if (parsed.data.schemaVersion === 1) return false;
  const proven = parsed.data.schemaVersion === 4;
  writeDurably(file, JSON.stringify({ ...parsed.data, schemaVersion: 1, messageIds: proven ? parsed.data.messageIds : [] }), stat.mode & 0o777);
  return true;
};

/**
 * Rolls data written by runtime-marked read results back to what an older binary reads. Run it on the client
 * authority root with the app quit: conversation files under `workspaces/<ws>/conversations` lose the optional
 * `runtime` marker, and `activity/<ws>/conversation-sessions/<key>/context-delivery.json` is written as version 1
 * again (ids of unproven versions are dropped). Only those locations are touched, under the same transaction locks
 * the writers use. Anything that does not look like a healthy authority root, and any failure, is reported with its
 * path so the caller never starts the older binary on half-converted data.
 */
export async function rollbackRuntimeMarkers(root: string) {
  const dataRoot = path.resolve(root);
  const counts = { conversations: 0, messages: 0, receipts: 0, files: 0 };
  if (!inspect(dataRoot, "directory")) throw new RollbackError(dataRoot, "data root does not exist");
  for (const required of ["manifest.json", "call-run-index.json"]) if (!inspect(path.join(dataRoot, required), "file")) throw new RollbackError(dataRoot, `not a client authority root (no ${required})`);
  await withStorageTransaction(path.dirname(dataRoot), () => {
    // A pending restore decides which tree is authoritative; the store refuses to start until it is recovered.
    if (lstatSyncOrNull(`${dataRoot}.restore-marker`)) throw new RollbackError(`${dataRoot}.restore-marker`, "a restore is pending; start the app once to recover it before rolling back");
    const workspaces = path.join(dataRoot, "workspaces");
    if (inspect(workspaces, "directory")) for (const workspace of list(workspaces)) {
      const workspaceDirectory = path.join(workspaces, workspace);
      if (!inspect(workspaceDirectory, "directory")) continue;
      const directory = path.join(workspaceDirectory, "conversations");
      if (!inspect(directory, "directory")) continue;
      for (const name of list(directory)) {
        const file = path.join(directory, name);
        if (temporaryOf(conversationName, name)) { removeTemporary(file); continue; }
        if (!conversationName.test(name)) continue;
        const stat = inspect(file, "file")!;
        counts.files++;
        const removed = convertConversation(file, workspace, stat);
        if (removed) { counts.conversations++; counts.messages += removed; }
      }
      syncDirectory(directory);
    }
  });
  const activity = path.join(dataRoot, "activity");
  if (!inspect(activity, "directory")) return counts;
  for (const workspace of list(activity)) {
    const workspaceDirectory = path.join(activity, workspace);
    if (!inspect(workspaceDirectory, "directory")) continue;
    const sessions = path.join(workspaceDirectory, "conversation-sessions");
    if (!inspect(sessions, "directory")) continue;
    for (const key of list(sessions)) {
      const directory = path.join(sessions, key);
      if (!claimKey.test(key) || !inspect(directory, "directory")) continue;
      // Receipt writers hold this directory's lock, so listing and converting happen inside it.
      try {
        await withStorageTransaction(directory, () => {
          for (const name of list(directory)) if (temporaryOf("context-delivery.json", name)) removeTemporary(path.join(directory, name));
          const file = path.join(directory, "context-delivery.json"), stat = inspect(file, "file");
          if (stat) { counts.files++; if (convertReceipt(file, stat)) counts.receipts++; }
          syncDirectory(directory);
        });
      } catch (error) { fail(directory, "lock or convert", error); }
    }
  }
  return counts;
}

function lstatSyncOrNull(file: string) {
  try { return lstatSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; return fail(file, "stat", error); }
}
