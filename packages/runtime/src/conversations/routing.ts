import type { Conversation, ConversationCommand, ConversationTransport } from "@agentmesh/core";
import { ConversationControlError } from "./control-error.js";
import { visibleConversationMessages } from "./context.js";

type Message = ConversationTransport["messages"][number];
export function freezeMessageRouting(value: Conversation, command: Extract<ConversationCommand, { kind: "send" | "intent.submit" }>): Pick<Message, "addressedParticipantIds" | "effectiveParticipantIds" | "recipientSource" | "routing" | "primaryRevision" | "inputMessageIds"> {
  const selected = command.participantIds ?? [value.primaryParticipantId];
  if (new Set(selected).size !== selected.length || selected.some(id => !value.participants.some(p => p.id === id && p.enabled))) throw new ConversationControlError(400, "INVALID_RECIPIENT");
  if (selected.length > 1 && command.routingVersion !== 1) throw new ConversationControlError(409, "COORDINATION_CLIENT_UPGRADE_REQUIRED");
  if (selected.length > 1 && command.expectedPrimaryRevision === undefined) throw new ConversationControlError(400, "PRIMARY_REVISION_REQUIRED");
  if (command.expectedPrimaryRevision !== undefined && command.expectedPrimaryRevision !== value.primaryRevision) throw new ConversationControlError(409, "PRIMARY_REVISION_CONFLICT");
  const alwaysCoordinate = value.primaryCoordination ?? false;
  if (command.expectedPrimaryCoordination !== undefined && command.expectedPrimaryCoordination !== alwaysCoordinate) throw new ConversationControlError(409, "COORDINATION_SETTING_CHANGED");
  const coordinated = selected.some(id => id !== value.primaryParticipantId) && (alwaysCoordinate || selected.includes(value.primaryParticipantId));
  const effective = coordinated ? [value.primaryParticipantId] : selected;
  for (const id of new Set([...selected, ...effective])) {
    const visible = new Set(visibleConversationMessages(value, id).map(m => m.id));
    if (command.inputMessageIds?.some(source => !visible.has(source))) throw new ConversationControlError(403, "HISTORY_SCOPE_DENIED");
  }
  return { addressedParticipantIds: selected, effectiveParticipantIds: effective, recipientSource: command.participantIds ? "explicit" : "primary", primaryRevision: value.primaryRevision,
    routing: coordinated ? { version: 1, mode: "coordinated", coordinatorParticipantId: value.primaryParticipantId, primaryRevision: value.primaryRevision }
      : { version: 1, mode: "direct", primaryRevision: value.primaryRevision },
    ...(command.inputMessageIds?.length ? { inputMessageIds: command.inputMessageIds } : {}) };
}
