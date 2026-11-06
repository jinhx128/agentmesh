import { randomUUID } from "node:crypto";
import { HistoryGrantSchema, assertHistoryGrantExpansion, type Conversation, type ConversationCommand } from "@agentmesh/core";
import { ConversationControlError } from "./lifecycle.js";

type GrantInput = Extract<ConversationCommand, { kind: "invite" }>["grant"];
export function validateHistorySelection(value: Conversation, grant: GrantInput): void {
  const messages = value.transport?.messages ?? [], selected = new Set(grant.selectedMessageIds);
  if (grant.boundarySequence !== messages.length || selected.size !== grant.selectedMessageIds.length
    || grant.selectedMessageIds.some(id => !messages.some(message => message.id === id && message.sequence <= grant.boundarySequence))) throw new ConversationControlError(400, "INVALID_HISTORY_GRANT");
  const refs = [...(grant.sourceRefs ?? []), ...(grant.summaryRef ? [grant.summaryRef] : [])];
  if (refs.some(id => !messages.some(message => message.id === id && message.sequence <= grant.boundarySequence))
    || grant.summaryRef && !messages.some(message => message.id === grant.summaryRef && message.senderParticipantId)) throw new ConversationControlError(400, "INVALID_HISTORY_SOURCE");
}
export function expandHistoryGrant(value: Conversation, command: Extract<ConversationCommand, { kind: "history.grant" }>): void {
  const participant = value.participants.find(p => p.id === command.participantId && p.enabled);
  if (!participant || participant.sessionEpoch !== command.expectedEpoch) throw new ConversationControlError(409, "SESSION_EPOCH_CONFLICT");
  validateHistorySelection(value, command.grant);
  const previous = value.historyGrants.filter(grant => grant.recipientParticipantId === participant.id && grant.epoch === participant.sessionEpoch).at(-1);
  if (!previous || previous.scopeRevision !== command.expectedScopeRevision) throw new ConversationControlError(409, "HISTORY_SCOPE_CONFLICT");
  const next = HistoryGrantSchema.parse({ ...previous, ...command.grant, summaryRef: command.grant.summaryRef ?? null, sourceRefs: command.grant.sourceRefs ?? [], id: randomUUID(), scopeRevision: value.revision + 1 });
  try { assertHistoryGrantExpansion(previous, next); } catch { throw new ConversationControlError(409, "HISTORY_GRANT_CANNOT_SHRINK"); }
  value.historyGrants.push(next);
}
