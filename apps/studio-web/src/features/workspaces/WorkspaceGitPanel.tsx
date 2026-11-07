import { Alert, Button, Group, Select, Stack, Text, Title } from '@mantine/core';
import { useEffect, useRef, useState } from 'react';
import type { StudioApiClient } from '../../api/client.js';
type Repository = {
    id: string;
    root: string;
    relativePath: string;
    branch: string;
    head: string | null;
    status: Array<{
        index: string;
        worktree: string;
        path: string;
        oldPath?: string;
    }>;
    diff: string;
    stagedDiff: string;
    unstagedDiff: string;
    diffTruncated: boolean;
    error?: string;
};
export function WorkspaceGitPanel({ client, workspaceId, executionRootId, conversationId }: {
    client: StudioApiClient;
    workspaceId: string;
    executionRootId?: string | null;
    conversationId: string;
}) {
    const [repos, setRepos] = useState<Repository[]>([]), [selected, setSelected] = useState(''), [stage, setStage] = useState<'staged' | 'unstaged' | 'untracked'>('unstaged'), [diff, setDiff] = useState(''), [error, setError] = useState<string>(), [version, setVersion] = useState(0);
    const sequence = useRef(0), scope = JSON.stringify([workspaceId, conversationId, executionRootId]), scopeRef = useRef(scope);
    scopeRef.current = scope;
    const rootQuery = `conversationId=${encodeURIComponent(conversationId)}&rootId=${encodeURIComponent(executionRootId ?? `source:${workspaceId}`)}`;
    useEffect(() => { let active = true; setDiff(''); setError(undefined); const id = ++sequence.current; void client.getJson<{
        repositories: Repository[];
    }>(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/git?${rootQuery}`).then(r => { if (active && id === sequence.current) {
        setRepos(r.repositories);
        setSelected(old => r.repositories.some(repo => repo.id === old) ? old : r.repositories[0]?.id ?? '');
    } }).catch(e => { if (active)
        setError(String(e)); }); return () => { active = false; }; }, [scope, version]);
    const repo = repos.find(r => r.id === selected), refresh = () => { setDiff(''); setVersion(v => v + 1); };
    const file = async (relative: string) => { const key = scope, id = ++sequence.current; setError(undefined); try {
        const r = await client.getJson<{
            text: string;
            truncated: boolean;
        }>(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/git/diff?${rootQuery}&repositoryId=${encodeURIComponent(selected)}&path=${encodeURIComponent(relative)}&stage=${stage}`);
        if (scopeRef.current === key && id === sequence.current)
            setDiff(r.text + (r.truncated ? '\n[差异已截断]' : ''));
    }
    catch (e) {
        if (scopeRef.current === key)
            setError(String(e));
    } };
    return <Stack gap="xs"><Group justify="space-between"><Title order={4}>Git 变更</Title><Button size="compact-xs" variant="subtle" onClick={refresh}>刷新</Button></Group>{error && <Alert color="red">{error}</Alert>}{!repos.length ? <Text size="sm">工作空间根和直接子目录中没有可用 Git 仓库。</Text> : <><Select label="仓库（相对工作空间路径）" value={selected} data={repos.map(r => ({ value: r.id, label: r.relativePath + ' · ' + r.branch }))} onChange={id => { sequence.current++; setSelected(id ?? ''); setDiff(''); }}/>{repo?.error ? <Alert color="red">{repo.error}</Alert> : <><Text size="xs" truncate title={repo?.root}>{repo?.root} · {repo?.branch}</Text><Text size="xs" c="dimmed">显示该仓库全部改动，可能包含用户或其他会话的修改，不代表本会话独占成果。</Text><Select label="差异范围" value={stage} data={[{ value: 'staged', label: '已暂存' }, { value: 'unstaged', label: '未暂存 / 冲突' }, { value: 'untracked', label: '未跟踪文件' }]} onChange={s => { sequence.current++; setStage(s as typeof stage); setDiff(''); }}/><Stack gap={2}>{repo?.status.filter(s => stage === 'untracked' ? s.index === '?' : stage === 'staged' ? s.index !== ' ' && s.index !== '?' : s.worktree !== ' ' && s.index !== '?').map(s => <Button key={s.path} size="compact-xs" variant="subtle" justify="flex-start" onClick={() => void file(s.path)}>{s.index}{s.worktree} {s.oldPath ? s.oldPath + ' → ' : ''}{s.path}</Button>)}</Stack>{!repo?.status.length && <Text size="sm">当前仓库无改动。</Text>}{diff && <pre tabIndex={0} style={{ whiteSpace: 'pre-wrap', fontSize: 12, overflow: 'auto', maxHeight: 520 }}>{diff}</pre>}</>}</>}</Stack>;
}
