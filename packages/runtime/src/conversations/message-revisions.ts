import { randomUUID } from "node:crypto";
import type { Conversation, ConversationCommand } from "@agentmesh/core";
import { ConversationControlError } from "./control-error.js";
import { changeQueuedMessage } from "./message-queue.js";
import { freezeMessageRouting } from "./routing.js";
import { cancelMessageExecutionForRevision } from "./message-executions.js";
import { settleWorkControl } from "./work-controls.js";
import { manuallyClosedMessage, manuallyClosedTurn } from "./primary-idle.js";

type Message = NonNullable<Conversation["transport"]>["messages"][number];
const active = (state: string) => ["starting", "running", "unknown"].includes(state);
const terminal = (state: string) => ["completed", "failed", "cancelled"].includes(state);
const reject = (code: string): never => { throw new ConversationControlError(409, code); };
export const lastUserMessage = (value: Conversation) => value.transport?.messages.filter(m => !m.senderParticipantId && !m.internal).at(-1);

/** Audit links are not history grants or context ancestry. Inspect the whole
 * replaced request, including children addressed to different members. */
function requestScope(value: Conversation, source: Message) {
  const executions = (value.executions ?? []).filter(e => e.rootMessageId === source.id || e.id === source.executionId);
  const workIds = new Set([source.workItemId, ...(value.work?.filter(w => w.authority.originMessageId === source.id).map(w => w.goal.id) ?? [])].filter(Boolean));
  const ids = new Set(executions.map(e => e.id));
  const messages = (value.transport?.messages ?? []).filter(m => m.id === source.id || m.executionId && ids.has(m.executionId) || m.workItemId && workIds.has(m.workItemId));
  const messageIds = new Set(messages.map(m => m.id));
  const turns = (value.turns ?? []).filter(t => messageIds.has(t.messageId) || t.executionId && ids.has(t.executionId) || t.workItemId && workIds.has(t.workItemId));
  return { executions, workIds, messages, turns };
}
function pendingState(value: Conversation, source: Message): "unknown" | "waiting" | undefined {
  const scope = requestScope(value, source);
  if (scope.turns.some(t => t.state === "unknown" && !manuallyClosedTurn(value, t))
    || scope.messages.some(m => !manuallyClosedMessage(value, m) && (m.status === "unknown" || m.deliveries?.some(d => d.state === "unknown") || m.attempts?.some(a => a.state === "unknown") || m.classificationAttempts?.some(a => a.state === "unknown")))) return "unknown";
  if (scope.turns.some(t => active(t.state) && !manuallyClosedTurn(value, t))
    || scope.messages.some(m => !manuallyClosedMessage(value, m) && (m.deliveries?.some(d => active(d.state)) || m.attempts?.some(a => active(a.state))))
    || scope.executions.some(e => !terminal(e.state) || e.pendingControl)
    || value.work?.some(w => scope.workIds.has(w.goal.id) && (!terminal(w.goal.state) || w.pendingControl))) return "waiting";
  return undefined;
}
export function messageRevisionReady(value: Conversation, message: Message): boolean {
  if (message.supersededBy) return false;
  const visited = new Set<string>(); let id = message.revisionOf;
  while (id) {
    if (visited.has(id)) return false; visited.add(id);
    const source = value.transport?.messages.find(m => m.id === id);
    if (!source || pendingState(value, source)) return false;
    id = source.revisionOf;
  }
  return true;
}
/** Whole-conversation UI projection: reply folding and stop feedback must not
 * depend on the replaced source being present in the current timeline page. */
export function messageRevisionStatus(value: Conversation) {
  const superseded = new Set<string>();
  for (const source of value.transport?.messages ?? []) if (source.supersededBy) {
    for (const message of requestScope(value, source).messages) {
      superseded.add(message.id);
      for (const delivery of message.deliveries ?? []) if (delivery.outputMessageId) superseded.add(delivery.outputMessageId);
    }
  }
  return { supersededMessageIds: [...superseded], waitingMessageIds: (value.transport?.messages ?? [])
    .filter(message => message.status === "queued" && message.revisionOf && !message.supersededBy && !messageRevisionReady(value, message)).map(message => message.id) };
}
function cancelRequest(value: Conversation, source: Message): void {
  const scope = requestScope(value, source);
  for (const execution of scope.executions) cancelMessageExecutionForRevision(value, execution);
  for (const work of value.work ?? []) if (scope.workIds.has(work.goal.id) && (!terminal(work.goal.state) || work.pendingControl)) {
    delete work.conversationSuspendedState;
    work.pendingControl = { kind: "cancel", requestedAt: new Date().toISOString() };
    settleWorkControl(value, work.goal.id);
  }
  for (const m of scope.messages) if (!m.senderParticipantId && ["queued", "needs_user_choice"].includes(m.status)) { m.status = "cancelled"; m.disposition = "cancelled"; delete m.intentClaim; }
}

/** Called inside the HTTP receipt/CAS transaction, after route and attachment validation. */
export function reviseMessage(value: Conversation, command: Extract<ConversationCommand, { kind: "message.revise" }>): string {
  const message = value.transport!.messages.find(m => m.id === command.messageId);
  if (!message) throw new ConversationControlError(404, "MESSAGE_NOT_FOUND");
  if (lastUserMessage(value)?.id !== message.id || message.supersededBy) reject("MESSAGE_NOT_LAST_USER");
  if ((message.messageRevision ?? 0) !== command.expectedMessageRevision) reject("MESSAGE_REVISION_CONFLICT");
  if (value.pendingControl) reject("CONTROL_PENDING");
  if (pendingState(value, message) === "unknown" || !messageRevisionReady(value, message)) reject("WAITING_RECONCILE");
  const routing = freezeMessageRouting(value, { ...command, kind: "send" });
  const scope = requestScope(value, message);
  const recipientsCanSeeSequence = [...new Set([...routing.addressedParticipantIds, ...(routing.effectiveParticipantIds ?? routing.addressedParticipantIds)])].every(id => {
    const p = value.participants.find(p => p.id === id)!;
    return message.sequence > p.joinedSequence || value.historyGrants.some(g => g.recipientParticipantId === id && g.epoch === p.sessionEpoch && g.selectedMessageIds.includes(message.id));
  });
  const unconsumed = !message.executionId && !message.workItemId && !scope.executions.length
    && !message.attempts?.length && !message.deliveries?.length && !value.turns?.some(t => t.messageId === message.id || t.inputMessageIds?.includes(message.id));
  if (unconsumed && recipientsCanSeeSequence && ["queued", "needs_user_choice", "failed"].includes(message.status) && (message.status !== "failed" || message.intentStatus === "failed")) {
    message.planOnly = command.planOnly ?? message.planOnly;
    changeQueuedMessage(value, { kind: "message.edit", messageId: message.id, text: command.text });
    Object.assign(message, routing, { attachmentIds: command.attachmentIds });
    // A full replacement carries only its newly submitted text/recipients/files.
    // Match the new-ID path: never inherit hidden ancestry from the old request.
    delete message.inputMessageIds;
    delete message.intentStatus; delete message.intentSource;
    return message.id;
  }
  cancelRequest(value, message);
  const id = randomUUID(); message.supersededBy = id;
  value.transport!.messages.push({ id, sequence: value.transport!.messages.length + 1, text: command.text, planOnly: command.planOnly ?? message.planOnly, ...routing, attachmentIds: command.attachmentIds, status: "queued", createdAt: new Date().toISOString(), revisionOf: message.id, messageRevision: 0 });
  return id;
}
