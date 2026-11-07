import {ExecutionControls}from"./ExecutionControls.js";
import { WorkspaceGitPanel } from "./WorkspaceGitPanel.js";
import { Alert, Button, Checkbox, Group, Modal, Select, Stack, Text, TextInput, Textarea, Title } from '@mantine/core';
import { useEffect, useRef, useState } from 'react';
import type { ConversationView, ConversationCommand } from '@agentmesh/sdk';
import type { StudioApiClient } from '../../api/client.js';
type Entry = {
    path: string;
    name: string;
    kind: 'file' | 'directory';
    size: number;
};
type Preview = {
    path: string;
    size: number;
    hash: string;
    version: string;
    mimeType: string;
    text: string | null;
    data?: string;
    truncated: boolean;
    binary: boolean;
};
export function WorkspaceFilesPanel({ client, conversation, onCommand, onReference, focusAttachmentId,onChanged }: {
    focusAttachmentId?: string;onChanged?:()=>void;
    client: StudioApiClient;
    conversation: ConversationView;
    onCommand: (command: ConversationCommand) => Promise<void>;
    onReference: (id: string) => void;
}) {
    const key = JSON.stringify([conversation.workspaceId, conversation.id, conversation.executionRootId]), [hasGit, setHasGit] = useState(false), [tab, setTab] = useState('files'), [directory, setDirectory] = useState(''), [query, setQuery] = useState(''), [entries, setEntries] = useState<Entry[]>([]), [preview, setPreview] = useState<Preview>(), [previewAttachment, setPreviewAttachment] = useState<string>(), [error, setError] = useState<string>(), [root, setRoot] = useState<{
        rootId: string;
        path: string;
        kind: string;
        scopeRevision: number;
    }>(), [grant, setGrant] = useState(false), [scopePath, setScopePath] = useState(''), [scopeKind, setScopeKind] = useState('directory'), [scopeAccess, setScopeAccess] = useState('read'), [members, setMembers] = useState<string[]>([]), [refBusy, setRefBusy] = useState(false);
    const sequence = useRef(0), current = useRef(key);
    current.current = key;
    const route = `/api/v1/conversations/${encodeURIComponent(conversation.id)}/files?workspaceId=${encodeURIComponent(conversation.workspaceId)}`;
    useEffect(() => { setDirectory(''); setQuery(''); setEntries([]); setPreview(undefined); setError(undefined); setHasGit(false); setTab('files'); void client.getJson<{
        repositories: unknown[];
    }>(`/api/v1/workspaces/${encodeURIComponent(conversation.workspaceId)}/git?conversationId=${encodeURIComponent(conversation.id)}&rootId=${encodeURIComponent(conversation.executionRootId??`source:${conversation.workspaceId}`)}`).then(r => { if (current.current === key)
        setHasGit(r.repositories.length > 0); }).catch(() => { }); const id = ++sequence.current; void client.getJson<typeof root>(route + '&operation=root').then(r => { if (current.current === key)
        setRoot(r); }).catch(e => { if (current.current === key)
        setError(String(e)); }); }, [key]);
    useEffect(() => { let active = true; const id = ++sequence.current; setError(undefined); const timer = setTimeout(() => { void client.getJson<{
        entries: Entry[];
        truncated?: boolean;
    }>(route + (query ? '&operation=search&query=' + encodeURIComponent(query) : '&path=' + encodeURIComponent(directory))).then(result => { if (active && id === sequence.current) {
        setEntries(result.entries);
        if (result.truncated)
            setError('结果已截断，请缩小搜索范围。');
    } }).catch(e => { if (active)
        setError(String(e)); }); }, query ? 200 : 0); return () => { active = false; clearTimeout(timer); }; }, [key, directory, query]);
    useEffect(() => { if (!focusAttachmentId)
        return; let live = true; setTab('files'); setPreviewAttachment(focusAttachmentId); void client.getJson<Preview>(route + '&operation=attachment&attachmentId=' + encodeURIComponent(focusAttachmentId)).then(v => { if (live)
        setPreview(v); }).catch(e => { if (live)
        setError(String(e)); }); return () => { live = false; }; }, [key, focusAttachmentId]);
    const open = async (entry: Entry) => { setPreviewAttachment(undefined); if (entry.kind === 'directory') {
        setDirectory(entry.path);
        setQuery('');
        return;
    } const scope = key, id = ++sequence.current; try {
        const value = await client.getJson<Preview>(route + '&operation=preview&path=' + encodeURIComponent(entry.path));
        if (current.current === scope && id === sequence.current) {
            setPreview(value);
            try {
                sessionStorage.setItem('agentmesh.file:' + key, entry.path);
            }
            catch { }
        }
    }
    catch (e) {
        setError(String(e));
    } };
    const reference = async () => { if (!preview || !root)
        return; setRefBusy(true); setError(undefined); try {
        const result = await client.postJson<{
            attachment: {
                id: string;
            };
        }>(route, { operation: 'reference', requestId: crypto.randomUUID(), expectedRevision: conversation.revision, rootId: root.rootId, path: preview.path, expectedVersion: preview.version, permissions: [{ participantId: conversation.primaryParticipantId, access: 'read' }] });
        if (current.current === key)
            onReference(result.attachment.id);
    }
    catch (e) {
        setError(String(e));
    }
    finally {
        setRefBusy(false);
    } };
    return <Stack gap="xs"><ExecutionControls client={client} conversation={conversation} onChanged={onChanged??(()=>{})}/><Group><Button size="compact-xs" variant={tab === "files" ? "light" : "subtle"} onClick={() => setTab("files")}>文件</Button>{hasGit && <Button size="compact-xs" variant={tab === "git" ? "light" : "subtle"} onClick={() => setTab("git")}>变更</Button>}</Group>{tab === "git" ? <WorkspaceGitPanel client={client} workspaceId={conversation.workspaceId} conversationId={conversation.id} executionRootId={conversation.executionRootId}/> : <><Title order={4}>文件</Title><Text size="xs" c="dimmed" truncate title={root?.path}>{root?.kind === 'worktree' ? '实际执行目录' : '源目录'}：{root?.path ?? '读取中'}</Text>{error && <Alert color="red">{error}</Alert>}
 <Group><Button size="compact-xs" variant="subtle" onClick={() => { setDirectory(directory.split('/').slice(0, -1).join('/')); setQuery(''); }}>上一级</Button><Button size="compact-xs" onClick={() => setGrant(true)}>授权文件或目录</Button></Group><TextInput aria-label="搜索文件名" placeholder="搜索文件名" value={query} onChange={e => setQuery(e.currentTarget.value)}/><Text size="xs">/{directory}</Text>
 <Stack gap={2} style={{ maxHeight: 240, overflow: 'auto' }}>{entries.map(entry => <Button key={entry.path} size="compact-xs" variant="subtle" justify="flex-start" onClick={() => void open(entry)}>{entry.kind === 'directory' ? '▸ ' : ' '}{query ? entry.path : entry.name}</Button>)}</Stack>
 {preview && <><Text fw={600}>{preview.path}</Text><Text size="xs">{preview.size} 字节{preview.truncated ? ' · 预览已截断' : ''}</Text>{preview.data ? <img alt={preview.path} style={{ maxWidth: '100%' }} src={`data:${preview.mimeType};base64,${preview.data}`}/> : preview.text !== null ? <pre tabIndex={0} style={{ whiteSpace: 'pre-wrap', overflow: 'auto', maxHeight: 400, fontSize: 12 }}>{preview.text}</pre> : <Text size="sm">二进制文件，仅显示元数据。</Text>}<Group><Button size="xs" disabled={refBusy || preview.truncated || !!previewAttachment} onClick={() => void reference()}>引用到消息</Button><Button size="xs" variant="subtle" disabled={!!previewAttachment} onClick={() => void import('@tauri-apps/api/core').then(({ invoke }) => invoke('desktop_open_workspace_file', { path: root!.path + '/' + preview.path })).catch(e => setError(String(e)))}>外部打开</Button></Group></>}
 <Modal opened={grant} onClose={() => setGrant(false)} title="授权会话成员访问文件"><Stack><Text size="sm">只授予所选路径；目录授权包含后代。编辑允许创建、修改与删除，直接作用实际执行根。收窄已有权限需要安全替换成员绑定。</Text><TextInput label="相对路径（空表示根目录）" value={scopePath} onChange={e => setScopePath(e.currentTarget.value)}/><Select label="对象" value={scopeKind} onChange={v => setScopeKind(v ?? 'file')} data={[{ value: 'file', label: '单个文件' }, { value: 'directory', label: '目录及其后代' }]}/><Select label="权限" value={scopeAccess} onChange={v => setScopeAccess(v ?? 'read')} data={[{ value: 'read', label: '只读' }, { value: 'edit', label: '允许编辑' }]}/>{conversation.participants.filter(p => p.enabled).map(member => <Checkbox key={member.id} label={member.name} checked={members.includes(member.id)} onChange={e => setMembers(old => e.currentTarget.checked ? [...old, member.id] : old.filter(id => id !== member.id))}/>)}<Button disabled={!members.length} onClick={() => { const existing = conversation.fileScope?.grants ?? []; const next = existing.filter(g => !members.includes(g.participantId) || g.path !== scopePath || g.kind !== scopeKind).map(({ participantId, path, kind, access }) => ({ participantId, path, kind, access })); void onCommand({ kind: 'files.configure', expectedScopeRevision: conversation.fileScope?.revision ?? 0, grants: [...next, ...members.map(participantId => ({ participantId, path: scopePath, kind: scopeKind as 'file' | 'directory', access: scopeAccess as 'read' | 'edit' }))] }).then(() => setGrant(false)).catch(e => setError(String(e))); }}>确认授权所选范围</Button></Stack></Modal>
 </>}</Stack>;
}
