import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export interface InboxHead { workspaceId: string; conversationId: string; sequence: number }
/** A confirmation a member is waiting on, as the runtime lists it per conversation. */
export interface InboxApproval { id: string; member: string; kind: string; title: string }
/** Asks the desktop shell to draw the person's attention to a new confirmation. */
export interface InboxAttention { workspaceId: string; conversationId: string; id: string; title: string; body: string }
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
  /** Pending confirmations per conversation, and the ones already announced. */
  private readonly approvals = new Map<string, number>();
  private readonly announced = new Set<string>();
  /** Unread replies already announced, one marker per conversation and sequence. */
  private readonly announcedReplies = new Set<string>();
  /** The first snapshot after launch is a baseline: it never notifies about existing history. */
  private observedOnce = false;
  constructor(private readonly file: string, private readonly display: (unread: number) => void, private readonly attention?: (notice: InboxAttention) => void) {
    try {
      const entries: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (Array.isArray(entries) && entries.every(isInboxHead)) this.seen = new Map(entries.map(row => [key(row), row.sequence]));
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Desktop read cursors could not be loaded."); }
  }
  /** Asks for everything after the read cursor, so each snapshot carries the runtime's whole unread list. */
  after(head: InboxHead) {
    const id = key(head);
    return Math.max(this.seen ? this.seen.get(id) ?? 0 : head.sequence, this.pending.get(id) ?? 0);
  }
  read(head: InboxHead) {
    const id = key(head);
    this.pending.set(id, Math.max(this.pending.get(id) ?? 0, head.sequence));
    if (this.heads.has(id) && head.sequence >= (this.seen?.get(id) ?? 0)) this.refresh(this.heads);
  }
  observe(rows: (InboxHead & { incoming?: number[]; title?: string; approvals?: InboxApproval[] })[]) {
    if (!rows.every(isInboxHead)) throw new Error("Invalid desktop inbox snapshot.");
    // The runtime may stop counting an earlier reply once the request settles; mirror its list.
    for (const row of rows) this.unread.set(key(row), new Set(row.incoming ?? []));
    const pending = new Set<string>();
    this.approvals.clear();
    for (const row of rows) {
      const approvals = Array.isArray(row.approvals) ? row.approvals.filter(a => a && typeof a.id === "string" && typeof a.title === "string") : [];
      if (approvals.length) this.approvals.set(key(row), approvals.length);
      for (const approval of approvals) {
        pending.add(approval.id);
        if (this.announced.has(approval.id)) continue;
        this.announced.add(approval.id);
        const question = approval.kind === "question";
        const verb = question ? "问你" : approval.kind === "edit" ? "想修改" : approval.kind === "command" ? "想运行" : "想执行";
        try { this.attention?.({ workspaceId: row.workspaceId, conversationId: row.conversationId, id: approval.id,
          title: `${String(approval.member).slice(0, 40)} ${question ? "有问题等你回答" : "等你确认"}`, body: `${verb}：${approval.title.slice(0, 160)}${row.title ? `（${String(row.title).slice(0, 40)}）` : ""}` }); }
        catch { /* A failed notice never blocks the badge. */ }
      }
    }
    for (const id of this.announced) if (!pending.has(id)) this.announced.delete(id);
    // A finished reply is worth a system notification whenever the window is not in front; the shell
    // suppresses it while focused. One request notifies once, on its result message.
    const announced = new Set<string>();
    for (const row of rows) for (const sequence of row.incoming ?? []) {
      const marker = `reply:${key(row)}:${sequence}`;
      announced.add(marker);
      if (!this.observedOnce || this.announcedReplies.has(marker)) continue;
      this.announcedReplies.add(marker);
      try { this.attention?.({ workspaceId: row.workspaceId, conversationId: row.conversationId, id: marker,
        title: "会话有新回复", body: row.title ? `「${String(row.title).slice(0, 40)}」的回复已完成` : "一个会话的回复已完成" }); }
      catch { /* A failed notice never blocks the badge. */ }
    }
    this.observedOnce = true;
    for (const marker of this.announcedReplies) if (!announced.has(marker)) this.announcedReplies.delete(marker);
    this.refresh(new Map(rows.map(row => [key(row), row.sequence])));
  }
  /** Unread replies per conversation, the same numbers the Dock badge sums. */
  counts(): (Omit<InboxHead, "sequence"> & { unread: number })[] {
    return [...this.heads.keys()].flatMap(id => {
      const unread = this.unread.get(id)?.size ?? 0;
      if (!unread) return [];
      const [workspaceId, conversationId] = JSON.parse(id) as [string, string];
      return [{ workspaceId, conversationId, unread }];
    });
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
    // Waiting confirmations count too: the person has something to do there.
    const total = unread + [...this.approvals].reduce((sum, [id, count]) => sum + (heads.has(id) ? count : 0), 0);
    if (this.badge !== total) { this.display(total); this.badge = total; }
  }
}
