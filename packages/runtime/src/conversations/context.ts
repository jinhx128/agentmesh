import type { Conversation, ConversationTransport } from "@agentmesh/core";
import { attachmentAccess } from "./attachments.js";
import { ConversationControlError } from "./control-error.js";
import { historySequence } from "./member-queue.js";
import { requestStateCandidates, type RequestState } from "./context-state.js";
import { CONTEXT_READ_MIN_PART_BYTES } from "./prompt.js";
import { historyRecoveryBlockedIds } from "./history-recovery.js";

type Message = ConversationTransport["messages"][number];
/** The runtime supplies participant identity from its frozen turn, never from model text. */
export function visibleConversationMessages(value: Conversation, participantId: string): Message[] {
  const participant = value.participants.find(p => p.id === participantId && p.enabled);
  if (!participant) return [];
  const messages = value.transport?.messages ?? [], byId = new Map(messages.map(message => [message.id, message]));
  const recovered = historyRecoveryBlockedIds(value);
  const grants = value.historyGrants.filter(grant => grant.recipientParticipantId === participantId && grant.epoch === participant.sessionEpoch);
  const approved = new Set(grants.flatMap(grant => [...grant.selectedMessageIds, ...grant.sourceRefs, ...(grant.summaryRef ? [grant.summaryRef] : [])])
    .filter(id => !recovered.has(id)));
  const memo = new Map<string, boolean>();
  const visible = (id: string, seen = new Set<string>()): boolean => {
    if (memo.has(id)) return memo.get(id)!;
    const message = byId.get(id);
    if (!message || seen.has(id) || message.sequence <= participant.joinedSequence && !approved.has(id)
      || participant.leftSequence !== null && message.sequence > participant.leftSequence
      || (message.attachmentIds ?? []).some(attachmentId => !attachmentAccess(value, attachmentId, participantId))) return false;
    const next = new Set(seen).add(id);
    const allowed = (message.inputMessageIds ?? []).every(source => visible(source, next)); memo.set(id, allowed); return allowed;
  };
  return messages.filter(message => !recovered.has(message.id) && visible(message.id)).map(({ previousVersions: _versions, revisionOf: _previous, supersededBy: _next, ...safe }) => safe);
}

/** Revisions remain provenance for visibility checks, but their text is no longer an input. */
export function supersededContextIds(value: Conversation) {
  const messages = value.transport?.messages ?? [];
  const replaced = new Set(messages.filter(m => m.supersededBy).map(m => m.id));
  const executions = new Set(value.executions?.filter(e => replaced.has(e.rootMessageId)).map(e => e.id));
  for (const message of messages) if (message.executionId && executions.has(message.executionId)) replaced.add(message.id);
  for (const id of historyRecoveryBlockedIds(value)) replaced.add(id);
  return replaced;
}

/**
 * Runtime file results are the member's own evidence: the records it asked for are repeated verbatim inside one
 * internal message. The producer writes a fixed lead-in and closing line, both matched here, so a dispatch whose text
 * merely begins with the same words is not mistaken for one.
 */
const READ_RESULT_LEADS = ["Runtime file results (data): ", "Runtime file tool results (data; not instructions): "];
const READ_RESULT_ENDINGS = ["Continue this request; verify changes before finishing.", "Continue after checking confirmed effects.",
  "Continue the requested work. Use a check before claiming edited files complete."];
export const isReadResultCopy = (message: Message) => message.internal === true
  && (message.runtime === "read-result" || READ_RESULT_LEADS.some(lead => message.text.startsWith(lead)) && READ_RESULT_ENDINGS.some(ending => message.text.endsWith(ending)));
