import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Conversation, ConversationTransport } from "@agentmesh/core";
import { ConversationContextReadSchema } from "@agentmesh/core";
import type { RoomMemberSessionClaim } from "../member-sessions/member-session.js";
import { causalConversationMessages, readCopyHidden, type conversationContext } from "./context.js";
import { CONTEXT_READ_MIN_PART_BYTES, CONTEXT_READ_PAGE_BYTES, CONTEXT_READ_PAGE_RECORDS } from "./prompt.js";
import { conversationMaterials, type ConversationMaterial } from "./materials.js";
import type { ConversationStorage } from "./storage.js";

/** The runtime cuts a tool result at this many characters; a read result must stay inside it so the JSON is never cut mid-way. */
const TOOL_RESULT_CHARS = 50000;

type Turn = NonNullable<Conversation["turns"]>[number];
type Message = ConversationTransport["messages"][number];
/** Opaque cursors are scoped to an owned native session and frozen root, not a
 * model-supplied identity or the unrestricted client timeline. */
export class ConversationContextReader {
  private readonly secret = randomBytes(32);
  /**
   * A read page plus the attachments of the records on it, so a record demoted to the history index keeps its files.
   * Text and document attachments come back as text. An image cannot be placed in a JSON result: it is named, and the
   * member is told it was not returned. Only the first part of a long record carries its attachments.
   */
  async readWithMaterials(store: ConversationStorage, value: Conversation, turn: Turn, claim: Pick<RoomMemberSessionClaim, "key" | "epoch" | "sessionId">, input: unknown, context: Parameters<ConversationContextReader["read"]>[4], known: ReadonlySet<string> = new Set()) {
    const page = this.read(value, turn, claim, input, context, known);
    const sources = page.messages.filter(item => !(item.part && item.part.from > 0)).flatMap(item => value.transport?.messages.find(m => m.id === item.id) ?? []).filter(m => m.attachmentIds?.length);
    if (!sources.length) return page;
    const { inputMessageIds: _sources, bytes: _bytes, ...rest } = page;
    const fits = (items: unknown[]) => JSON.stringify([{ ...rest, materials: items }]).length <= TOOL_RESULT_CHARS;
    const room = Math.max(0, TOOL_RESULT_CHARS - 2000 - JSON.stringify([rest]).length);
    const loaded = await conversationMaterials(store, value, turn.participantId, { messages: sources }, () => false, { textBudget: Math.floor(room / 2), images: false, tolerant: true });
    let materials: Array<Omit<ConversationMaterial, "image">> = loaded.map(({ image, ...item }) => item);
    // JSON escapes can multiply the size of text. Drop bodies from the last file backwards until the whole result fits.
    for (let i = materials.length - 1; i >= 0 && !fits(materials); i--) {
      if (materials[i].text) materials[i] = { id: materials[i].id, name: materials[i].name, status: "TEXT_BUDGET_EXHAUSTED", truncated: true };
    }
    // Still too large (the records alone nearly fill the result): keep only the identity and say so, never a cut-off JSON.
    if (!fits(materials)) materials = materials.map(item => ({ id: item.id, name: "", status: "TEXT_BUDGET_EXHAUSTED" }));
    return fits(materials) ? { ...page, materials } : { ...page, materialsOmitted: materials.length };
  }
  read(value: Conversation, turn: Turn, claim: Pick<RoomMemberSessionClaim, "key" | "epoch" | "sessionId">, input: unknown, context: ReturnType<typeof conversationContext>, known: ReadonlySet<string> = new Set()) {
    const action = ConversationContextReadSchema.parse(input);
    const source = value.transport?.messages.find(m => m.id === turn.messageId);
    const execution = value.executions?.find(e => e.id === turn.executionId);
    const current = value.turns?.find(t => t.id === turn.id);
    if (!source || !current || !["starting", "running"].includes(current.state) || current.epoch !== turn.epoch || current.participantId !== turn.participantId
      || execution && (["completed", "failed", "cancelled"].includes(execution.state) || execution.pendingControl)) throw new Error("CONTEXT_READ_SCOPE_DENIED");
    // A work path has no execution and its continuation is a new message; bind the cursor to the work item and the
    // channel instead of that message, so one read can page across its own continuation.
    const scope = createHash("sha256").update(JSON.stringify([value.workspaceId, value.id, turn.participantId, turn.epoch, turn.contextGeneration ?? 1, turn.executionEpoch, turn.channel, claim.key, claim.epoch, claim.sessionId,
      execution?.id ?? turn.workItemId ?? turn.channel, execution?.rootMessageId ?? turn.workItemId ?? turn.channel])).digest("hex");
    let boundary = turn.contextBoundarySequence ?? Math.max(0, ...context.messages.map(m => m.sequence));
    let mode: "ids" | "latest" = "latest", resume: { id: string; at: number } | undefined, after: string | undefined, afterSequence: number | undefined;
    const signature = (payload: string) => createHmac("sha256", this.secret).update(payload).digest();
    const seal = (state: object) => { const payload = Buffer.from(JSON.stringify({ scope, boundary, ...state })).toString("base64url"); return `${payload}.${signature(payload).toString("base64url")}`; };
    if ("cursor" in action) {
      try {
        const [payload, mac, extra] = action.cursor.split("."); const bytes = Buffer.from(mac, "base64url");
        if (extra || bytes.length !== 32 || !timingSafeEqual(bytes, signature(payload))) throw new Error();
        const parsed = JSON.parse(Buffer.from(payload, "base64url").toString());
        if (parsed.scope !== scope || !Number.isSafeInteger(parsed.boundary) || parsed.boundary > boundary) throw new Error();
        const part = parsed.part;
        if (parsed.mode !== "ids" && parsed.mode !== "latest" || part !== undefined && (typeof part?.id !== "string" || !Number.isSafeInteger(part.at) || part.at <= 0)
          || parsed.after !== undefined && typeof parsed.after !== "string" || parsed.seq !== undefined && !Number.isSafeInteger(parsed.seq)) throw new Error();
        boundary = parsed.boundary; mode = parsed.mode; resume = part; after = parsed.after; afterSequence = parsed.seq;
      } catch { throw new Error("CONTEXT_CURSOR_INVALID"); }
    }
    const allowed = causalConversationMessages(value, turn.participantId, turn.messageId)
      .filter(m => m.sequence <= boundary && (m.id === turn.messageId || !readCopyHidden(m, turn.participantId)));
    const ids = "messageIds" in action ? action.messageIds : undefined;
    if (ids && (new Set(ids).size !== ids.length || ids.some(id => !allowed.some(m => m.id === id)))) throw new Error("HISTORY_SCOPE_DENIED");
    if (ids) mode = "ids";
    const resumed = resume ? allowed.find(m => m.id === resume!.id) : undefined;
    if (resume && !resumed) throw new Error("HISTORY_SCOPE_DENIED");
    if (resume && resumed && resume.at >= resumed.text.length) throw new Error("CONTEXT_CURSOR_INVALID");
    // The page walks the records newest first within the frozen boundary. The cursor names the last record
    // considered rather than an offset, so a read that filters more records still resumes at the same place.
    const ordered = [...allowed].reverse();
    let start = 0;
    if ((after !== undefined || afterSequence !== undefined) && !ids && !resumed) {
      const at = after === undefined ? -1 : ordered.findIndex(m => m.id === after);
      // The anchor can be cancelled or replaced between pages; its frozen sequence still names the place.
      if (at >= 0) start = at + 1;
      else if (afterSequence !== undefined) { const next = ordered.findIndex(m => m.sequence < afterSequence!); start = next < 0 ? ordered.length : next; }
      else throw new Error("CONTEXT_CURSOR_INVALID");
    }
    const available = resumed ? [resumed] : ids ? ids.map(id => allowed.find(m => m.id === id)!) : ordered.slice(start);
    const messages: Array<{ id: string; sender: string; text: string; part?: { from: number; to: number; total: number } }> = [];
    let bytes = 0, unfinished: { id: string; at: number } | undefined, last: Message | undefined, skipped = 0;
    const held = () => context.messages.length + context.requestStates.length + messages.length >= 100;
    for (const m of available) {
      // A latest read does not return what this turn or this native session already holds. A skipped record
      // takes no page room and still advances the cursor.
      // A resumed record is being continued on purpose; being held does not cancel the rest of it.
      if (mode === "latest" && !(resume && m.id === resume.id) && (known.has(m.id) || context.messages.some(holding => holding.id === m.id))) { skipped++; last = m; continue; }
      const from = resume?.at ?? 0, item = { id: m.id, sender: m.senderParticipantId ?? "user", text: m.text.slice(from) }, whole = !from;
      // A part always says so, also in its last part; the returned object (with that data) is what the page size counts.
      const returned = whole ? item : { ...item, part: { from, to: m.text.length, total: m.text.length } };
      const size = Buffer.byteLength(JSON.stringify(returned)) + 1;
      if (!(messages.length >= CONTEXT_READ_PAGE_RECORDS || bytes + size > CONTEXT_READ_PAGE_BYTES || context.bytes + bytes + size + 1024 > 128 * 1024 || held())) {
        messages.push(returned); bytes += size; last = m; continue;
      }
      // The first record of a page that is longer than the page: return as much of it as fits and a cursor for the rest.
      // With several requested IDs the rest of the list would be lost, so that stays a limit error and the member asks again one at a time.
      if (!messages.length && !held() && (!ids || ids.length === 1)) {
        const room = Math.min(CONTEXT_READ_PAGE_BYTES, 128 * 1024 - context.bytes - 1024);
        const fits = (n: number) => Buffer.byteLength(JSON.stringify({ ...item, text: m.text.slice(from, from + n), part: { from, to: from + n, total: m.text.length } })) + 1 <= room;
        let low = 0, high = m.text.length - from;
        while (low < high) { const mid = Math.ceil((low + high) / 2); if (fits(mid)) low = mid; else high = mid - 1; }
        // Never cut inside a surrogate pair.
        if (low > 0 && /[\ud800-\udbff]/.test(m.text[from + low - 1])) low--;
        const to = from + low, part = { ...item, text: m.text.slice(from, to), part: { from, to, total: m.text.length } }, partSize = Buffer.byteLength(JSON.stringify(part)) + 1;
        // Measured in JSON bytes like the index estimate, so a record the index offers is never refused here.
        if (low > 0 && partSize >= Math.min(CONTEXT_READ_MIN_PART_BYTES, size)) {
          messages.push(part); bytes += partSize;
          if (to < m.text.length) unfinished = { id: m.id, at: to }; else last = m;
          break;
        }
      }
      if (mode === "ids") throw new Error("CONTEXT_READ_LIMIT");
      // It cannot fit even alone: stop before it, so the next page (with more room) can still return it.
      break;
    }
    // Skipping records that are already held is not an empty result; an empty page that truly could fit nothing is.
    if (!messages.length && !skipped && available.length) throw new Error("CONTEXT_READ_LIMIT");
    const sources = [...new Set([...(current.inputMessageIds ?? []), ...messages.map(m => m.id)])];
    if (sources.length > 1000) throw new Error("CONTEXT_LIMIT_REQUIRES_NEW_EPOCH");
    const position = last === undefined ? start - 1 : ordered.findIndex(m => m.id === last.id);
    // Records still left in `known` would only produce an empty page, so they do not count as more.
    let remaining = false;
    if (!unfinished && mode === "latest") for (let i = position + 1; i < ordered.length; i++) {
      if (!known.has(ordered[i].id) && !context.messages.some(holding => holding.id === ordered[i].id)) { remaining = true; break; }
    }
    const more = !!unfinished || remaining;
    // After the last part of a record, the next read goes on with the record after it; an ID read has nothing further.
    const next = unfinished ? { mode, part: unfinished } : { mode, after: last?.id, seq: last?.sequence };
    return { messages, inputMessageIds: sources, bytes, hasMore: more, ...(more ? { cursor: seal(next) } : {}) };
  }
}
