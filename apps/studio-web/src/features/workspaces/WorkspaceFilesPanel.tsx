import {ExecutionControls}from"./ExecutionControls.js";
import { WorkspaceGitPanel } from "./WorkspaceGitPanel.js";
import { Alert, Button, Checkbox, Group, Modal, Select, Stack, Text, TextInput, Textarea, Title } from '@mantine/core';
import { useEffect, useRef, useState } from 'react';
import type { ConversationView, ConversationCommand } from '@agentmesh/sdk';
import type { StudioApiClient } from '../../api/client.js';
import { clearWorkspaceFilePath, readWorkspaceFilePath, writeWorkspaceFilePath } from "./storage.js";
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
export function fileScopeChange(conversation: ConversationView, members: string[], scopePath: string, scopeKind: 'file' | 'directory', scopeAccess: 'read' | 'edit' | 'none') {
    const existing = conversation.fileScope?.grants ?? [];
    const next = existing.filter(g => !members.includes(g.participantId) || g.path !== scopePath || g.kind !== scopeKind).map(({ participantId, path, kind, access }) => ({ participantId, path, kind, access }));
    const shrinkingMembers = conversation.participants.filter(p => members.includes(p.id) && existing.some(g => g.participantId === p.id && g.path === scopePath && g.kind === scopeKind && (scopeAccess === 'none' || g.access === 'edit' && scopeAccess === 'read')));
    const command: Extract<ConversationCommand, { kind: 'files.configure' }> = {
        kind: 'files.configure', expectedScopeRevision: conversation.fileScope?.revision ?? 0,
        grants: [...next, ...(scopeAccess === 'none' ? [] : members.map(participantId => ({ participantId, path: scopePath, kind: scopeKind, access: scopeAccess })))],
        ...(shrinkingMembers.length ? { replaceSessions: shrinkingMembers.map(p => ({ participantId: p.id, expectedEpoch: p.sessionEpoch })) } : {}),
    };
    return { command, shrinkingMembers };
}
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
    }>(), [grant, setGrant] = useState(false), [scopePath, setScopePath] = useState(''), [scopeKind, setScopeKind] = useState<'file' | 'directory'>('directory'), [scopeAccess, setScopeAccess] = useState<'read' | 'edit' | 'none'>('read'), [members, setMembers] = useState<string[]>([]), [refBusy, setRefBusy] = useState(false), [confirmedScope, setConfirmedScope] = useState('');
    const scopeChange = fileScopeChange(conversation, members, scopePath, scopeKind, scopeAccess);
    const shrinksScope = scopeChange.shrinkingMembers.length > 0;
    const scopeConfirmationKey = JSON.stringify([key, scopeChange.command]);
    const replaceScope = confirmedScope === scopeConfirmationKey;
    const sequence = useRef(0), restore = useRef(0), current = useRef(key);
    current.current = key;
    const route = `/api/v1/conversations/${encodeURIComponent(conversation.id)}/files?workspaceId=${encodeURIComponent(conversation.workspaceId)}`;
    useEffect(() => { const restoreRequest = ++restore.current; setGrant(false); setMembers([]); setConfirmedScope(''); setDirectory(''); setQuery(''); setEntries([]); setPreview(undefined); setError(undefined); setHasGit(false); setTab('files'); void client.getJson<{
        repositories: unknown[];
    }>(`/api/v1/workspaces/${encodeURIComponent(conversation.workspaceId)}/git?conversationId=${encodeURIComponent(conversation.id)}&rootId=${encodeURIComponent(conversation.executionRootId??`source:${conversation.workspaceId}`)}`).then(r => { if (current.current === key)
        setHasGit(r.repositories.length > 0); }).catch(() => { }); const id = ++sequence.current; void client.getJson<typeof root>(route + '&operation=root').then(async r => { if (current.current !== key)
        return;
    setRoot(r);
    const selectedPath = readWorkspaceFilePath(key);
    if (!selectedPath)
        return;
    try {
        const restored = await client.getJson<Preview>(route + '&operation=preview&path=' + encodeURIComponent(selectedPath));
        if (current.current === key && restore.current === restoreRequest) {
            setPreview(restored);
            setPreviewAttachment(undefined);
            setDirectory(selectedPath.split('/').slice(0, -1).join('/'));
            setQuery('');
            writeWorkspaceFilePath(key, selectedPath);
        }
    }
    catch (restoreError) {
        if (current.current === key && restore.current === restoreRequest) {
            clearWorkspaceFilePath(key);
            setError(String(restoreError));
        }
    }
}).catch(e => { if (current.current === key)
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
    const open = async (entry: Entry) => { restore.current++; setPreviewAttachment(undefined); if (entry.kind === 'directory') {
        setDirectory(entry.path);
        setQuery('');
        return;
    } const scope = key, id = ++sequence.current; try {
        const value = await client.getJson<Preview>(route + '&operation=preview&path=' + encodeURIComponent(entry.path));
        if (current.current === scope && id === sequence.current) {
            setPreview(value);
            writeWorkspaceFilePath(key, entry.path);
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
 <Group><Button size="compact-xs" variant="subtle" onClick={() => { setDirectory(directory.split('/').slice(0, -1).join('/')); setQuery(''); }}>上一级</Button><Button size="compact-xs" onClick={() => { setConfirmedScope(''); setGrant(true); }}>授权文件或目录</Button></Group><TextInput aria-label="搜索文件名" placeholder="搜索文件名" value={query} onChange={e => { restore.current++; setQuery(e.currentTarget.value); }}/><Text size="xs">/{directory}</Text>
 <Stack gap={2} style={{ maxHeight: 240, overflow: 'auto' }}>{entries.map(entry => <Button key={entry.path} size="compact-xs" variant="subtle" justify="flex-start" onClick={() => void open(entry)}>{entry.kind === 'directory' ? '▸ ' : ' '}{query ? entry.path : entry.name}</Button>)}</Stack>
 {preview && <><Text fw={600}>{preview.path}</Text><Text size="xs">{preview.size} 字节{preview.truncated ? ' · 预览已截断' : ''}</Text>{preview.data ? <img alt={preview.path} style={{ maxWidth: '100%' }} src={`data:${preview.mimeType};base64,${preview.data}`}/> : preview.text !== null ? <pre tabIndex={0} style={{ whiteSpace: 'pre-wrap', overflow: 'auto', maxHeight: 400, fontSize: 12 }}>{preview.text}</pre> : <Text size="sm">二进制文件，仅显示元数据。</Text>}<Group><Button size="xs" disabled={refBusy || preview.truncated || !!previewAttachment} onClick={() => void reference()}>引用到消息</Button><Button size="xs" variant="subtle" disabled={!!previewAttachment} onClick={() => void import('@tauri-apps/api/core').then(({ invoke }) => invoke('desktop_open_workspace_file', { path: root!.path + '/' + preview.path })).catch(e => setError(String(e)))}>外部打开</Button></Group></>}
 <Modal opened={grant} onClose={() => setGrant(false)} title="授权会话成员访问文件">
  <Stack>
   <Text size="sm">只授予所选路径；目录授权包含后代。编辑允许创建、修改与删除，直接作用实际执行根。收窄已有权限需要安全替换成员绑定。</Text>
   <TextInput label="相对路径（空表示根目录）" value={scopePath} onChange={e => setScopePath(e.currentTarget.value)}/>
   <Select label="对象" value={scopeKind} onChange={v => setScopeKind(v === 'directory' ? 'directory' : 'file')} data={[{ value: 'file', label: '单个文件' }, { value: 'directory', label: '目录及其后代' }]}/>
   <Select label="权限" value={scopeAccess} onChange={v => setScopeAccess(v === 'edit' || v === 'none' ? v : 'read')} data={[{ value: 'read', label: '只读' }, { value: 'edit', label: '允许编辑' }, { value: 'none', label: '撤销该路径授权' }]}/>
   {conversation.participants.filter(p => p.enabled).map(member => <Checkbox key={member.id} label={member.name} checked={members.includes(member.id)} onChange={e => { const checked = e.currentTarget.checked; setMembers(old => checked ? [...old, member.id] : old.filter(id => id !== member.id)); }}/>) }
   {shrinksScope && <>
    <Text size="sm">需替换绑定：{scopeChange.shrinkingMembers.map(p => `${p.name}（epoch ${p.sessionEpoch}）`).join('、')}</Text>
    <Checkbox checked={replaceScope} onChange={e => setConfirmedScope(e.currentTarget.checked ? scopeConfirmationKey : '')} label="我确认安全替换这些成员的会话绑定后收窄权限；旧模型记忆不会被抹除"/>
   </>}
   {error && <Alert color="red">{error}</Alert>}
   <Button disabled={!members.length || shrinksScope && !replaceScope} onClick={() => {
       if (shrinksScope && !replaceScope) return;
       void onCommand(scopeChange.command).then(() => setGrant(false)).catch(e => setError(String(e)));
   }}>确认授权所选范围</Button>
  </Stack>
 </Modal>
 </>}</Stack>;
}
