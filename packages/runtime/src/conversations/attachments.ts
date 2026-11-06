import type { Conversation } from "@agentmesh/core";

export function attachmentVisibleTo(conversation: Conversation, attachmentId: string, participantId: string): boolean {
  const attachment = conversation.attachments?.find(item => item.id === attachmentId);
  if (!attachment || !conversation.participants.some(participant => participant.id === participantId && participant.enabled)) return false;
  return attachment.permissions.some(permission => permission.participantId === participantId);
}
export function attachmentAccess(conversation: Conversation, attachmentId: string, participantId: string): "read" | "edit" | null {
  const attachment = conversation.attachments?.find(item => item.id === attachmentId);
  if (!attachment || !conversation.participants.some(participant => participant.id === participantId && participant.enabled)) return null;
  return attachment.permissions.find(permission => permission.participantId === participantId)?.access ?? null;
}
