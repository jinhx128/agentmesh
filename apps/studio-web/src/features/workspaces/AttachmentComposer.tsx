import { AttachmentPreview } from "./AttachmentPreview.js";
import { Alert, Button, Card, Checkbox, Group, Popover, Progress, Select, Stack, Text } from "@mantine/core";
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import type { ConversationCommand, ConversationView, Receipt } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { conversationErrorMessage } from "./errors.js";
import { readPendingUploads, uploadStorageKey, writePendingUploads, type PendingUpload } from "./storage.js";
type Attachment = NonNullable<ConversationView["attachments"]>[number];
type Permission = {
    participantId: string;
    access: "read" | "edit";
};
interface UploadSource { name: string; size: number; type: string; read: (offset: number, length: number) => Promise<Uint8Array>; release?: () => Promise<void> }
async function hashUploadSource(file: UploadSource): Promise<string> {
    const bytes = new Uint8Array(file.size);
    for (let offset = 0; offset < file.size; offset += 128 * 1024) {
        const length = Math.min(128 * 1024, file.size - offset), chunk = await file.read(offset, length);
        if (chunk.length !== length) throw new Error("UPLOAD_SOURCE_CHANGED");
        bytes.set(chunk, offset);
    }
    return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");
}
interface DroppedItems { files: Array<{ id: string; name: string; size: number }>; errors: string[] }
export function AttachmentPickerButton({ onClick, disabled, title = "添加图片或文件" }: { onClick: () => void; disabled?: boolean; title?: string }) {
  return <button type="button" className="composer-attach-button" aria-label="添加图片或文件" title={title} disabled={disabled} onClick={onClick}>
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M10 4v12M4 10h12" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round"/>
    </svg>
  </button>;
}

export interface AttachmentComposerHandle { addFiles: (files: File[]) => void; openPicker: () => void }
const fileTypes: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    txt: 'text/plain', text: 'text/plain', log: 'text/plain', md: 'text/markdown', markdown: 'text/markdown',
    csv: 'text/csv', tsv: 'text/tab-separated-values', json: 'application/json', xml: 'application/xml',
    yml: 'application/yaml', yaml: 'application/yaml', pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
export function attachmentMimeType(name: string, type: string) {
    if (type && type !== "application/octet-stream") return type;
    return fileTypes[name.split(".").at(-1)?.toLowerCase() ?? ""] ?? (type || "application/octet-stream");
}
function base64(bytes: Uint8Array) { let text = ""; for (let offset = 0; offset < bytes.length; offset += 32768)
    text += String.fromCharCode(...bytes.subarray(offset, offset + 32768)); return btoa(text); }
export function draftFileError(files: Array<Pick<File, "name" | "size" | "type">>): string | undefined {
    if (files.length > 16) return "每条消息最多选择 16 个附件。";
    if (files.some(file => file.size > 128 * 1024 * 1024)) return "单个附件不能超过 128 MiB。";
    const images = files.filter(file => /^image\/(png|jpeg|gif|webp)$/.test(attachmentMimeType(file.name, file.type)));
    if (images.some(file => file.size > 32 * 1024 * 1024)) return "单张原图最多 32 MiB，请缩小图片后再添加。";
    if (images.length > 8) return "每条消息最多发送 8 张图片，请分条发送。";
    if (images.reduce((sum, file) => sum + file.size, 0) > 64 * 1024 * 1024) return "本条消息的原图合计超过 64 MiB，请分条发送。";
    return undefined;
}
/** First-message uploads use the same server-owned byte protocol and stable
 * request IDs, so retrying creation never duplicates the conversation or files. */
