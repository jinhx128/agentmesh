import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Conversation } from "@agentmesh/core";
import { ConversationContextReadSchema } from "@agentmesh/core";
import type { RoomMemberSessionClaim } from "../member-sessions/member-session.js";
import { causalConversationMessages, type conversationContext } from "./context.js";
import { CONTEXT_READ_MIN_PART_BYTES, CONTEXT_READ_PAGE_BYTES, CONTEXT_READ_PAGE_RECORDS } from "./prompt.js";
import { conversationMaterials, type ConversationMaterial } from "./materials.js";
import type { ConversationStorage } from "./storage.js";

/** The runtime cuts a tool result at this many characters; a read result must stay inside it so the JSON is never cut mid-way. */
const TOOL_RESULT_CHARS = 50000;

type Turn = NonNullable<Conversation["turns"]>[number];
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
    const scope = createHash("sha256").update(JSON.stringify([value.workspaceId, value.id, turn.participantId, turn.epoch, turn.executionEpoch, turn.channel, claim.key, claim.epoch, claim.sessionId, execution?.id ?? turn.workItemId, execution?.rootMessageId ?? turn.messageId])).digest("hex");
    let boundary = turn.contextBoundarySequence ?? Math.max(0, ...context.messages.map(m => m.sequence)), offset = 0;
    let mode: "ids" | "latest" = "latest", resume: { id: string; at: number } | undefined;
    const signature = (payload: string) => createHmac("sha256", this.secret).update(payload).digest();
    const seal = (state: object) => { const payload = Buffer.from(JSON.stringify({ scope, boundary, ...state })).toString("base64url"); return `${payload}.${signature(payload).toString("base64url")}`; };
    if ("cursor" in action) {
      try {
        const [payload, mac, extra] = action.cursor.split("."); const bytes = Buffer.from(mac, "base64url");
        if (extra || bytes.length !== 32 || !timingSafeEqual(bytes, signature(payload))) throw new Error();
        const parsed = JSON.parse(Buffer.from(payload, "base64url").toString());
        if (parsed.scope !== scope || !Number.isSafeInteger(parsed.offset) || parsed.offset < 0 || !Number.isSafeInteger(parsed.boundary) || parsed.boundary > boundary) throw new Error();
        const part = parsed.part;
        if (parsed.mode !== "ids" && parsed.mode !== "latest" || part !== undefined && (typeof part?.id !== "string" || !Number.isSafeInteger(part.at) || part.at <= 0)) throw new Error();
        boundary = parsed.boundary; offset = parsed.offset; mode = parsed.mode; resume = part;
      } catch { throw new Error("CONTEXT_CURSOR_INVALID"); }
    }
    const allowed = causalConversationMessages(value, turn.participantId, turn.messageId).filter(m => m.sequence <= boundary);
    const ids = "messageIds" in action ? action.messageIds : undefined;
    if (ids && (new Set(ids).size !== ids.length || ids.some(id => !allowed.some(m => m.id === id)))) throw new Error("HISTORY_SCOPE_DENIED");
    if (ids) mode = "ids";
    const resumed = resume ? allowed.find(m => m.id === resume!.id) : undefined;
    if (resume && !resumed) throw new Error("HISTORY_SCOPE_DENIED");
    if (resume && resumed && resume.at >= resumed.text.length) throw new Error("CONTEXT_CURSOR_INVALID");
    // A latest read only answers with records this turn and this native session do not already hold.
    const candidates = mode === "latest" ? allowed.filter(m => !known.has(m.id) && !context.messages.some(held => held.id === m.id)) : allowed;
    const available = resumed ? [resumed] : ids ? ids.map(id => allowed.find(m => m.id === id)!) : [...candidates].reverse().slice(offset);
    const messages: Array<{ id: string; sender: string; text: string; part?: { from: number; to: number; total: number } }> = [];
    let bytes = 0, unfinished: { id: string; at: number } | undefined;
    const held = () => context.messages.length + context.requestStates.length + messages.length >= 100;
    for (const m of available) {
      const from = resume?.at ?? 0, item = { id: m.id, sender: m.senderParticipantId ?? "user", text: m.text.slice(from) };
      const size = Buffer.byteLength(JSON.stringify(item)) + 1, whole = !from;
      if (!(messages.length >= CONTEXT_READ_PAGE_RECORDS || bytes + size > CONTEXT_READ_PAGE_BYTES || context.bytes + bytes + size + 1024 > 128 * 1024 || held())) {
        // A record read in parts always says so, also in its last part, so the reader knows it is looking at an excerpt.
        messages.push(whole ? item : { ...item, part: { from, to: m.text.length, total: m.text.length } }); bytes += size; continue;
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
          messages.push(part); bytes += partSize; if (to < m.text.length) unfinished = { id: m.id, at: to };
          break;
        }
      }
      if (ids) throw new Error("CONTEXT_READ_LIMIT");
      break;
    }
    if (!messages.length && available.length) throw new Error("CONTEXT_READ_LIMIT");
    const sources = [...new Set([...(current.inputMessageIds ?? []), ...messages.map(m => m.id)])];
    if (sources.length > 1000) throw new Error("CONTEXT_LIMIT_REQUIRES_NEW_EPOCH");
    // After the last part of a record, a latest read goes on with the record before it; an ID read has nothing further.
    const next = unfinished ? { offset, mode, part: unfinished } : resumed ? { offset: offset + 1, mode } : { offset: offset + messages.length, mode };
    const more = !!unfinished || (mode === "latest" && (resumed ? candidates.length > offset + 1 : !ids && available.length > messages.length));
    return { messages, inputMessageIds: sources, bytes, hasMore: more, ...(more ? { cursor: seal(next) } : {}) };
  }
}
