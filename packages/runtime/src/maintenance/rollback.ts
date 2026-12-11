import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

/** A path the rollback had to change and could not. The caller must stop and report it, never start the older binary. */
export class RollbackError extends Error {
  constructor(readonly file: string, message: string) { super(`${message}: ${file}`); this.name = "RollbackError"; }
}

const conversationFile = /[/\\]workspaces[/\\][^/\\]+[/\\]conversations[/\\][^/\\]+\.json$/;
const receiptFile = /[/\\]activity[/\\][^/\\]+[/\\]conversation-sessions[/\\][^/\\]+[/\\]context-delivery\.json$/;
const staleTemp = /^\.(.+)\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;

const writeDurably = (file: string, text: string, mode: number) => {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  const handle = openSync(temporary, "w", mode);
  try { writeSync(handle, text); fsyncSync(handle); } catch (error) { closeSync(handle); try { unlinkSync(temporary); } catch { /* nothing to clean */ } throw error; }
  closeSync(handle);
  try { renameSync(temporary, file); } catch (error) { try { unlinkSync(temporary); } catch { /* nothing to clean */ } throw error; }
  const directory = openSync(path.dirname(file), "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
};

/**
 * Rolls data written by the runtime-marked read results back to the shape an older binary can read:
 * conversation files lose the optional `runtime` marker and receipts are written as schemaVersion 1 again.
 * Only those two locations are touched; any failure is reported so the caller never starts the older binary.
 */
export function rollbackRuntimeMarkers(root: string) {
  const counts = { conversations: 0, messages: 0, receipts: 0, files: 0 };
  const visit = (directory: string) => {
    let names: string[];
    try { names = readdirSync(directory); } catch (error) { throw new RollbackError(directory, `cannot list ${(error as Error).message}`); }
    for (const name of names) {
      const file = path.join(directory, name), stat = lstatSync(file);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) { visit(file); continue; }
      const stale = staleTemp.exec(name);
      if (stale) { unlinkSync(file); continue; }
      const conversation = conversationFile.test(file), receipt = receiptFile.test(file);
      if (!conversation && !receipt) continue;
      let value: any;
      try { value = JSON.parse(readFileSync(file, "utf8")); } catch (error) { throw new RollbackError(file, `cannot read ${(error as Error).message}`); }
      counts.files++;
      if (conversation) {
        if (!value?.transport || !Array.isArray(value.transport.messages)) throw new RollbackError(file, "not a conversation");
        let changed = false;
        for (const message of value.transport.messages) if (message && typeof message === "object" && "runtime" in message) { delete message.runtime; counts.messages++; changed = true; }
        if (changed) { writeDurably(file, JSON.stringify(value), stat.mode & 0o777); counts.conversations++; }
      } else {
        if (typeof value?.schemaVersion !== "number" || value.schemaVersion <= 1) continue;
        if (!value.bindingHash || !Array.isArray(value.messageIds)) throw new RollbackError(file, "not a delivery receipt");
        value.schemaVersion = 1;
        writeDurably(file, JSON.stringify(value), stat.mode & 0o777);
        counts.receipts++;
      }
    }
  };
  visit(path.resolve(root));
  return counts;
}