export async function uploadDraftAttachments(client: StudioApiClient, conversation: ConversationView, files: File[], requestId: string): Promise<string[]> {
    const error = draftFileError(files); if (error) throw new Error(error);
    const route = `/api/v1/conversations/${encodeURIComponent(conversation.id)}/attachments`;
    const scope = `?workspaceId=${encodeURIComponent(conversation.workspaceId)}`, ids: string[] = [];
    for (const [index, file] of files.entries()) {
        const source: UploadSource = { name: file.name, type: attachmentMimeType(file.name, file.type), size: file.size,
            read: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()) };
        const contentHash = await hashUploadSource(source);
        const upload = await client.postJson<{ id: string; offset: number }>(route + "/uploads" + scope, { requestId: `${requestId}-${index}`, name: source.name, mimeType: source.type, size: source.size, contentHash });
        for (let offset = upload.offset; offset < file.size;) {
            const bytes = await source.read(offset, Math.min(128 * 1024, file.size - offset));
            const next = await client.postJson<{ offset: number }>(`${route}/uploads/${encodeURIComponent(upload.id)}/chunk${scope}`, { offset, data: base64(bytes) });
            if (next.offset !== offset + bytes.length) throw new Error("附件上传进度异常，请重试。");
            offset = next.offset;
        }
        const completed = await client.postJson<{ attachment: Attachment }>(`${route}/uploads/${encodeURIComponent(upload.id)}/complete${scope}`, { permissions: conversation.participants.filter(member => member.enabled).map(member => ({ participantId: member.id, access: "read" })) });
        ids.push(completed.attachment.id);
    }
    return ids;
}
export function AttachmentComposer({ client, conversation, selectedIds, onSelected, onBusy, handleRef, recipientIds, draftScope, onCommand }: {
    client: StudioApiClient;
    conversation: ConversationView;
    selectedIds: string[];
    onSelected: (ids: string[]) => void;
    onBusy: (busy: boolean) => void;
    handleRef?: Ref<AttachmentComposerHandle>;
    recipientIds?: string[];
    draftScope?: string;
    onCommand?: (command: ConversationCommand) => Promise<void>;
}) {
    const storageKey = uploadStorageKey(conversation.workspaceId, conversation.id) + (draftScope ? `:${draftScope}` : "");
    const [uploads, setUploads] = useState<PendingUpload[]>(() => readPendingUploads(storageKey));
    const [fresh, setFresh] = useState<Record<string, Attachment>>({}), [error, setError] = useState<string>();
    const [preparing, setPreparing] = useState(0), pendingSources = useRef(Promise.resolve());
    const pendingFiles = useRef<UploadSource[]>([]);
    const uploadsRef = useRef(uploads); uploadsRef.current = uploads;
    const [replacement, setReplacement] = useState<{
        attachment: Attachment;
        permissions: Permission[];
    }>();
    const alive = useRef(true), cancelled = useRef(new Set<string>()), input = useRef<HTMLInputElement>(null), selected = useRef(selectedIds);
    selected.current = selectedIds;
    const route = (suffix: string) => `/api/v1/conversations/${encodeURIComponent(conversation.id)}/attachments${suffix}?workspaceId=${encodeURIComponent(conversation.workspaceId)}`;
    useEffect(() => { alive.current = true; return () => { alive.current = false; onBusy(false); }; }, []);
    useEffect(() => {
        onBusy(preparing > 0 || uploads.some(upload => upload.state === "uploading"));
        writePendingUploads(storageKey, uploads);
    }, [uploads, preparing]);
    const update = (key: string, next: Partial<PendingUpload>) => { if (alive.current)
        setUploads(current => current.map(upload => upload.key === key ? { ...upload, ...next } : upload)); };
    const attachments = new Map((conversation.attachments ?? []).map(attachment => [attachment.id, attachment]));
    for (const attachment of Object.values(fresh))
        if ((attachments.get(attachment.id)?.permissionRevision ?? -1) <= attachment.permissionRevision)
            attachments.set(attachment.id, attachment);
    const uploadFile = async (file: UploadSource) => {
        const contentHash = await hashUploadSource(file);
        if (!alive.current) return;
        const prior = uploadsRef.current.find(upload => upload.name === file.name && upload.size === file.size && upload.contentHash === contentHash && ["waiting_file", "failed"].includes(upload.state));
        const item: PendingUpload = prior ? { ...prior, state: "uploading", error: undefined } : { key: crypto.randomUUID(), requestId: crypto.randomUUID(), name: file.name, size: file.size, contentHash, mimeType: file.type || "application/octet-stream", offset: 0, state: "uploading" };
        setUploads(current => prior ? current.map(upload => upload.key === prior.key ? item : upload) : [...current, item]);
        cancelled.current.delete(item.key);
        try {
            const started = await client.postJson<{
                id: string;
                offset: number;
                state: string;
            }>(route("/uploads"), { requestId: item.requestId, name: item.name, mimeType: item.mimeType, size: item.size, contentHash });
            item.uploadId = started.id;
            update(item.key, { uploadId: started.id, offset: started.offset });
            let offset = started.offset;
            while (offset < file.size) {
                if (cancelled.current.has(item.key))
                    throw new Error("UPLOAD_CANCELLED");
                const bytes = await file.read(offset, Math.min(128 * 1024, file.size - offset));
                if (bytes.length !== Math.min(128 * 1024, file.size - offset)) throw new Error("UPLOAD_SOURCE_CHANGED");
                const next = await client.postJson<{
                    offset: number;
                }>(route(`/uploads/${encodeURIComponent(started.id)}/chunk`), { offset, data: base64(bytes) });
                offset = next.offset;
                update(item.key, { offset });
            }
            if (cancelled.current.has(item.key))
                throw new Error("UPLOAD_CANCELLED");
            const completed = await client.postJson<{
                attachment: Attachment;
            }>(route(`/uploads/${encodeURIComponent(started.id)}/complete`), { permissions: [...new Set(recipientIds?.length ? recipientIds : [conversation.primaryParticipantId])].map(participantId => ({ participantId, access: "read" })) });
            if (cancelled.current.has(item.key)) {
                update(item.key, { state: "cancelled" });
                return;
            }
            if (alive.current) {
                setFresh(current => ({ ...current, [completed.attachment.id]: completed.attachment }));
                selected.current = [...new Set([...selected.current, completed.attachment.id])];
                onSelected(selected.current);
                update(item.key, { state: "ready", offset: file.size });
            }
        }
        catch (failure) {
            const message = failure instanceof Error ? failure.message : String(failure);
            if (cancelled.current.has(item.key) && item.uploadId)
                await client.postJson(route(`/uploads/${encodeURIComponent(item.uploadId)}/cancel`), {}).catch(() => { });
            update(item.key, { state: cancelled.current.has(item.key) ? "cancelled" : "failed", error: message });
        }
    };
    const uploadRef = useRef(uploadFile); uploadRef.current = uploadFile;
    const selectedFiles = useRef<Array<{ name: string; size: number; type: string }>>([]);
    selectedFiles.current = selectedIds.flatMap(id => { const attachment = attachments.get(id); return attachment ? [{ name: attachment.name, size: attachment.size, type: attachment.mimeType }] : []; });
    const enqueueFile = (file: UploadSource) => {
        const error = draftFileError([...selectedFiles.current, ...pendingFiles.current, file]);
        if (error || !alive.current) { if (alive.current && error) setError(error); void file.release?.().catch(() => {}); return; }
        setError(undefined);
        pendingFiles.current.push(file);
        setPreparing(count => count + 1);
        pendingSources.current = pendingSources.current.then(() => alive.current ? uploadRef.current(file) : undefined).catch(failure => { if (alive.current) setError(String(failure)); }).finally(async () => {
            pendingFiles.current = pendingFiles.current.filter(item => item !== file);
            await file.release?.().catch(() => {});
            if (alive.current) setPreparing(count => count - 1);
        });
    };
    useEffect(() => {
        let disposed = false, release: (() => void) | undefined;
        void Promise.all([import("@tauri-apps/api/event"), import("@tauri-apps/api/core")]).then(async ([{ listen }, { invoke }]) => {
            const unlisten = await listen<DroppedItems>("agentmesh://items-dropped", event => {
                if (disposed) return;
                if (event.payload.errors.length) setError(event.payload.errors.join(" · "));
                if (event.payload.files.length > 16) { setError("每次最多添加 16 个附件。"); for (const file of event.payload.files.slice(16)) void invoke("desktop_drop_file_release", { id: file.id }).catch(() => {}); }
                for (const file of event.payload.files.slice(0, 16)) enqueueFile({ name: file.name, size: file.size, type: attachmentMimeType(file.name, ""),
                    read: async (offset, length) => { const encoded = await invoke<string>("desktop_drop_file_chunk", { id: file.id, offset, length }); return Uint8Array.from(atob(encoded), char => char.charCodeAt(0)); },
                    release: () => invoke<void>("desktop_drop_file_release", { id: file.id }),
                });
            });
            if (disposed) unlisten(); else release = unlisten;
        }).catch(() => {});
        return () => { disposed = true; release?.(); };
    }, []);
    const choose = (files: FileList | File[] | null) => { if (files) {
        const next = Array.from(files), error = draftFileError([...selectedFiles.current, ...pendingFiles.current, ...next]);
        if (error) { setError(error); return; }
        for (const file of next) enqueueFile({ name: file.name, size: file.size, type: attachmentMimeType(file.name, file.type), read: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()) });
    } };
    useImperativeHandle(handleRef, () => ({ addFiles: choose, openPicker: () => input.current?.click() }));
    const permissions = async (attachment: Attachment, next: Permission[], replace = false) => {
        setError(undefined);
        try {
            const native = (conversation as ConversationView & {
                providerSessionBindings?: Array<{
                    participantId: string;
                    epoch: number;
                }>;
                turns?: Array<{
                    participantId: string;
                    epoch: number;
                }>;
            });
            const removed = attachment.permissions.filter(old => !next.some(permission => permission.participantId === old.participantId && (old.access === "read" || permission.access === "edit")));
            const replaceSessions = removed.flatMap(old => { const member = conversation.participants.find(member => member.id === old.participantId); return member && [...(native.providerSessionBindings ?? []), ...(native.turns ?? [])].some(binding => binding.participantId === member.id && binding.epoch === member.sessionEpoch) ? [{ participantId: member.id, expectedEpoch: member.sessionEpoch }] : []; });
            await client.postJson<Receipt>(`/api/v1/conversations/${encodeURIComponent(conversation.id)}/commands?workspaceId=${encodeURIComponent(conversation.workspaceId)}`, { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId: conversation.workspaceId, conversationId: conversation.id, expectedRevision: conversation.revision, command: { kind: "attachment.permissions", attachmentId: attachment.id, expectedPermissionRevision: attachment.permissionRevision, permissions: next, ...(replace ? { replaceSessions } : {}) } });
            setFresh(current => ({ ...current, [attachment.id]: { ...attachment, permissionRevision: attachment.permissionRevision + 1, permissions: next.map(permission => ({ ...permission, revision: attachment.permissionRevision + 1 })) } }));
            setReplacement(undefined);
        }
        catch (failure) {
            const message = failure instanceof Error ? failure.message : String(failure);
            setError(message);
            if (message.includes("SESSION_REPLACEMENT_REQUIRED"))
                setReplacement({ attachment, permissions: next });
        }
    };
    const removeAttachment = async (attachment: Attachment) => {
        onSelected(selected.current.filter(id => id !== attachment.id));
        if (!onCommand) return;
        try { await onCommand({ kind: "attachment.remove", attachmentId: attachment.id }); }
        catch (failure) { if (alive.current) setError(conversationErrorMessage(failure)); }
    };
    return <Stack gap="xs" className="composer-attachment-tray" onDragOver={event => { if (event.dataTransfer.types.includes("Files")) {
        event.preventDefault();
        event.stopPropagation();
    } }} onDrop={event => { if (event.dataTransfer.files.length) {
        event.preventDefault();
        event.stopPropagation();
        choose(event.dataTransfer.files);
    } }}>
    <input ref={input} type="file" multiple hidden onChange={event => { choose(event.currentTarget.files); event.currentTarget.value = ""; }}/>
    {!handleRef && <AttachmentPickerButton onClick={() => input.current?.click()}/>}
    {!!selectedIds.length && <div className="composer-attachment-row" aria-label="待发送的图片和文件">{[...attachments.values()].filter(attachment => selectedIds.includes(attachment.id)).map(attachment => <AttachmentPreview key={attachment.id} name={attachment.name} size={attachment.size} mimeType={attachment.mimeType} source={route(`/${encodeURIComponent(attachment.id)}/content`)} onRemove={() => void removeAttachment(attachment)}>
      <Popover position="top-start" width={320} withinPortal><Popover.Target><button type="button" className="composer-attachment-permission-trigger" aria-label={`${attachment.name} 的访问权限`} title="可见成员与访问方式"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3 4 6v6c0 4 8 9 8 9s8-5 8-9V6Zm-3 9 2 2 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg></button></Popover.Target><Popover.Dropdown className="composer-attachment-permissions"><Text size="sm" fw={600} mb="xs">可见成员与访问方式</Text><Group gap="xs">{conversation.participants.filter(member => member.enabled).map(member => { const allowed = attachment.permissions.find(permission => permission.participantId === member.id); return <Group key={member.id} gap={4}><Checkbox label={member.name} checked={!!allowed} onChange={event => void permissions(attachment, event.currentTarget.checked ? [...attachment.permissions.map(({ participantId, access }) => ({ participantId, access })), { participantId: member.id, access: "read" }] : attachment.permissions.filter(permission => permission.participantId !== member.id).map(({ participantId, access }) => ({ participantId, access })))}/>{allowed && <Select aria-label={`${attachment.name} 对 ${member.name} 的访问权限`} size="xs" w={100} value={allowed.access} allowDeselect={false} data={[{ value: "read", label: "只读" }, { value: "edit", label: "可编辑" }]} onChange={access => { if (access === "read" || access === "edit")
            void permissions(attachment, attachment.permissions.map(permission => ({ participantId: permission.participantId, access: permission.participantId === member.id ? access : permission.access }))); }}/>}</Group>; })}</Group></Popover.Dropdown></Popover>
    </AttachmentPreview>)}</div>}
    {(error || preparing > 0 || replacement || uploads.some(upload => upload.state !== "ready")) && <div className="composer-attachment-feedback">
    {error && <Alert color="red">{error}</Alert>}
    {preparing > 0 && <Text size="xs" c="dimmed">正在核对源文件内容并上传（{preparing} 个文件），完成后才能发送。</Text>}
    {replacement && <Alert color="yellow"><Text size="sm">收窄权限需要在安全边界替换有关成员绑定。旧工具私有记忆可能不保留；活动或未知调用必须先核对。</Text><Button size="xs" mt="xs" onClick={() => void permissions(replacement.attachment, replacement.permissions, true)}>确认替换后应用此权限</Button></Alert>}
    {uploads.filter(upload => upload.state !== "ready").map(upload => <Card key={upload.key} withBorder p="xs"><Group justify="space-between"><Text size="sm">{upload.name} · {upload.state === "uploading" ? "上传中" : upload.state === "waiting_file" ? "重新选择同一文件以恢复" : upload.state === "cancelled" ? "已取消" : "上传失败，可重新选择重试"}</Text>{upload.state === "uploading" && <Button size="compact-xs" variant="subtle" onClick={() => { cancelled.current.add(upload.key); if (upload.uploadId)
        void client.postJson(route(`/uploads/${encodeURIComponent(upload.uploadId)}/cancel`), {}).catch(failure => setError(String(failure))); update(upload.key, { state: "cancelled" }); }}>取消上传</Button>}</Group><Progress value={upload.size ? upload.offset / upload.size * 100 : 0}/>{upload.error && <Text size="xs" c="red">{upload.error}</Text>}</Card>)}
    </div>}
  </Stack>;
}
