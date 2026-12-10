import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Conversation } from "@agentmesh/core";
import { ConversationContextReadSchema } from "@agentmesh/core";
import type { RoomMemberSessionClaim } from "../member-sessions/member-session.js";
import { causalConversationMessages, type conversationContext } from "./context.js";
import { CONTEXT_READ_PAGE_BYTES, CONTEXT_READ_PAGE_RECORDS } from "./prompt.js";

type Turn = NonNullable<Conversation["turns"]>[number];
/** Opaque cursors are scoped to an owned native session and frozen root, not a
 * model-supplied identity or the unrestricted client timeline. */
export class ConversationContextReader {
  private readonly secret = randomBytes(32);
  read(value: Conversation, turn: Turn, claim: Pick<RoomMemberSessionClaim, "key" | "epoch" | "sessionId">, input: unknown, context: ReturnType<typeof conversationContext>) {
    const action = ConversationContextReadSchema.parse(input);
    const source = value.transport?.messages.find(m => m.id === turn.messageId);
    const execution = value.executions?.find(e => e.id === turn.executionId);
    const current = value.turns?.find(t => t.id === turn.id);
    if (!source || !current || !["starting", "running"].includes(current.state) || current.epoch !== turn.epoch || current.participantId !== turn.participantId
      || execution && (["completed", "failed", "cancelled"].includes(execution.state) || execution.pendingControl)) throw new Error("CONTEXT_READ_SCOPE_DENIED");
    const scope = createHash("sha256").update(JSON.stringify([value.workspaceId, value.id, turn.participantId, turn.epoch, turn.executionEpoch, turn.channel, claim.key, claim.epoch, claim.sessionId, execution?.id ?? turn.workItemId, execution?.rootMessageId ?? turn.messageId])).digest("hex");
    let boundary = turn.contextBoundarySequence ?? Math.max(0, ...context.messages.map(m => m.sequence)), offset = 0;
    const signature = (payload: string) => createHmac("sha256", this.secret).update(payload).digest();
    if ("cursor" in action) {
      try {
        const [payload, mac, extra] = action.cursor.split("."); const bytes = Buffer.from(mac, "base64url");
        if (extra || bytes.length !== 32 || !timingSafeEqual(bytes, signature(payload))) throw new Error();
        const parsed = JSON.parse(Buffer.from(payload, "base64url").toString());
        if (parsed.scope !== scope || !Number.isSafeInteger(parsed.offset) || parsed.offset < 0 || !Number.isSafeInteger(parsed.boundary) || parsed.boundary > boundary) throw new Error();
        boundary = parsed.boundary; offset = parsed.offset;
      } catch { throw new Error("CONTEXT_CURSOR_INVALID"); }
    }
    const allowed = causalConversationMessages(value, turn.participantId, turn.messageId).filter(m => m.sequence <= boundary);
    const ids = "messageIds" in action ? action.messageIds : undefined;
    if (ids && (new Set(ids).size !== ids.length || ids.some(id => !allowed.some(m => m.id === id)))) throw new Error("HISTORY_SCOPE_DENIED");
    const available = ids ? ids.map(id => allowed.find(m => m.id === id)!) : [...allowed].reverse().slice(offset);
    const messages: Array<{ id: string; sender: string; text: string }> = [];
    let bytes = 0;
    for (const m of available) {
      const item = { id: m.id, sender: m.senderParticipantId ?? "user", text: m.text }, size = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (messages.length >= CONTEXT_READ_PAGE_RECORDS || bytes + size > CONTEXT_READ_PAGE_BYTES || context.bytes + bytes + size + 1024 > 128 * 1024 || context.messages.length + context.requestStates.length + messages.length >= 100) {
        if (ids) throw new Error("CONTEXT_READ_LIMIT"); break;
      }
      messages.push(item); bytes += size;
    }
    if (!messages.length && available.length) throw new Error("CONTEXT_READ_LIMIT");
    const sources = [...new Set([...(current.inputMessageIds ?? []), ...messages.map(m => m.id)])];
    if (sources.length > 1000) throw new Error("CONTEXT_LIMIT_REQUIRES_NEW_EPOCH");
    const more = !ids && available.length > messages.length;
    const payload = Buffer.from(JSON.stringify({ scope, boundary, offset: offset + messages.length })).toString("base64url");
    return { messages, inputMessageIds: sources, bytes, hasMore: more, ...(more ? { cursor: `${payload}.${signature(payload).toString("base64url")}` } : {}) };
  }
}
