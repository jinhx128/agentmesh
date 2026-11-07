import { Alert, Button, Card, Checkbox, Group, Progress, Select, Stack, Text } from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import type { ConversationView, Receipt } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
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
interface PendingUpload {
    key: string;
    requestId: string;
    name: string;
    size: number;
    mimeType: string;
    contentHash?: string;
    uploadId?: string;
    offset: number;
    state: "uploading" | "waiting_file" | "ready" | "failed" | "cancelled";
    error?: string;
}
function base64(bytes: Uint8Array) { let text = ""; for (let offset = 0; offset < bytes.length; offset += 32768)
    text += String.fromCharCode(...bytes.subarray(offset, offset + 32768)); return btoa(text); }
export function AttachmentComposer({ client, conversation, selectedIds, onSelected, onBusy }: {
    client: StudioApiClient;
    conversation: ConversationView;
    selectedIds: string[];
    onSelected: (ids: string[]) => void;
    onBusy: (busy: boolean) => void;
}) {
    const scope = JSON.stringify([conversation.workspaceId, conversation.id]), storageKey = `agentmesh.uploads:${scope}`;
    const [uploads, setUploads] = useState<PendingUpload[]>(() => { try {
        const raw = localStorage.getItem(storageKey);
        if (!raw || raw.length > 64000)
            return [];
        const rows = JSON.parse(raw);
        return Array.isArray(rows) ? rows.slice(0, 64).filter(row => typeof row.key === "string" && typeof row.requestId === "string" && typeof row.name === "string" && Number.isSafeInteger(row.size)).map(row => ({ ...row, state: row.state === "uploading" ? "waiting_file" : row.state })) : [];
    }
    catch {
        return [];
    } });
    const [fresh, setFresh] = useState<Record<string, Attachment>>({}), [error, setError] = useState<string>();
    const [preparing, setPreparing] = useState(0), pendingSources = useRef(Promise.resolve());
    const uploadsRef = useRef(uploads); uploadsRef.current = uploads;
    const [replacement, setReplacement] = useState<{
        attachment: Attachment;
        permissions: Permission[];
    }>();
    const alive = useRef(true), cancelled = useRef(new Set<string>()), input = useRef<HTMLInputElement>(null), selected = useRef(selectedIds);
    selected.current = selectedIds;
    const route = (suffix: string) => `/api/v1/conversations/${encodeURIComponent(conversation.id)}/attachments${suffix}?workspaceId=${encodeURIComponent(conversation.workspaceId)}`;
    useEffect(() => { alive.current = true; return () => { alive.current = false; onBusy(false); }; }, []);
    useEffect(() => { onBusy(preparing > 0 || uploads.some(upload => upload.state === "uploading")); try {
        localStorage.setItem(storageKey, JSON.stringify(uploads));
    }
    catch { } }, [uploads, preparing]);
    const update = (key: string, next: Partial<PendingUpload>) => { if (alive.current)
        setUploads(current => current.map(upload => upload.key === key ? { ...upload, ...next } : upload)); };
    const attachments = new Map((conversation.attachments ?? []).map(attachment => [attachment.id, attachment]));
    for (const attachment of Object.values(fresh))
        if ((attachments.get(attachment.id)?.permissionRevision ?? -1) <= attachment.permissionRevision)
            attachments.set(attachment.id, attachment);
    const uploadFile = async (file: UploadSource) => {
        if (file.size > 128 * 1024 * 1024) {
            setError("单个附件不能超过128 MiB。");
            return;
        }
        const contentHash = await hashUploadSource(file);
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
            }>(route(`/uploads/${encodeURIComponent(started.id)}/complete`), { permissions: [{ participantId: conversation.primaryParticipantId, access: "read" }] });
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
    const enqueueFile = (file: UploadSource) => {
        setPreparing(count => count + 1);
        pendingSources.current = pendingSources.current.then(() => uploadRef.current(file)).catch(failure => { if (alive.current) setError(String(failure)); }).finally(async () => {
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
                for (const file of event.payload.files) enqueueFile({ name: file.name, size: file.size, type: "application/octet-stream",
                    read: async (offset, length) => { const encoded = await invoke<string>("desktop_drop_file_chunk", { id: file.id, offset, length }); return Uint8Array.from(atob(encoded), char => char.charCodeAt(0)); },
                    release: () => invoke<void>("desktop_drop_file_release", { id: file.id }),
                });
            });
            if (disposed) unlisten(); else release = unlisten;
        }).catch(() => {});
        return () => { disposed = true; release?.(); };
    }, []);
    const choose = (files: FileList | null) => { if (files)
        for (const file of Array.from(files).slice(0, 16))
            enqueueFile({ name: file.name, size: file.size, type: file.type, read: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()) }); };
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
    return <Stack gap="xs" onDragOver={event => { if (event.dataTransfer.types.includes("Files")) {
        event.preventDefault();
        event.stopPropagation();
    } }} onDrop={event => { if (event.dataTransfer.files.length) {
        event.preventDefault();
        event.stopPropagation();
        choose(event.dataTransfer.files);
    } }}>
    <input ref={input} type="file" multiple hidden onChange={event => { choose(event.currentTarget.files); event.currentTarget.value = ""; }}/>
    <Group><Button size="xs" variant="light" onClick={() => input.current?.click()}>选择文件或拖拽到这里</Button><Text size="xs" c="dimmed">上传副本，源文件保持原样；每个附件分别授权。</Text></Group>
    {error && <Alert color="red">{error}</Alert>}
    {preparing > 0 && <Text size="xs" c="dimmed">正在核对源文件内容并上传（{preparing} 个文件），完成后才能发送。</Text>}
    {replacement && <Alert color="yellow"><Text size="sm">收窄权限需要在安全边界替换有关成员绑定。旧工具私有记忆可能不保留；活动或未知调用必须先核对。</Text><Button size="xs" mt="xs" onClick={() => void permissions(replacement.attachment, replacement.permissions, true)}>确认替换后应用此权限</Button></Alert>}
    {uploads.filter(upload => upload.state !== "ready").map(upload => <Card key={upload.key} withBorder p="xs"><Group justify="space-between"><Text size="sm">{upload.name} · {upload.state === "uploading" ? "上传中" : upload.state === "waiting_file" ? "重新选择同一文件以恢复" : upload.state === "cancelled" ? "已取消" : "上传失败，可重新选择重试"}</Text>{upload.state === "uploading" && <Button size="compact-xs" variant="subtle" onClick={() => { cancelled.current.add(upload.key); if (upload.uploadId)
        void client.postJson(route(`/uploads/${encodeURIComponent(upload.uploadId)}/cancel`), {}).catch(failure => setError(String(failure))); update(upload.key, { state: "cancelled" }); }}>取消上传</Button>}</Group><Progress value={upload.size ? upload.offset / upload.size * 100 : 0}/>{upload.error && <Text size="xs" c="red">{upload.error}</Text>}</Card>)}
    {[...attachments.values()].map(attachment => <Card key={attachment.id} withBorder p="xs"><Stack gap={4}><Group justify="space-between"><Checkbox label={`${attachment.name} · ${attachment.size} 字节`} checked={selectedIds.includes(attachment.id)} onChange={event => onSelected(event.currentTarget.checked ? [...selectedIds, attachment.id] : selectedIds.filter(id => id !== attachment.id))}/><a href={route(`/${encodeURIComponent(attachment.id)}/content`)} download={attachment.name}>下载副本</a></Group>
      <Group gap="xs">{conversation.participants.filter(member => member.enabled).map(member => { const allowed = attachment.permissions.find(permission => permission.participantId === member.id); return <Group key={member.id} gap={4}><Checkbox label={member.name} checked={!!allowed} onChange={event => void permissions(attachment, event.currentTarget.checked ? [...attachment.permissions.map(({ participantId, access }) => ({ participantId, access })), { participantId: member.id, access: "read" }] : attachment.permissions.filter(permission => permission.participantId !== member.id).map(({ participantId, access }) => ({ participantId, access })))}/>{allowed && <Select aria-label={`${attachment.name} 对 ${member.name} 的访问权限`} size="xs" w={100} value={allowed.access} data={[{ value: "read", label: "只读" }, { value: "edit", label: "可编辑" }]} onChange={access => { if (access === "read" || access === "edit")
            void permissions(attachment, attachment.permissions.map(permission => ({ participantId: permission.participantId, access: permission.participantId === member.id ? access : permission.access }))); }}/>}</Group>; })}</Group>
    </Stack></Card>)}
  </Stack>;
}
