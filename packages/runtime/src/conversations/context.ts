import type { Conversation, ConversationTransport } from "@agentmesh/core";
import { fileAccess } from "../workspaces/file-scope.js";
import { attachmentAccess } from "./attachments.js";
import { queueSequence } from "./member-queue.js";

type Message = ConversationTransport["messages"][number];
/** The runtime supplies participant identity from its frozen turn, never from model text. */
export function visibleConversationMessages(value: Conversation, participantId: string): Message[] {
  const participant = value.participants.find(p => p.id === participantId && p.enabled);
  if (!participant) return [];
  const messages = value.transport?.messages ?? [], byId = new Map(messages.map(message => [message.id, message]));
  const grants = value.historyGrants.filter(grant => grant.recipientParticipantId === participantId && grant.epoch === participant.sessionEpoch);
  const approved = new Set(grants.flatMap(grant => [...grant.selectedMessageIds, ...grant.sourceRefs, ...(grant.summaryRef ? [grant.summaryRef] : [])]));
  const memo = new Map<string, boolean>();
  const visible = (id: string, seen = new Set<string>()): boolean => {
    if (memo.has(id)) return memo.get(id)!;
    const message = byId.get(id);
    if (!message || seen.has(id) || message.sequence <= participant.joinedSequence && !approved.has(id)
      || participant.leftSequence !== null && message.sequence > participant.leftSequence
      || (message.fileSources ?? []).some(source => !fileAccess(value,participantId,source.rootId,source.path))
      || (message.attachmentIds ?? []).some(attachmentId => !attachmentAccess(value, attachmentId, participantId))) return false;
    const next = new Set(seen).add(id);
    const allowed = (message.inputMessageIds ?? []).every(source => visible(source, next)); memo.set(id, allowed); return allowed;
  };
  return messages.filter(message => visible(message.id));
}

export function conversationContext(value: Conversation, participantId: string, maxBytes = 128 * 1024, requiredMessageId?: string) {
  const messages = value.transport?.messages ?? [], byId = new Map(messages.map(message => [message.id, message]));
  const source = requiredMessageId ? byId.get(requiredMessageId) : undefined;
  const cutoff = source ? queueSequence(value, source) : Infinity;
  const origins = new Map(messages.flatMap(message => (message.deliveries ?? []).flatMap(delivery => delivery.outputMessageId ? [[delivery.outputMessageId, message] as const] : [])));
  const causalMemo = new Map<string, boolean>();
  const causal = (message: Message, seen = new Set<string>()): boolean => {
    if (!source || message.id === source.id || message.sequence <= Math.min(source.sequence, cutoff)) return true;
    if (message.internal && message.sequence <= source.sequence && queueSequence(value, message) <= cutoff) return true;
    if (causalMemo.has(message.id)) return causalMemo.get(message.id)!;
    const origin = origins.get(message.id);
    if (!message.senderParticipantId || !origin || seen.has(message.id)) return false;
    const next = new Set(seen).add(message.id);
    const allowed = causal(origin, next) && (message.inputMessageIds ?? []).every(id => !!byId.get(id) && causal(byId.get(id)!, next));
    causalMemo.set(message.id, allowed); return allowed;
  };
  // A reply may be appended after an already queued request. Include prior replies, never future requests.
  const visible = visibleConversationMessages(value, participantId).filter(message => message.status !== "cancelled"
    && (!message.intentStatus || message.intentStatus === "classified" || message.id === requiredMessageId) && causal(message)), selected: Message[] = [];
  const required = requiredMessageId ? visible.find(message => message.id === requiredMessageId) : undefined;
  let bytes = 0;
  if (required) { selected.push(required); bytes = Buffer.byteLength(required.text) + 256; }
  for (const message of [...visible].reverse()) {
    if (message.id === requiredMessageId) continue;
    const size = Buffer.byteLength(message.text) + 256;
    if (bytes + size > maxBytes || selected.length >= 100) continue;
    selected.unshift(message); bytes += size;
  }
  selected.sort((a, b) => a.sequence - b.sequence);
  return { messages: selected, inputMessageIds: selected.map(m => m.id), bytes, omittedCount: visible.length - selected.length };
}
