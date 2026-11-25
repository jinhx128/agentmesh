import type { Conversation } from '@agentmesh/core';
import type { conversationContext } from './context.js';
import { ConversationAttachmentStore } from './attachment-store.js';
import { attachmentAccess } from './attachments.js';
import { validateWorkspaceReference } from '../workspaces/file-api.js';
import type { ConversationStorage } from './storage.js';
import { conversationImageMime, MAX_CONVERSATION_IMAGE_BYTES, MODEL_IMAGE_TARGET, prepareImagePreview, type ConversationImage } from './image-input.js';
import { documentKind, readFileContent } from '../file-content/content.js';
export interface ConversationMaterial {
    id: string; name: string; status: string; size?: number; access?: "read" | "edit" | null; hash?: string;
    text?: string | null; reason?: string; truncated?: boolean; image?: ConversationImage; imagePreview?: 'optimized' | 'first_frame_only';
}
export async function conversationMaterials(store: ConversationStorage, value: Conversation, participantId: string, context: ReturnType<typeof conversationContext>, isKnown: (material: ConversationMaterial) => boolean = () => false) { const ids = [...new Set(context.messages.flatMap(m => m.attachmentIds ?? []))], result: ConversationMaterial[] = []; const add = (material: ConversationMaterial) => { if (isKnown(material)) return false; result.push(material); return true; }; let budget = 64 * 1024; for (const id of ids) {
    if (!attachmentAccess(value, id, participantId))
        continue;
    const attachment = value.attachments?.find(a => a.id === id)!;
    let bytes: Buffer;
    if (attachment.source.kind === 'upload' || attachment.source.kind === 'derived')
        bytes = await new ConversationAttachmentStore(store.root).read(value.workspaceId, value.id, id);
    else if (attachment.source.kind === 'workspace') {
        try {
            bytes = validateWorkspaceReference(store, value, id)!;
        } catch (error) {
            add({ id, name: attachment.name, status: /FILE_REFERENCE_STALE/.test(String(error)) ? 'REFERENCE_STALE' : 'REFERENCE_UNAVAILABLE' });
            continue;
        }
    }
    else {
        add({ id, name: attachment.name, status: 'CONTENT_NOT_AVAILABLE' });
        continue;
    }
    const imageMime = conversationImageMime(bytes);
    if (imageMime) {
        const metadata = { id, name: attachment.name, size: attachment.size, access: attachmentAccess(value, id, participantId), hash: attachment.contentHash, status: 'IMAGE_PROVIDED' };
        if (bytes.length <= MODEL_IMAGE_TARGET) add({ ...metadata, image: { mimeType: imageMime, data: bytes.toString('base64') } });
        else if (!isKnown({ ...metadata, imagePreview: 'optimized' })) {
            // Before previews, receipts for images up to 5 MiB identified the original bytes.
            if (bytes.length <= MAX_CONVERSATION_IMAGE_BYTES && isKnown({ ...metadata, image: { mimeType: imageMime, data: bytes.toString('base64') } })) continue;
            const preview = await prepareImagePreview(bytes, imageMime);
            result.push({ ...metadata, image: preview.image, imagePreview: preview.firstFrameOnly ? 'first_frame_only' : 'optimized' });
        }
        continue;
    }
    const metadata = { id, name: attachment.name, size: attachment.size, access: attachmentAccess(value, id, participantId), hash: attachment.contentHash };
    if (documentKind(attachment.name, attachment.mimeType, bytes) && isKnown({ ...metadata, status: 'DOCUMENT_TEXT_PROVIDED', truncated: false })) continue;
    if (!budget && attachment.size) {
        add({ ...metadata, status: 'TEXT_BUDGET_EXHAUSTED', truncated: true });
        continue;
    }
    const body = await readFileContent(attachment.name, attachment.mimeType, bytes, attachment.size, budget);
    const status = body.text === null ? (body.reason ? 'DOCUMENT_TEXT_UNAVAILABLE' : 'BINARY_METADATA_ONLY') : (body.binary ? 'DOCUMENT_TEXT_PROVIDED' : 'TEXT_PROVIDED');
    if (add({ ...metadata, text: body.text, status, truncated: body.truncated, ...(body.reason ? { reason: body.reason } : {}) }) && body.text !== null)
        budget -= Buffer.byteLength(body.text);
} return result; }
