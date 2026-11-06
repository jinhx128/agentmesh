import type { Conversation } from "@agentmesh/core";

export function attachmentVisibleTo(conversation: Conversation, attachmentId: string, participantId: string): boolean {
  return attachmentAccess(conversation, attachmentId, participantId) !== null;
}
export function attachmentAccess(conversation: Conversation, attachmentId: string, participantId: string, visited = new Set<string>()): "read" | "edit" | null {
  if (visited.has(attachmentId)) return null;
  const next = new Set(visited).add(attachmentId);
  const attachment = conversation.attachments?.find(item => item.id === attachmentId);
  const participant = conversation.participants.find(p => p.id === participantId && p.enabled);
  if (!attachment || attachment.conversationId !== conversation.id || !participant) return null;
  let access = attachment.permissions.find(permission => permission.participantId === participantId && permission.epoch === participant.sessionEpoch)?.access ?? null;
  if (attachment.source.kind === "derived") for (const parent of attachment.source.parentAttachmentIds) {
    const parentAccess = attachmentAccess(conversation, parent, participantId, next);
    if (!parentAccess) return null;
    if (parentAccess === "read" && access === "edit") access = "read";
  }
  return access;
}
