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
  private badge?: boolean;
  constructor(private readonly file: string, private readonly display: (unread: boolean) => void) {
    try {
      const entries: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (Array.isArray(entries) && entries.every(isInboxHead)) this.seen = new Map(entries.map(row => [key(row), row.sequence]));
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Desktop read cursors could not be loaded."); }
  }
  read(head: InboxHead) {
    const id = key(head);
    this.pending.set(id, Math.max(this.pending.get(id) ?? 0, head.sequence));
    if (this.heads.has(id) && head.sequence <= this.heads.get(id)!) this.refresh(this.heads);
  }
  observe(rows: InboxHead[]) {
    if (!rows.every(isInboxHead)) throw new Error("Invalid desktop inbox snapshot.");
    this.refresh(new Map(rows.map(row => [key(row), row.sequence])));
  }
  private refresh(heads: Map<string, number>) {
    const seen = new Map<string, number>();
    let changed = !this.seen || this.seen.size !== heads.size, unread = false;
    for (const [id, latest] of heads) {
      const previous = this.seen ? this.seen.get(id) ?? 0 : latest;
      const through = Math.min(latest, Math.max(previous, this.pending.get(id) ?? 0));
      seen.set(id, through);
      changed ||= this.seen?.get(id) !== through;
      unread ||= latest > through;
    }
    if (changed) {
      const rows = [...seen].map(([id, sequence]) => { const [workspaceId, conversationId] = JSON.parse(id); return { workspaceId, conversationId, sequence }; });
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify(rows), { mode: 0o600, flag: "wx" });
      renameSync(tmp, this.file);
    }
    this.heads = heads;
    this.seen = seen;
    for (const [id, through] of this.pending) if (!heads.has(id) || through <= heads.get(id)!) this.pending.delete(id);
    if (this.badge !== unread) { this.display(unread); this.badge = unread; }
  }
}
