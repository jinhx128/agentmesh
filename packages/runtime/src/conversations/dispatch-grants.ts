import { randomUUID } from "node:crypto";
import type { Conversation } from "@agentmesh/core";
import { ConversationControlError } from "./control-error.js";
import { manuallyClosedMessage, manuallyClosedTurn } from "./primary-idle.js";

type Message = NonNullable<Conversation["transport"]>["messages"][number];

export function executionRootId(value: Conversation, message: Message): string {
  if (message.executionId) return value.executions?.find(item => item.id === message.executionId)?.rootMessageId ?? message.id;
  if (message.workItemId) return value.work?.find(item => item.goal.id === message.workItemId)?.authority.originMessageId ?? message.id;
  if (message.revisionOf) return message.id;
  return message.id;
}

export function hasActiveDispatchGrantForRoot(value: Conversation, rootMessageId: string | null | undefined): boolean {
  return !!rootMessageId && !!value.dispatchGrants?.some(item => item.rootMessageId === rootMessageId && item.state === "active");
}

export function hasDispatchGrant(value: Conversation, message: Message): boolean {
  return hasActiveDispatchGrantForRoot(value, executionRootId(value, message));
}

export function pausedUserDispatchFreeze(value: Conversation): boolean {
  const queue = value.transport?.queue;
  return !value.pendingControl && value.state === "paused" && queue?.frozen === true && queue.reason === "user";
}

export function canGrantPausedDispatch(value: Conversation): boolean {
  return pausedUserDispatchFreeze(value) && !hasUnresolvedDispatchUnknown(value);
}

/** A granted request may still resume its own waiting/budget execution while the conversation stays paused. */
export function canUsePausedDispatchGrant(value: Conversation, rootMessageId: string | null | undefined): boolean {
  return canGrantPausedDispatch(value) && hasActiveDispatchGrantForRoot(value, rootMessageId);
}

/** A message can run in an active conversation or through a grant created by explicit send/revision. */
export function hasUnresolvedDispatchUnknown(value: Conversation): boolean {
  const unconfirmed = (attempt: { state?: string | null; code?: string | null }) => attempt.state === "unknown" || attempt.code === "RESULT_UNCONFIRMED";
  if (value.turns?.some(turn => !manuallyClosedTurn(value, turn) && (turn.state === "unknown" || turn.failureCode === "RESULT_UNCONFIRMED"))) return true;
  return value.transport?.messages.some(item => !manuallyClosedMessage(value, item)
    && (item.status === "unknown" || item.classificationAttempts?.some(attempt => attempt.state === "unknown")
      || item.attempts?.some(unconfirmed) || item.deliveries?.some(delivery => delivery.state === "unknown"))) === true;
}

export function canDispatchMessage(value: Conversation, message: Message, unknownBlocked?: boolean): boolean {
  if (value.pendingControl || value.executionPending) return false;
  const frozen = value.transport?.queue.frozen === true;
  if (!frozen && value.state === "active") return true;
  // Only an explicit user pause may admit a granted message. Restart/deletion and future freeze
  // reasons must remain closed even if an old grant is still active.
  if (!pausedUserDispatchFreeze(value) || !hasDispatchGrant(value, message)) return false;
  if (unknownBlocked ?? hasUnresolvedDispatchUnknown(value)) return false;
  return true;
}

export function grantMessageDispatch(value: Conversation, messageId: string): string {
  const existing = value.dispatchGrants?.find(item => item.rootMessageId === messageId && item.state === "active");
  if (existing) return existing.id;
  // Terminal grants are audit-only for this mechanism. Keep a short recent tail and never let
  // old one-shot sends consume the capacity needed by paused work.
  value.dispatchGrants = (value.dispatchGrants ?? []).filter((item, index, all) => item.state === "active" || index >= all.length - 100);
  if (value.dispatchGrants.length >= 990) throw new ConversationControlError(409, "DISPATCH_GRANT_LIMIT");
  const grant = { id: randomUUID(), rootMessageId: messageId, state: "active" as const, createdAt: new Date().toISOString() };
  value.dispatchGrants.push(grant);
  return grant.id;
}


export function revokeMessageDispatch(value: Conversation, messageId: string): void {
  for (const grant of value.dispatchGrants ?? []) if (grant.rootMessageId === messageId && grant.state === "active") { grant.state = "revoked"; }
}

export function revokeDispatchGrants(value: Conversation): void {
  for (const grant of value.dispatchGrants ?? []) if (grant.state === "active") grant.state = "revoked";
}

export function consumeDispatchGrant(value: Conversation, rootMessageId: string): void {
  const grant = value.dispatchGrants?.find(item => item.rootMessageId === rootMessageId && item.state === "active");
  if (grant) { grant.state = "consumed"; grant.consumedAt = new Date().toISOString(); }
}

export function rootRequestTerminal(value: Conversation, rootMessageId: string): boolean {
  const root = value.transport?.messages.find(message => message.id === rootMessageId);
  if (!root) return true;
  if (!["succeeded", "failed", "cancelled"].includes(root.status)) return false;
  const executions = (value.executions ?? []).filter(execution => execution.rootMessageId === rootMessageId);
  if (executions.length) return executions.every(execution => ["completed", "failed", "cancelled"].includes(execution.state));
  const works = (value.work ?? []).filter(work => work.authority.originMessageId === rootMessageId);
  if (works.length) return works.every(work => ["completed", "failed", "cancelled"].includes(work.goal.state));
  return ["succeeded", "failed", "cancelled"].includes(root.status);
}

export function consumeDispatchGrantIfTerminal(value: Conversation, rootMessageId: string): void {
  if (rootRequestTerminal(value, rootMessageId)) consumeDispatchGrant(value, rootMessageId);
}
