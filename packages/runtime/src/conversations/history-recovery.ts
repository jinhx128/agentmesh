import { randomUUID } from "node:crypto";
import { ConversationControlError } from "./control-error.js";
import type { Conversation } from "@agentmesh/core";

type Turn = NonNullable<Conversation["turns"]>[number];
const keyOf = (value: Pick<Turn, "participantId" | "channel" | "epoch" | "executionEpoch">) =>
  `${value.participantId}:${value.channel}:${value.epoch}:${value.executionEpoch ?? 0}`;

/** The recovery that must run before this native binding can accept another prompt. */
export function pendingHistoryRecovery(value: Conversation, turn: Pick<Turn, "participantId" | "channel" | "epoch" | "executionEpoch">) {
  const key = keyOf(turn);
  return value.historyRecoveries?.find(item => keyOf(item) === key && (item.state === "pending" || item.state === "applying" || item.state === "blocked"));
}

/** Record one recovery per affected native binding. Later turns on the same binding are included:
 * removing only an earlier provider turn necessarily removes its native suffix too. */
export function createHistoryRecoveries(value: Conversation, affectedTurns: Turn[], sourceMessageIds: Iterable<string>, revisionMessageId: string): string[] {
  const first = new Map<string, Turn>();
  for (const turn of affectedTurns) if (!first.has(keyOf(turn))) first.set(keyOf(turn), turn);
  const ids: string[] = [];
  for (const [key, start] of first) {
    const startIndex = value.turns?.findIndex(turn => turn.id === start.id) ?? -1;
    const turns = (value.turns ?? []).filter((turn, index) => keyOf(turn) === key && index >= startIndex);
    if (!turns.length) continue;
    const binding = value.providerSessionBindings.find(item => keyOf(item) === key);
    const fromGeneration = binding?.contextGeneration ?? turns.at(-1)?.contextGeneration ?? 1;
    const participant = value.participants.find(item => item.id === start.participantId);
    const nativeThread = start.nativeTurnId;
    // Existing Codex threads without historyMode are probed by the worker. An unverified boundary
    // is always rebuilt; other tools use a clean internal session until their exact fork is verified.
    const strategy = participant?.profile?.toolId === "codex-cli" && nativeThread ? "revert" as const : "rebuild" as const;
    const allSource = new Set(sourceMessageIds);
    for (const turn of turns) {
      allSource.add(turn.messageId);
      const source = value.transport?.messages.find(message => message.id === turn.messageId);
      for (const delivery of source?.deliveries ?? []) if (delivery.outputMessageId) allSource.add(delivery.outputMessageId);
    }
    const baseKey = `${start.participantId}.${start.channel}.${start.epoch}${start.channel === "execution" ? "." + start.executionEpoch : ""}`;
    const active = value.historyRecoveries?.find(item => keyOf(item) === key && ["pending", "applying", "blocked"].includes(item.state));
    if (active) {
      const combined = [...new Set([...active.sourceMessageIds, ...allSource])];
      if (combined.length > 1000) throw new ConversationControlError(409, "MESSAGE_REVISION_SCOPE_LIMIT");
      active.sourceMessageIds = combined; active.revisionMessageId = revisionMessageId;
      const oldIndex = value.turns?.findIndex(turn => turn.nativeTurnId === active.beforeTurnId) ?? -1, newIndex = startIndex;
      if (active.strategy !== "rebuild" && startIndex >= 0 && (oldIndex < 0 || newIndex < oldIndex)) {
        active.beforeTurnId = nativeThread; active.strategy = strategy;
        if (nativeThread) delete active.bindingKey; else active.bindingKey = `${baseKey}.g${active.toGeneration}`;
      }
      ids.push(active.id); continue;
    }
    if (allSource.size > 1000) throw new ConversationControlError(409, "MESSAGE_REVISION_SCOPE_LIMIT");
    const toGeneration = fromGeneration + 1;
    const recovery = {
      id: randomUUID(), revisionMessageId, sourceMessageIds: [...allSource], participantId: start.participantId,
      channel: start.channel, epoch: start.epoch, ...(start.executionEpoch ? { executionEpoch: start.executionEpoch } : {}),
      fromGeneration, toGeneration, strategy, ...(strategy === "revert" && nativeThread ? { beforeTurnId: nativeThread } : {}),
      bindingKey: strategy === "rebuild" ? `${baseKey}.g${toGeneration}` : binding?.bindingKey ?? baseKey,
      state: "pending" as const, createdAt: new Date().toISOString(),
    };
    (value.historyRecoveries ??= []).push(recovery);
    ids.push(recovery.id);
  }
  return ids;
}

/** IDs that cannot be selected into model context after a revision. Audit UI reads these directly. */
export function historyRecoveryBlockedIds(value: Conversation): Set<string> {
  return new Set((value.historyRecoveries ?? []).flatMap(item => item.sourceMessageIds));
}
