import { Alert, Button, Checkbox, Group, Modal, Select, Stack, Text } from '@mantine/core';
import { useEffect, useState, useRef } from 'react';
import type { ConversationView } from '@agentmesh/sdk';
import type { StudioApiClient } from '../../api/client.js';
import { ChevronIcon } from './WorkspaceIcons.js';
type Repo = {
    id: string;
    relativePath: string;
    root: string;
    branch: string;
    head: string | null;
    status: Array<{
        path: string;
        oldPath?: string;
    }>;
    error?: string;
};
type Preview = {
    token: string;
    patch: string;
    targetHead: string;
};
export function ExecutionControls({ client, conversation, onChanged }: {
    client: StudioApiClient;
    conversation: ConversationView;
    onChanged: () => void;
}) {
    const [repos, setRepos] = useState<Repo[]>([]), [configure, setConfigure] = useState(false), [selected, setSelected] = useState(''), [mode, setMode] = useState('worktree'), [included, setIncluded] = useState<string[]>([]), [preview, setPreview] = useState<Preview>(), [error, setError] = useState<string>(), [busy, setBusy] = useState(false);
    const key = JSON.stringify([conversation.workspaceId, conversation.id]), current = useRef(key);
    current.current = key;
    const request = useRef(crypto.randomUUID()),deliveryRequest=useRef({requestId:crypto.randomUUID(),expectedRevision:conversation.revision});
    const route = `/api/v1/conversations/${conversation.id}/execution?workspaceId=${conversation.workspaceId}`, repo = repos.find(r => r.id === selected);
    useEffect(() => { let live = true; setPreview(undefined); setConfigure(false); setError(undefined); void client.getJson<{
        repositories: Repo[];
    }>(`/api/v1/workspaces/${conversation.workspaceId}/git`).then(v => { if (live) {
        setRepos(v.repositories);
        setSelected(v.repositories.find(r => !r.error && r.head)?.id ?? '');
    } }).catch(e => { if (live)
        setError(String(e)); }); return () => { live = false; }; }, [key]);
    const perform = async (input: unknown) => { setBusy(true); setError(undefined); const scope = key; try {
        const v = await client.postJson<Preview>(route, input);
        if (current.current !== scope)
            return;
        if ((input as any).operation === 'preview'){deliveryRequest.current={requestId:crypto.randomUUID(),expectedRevision:conversation.revision};setPreview(v);}
        else {
            setConfigure(false);
            setPreview(undefined);
            onChanged();
        }
    }
    catch (e) {
        if (current.current === scope)
            setError(String(e));
    }
    finally {
        setBusy(false);
    } };
    if (!repos.length)
        return null;
    return <details className="execution-controls"><summary>执行目录与交付 <ChevronIcon open size={14}/></summary><Stack gap="xs" mt="xs"><Text size="xs">{conversation.executionRoot?.kind === 'worktree' ? '隔离 Git 工作根' : '原目录 · 写入串行'}{conversation.executionRoot ? ' · ' + conversation.executionRoot.path.split('/').at(-1) : ''}</Text>{error && <Alert color="red">{error}</Alert>}<Button size="xs" variant="light" disabled={busy} onClick={() => { request.current = crypto.randomUUID(); setConfigure(true); }}>选择执行根</Button>{conversation.executionRoot?.kind === 'worktree' && <Button size="xs" disabled={busy} onClick={() => void perform({ operation: 'preview' })}>审阅基线到成果的差异</Button>}</Stack>
 <Modal opened={configure} onClose={() => setConfigure(false)} title="选择 Git 执行根"><Stack><Text size="sm">切换后需重新核对新目录并设置文件授权。已选择的会话与成员操作权限将收紧为只读。</Text><Select label="源仓库" value={selected} data={repos.filter(r => !r.error && r.head).map(r => ({ value: r.id, label: r.relativePath + ' · ' + r.branch }))} onChange={id => { setSelected(id ?? ''); setIncluded([]); }}/><Text size="xs">起点：{repo?.head ?? '仓库尚无提交'}</Text><Select label="执行方式" value={mode} data={[{ value: 'worktree', label: '独立工作根（推荐）' }, { value: 'source', label: '原仓库目录，写入串行' }]} onChange={m => { setMode(m ?? 'worktree'); setIncluded([]); }}/>{mode === 'worktree' && !!repo?.status.length && <><Text size="sm">默认从已提交基线开始。只带入你选中的当前修改：</Text>{repo.status.map(s => <Checkbox key={s.path} label={s.oldPath ? `${s.oldPath} → ${s.path}` : s.path} checked={included.includes(s.path)} onChange={e => { const checked = e.currentTarget.checked; setIncluded(old => checked ? [...new Set([...old, s.path, ...(s.oldPath ? [s.oldPath] : [])])] : old.filter(p => p !== s.path && p !== s.oldPath)); }}/>)}</>}<Button loading={busy} disabled={!repo?.head} onClick={() => void perform({ operation: 'configure', requestId: request.current, expectedRevision: conversation.revision, mode, repositoryId: selected, expectedBase: repo?.head, includeDirtyPaths: included })}>确认起点并使用此执行根</Button></Stack></Modal>
 <Modal opened={!!preview} onClose={() => setPreview(undefined)} title="审阅并显式合入" size="var(--studio-dialog-detail)" classNames={{ content: "studio-dialog-detail" }}><Stack><Text size="sm">以下仅为执行基线到成果的 Git 差异。确认后应用到源仓库工作区，不自动提交或推送；目标或成果变化会拒绝。</Text><pre tabIndex={0} style={{ whiteSpace: 'pre-wrap', fontSize: 11, maxHeight: 400, overflow: 'auto' }}>{preview?.patch || '没有成果差异'}</pre><Group justify="flex-end"><Button variant="default" onClick={() => setPreview(undefined)}>保留工作根</Button><Button loading={busy} disabled={!preview?.patch.trim()} onClick={() => void perform({ operation: 'apply', ...deliveryRequest.current, token: preview?.token })}>确认将此差异应用到源仓库</Button></Group></Stack></Modal></details>;
}
