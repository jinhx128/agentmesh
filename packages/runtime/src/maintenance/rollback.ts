import { lstatSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

/**
 * Rolls data written by the runtime-marked read results back to the shape an older binary can read:
 * conversation files lose the optional `runtime` marker and receipts are written as schemaVersion 1 again.
 * Older binaries parse both with strict objects, so those keys would otherwise make the data unreadable.
 */
export function rollbackRuntimeMarkers(root: string) {
  const counts = { conversations: 0, messages: 0, receipts: 0, files: 0 };
  const visit = (directory: string) => {
    let names: string[];
    try { names = readdirSync(directory); } catch { return; }
    for (const name of names) {
      const file = path.join(directory, name), stat = lstatSync(file);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) { visit(file); continue; }
      if (!name.endsWith(".json")) continue;
      let value: any;
      try { value = JSON.parse(readFileSync(file, "utf8")); } catch { continue; }
      counts.files++;
      let changed = false;
      if (value && typeof value === "object" && value.transport && Array.isArray(value.transport.messages)) {
        for (const message of value.transport.messages) if (message && typeof message === "object" && "runtime" in message) { delete message.runtime; counts.messages++; changed = true; }
        if (changed) counts.conversations++;
      } else if (value && typeof value === "object" && value.bindingHash && Array.isArray(value.messageIds) && value.schemaVersion === 2) {
        value.schemaVersion = 1; counts.receipts++; changed = true;
      }
      if (!changed) continue;
      const mode = stat.mode & 0o777, temporary = `${file}.${randomUUID()}.tmp`;
      writeFileSync(temporary, JSON.stringify(value), { mode });
      renameSync(temporary, file);
    }
  };
  visit(path.resolve(root));
  return counts;
}
