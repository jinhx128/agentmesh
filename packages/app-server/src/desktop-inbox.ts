import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export interface InboxHead { workspaceId: string; conversationId: string; sequence: number }
const key = (head: InboxHead) => JSON.stringify([head.workspaceId, head.conversationId]);
export function isInboxHead(value: unknown): value is InboxHead {
  if (!value || typeof value !== "object") return false;
  const head = value as InboxHead;
  return [head.workspaceId, head.conversationId].every(id => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(id)) && Number.isSafeInteger(head.sequence) && head.sequence >= 0;
}

/** Cursors belong to the installed desktop app, independently of the webview's ephemeral port. */
export class DesktopInbox {
  private seen: Map<string, number> | undefined;
  private heads = new Map<string, number>();
  private readonly pending = new Map<string, number>();
  private readonly unread = new Map<string, Set<number>>();
  private badge?: number;
  constructor(private readonly file: string, private readonly display: (unread: number) => void) {
    try {
      const entries: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (Array.isArray(entries) && entries.every(isInboxHead)) this.seen = new Map(entries.map(row => [key(row), row.sequence]));
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Desktop read cursors could not be loaded."); }
  }
  after(head: InboxHead) {
    const id = key(head);
    return Math.max(this.heads.get(id) ?? 0, this.seen ? this.seen.get(id) ?? 0 : head.sequence, this.pending.get(id) ?? 0);
  }
  read(head: InboxHead) {
    const id = key(head);
    this.pending.set(id, Math.max(this.pending.get(id) ?? 0, head.sequence));
    if (this.heads.has(id) && head.sequence >= (this.seen?.get(id) ?? 0)) this.refresh(this.heads);
  }
  observe(rows: (InboxHead & { incoming?: number[] })[]) {
    if (!rows.every(isInboxHead)) throw new Error("Invalid desktop inbox snapshot.");
    for (const row of rows) {
      const id = key(row), entries = this.unread.get(id) ?? new Set<number>();
      for (const n of row.incoming ?? []) entries.add(n);
      this.unread.set(id, entries);
    }
    this.refresh(new Map(rows.map(row => [key(row), row.sequence])));
  }
  private refresh(heads: Map<string, number>) {
    const seen = new Map<string, number>();
    let changed = !this.seen || this.seen.size !== heads.size, unread = 0;
    for (const [id, latest] of heads) {
      const previous = this.seen ? this.seen.get(id) ?? 0 : latest;
      const through = Math.min(latest, Math.max(previous, this.pending.get(id) ?? 0));
      seen.set(id, through);
      changed ||= this.seen?.get(id) !== through;
      const entries = this.unread.get(id);
      if (entries) {
        for (const n of entries) if (n <= through) entries.delete(n);
        unread += entries.size;
      }
    }
    if (changed) {
      const rows = [...seen].map(([id, sequence]) => { const [workspaceId, conversationId] = JSON.parse(id); return { workspaceId, conversationId, sequence }; });
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify(rows), { mode: 0o600, flag: "wx" });
      renameSync(tmp, this.file);
    }
    for (const id of this.heads.keys()) if (!heads.has(id)) {
      this.unread.delete(id);
      this.pending.delete(id);
    }
    this.heads = heads;
    this.seen = seen;
    for (const [id, through] of this.pending) if (heads.has(id) && through <= heads.get(id)!) this.pending.delete(id);
    if (this.badge !== unread) { this.display(unread); this.badge = unread; }
  }
}
