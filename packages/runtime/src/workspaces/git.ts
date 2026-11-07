import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, opendirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { ClientWorkspace } from '../conversations/storage.js';
const LIMIT = 1024 * 1024;
export type GitStatusEntry = {
    index: string;
    worktree: string;
    path: string;
    oldPath?: string;
};
export type GitRepository = {
    id: string;
    root: string;
    relativePath: string;
    branch: string;
    head: string | null;
    status: GitStatusEntry[];
    diff: string;
    stagedDiff: string;
    unstagedDiff: string;
    diffTruncated: boolean;
    error?: string;
};
export async function gitCommand(root: string, args: string[], options: {
    input?: string|Buffer;
    onSpawn?: (pid:number)=>Promise<void>;
    indexFile?: string;
    signal?: AbortSignal;
    limit?: number;
    allowCodes?: number[];
} = {}): Promise<{
    text: string;
    code: number;
    truncated: boolean;
}> {
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
    if (options.indexFile) (env as any).GIT_INDEX_FILE = options.indexFile;
    for (const name of Object.keys(env))
        if (name.startsWith('GIT_') && !['GIT_OPTIONAL_LOCKS', 'GIT_TERMINAL_PROMPT', ...(options.indexFile?['GIT_INDEX_FILE']:[])].includes(name))
            delete (env as any)[name];
    return new Promise((resolve, reject) => {
        const child = spawn('git', ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'],detached:!!options.onSpawn });
        const kill=()=>{try{if(options.onSpawn&&child.pid)process.kill(-child.pid,'SIGKILL');else child.kill('SIGKILL');}catch{}};
        let bindingError:unknown;const binding=child.pid&&options.onSpawn?options.onSpawn(child.pid).catch(error=>{bindingError=error;kill();}):Promise.resolve();
        child.stdin.on('error',()=>{});child.stdin.end(options.input);
        const chunks: Buffer[] = [];
        let size = 0, truncated = false, timeout = false, err = '';
        const limit = options.limit ?? LIMIT;
        const timer = setTimeout(() => { timeout = true; kill(); }, 5000), abort = () => kill();
        options.signal?.addEventListener('abort', abort, { once: true });
        if (options.signal?.aborted)
            abort();
        child.stdout.on('data', (bytes: Buffer) => { const keep = Math.max(0, limit - size); if (keep)
            chunks.push(bytes.subarray(0, keep)); size += bytes.length; if (size > limit)
            truncated = true; });
        child.stderr.on('data', b => { if (err.length < 4096)
            err += b.toString(); });
        child.once('error', e => { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); reject(Error((e as NodeJS.ErrnoException).code === 'ENOENT' ? 'GIT_UNAVAILABLE' : 'GIT_FAILED')); });
        child.once('close', async code => {clearTimeout(timer); options.signal?.removeEventListener('abort', abort); await binding; if(bindingError)return reject(Error('GIT_PROCESS_BINDING_UNKNOWN')); if (options.signal?.aborted)
            return reject(Error('GIT_CANCELLED')); if (timeout)
            return reject(Error('GIT_TIMEOUT')); if (code !== 0 && !options.allowCodes?.includes(code ?? -1))
            return reject(Error('GIT_REPOSITORY_UNAVAILABLE')); resolve({ text: Buffer.concat(chunks).toString('utf8'), code: code ?? -1, truncated }); });
    });
}
export function parseGitStatus(raw: string): GitStatusEntry[] { const parts = raw.split('\0'), entries: GitStatusEntry[] = []; for (let i = 0; i < parts.length; i++) {
    const row = parts[i];
    if (!row)
        continue;
    if (row.length < 4)
        throw Error('GIT_STATUS_INVALID');
    const entry: GitStatusEntry = { index: row[0], worktree: row[1], path: row.slice(3) };
    if (/[RC]/.test(entry.index + entry.worktree))
        entry.oldPath = parts[++i];
    entries.push(entry);
} return entries; }
export class WorkspaceGitService {
    constructor(private resolveWorkspace: (id: string) => ClientWorkspace | undefined) { }
    workspace(id: string): ClientWorkspace { const w = this.resolveWorkspace(id); if (!w || w.enabled === false)
        throw Error('WORKSPACE_NOT_FOUND'); const s = lstatSync(w.path); if (s.isSymbolicLink() || !s.isDirectory() || realpathSync(w.path) !== w.path || s.dev !== w.dev || s.ino !== w.ino)
        throw Error('WORKSPACE_IDENTITY_CHANGED'); return w; }
    async discover(id: string, signal?: AbortSignal): Promise<GitRepository[]> {
        const w = this.workspace(id), candidates = [w.path], d = opendirSync(w.path);
        let count = 0;
        try {
            for (let entry = d.readSync(); entry; entry = d.readSync()) {
                if (++count > 2000)
                    throw Error('GIT_DISCOVERY_LIMIT');
                if (!entry.isDirectory() || entry.isSymbolicLink() || ['node_modules', '.git', '.agentmesh'].includes(entry.name))
                    continue;
                candidates.push(path.join(w.path, entry.name));
            }
        }
        finally {
            d.closeSync();
        }
        const repos: GitRepository[] = [];
        for (const root of candidates) {
            signal?.throwIfAborted();
            const marker = lstatSync(path.join(root, '.git'), { throwIfNoEntry: false });
            if (!marker)
                continue;
            if (marker.isSymbolicLink() || !marker.isFile() && !marker.isDirectory()) {
                repos.push(this.invalid(root, w.path, 'GIT_METADATA_INVALID'));
                continue;
            }
            try {
                repos.push(await this.read(root, w.path, signal));
            }
            catch (error) {
                if (/GIT_CANCELLED|GIT_UNAVAILABLE/.test(String(error)))
                    throw error;
                repos.push(this.invalid(root, w.path, error instanceof Error ? error.message : 'GIT_UNAVAILABLE'));
            }
        }
        this.workspace(id);
        return repos;
    }
    private invalid(root: string, base: string, error: string): GitRepository { return { id: 'git-' + createHash('sha256').update(root).digest('hex').slice(0, 32), root, relativePath: path.relative(base, root) || '.', branch: '', head: null, status: [], diff: '', stagedDiff: '', unstagedDiff: '', diffTruncated: false, error }; }
    async read(repository: string, workspaceRoot = repository, signal?: AbortSignal): Promise<GitRepository> {
        const root = realpathSync(repository), top = (await gitCommand(root, ['rev-parse', '--show-toplevel'], { signal })).text.trim();
        if (realpathSync(top) !== root)
            throw Error('GIT_ROOT_MISMATCH');
        const [branch, head, status, staged, unstaged] = await Promise.all([gitCommand(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal, allowCodes: [1] }), gitCommand(root, ['rev-parse', '--verify', 'HEAD'], { signal, allowCodes: [128] }), gitCommand(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'], { signal }), gitCommand(root, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', '--'], { signal }), gitCommand(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--'], { signal })]);
        if (status.truncated)
            throw Error('GIT_STATUS_LIMIT');
        const result = this.invalid(root, workspaceRoot, '');
        delete result.error;
        return { ...result, branch: branch.text.trim() || '(detached)', head: head.code === 0 ? head.text.trim() : null, status: parseGitStatus(status.text), diff: staged.text + unstaged.text, stagedDiff: staged.text, unstagedDiff: unstaged.text, diffTruncated: staged.truncated || unstaged.truncated };
    }
    async fileDiff(workspaceId: string, repositoryId: string, relative: string, stage: 'staged' | 'unstaged' | 'untracked', signal?: AbortSignal) {
        if (!['staged', 'unstaged', 'untracked'].includes(stage))
            throw Error('GIT_STAGE_INVALID');
        const repos = await this.discover(workspaceId, signal), repo = repos.find(r => r.id === repositoryId);
        if (!repo || repo.error)
            throw Error('GIT_REPOSITORY_UNAVAILABLE');
        if (!relative || relative.includes('\0') || path.isAbsolute(relative) || relative.split('/').some(p => p === '..' || p === '.' || !p))
            throw Error('GIT_PATH_DENIED');
        if (!repo.status.some(s => s.path === relative))
            throw Error('GIT_FILE_NOT_CHANGED');
        if (stage === 'untracked') {
            const file = path.join(repo.root, relative), s = lstatSync(file);
            if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || realpathSync(file) !== file)
                throw Error('GIT_PATH_DENIED');
            return gitCommand(repo.root, ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--', '/dev/null', file], { signal, allowCodes: [1] });
        }
        return gitCommand(repo.root, ['diff', ...(stage === 'staged' ? ['--cached'] : []), '--no-ext-diff', '--no-textconv', '--no-color', '--', relative], { signal });
    }
}
