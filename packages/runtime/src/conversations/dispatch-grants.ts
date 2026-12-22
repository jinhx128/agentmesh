import { randomUUID } from "node:crypto";
import type { Conversation } from "@agentmesh/core";
import { ConversationControlError } from "./control-error.js";

type Message = NonNullable<Conversation["transport"]>["messages"][number];

export function executionRootId(value: Conversation, message: Message): string {
  if (message.executionId) return value.executions?.find(item => item.id === message.executionId)?.rootMessageId ?? message.id;
  if (message.workItemId) return value.work?.find(item => item.goal.id === message.workItemId)?.authority.originMessageId ?? message.id;
  if (message.revisionOf) return message.id;
  return message.id;
}

export function hasDispatchGrant(value: Conversation, message: Message): boolean {
  const root = executionRootId(value, message);
  return !!value.dispatchGrants?.some(item => item.rootMessageId === root && item.state === "active");
}

/** A message can run in an active conversation or through a grant created by explicit send/revision. */
export function canDispatchMessage(value: Conversation, message: Message): boolean {
  if (value.pendingControl) return false;
  if (value.state === "active" && !value.transport?.queue.frozen) return true;
  if (value.state !== "paused") return false;
  return hasDispatchGrant(value, message);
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
  const executions = (value.executions ?? []).filter(execution => execution.rootMessageId === rootMessageId);
  if (executions.length) return executions.every(execution => ["completed", "failed", "cancelled"].includes(execution.state));
  const works = (value.work ?? []).filter(work => work.authority.originMessageId === rootMessageId);
  if (works.length) return works.every(work => ["completed", "failed", "cancelled"].includes(work.goal.state));
  return ["succeeded", "failed", "cancelled"].includes(root.status);
}

export function consumeDispatchGrantIfTerminal(value: Conversation, rootMessageId: string): void {
  if (rootRequestTerminal(value, rootMessageId)) consumeDispatchGrant(value, rootMessageId);
}
