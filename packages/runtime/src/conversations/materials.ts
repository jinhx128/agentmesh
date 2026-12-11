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
/** textBudget: bytes of file text to return. images: false names an image without decoding it. tolerant: report a file that cannot be read instead of throwing. */
export interface ConversationMaterialOptions { textBudget?: number; images?: boolean; tolerant?: boolean }
export async function conversationMaterials(store: ConversationStorage, value: Conversation, participantId: string, context: Pick<ReturnType<typeof conversationContext>, 'messages'>, isKnown: (material: ConversationMaterial) => boolean = () => false, options: ConversationMaterialOptions = {}) { const ids = [...new Set(context.messages.flatMap(m => m.attachmentIds ?? []))], result: ConversationMaterial[] = []; const add = (material: ConversationMaterial) => { if (isKnown(material)) return false; result.push(material); return true; }; let budget = options.textBudget ?? 64 * 1024; for (const id of ids) {
    if (!attachmentAccess(value, id, participantId))
        continue;
    const attachment = value.attachments?.find(a => a.id === id)!;
    // A history read must not fail whole because one file is damaged: that file is reported and the rest is returned.
    try {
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
        // A tool result is JSON text and cannot carry a picture: name it without decoding or resizing it.
        if (options.images === false) { add({ ...metadata, status: 'IMAGE_NOT_RETURNED_BY_READ' }); continue; }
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
    } catch (error) {
        if (!options.tolerant) throw error;
        const code = error instanceof Error && /^[A-Z][A-Z0-9_]{2,60}$/.test(error.message) ? error.message : 'ATTACHMENT_UNREADABLE';
        add({ id, name: attachment.name, status: 'ATTACHMENT_UNAVAILABLE', reason: code });
    }
} return result; }
