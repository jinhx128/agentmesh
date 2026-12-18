import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { ConversationAttachmentSchema } from "@agentmesh/core";
import type { createConversationApi } from "./api.js";
import { ConversationAttachmentStore, UploadInput } from "./attachment-store.js";
import { conversationImageMime } from "../file-content/image-type.js";
import { attachmentAccess } from "./attachments.js";
const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const Permissions = z.array(z.strictObject({ participantId: Id, access: z.enum(["read", "edit"]) })).max(32);
async function input(request: IncomingMessage) { const chunks: Buffer[] = []; let size = 0; for await (const chunk of request) {
    size += Buffer.byteLength(chunk);
    if (size > 256 * 1024)
        throw new Error("UPLOAD_BODY_LIMIT");
    chunks.push(Buffer.from(chunk));
} try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
catch {
    throw new Error("UPLOAD_INVALID_JSON");
} }
function json(response: ServerResponse, status: number, value: unknown) { response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); response.end(JSON.stringify(value)); }
export function createConversationAttachmentApi(api: ReturnType<typeof createConversationApi>) {
    const store = new ConversationAttachmentStore(api.store.root);
    return { store, async handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
            const url = new URL(request.url ?? "/", "http://127.0.0.1"), route = /^\/api\/v1\/conversations\/([a-zA-Z0-9_.:-]+)\/attachments\/(?:uploads(?:\/([a-zA-Z0-9_.:-]+)(?:\/(chunk|complete|cancel))?)?|([a-zA-Z0-9_.:-]+)\/(content))$/.exec(url.pathname);
            if (!route)
                return false;
            try {
                const workspaceId = Id.parse(url.searchParams.get("workspaceId")), conversationId = Id.parse(route[1]);
                let conversation = api.store.read(workspaceId, conversationId);
                if (route[5] === "content" && request.method === "GET") {
                    const attachment = conversation.attachments?.find(attachment => attachment.id === route[4]);
                    if (!attachment)
                        throw new Error("ATTACHMENT_NOT_FOUND");
                    const participantId = url.searchParams.get("participantId");
                    if (participantId && !attachmentAccess(conversation, attachment.id, participantId))
                        throw new Error("ATTACHMENT_SCOPE_DENIED");
                    if (attachment.source.kind !== "upload" && attachment.source.kind !== "derived")
                        throw new Error("ATTACHMENT_CONTENT_UNAVAILABLE");
                    const bytes = await store.read(workspaceId, conversationId, attachment.id);
                    const imageMime = conversationImageMime(bytes);
                    response.writeHead(200, { "content-type": imageMime ?? "application/octet-stream", "content-length": bytes.length, "content-disposition": `${imageMime ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(attachment.name)}`, "cache-control": "no-store", "x-content-type-options": "nosniff" });
                    response.end(bytes);
                    return true;
                }
                if (request.method === "GET" && route[2] && !route[3]) {
                    json(response, 200, await store.status(workspaceId, conversationId, route[2]));
                    return true;
                }
                if (request.method !== "POST")
                    throw new Error("UPLOAD_METHOD_NOT_ALLOWED");
                if (conversation.state === "deleted" || conversation.pendingControl?.kind === "delete")
                    throw new Error("CONVERSATION_DELETED");
                if (!route[2]) {
                    json(response, 200, await store.begin(workspaceId, conversationId, UploadInput.parse(await input(request))));
                    return true;
                }
                const id = Id.parse(route[2]);
                if (route[3] === "chunk") {
                    const body = z.strictObject({ offset: z.number().int().nonnegative(), data: z.string().max(176000) }).parse(await input(request)), bytes = Buffer.from(body.data, "base64");
                    if (bytes.toString("base64") !== body.data)
                        throw new Error("UPLOAD_CHUNK_INVALID");
                    json(response, 200, await store.chunk(workspaceId, conversationId, id, body.offset, bytes));
                    return true;
                }
                if (route[3] === "cancel") {
                    await input(request);
                    json(response, 200, await store.cancel(workspaceId, conversationId, id));
                    return true;
                }
                if (route[3] !== "complete")
                    throw new Error("UPLOAD_ROUTE_INVALID");
                const body = z.strictObject({ permissions: Permissions }).parse(await input(request));
                if (new Set(body.permissions.map(p => p.participantId)).size !== body.permissions.length)
                    throw new Error("ATTACHMENT_PERMISSION_SCOPE");
                const completed = await store.complete(workspaceId, conversationId, id);
                const saved = await api.update(workspaceId, conversationId, value => {
                    if (value.state === "deleted" || value.pendingControl?.kind === "delete")
                        throw new Error("CONVERSATION_DELETED");
                    if (body.permissions.some(permission => !value.participants.some(member => member.id === permission.participantId && member.enabled)))
                        throw new Error("ATTACHMENT_PERMISSION_SCOPE");
                    const previous = value.attachments?.find(attachment => attachment.id === id);
                    if (previous) {
                        if (previous.contentHash !== completed.contentHash || JSON.stringify(previous.permissions.map(({ participantId, access }) => ({ participantId, access }))) !== JSON.stringify(body.permissions))
                            throw new Error("ATTACHMENT_COMMIT_CONFLICT");
                        return previous;
                    }
                    const attachment = ConversationAttachmentSchema.parse({ ...completed, conversationId, uploaderParticipantId: "user", source: { kind: "upload", attachmentId: id, contentHash: completed.contentHash }, permissionRevision: 0, permissions: body.permissions.map(permission => ({ ...permission, revision: 0, epoch: value.participants.find(member => member.id === permission.participantId)!.sessionEpoch })), createdAt: new Date().toISOString() });
                    (value.attachments ??= []).push(attachment);
                    return attachment;
                }, "attachment.uploaded", { attachmentId: id });
                json(response, 200, { attachment: saved });
            }
            catch (error) {
                if (response.headersSent) {
                    response.end();
                    return true;
                }
                const code = error instanceof z.ZodError ? "UPLOAD_INVALID_INPUT" : error instanceof Error ? error.message : "UPLOAD_FAILED";
                const status = /NOT_FOUND|conversation not found/.test(code) ? 404 : /SCOPE|DENIED/.test(code) ? 403 : /LIMIT|QUOTA/.test(code) ? 413 : /CONFLICT|CANCELLED|INCOMPLETE|NOT_READY|DELETED/.test(code) ? 409 : 400;
                json(response, status, { code: /^[A-Z_]+$/.test(code) ? code : "UPLOAD_FAILED" });
            }
            return true;
        } };
}