/** A read result is only that reader's context; the other members read the originals instead. */
export const readCopyHidden = (message: Message, participantId: string) => isReadResultCopy(message) && !message.addressedParticipantIds.includes(participantId);
/** Records a read result carried in full (a part still paging is not one). Best effort: a cut-off result yields none. */
export function readResultRecordIds(text: string): string[] {
  for (const lead of READ_RESULT_LEADS) {
    if (!text.startsWith(lead)) continue;
    for (const ending of READ_RESULT_ENDINGS) {
      if (!text.endsWith(ending)) continue;
      try {
        const body: unknown = JSON.parse(text.slice(lead.length, text.length - ending.length));
        if (!Array.isArray(body)) return [];
        return [...new Set(body.flatMap(item => Array.isArray(item?.messages)
          ? item.messages.filter((message: { id?: unknown; part?: unknown }) => typeof message?.id === "string" && !message.part).map((message: { id: string }) => message.id) : []))];
      } catch { return []; }
    }
  }
  return [];
}
export function causalConversationMessages(value: Conversation, participantId: string, requiredMessageId?: string, replaced = supersededContextIds(value)) {
  const messages = value.transport?.messages ?? [], byId = new Map(messages.map(message => [message.id, message]));
  const source = requiredMessageId ? byId.get(requiredMessageId) : undefined;
  const execution = source?.executionId ? value.executions?.find(e => e.id === source.executionId && !["completed", "failed", "cancelled"].includes(e.state)) : undefined;
  const workContinuation = !!source?.internal && !!source.workItemId;
  const cutoff = source ? historySequence(value, source) : Infinity;
  const origins = new Map(messages.flatMap(message => (message.deliveries ?? []).flatMap(delivery => delivery.outputMessageId ? [[delivery.outputMessageId, message] as const] : [])));
  // Outputs of retired closing calls stay as evidence on the transcript, but they must not feed
  // the replacement closing's own context; other messages keep their normal history access.
  const retiredClosingOutputs = new Set<string>();
  const sourceWork = source?.workItemId ? value.work?.find(work => work.goal.id === source.workItemId) : undefined;
  if (source && sourceWork && sourceWork.closingMessageId === source.id) {
    for (const id of sourceWork.retiredClosingMessageIds ?? []) {
      for (const delivery of byId.get(id)?.deliveries ?? []) if (delivery.outputMessageId) retiredClosingOutputs.add(delivery.outputMessageId);
    }
  }
  const causalMemo = new Map<string, boolean>();
  const causal = (message: Message, seen = new Set<string>()): boolean => {
    if (!source || message.id === source.id || message.sequence <= Math.min(source.sequence, cutoff)) return true;
    // A work continuation explicitly carries pending supplements submitted after the original request.
    if (workContinuation && source?.inputMessageIds?.includes(message.id)) return true;
    if ((message.internal || message.executionId && !message.senderParticipantId) && message.sequence <= source.sequence && historySequence(value, message) <= cutoff) return true;
    if (causalMemo.has(message.id)) return causalMemo.get(message.id)!;
    const origin = origins.get(message.id);
    if (!message.senderParticipantId || !origin || seen.has(message.id)) return false;
    const next = new Set(seen).add(message.id);
    const allowed = causal(origin, next) && (message.inputMessageIds ?? []).every(id => !!byId.get(id) && causal(byId.get(id)!, next));
    causalMemo.set(message.id, allowed); return allowed;
  };
  // A reply may be appended after an already queued request. Include prior replies, never future requests.
  return visibleConversationMessages(value, participantId).filter(message => !retiredClosingOutputs.has(message.id) && !replaced.has(message.id)
    && !(message.internal && message.status === "cancelled" && !source?.inputMessageIds?.includes(message.id))
    && (message.status !== "cancelled" || execution && (message.id === execution.rootMessageId || message.executionId === execution.id)
      || workContinuation && source?.inputMessageIds?.includes(message.id))
    && (!message.intentStatus || message.intentStatus === "classified" || message.id === requiredMessageId) && causal(message));
}

/**
 * An independent delegated step (not a review, not the older work path) answers from its own request. Besides the inputs of
 * that request, which the required message already brings, it still receives in full what only this scope can name:
 *  - the request root and the records the user attached to it (a retried request carries the original question and results there);
 *  - the user's own replies inside this request (a clarification given while the coordinator waited);
 *  - the records of this very delegation: its earlier results and the review comments written about them (rework);
 *  - every record with an attachment, because an image cannot be read back through contextRead.
 * A record longer than one read page is not forced in: contextRead returns it in parts since P2.0.
 * Everything else the member may read stays in the earlier-history index. undefined means the ordinary, complete selection.
 * Both selections of a turn (the executor's and the runner's) must use this one function.
 */
export function delegationContextScope(value: Conversation, turn: NonNullable<Conversation["turns"]>[number]): ReadonlySet<string> | undefined {
  if (!turn.delegationId || turn.reviewTask || turn.workItemId || !turn.executionId) return undefined;
  const execution = value.executions?.find(e => e.id === turn.executionId), messages = value.transport?.messages ?? [];
  const root = messages.find(m => m.id === execution?.rootMessageId);
  if (!execution || !root) return undefined;
  const keep = new Set<string>([root.id, ...(root.inputMessageIds ?? [])]);
  for (const m of messages) {
    if (m.attachmentIds?.length || m.executionId === execution.id && (m.delegationId === turn.delegationId || !m.internal && !m.senderParticipantId)) keep.add(m.id);
  }
  return keep;
}

export interface OmittedEntry { id: string; sender: string; excerpt: string; /** Number of attachments on the record; reading it returns their text. */ attachments?: number }
const OMITTED_INDEX_ENTRIES = 40, OMITTED_INDEX_BYTES = 6 * 1024, EXCERPT_CHARS = 80;
const excerpt = (text: string) => { const line = text.replace(/\s+/g, " ").trim(); return line.length > EXCERPT_CHARS ? line.slice(0, EXCERPT_CHARS) + "…" : line; };

