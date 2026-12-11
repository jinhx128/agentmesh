import type { Conversation, ConversationCommand, ConversationTransport } from "@agentmesh/core";
import { ConversationControlError } from "./control-error.js";
import { visibleConversationMessages } from "./context.js";

type Message = ConversationTransport["messages"][number];
export function assertRoutingInputsVisible(value: Conversation, recipients: string[], inputs?: string[]) {
  if (!inputs?.length) return;
  for (const id of new Set(recipients)) {
    const visible = new Set(visibleConversationMessages(value, id).map(m => m.id));
    if (inputs.some(source => !visible.has(source))) throw new ConversationControlError(403, "HISTORY_SCOPE_DENIED");
  }
}
export function freezeMessageRouting(value: Conversation, command: Extract<ConversationCommand, { kind: "send" | "intent.submit" }>, options: { coordinatorAutoParticipation?: boolean } = {}): Pick<Message, "addressedParticipantIds" | "effectiveParticipantIds" | "recipientSource" | "routing" | "primaryRevision" | "inputMessageIds"> {
  const selected = command.participantIds ?? [value.primaryParticipantId];
  if (new Set(selected).size !== selected.length || selected.some(id => !value.participants.some(p => p.id === id && p.enabled))) throw new ConversationControlError(400, "INVALID_RECIPIENT");
  if (selected.length > 1 && command.routingVersion === undefined) throw new ConversationControlError(409, "COORDINATION_CLIENT_UPGRADE_REQUIRED");
  if (selected.length > 1 && command.expectedPrimaryRevision === undefined) throw new ConversationControlError(400, "PRIMARY_REVISION_REQUIRED");
  if (command.expectedPrimaryRevision !== undefined && command.expectedPrimaryRevision !== value.primaryRevision) throw new ConversationControlError(409, "PRIMARY_REVISION_CONFLICT");
  const alwaysCoordinate = value.primaryCoordination ?? false;
  if (command.expectedPrimaryCoordination !== undefined && command.expectedPrimaryCoordination !== alwaysCoordinate) throw new ConversationControlError(409, "COORDINATION_SETTING_CHANGED");
  const autoParticipation = options.coordinatorAutoParticipation ?? value.coordinatorAutoParticipation ?? false;
  if (command.expectedCoordinatorAutoParticipation !== undefined && command.expectedCoordinatorAutoParticipation !== autoParticipation) throw new ConversationControlError(409, "COORDINATION_SETTING_CHANGED");
  const version = command.routingVersion ?? 1, primaryRevision = value.primaryRevision;
  const primaryLeads = selected.some(id => id !== value.primaryParticipantId) && (selected.includes(value.primaryParticipantId) || alwaysCoordinate && selected.length > 1);
  const peerLeads = version === 2 && !primaryLeads && selected.length > 1;
  const explicit = command.coordinatorParticipantId;
  if (explicit !== undefined && (!peerLeads || !selected.includes(explicit))) throw new ConversationControlError(409, "INVALID_ROUND_COORDINATOR");
  const coordinator = primaryLeads ? value.primaryParticipantId : peerLeads ? explicit ?? selected[0] : undefined;
  const auto = alwaysCoordinate && primaryLeads && autoParticipation && selected.length > 1;
  const routing: NonNullable<Message["routing"]> = coordinator === undefined ? { version, mode: "direct", primaryRevision }
    : version === 1 ? { version, mode: "coordinated", primaryRevision, coordinatorParticipantId: coordinator, ...(auto ? { coordinatorAutoParticipation: true } : {}) }
    : { version, mode: "coordinated", primaryRevision, coordinatorParticipantId: coordinator, coordinatorSource: primaryLeads ? "primary" : explicit ? "explicit" : "first_selected", ...(auto ? { coordinatorAutoParticipation: true } : {}) };
  const effective = coordinator ? [coordinator] : selected;
  assertRoutingInputsVisible(value, [...selected, ...effective], command.inputMessageIds);
  return { addressedParticipantIds: selected, effectiveParticipantIds: effective, recipientSource: command.participantIds ? "explicit" : "primary", primaryRevision: value.primaryRevision,
    routing,
    ...(command.inputMessageIds?.length ? { inputMessageIds: command.inputMessageIds } : {}) };
}
