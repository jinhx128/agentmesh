import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { Conversation, ConversationPermissionMode } from '@agentmesh/core';
import type { ConversationStorage } from '../conversations/storage.js';
import { WorkspaceFileService, fileDigest } from './files.js';
import { ConversationAttachmentStore } from '../conversations/attachment-store.js';
import { readFileContent } from '../file-content/content.js';
import { conversationImageMime } from '../file-content/image-type.js';
import { attachmentAccess } from '../conversations/attachments.js';
/** Small previews for the chat timeline, keyed by content hash so an image is shrunk once. */
const thumbnails = new Map<string, Promise<{ mimeType: string; data: string } | undefined>>();
const THUMBNAIL_EDGE = 360, THUMBNAIL_CACHE = 64;
export function attachmentThumbnail(contentHash: string, read: () => Promise<Buffer>) {
    let pending = thumbnails.get(contentHash);
    if (!pending) {
        pending = (async () => {
            const bytes = await read();
            if (!conversationImageMime(bytes)) return undefined;
            const { default: sharp } = await import('sharp');
            const source = sharp(bytes, { pages: 1, limitInputPixels: 64 * 1024 * 1024, failOn: 'error' }).autoOrient()
                .resize({ width: THUMBNAIL_EDGE, height: THUMBNAIL_EDGE, fit: 'inside', withoutEnlargement: true }).timeout({ seconds: 15 });
            const image = await source.webp({ quality: 72, effort: 2 }).toBuffer();
            return { mimeType: 'image/webp', data: image.toString('base64') };
        })().catch(() => undefined);
        thumbnails.set(contentHash, pending);
        if (thumbnails.size > THUMBNAIL_CACHE) thumbnails.delete(thumbnails.keys().next().value!);
    }
    return pending;
}
const send = (r: ServerResponse, status: number, data: unknown) => { r.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); r.end(JSON.stringify(data)); };
import { matchesConfirmedLegacy } from './identity.js';
export function workspaceFileService(store: ConversationStorage, value: Conversation, permissionMode?: ConversationPermissionMode) {
    return new WorkspaceFileService(id => {
        const workspace = store.listClientWorkspaces().find(w => w.id === id), root = value.executionRoot;
        if (!workspace || !root) return workspace;
        // A legacy source-root snapshot can use the confirmation for that exact workspace.
        if (root.kind === 'source' && root.workspaceId === id && root.path === workspace.path && matchesConfirmedLegacy(root, workspace, workspace)) return workspace;
        return { ...root, id, label: workspace.label, enabled: workspace.enabled };
    }, [store.root], permissionMode);
}
export function validateWorkspaceReference(store: ConversationStorage, value: Conversation, attachmentId: string): Buffer | undefined {
    const a = value.attachments?.find(a => a.id === attachmentId);
    if (a?.source.kind !== 'workspace')
        return;
    const rootId = value.executionRootId ?? `source:${value.workspaceId}`;
    if (a.source.executionRootId !== rootId || a.source.workspaceId !== value.workspaceId)
        throw Error('FILE_REFERENCE_STALE');
    const file = workspaceFileService(store, value).read(value.workspaceId, a.source.relativePath);
    if (file.size > 4 * 1024 * 1024 || fileDigest(file.bytes) !== a.contentHash)
        throw Error('FILE_REFERENCE_STALE');
    return file.bytes;
}
export async function handleWorkspaceFiles(req: IncomingMessage, res: ServerResponse, store: ConversationStorage, update: <T>(w: string, c: string, op: (v: Conversation) => T, kind: string, payload?: Record<string, unknown>) => Promise<T>): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://localhost'), route = /^\/api\/v1\/conversations\/([a-zA-Z0-9_.:-]+)\/files$/.exec(url.pathname);
    if (!route)
        return false;
    try {
        const workspaceId = url.searchParams.get('workspaceId') ?? '', c = route[1], value = store.read(workspaceId, c), files = workspaceFileService(store, value), rootId = value.executionRootId ?? `source:${workspaceId}`, member = url.searchParams.get('participantId'), relative = url.searchParams.get('path') ?? '';
        if (url.searchParams.has('rootId') && url.searchParams.get('rootId') !== rootId)
            throw Error('FILE_ROOT_STALE');
        if (req.method === 'GET') {
            const operation = url.searchParams.get('operation') ?? 'list';
            if (operation === 'root') {
                send(res, 200, { rootId, path: files.root(workspaceId).path, kind: value.executionRoot?.kind ?? 'source', scopeRevision: 0 });
                return true;
            }
            if (operation === 'attachment') {
                const id = url.searchParams.get('attachmentId') ?? '', attachment = value.attachments?.find(a => a.id === id);
                if (!attachment || member && !attachmentAccess(value, id, member))
                    throw Error('FILE_SCOPE_DENIED');
                let bytes: Buffer, size = attachment.size;
                if (attachment.source.kind === 'upload' || attachment.source.kind === 'derived')
                    bytes = await new ConversationAttachmentStore(store.root).read(workspaceId, c, id);
                else if (attachment.source.kind === 'workspace') {
                    bytes = validateWorkspaceReference(store, value, id)!;
                }
                else
                    throw Error('ATTACHMENT_CONTENT_UNAVAILABLE');
                const content = await readFileContent(attachment.name, attachment.mimeType, bytes, size, 256 * 1024, true);
                send(res, 200, { path: attachment.name, size, hash: attachment.contentHash, version: attachment.contentHash, ...content });
                return true;
            }
            if (operation === 'thumbnail') {
                const id = url.searchParams.get('attachmentId') ?? '', attachment = value.attachments?.find(a => a.id === id);
                if (!attachment || member && !attachmentAccess(value, id, member))
                    throw Error('FILE_SCOPE_DENIED');
                if (attachment.source.kind !== 'upload' && attachment.source.kind !== 'derived')
                    throw Error('ATTACHMENT_CONTENT_UNAVAILABLE');
                const thumbnail = await attachmentThumbnail(attachment.contentHash, () => new ConversationAttachmentStore(store.root).read(workspaceId, c, id));
                if (!thumbnail)
                    throw Error('THUMBNAIL_UNAVAILABLE');
                send(res, 200, thumbnail);
                return true;
            }
            if (operation === 'preview') {
                send(res, 200, await files.preview(workspaceId, relative));
                return true;
            }
            const visible = (_p: string) => true;
            if (operation === 'search') {
                const page = files.search(workspaceId, url.searchParams.get('query') ?? '');
                send(res, 200, { ...page, entries: page.entries.filter(e => visible(e.path)), rootId });
                return true;
            }
            if (operation === 'list') {
                send(res, 200, { entries: files.list(workspaceId, relative).filter(e => visible(e.path)), rootId });
                return true;
            }
            throw Error('FILE_OPERATION_INVALID');
        }
        if (req.method !== 'POST')
            throw Error('FILE_METHOD_INVALID');
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of req) {
            length += Buffer.byteLength(chunk);
            if (length > 16384)
                throw Error('FILE_BODY_LIMIT');
            chunks.push(Buffer.from(chunk));
        }
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (input.operation !== 'reference' || typeof input.requestId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(input.requestId) || input.rootId !== rootId || typeof input.path !== 'string' || typeof input.expectedVersion !== 'string' || !Array.isArray(input.permissions) || input.permissions.length > 32)
            throw Error('FILE_REFERENCE_INVALID');
        const source = files.read(workspaceId, input.path);
        if (source.size > 4 * 1024 * 1024 || source.version !== input.expectedVersion)
            throw Error('FILE_REFERENCE_STALE');
        const hash = fileDigest(source.bytes), id = `ref-${fileDigest(JSON.stringify([workspaceId, c, input.requestId])).slice(0, 40)}`;
        const attachment = await update(workspaceId, c, current => {
            if (current.state === 'deleted' || current.revision !== input.expectedRevision)
                throw Error('FILE_REVISION_CONFLICT');
            if ((current.executionRootId ?? `source:${workspaceId}`) !== rootId)
                throw Error('FILE_ROOT_STALE');
            const next = files.read(workspaceId, input.path);
            if (next.version !== source.version)
                throw Error('FILE_REFERENCE_STALE');
            for (const p of input.permissions)
                if (!['read', 'edit'].includes(p.access) || !current.participants.some(member => member.enabled && member.id === p.participantId))
                    throw Error('FILE_SCOPE_DENIED');
            if (new Set(input.permissions.map((p: any) => p.participantId)).size !== input.permissions.length)
                throw Error('FILE_SCOPE_DENIED');
            const existing = current.attachments?.find(a => a.id === id);
            if (existing) {
                if (existing.contentHash !== hash)
                    throw Error('FILE_REFERENCE_CONFLICT');
                return existing;
            }
            const a = { id, conversationId: c, uploaderParticipantId: 'user' as const, name: input.path.split('/').at(-1), mimeType: 'application/octet-stream', size: source.size, contentHash: hash, source: { kind: 'workspace' as const, workspaceId, executionRootId: rootId, relativePath: input.path, contentHash: hash }, permissionRevision: 0, permissions: input.permissions.map((p: any) => ({ ...p, epoch: current.participants.find(m => m.id === p.participantId)!.sessionEpoch, revision: 0 })), createdAt: new Date().toISOString() };
            (current.attachments ??= []).push(a);
            return a;
        }, 'file.referenced', { rootId, path: input.path });
        send(res, 200, { attachment });
        return true;
    }
    catch (error) {
        const code = error instanceof Error ? error.message : 'FILE_UNAVAILABLE';
        send(res, /SCOPE|DENIED/.test(code) ? 403 : /NOT_FOUND/.test(code) ? 404 : 409, { code: /^[A-Z_]+$/.test(code) ? code : 'FILE_UNAVAILABLE' });
        return true;
    }
}