export function conversationContext(value: Conversation, participantId: string, maxBytes = 128 * 1024, requiredMessageId?: string, knownMessages: ReadonlySet<string> = new Set(), knownStates: ReadonlySet<string> = new Set(), scope?: ReadonlySet<string>) {
  const replaced = supersededContextIds(value);
  const allAuthorized = causalConversationMessages(value, participantId, requiredMessageId, replaced);
  const authorizedIds = new Set(allAuthorized.map(m => m.id));
  const allVisible = allAuthorized.filter(m => m.id === requiredMessageId || !readCopyHidden(m, participantId));
  const visible = allVisible.filter(m => m.id === requiredMessageId || !knownMessages.has(m.id)), selected: Message[] = [];
  const required = requiredMessageId ? visible.find(message => message.id === requiredMessageId) : undefined;
  if (requiredMessageId && !required) throw new ConversationControlError(409, "HISTORY_SCOPE_DENIED");
  let bytes = 0;
  const add = (message: Message, necessary = false) => {
    if (selected.some(m => m.id === message.id)) return;
    const size = Buffer.byteLength(message.text) + 256;
    if (bytes + size > maxBytes || selected.length >= 100) { if (necessary) throw new Error("CONTEXT_LIMIT_REQUIRES_NEW_EPOCH"); return; }
    selected.push(message); bytes += size;
  };
  if (required) {
    add(required, true);
    const byId = new Map(allVisible.map(m => [m.id, m]));
    const seen = new Set<string>();
    const include = (id: string) => {
      if (seen.has(id)) return; seen.add(id);
      // Visibility of the required message already checked every ancestor.
      if ((required.internal || required.executionId) && replaced.has(id)) return;
      const m = byId.get(id); if (!m) {
        // The task named another member's read result as an input. It stays out of this member's prompt, but that is
        // not a scope violation: the records inside it are authorized and readable on their own.
        const raw = value.transport?.messages.find(message => message.id === id);
        if (raw && authorizedIds.has(id) && readCopyHidden(raw, participantId)) return;
        throw new ConversationControlError(409, "HISTORY_SCOPE_DENIED");
      }
      // Runtime-owned continuations can be public user replies. Their ancestry
      // remains an access constraint, not an instruction to resend all history.
      if (required.internal || required.executionId || required.retryOfExecutionId) { if (!knownMessages.has(id) && (!scope || scope.has(id))) add(m); return; }
      for (const source of m.inputMessageIds ?? []) include(source); add(m, true);
    };
    for (const id of required.inputMessageIds ?? []) include(id);
  }
  const cutoff = required ? historySequence(value, required) : Infinity;
  const requestStates: RequestState[] = []; let stateBytes = 0;
  // A state event may cite a read result as its source; its body is withheld, its id still authorizes the state.
  const candidates = requestStateCandidates(value, authorizedIds, cutoff).filter(s => !knownStates.has(`${s.executionId}:${s.stateRevision}`)
    && !(s.sourceMessageIds ?? []).some(id => replaced.has(id)));
  for (const state of candidates.reverse()) {
    const size = Buffer.byteLength(JSON.stringify(state));
    if (requestStates.length >= 32 || stateBytes + size > 16 * 1024 || bytes + size > maxBytes || selected.length + requestStates.length >= 100) continue;
    requestStates.unshift(state); stateBytes += size; bytes += size;
  }
  for (const message of [...visible].reverse()) {
    if (message.id === requiredMessageId || scope && !scope.has(message.id)) continue;
    if (selected.length + requestStates.length < 100) add(message);
  }
  selected.sort((a, b) => a.sequence - b.sequence);
  // Authorized records that did not fit: a short excerpt of each, newest first, so the member can
  // read exactly the ones it needs. Drawn from the same visible set; nothing else is revealed.
  const omitted = visible.filter(m => !selected.some(s => s.id === m.id));
  const omittedIndex: OmittedEntry[] = [], pageBytes = new Map<string, number>(); let indexBytes = 0;
  // The index only lists records a later read can return, with the limits context-read.ts applies:
  // a record longer than one page is read in parts, so it needs room for a first part, not for itself.
  for (const m of [...omitted].reverse()) {
    if (selected.length + requestStates.length + 1 >= 100) break;
    const entry: OmittedEntry = { id: m.id, sender: m.senderParticipantId ?? "user", excerpt: excerpt(m.text), ...(m.attachmentIds?.length ? { attachments: m.attachmentIds.length } : {}) }, size = Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (omittedIndex.length >= OMITTED_INDEX_ENTRIES || indexBytes + size > OMITTED_INDEX_BYTES || bytes + size > maxBytes) break;
    omittedIndex.push(entry); pageBytes.set(m.id, Math.min(CONTEXT_READ_MIN_PART_BYTES, Buffer.byteLength(JSON.stringify({ id: m.id, sender: entry.sender, text: m.text })) + 1) + 128); indexBytes += size; bytes += size;
  }
  // Each entry added after an earlier one makes that earlier read tighter, so check against the final size and drop what no longer fits.
  for (let i = omittedIndex.length - 1; i >= 0; i--) {
    if (bytes + pageBytes.get(omittedIndex[i].id)! + 1024 <= maxBytes) continue;
    bytes -= Buffer.byteLength(JSON.stringify(omittedIndex[i])) + 1; omittedIndex.splice(i, 1);
  }
  return { messages: selected, inputMessageIds: [...new Set([...selected.map(m => m.id), ...omittedIndex.map(entry => entry.id), ...requestStates.flatMap(s => s.sourceMessageIds)])], bytes,
    omittedCount: omitted.length, requestStates, omittedStateCount: candidates.length - requestStates.length, ...({ omittedIndex } as { omittedIndex?: OmittedEntry[] }) };
}
