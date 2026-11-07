import type { Conversation } from '@agentmesh/core';
import type { conversationContext } from './context.js';
import { ConversationAttachmentStore } from './attachment-store.js';
import { attachmentAccess } from './attachments.js';
import { workspaceFileService, validateWorkspaceReference } from '../workspaces/file-api.js';
import type { ConversationStorage } from './storage.js';
export async function conversationMaterials(store: ConversationStorage, value: Conversation, participantId: string, context: ReturnType<typeof conversationContext>) { const ids = [...new Set(context.messages.flatMap(m => m.attachmentIds ?? []))], result: unknown[] = []; let budget = 64 * 1024; for (const id of ids) {
    if (!attachmentAccess(value, id, participantId))
        continue;
    const attachment = value.attachments?.find(a => a.id === id)!;
    let bytes: Buffer;
    if (attachment.source.kind === 'upload' || attachment.source.kind === 'derived')
        bytes = await new ConversationAttachmentStore(store.root).read(value.workspaceId, value.id, id);
    else if (attachment.source.kind === 'workspace') {
        try {
            validateWorkspaceReference(store, value, id);
            bytes = workspaceFileService(store, value).read(value.workspaceId, attachment.source.relativePath, 64 * 1024).bytes;
        } catch (error) {
            result.push({ id, name: attachment.name, status: /FILE_REFERENCE_STALE/.test(String(error)) ? 'REFERENCE_STALE' : 'REFERENCE_UNAVAILABLE' });
            continue;
        }
    }
    else {
        result.push({ id, name: attachment.name, status: 'CONTENT_NOT_AVAILABLE' });
        continue;
    }
    const count = Math.min(bytes.length, budget), limited = bytes.subarray(0, count), binary = limited.includes(0) || /^(image|audio|video)\//.test(attachment.mimeType);
    result.push({ id, name: attachment.name, size: attachment.size, access: attachmentAccess(value, id, participantId), hash: attachment.contentHash, text: binary ? null : limited.toString('utf8'), status: binary ? 'BINARY_METADATA_ONLY' : 'TEXT_PROVIDED', truncated: attachment.size > count });
    budget -= count;
    if (budget <= 0)
        break;
} return result; }
