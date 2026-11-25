import type { Conversation } from '@agentmesh/core';
import type { conversationContext } from './context.js';
import { ConversationAttachmentStore } from './attachment-store.js';
import { attachmentAccess } from './attachments.js';
import { workspaceFileService, validateWorkspaceReference } from '../workspaces/file-api.js';
import type { ConversationStorage } from './storage.js';
import { conversationImageMime, MAX_CONVERSATION_IMAGE_BYTES, MAX_IMAGE_ORIGINAL_BYTES, MODEL_IMAGE_TARGET, prepareImagePreview, type ConversationImage } from './image-input.js';
export interface ConversationMaterial {
    id: string; name: string; status: string; size?: number; access?: "read" | "edit" | null; hash?: string;
    text?: string | null; truncated?: boolean; image?: ConversationImage; imagePreview?: 'optimized' | 'first_frame_only';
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
            validateWorkspaceReference(store, value, id);
            const files = workspaceFileService(store, value), preview = files.read(value.workspaceId, attachment.source.relativePath, 64 * 1024);
            bytes = conversationImageMime(preview.bytes) && preview.size > preview.bytes.length
                ? files.read(value.workspaceId, attachment.source.relativePath, MAX_IMAGE_ORIGINAL_BYTES).bytes : preview.bytes;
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
    const count = Math.min(bytes.length, budget), limited = bytes.subarray(0, count), binary = limited.includes(0) || /^(image|audio|video)\//.test(attachment.mimeType)
        || /^(application\/(pdf|zip|gzip|octet-stream))$/.test(attachment.mimeType) && !Buffer.from(limited.toString('utf8')).equals(limited);
    if (add({ id, name: attachment.name, size: attachment.size, access: attachmentAccess(value, id, participantId), hash: attachment.contentHash, text: binary ? null : limited.toString('utf8'), status: binary ? 'BINARY_METADATA_ONLY' : 'TEXT_PROVIDED', truncated: attachment.size > count }) && !binary) budget -= count;
} return result; }
