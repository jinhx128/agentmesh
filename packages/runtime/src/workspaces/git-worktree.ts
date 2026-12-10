import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { gitCommand, parseGitStatus, WorkspaceGitService } from './git.js';
import { WorkspaceFileService, fileDigest } from './files.js';
import type { ClientWorkspace } from '../conversations/storage.js';
import { InvocationResourcePermits } from '../invocations/resource-permits.js';
import { storageDirectory, writeStorageFile } from '../fs/transactions.js';
import { readDirectoryIdentity, sameDirectoryIdentity } from './identity.js';
const Id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/), Hash = z.string().regex(/^[a-f0-9]{40,64}$/);
const RecordSchema = z.strictObject({ schemaVersion: z.literal(1), id: Id, requestHash: z.string(), workspaceId: Id, conversationId: Id, repositoryId: Id, repositoryRoot: z.string(), sourceDev: z.number(), sourceIno: z.number(), sourceVolumeId: z.string().uuid().optional(), sourceBirthtimeMs: z.number().positive().optional(), path: z.string(), dev: z.number(), ino: z.number(), volumeId: z.string().uuid().optional(), birthtimeMs: z.number().positive().optional(), base: Hash, baselineTree: Hash, includeDirtyPaths: z.array(z.string()).max(200), state: z.literal('active') });
export type GitWorktree = z.infer<typeof RecordSchema>;
export class GitWorktreeService {
    private git: WorkspaceGitService;
    constructor(private readonly resolveWorkspace: (id: string) => ClientWorkspace | undefined, private readonly authorityRoot: string) { this.git = new WorkspaceGitService(resolveWorkspace); }
    private records() { return storageDirectory(this.authorityRoot, ['activity', 'git-execution-roots'], true); }
    private file(id: string) { Id.parse(id); return path.join(this.records(), id + '.json'); }
    hasMutationEvidence(workspaceId: string, conversationId: string, requestId: string, operation: 'configure' | 'apply', rootId?: string): boolean {
        if (operation === 'configure') {
            const id = 'wt-' + fileDigest(JSON.stringify([workspaceId, conversationId, requestId])).slice(0, 40);
            return existsSync(this.file(id)) || existsSync(path.join(this.records(), id + '-intent.json'));
        }
        if (!rootId) return true; // Without a root identity we cannot prove absence of effects.
        const receipt = path.join(this.records(), 'apply-' + fileDigest(JSON.stringify([rootId, requestId])) + '.json');
        return existsSync(receipt) || existsSync(receipt + '.intent');
    }
    read(id: string): GitWorktree { const file = this.file(id), stat = lstatSync(file); if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0)
        throw Error('GIT_ROOT_RECORD_INVALID'); const r = RecordSchema.parse(JSON.parse(readFileSync(file, 'utf8'))); if (r.id !== id)
        throw Error('GIT_ROOT_RECORD_INVALID'); this.assertCurrent(r); return r; }
    private files(root: string, workspaceId: string) { const identity = readDirectoryIdentity(root); return new WorkspaceFileService(() => ({ id: workspaceId, path: root, label: 'execution', ...identity }), [this.authorityRoot]); }
    private targetPath(root: string, workspaceId: string, relative: string, createParents = false) {
        const files = this.files(root, workspaceId);
        let absolute: string;
        // target validates the entire relative spelling before walking existing ancestors.
        try {
            absolute = files.target(workspaceId, relative, true);
        }
        catch (error) {
            if ((error as Error).message !== 'FILE_NOT_FOUND')
                throw error;
            absolute = path.join(root, relative);
        }
        if (createParents) {
            let prefix = '';
            for (const part of relative.split('/').slice(0, -1)) {
                prefix = prefix ? prefix + '/' + part : part;
                const parent = files.target(workspaceId, prefix, true), stat = lstatSync(parent, { throwIfNoEntry: false });
                if (!stat)
                    mkdirSync(parent, { mode: 0o700 });
                else if (!stat.isDirectory())
                    throw Error('GIT_PATH_DENIED');
            }
            return files.target(workspaceId, relative, true);
        }
        return absolute;
    }
    private assertCurrent(r: GitWorktree) { try {
        this.git.workspace(r.workspaceId);
        const current = readDirectoryIdentity(r.path), source = readDirectoryIdentity(r.repositoryRoot);
        if (!sameDirectoryIdentity(r, current) || !sameDirectoryIdentity({ dev: r.sourceDev, ino: r.sourceIno, volumeId: r.sourceVolumeId, birthtimeMs: r.sourceBirthtimeMs }, source))
            throw Error('GIT_ROOT_IDENTITY_CHANGED');
    }
    catch {
        throw Error('GIT_ROOT_IDENTITY_CHANGED');
    } }
    private async withPermit<T>(roots:string[],operation:(mutate:(root:string,args:string[],input?:string)=>Promise<Awaited<ReturnType<typeof gitCommand>>>)=>Promise<T>):Promise<T>{
        const directory=storageDirectory(this.authorityRoot,['activity','control-permits'],true);
        const permit=await new InvocationResourcePermits({directory}).acquire(roots,{timeoutMs:20000});
        let prepared=false,bound=false,pid:number|undefined;
        const mutate=async(root:string,args:string[],input?:string)=>{
            if(prepared)throw Error('GIT_MUTATION_ALREADY_STARTED');
            await permit.prepareSpawn();prepared=true;
            return gitCommand(root,args,{input,onSpawn:async current=>{pid=current;await permit.bindProcess(current);bound=true;}});
        };
        try{permit.assertCurrent();return await operation(mutate);}
        catch(error){
            // A spawned mutation may already have changed files, even on nonzero exit.
            // Keep its durable intent and conversation fence until reconciled.
            if(pid)throw Error('GIT_PROCESS_OUTCOME_UNKNOWN');
            throw error;
        }
        finally{if(bound){if(!await permit.releaseExited())throw Error('GIT_PROCESS_OUTCOME_UNKNOWN');}else if(pid){if(!await permit.releaseStoppedUnbound(pid))throw Error('GIT_PROCESS_OUTCOME_UNKNOWN');}else await permit.releaseUnspawned();}
    }
    private async state(root: string) {
        const filter = await gitCommand(root, ['config', '--get-regexp', '^filter\\.'], { allowCodes: [1] });
        if (filter.text.trim()) throw Error('GIT_FILTER_EXECUTION_UNSUPPORTED');
        const [head, status] = await Promise.all([
            gitCommand(root, ['rev-parse', '--verify', 'HEAD']),
            gitCommand(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all']),
        ]);
        if (status.truncated) throw Error('GIT_STATUS_LIMIT');
        return { head: head.text.trim(), status: parseGitStatus(status.text) };
    }
    private async tree(root: string, workspaceId: string, base: string, selectedPaths?: string[]): Promise<string> {
        const index = path.join(this.records(), '.index-' + randomUUID()), env = { indexFile: index };
        try {
            await gitCommand(root, ['read-tree', base], env);
            const paths = [...new Set(selectedPaths ?? (await this.state(root)).status.flatMap(s => [s.path, ...(s.oldPath ? [s.oldPath] : [])]))];
            if (paths.length > 2000)
                throw Error('GIT_DELIVERY_LIMIT');
            const files = this.files(root, workspaceId);
            for (const relative of paths) {
                const full = this.targetPath(root, workspaceId, relative), s = lstatSync(full, { throwIfNoEntry: false });
                if (!s) {
                    await gitCommand(root, ['update-index', '--force-remove', '--', relative], env);
                    continue;
                }
                const f = files.read(workspaceId, relative);
                if (f.size > f.bytes.length)
                    throw Error('GIT_FILE_LIMIT');
                const hash = (await gitCommand(root, ['hash-object', '-w', '--no-filters', '--stdin'], { ...env, input: f.bytes })).text.trim();
                await gitCommand(root, ['update-index', '--add', '--cacheinfo', s.mode & 0o111 ? '100755' : '100644', hash, relative], env);
            }
            return (await gitCommand(root, ['write-tree'], env)).text.trim();
        }
        finally {
            try {
                unlinkSync(index);
            }
            catch (e) {
                if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
                    throw e;
            }
        }
    }
    private metadata(root: string, relative: string) {
        if (!relative || relative.includes('\0') || path.isAbsolute(relative) || relative.split('/').some(p => !p || p === '.' || p === '..'))
            throw Error('GIT_PATH_DENIED');
        // Record metadata only; never follow a link or ingest unrelated private bytes.
        let full = root;
        for (const part of relative.split('/')) {
            full = path.join(full, part);
            const s = lstatSync(full, { throwIfNoEntry: false });
            if (!s) return null;
            if (s.isSymbolicLink() || full === path.join(root, relative) || !s.isDirectory())
                return [s.dev, s.ino, s.mode, s.nlink, s.size, s.mtimeMs, s.ctimeMs];
        }
        return null;
    }
    private async deliveryPaths(record: GitWorktree, resultTree: string) {
        const result = await gitCommand(record.path, ['diff', '--name-only', '--no-renames', '-z', record.baselineTree, resultTree, '--']);
        const paths = result.text.split('\0').filter(Boolean);
        if (result.truncated || paths.length > 2000) throw Error('GIT_DELIVERY_LIMIT');
        return paths;
    }
    private async targetState(record: GitWorktree, paths: string[]) {
        const state = await this.state(record.repositoryRoot);
        const dirtyPaths = [...new Set(state.status.flatMap(s => [s.path, ...(s.oldPath ? [s.oldPath] : [])]))].sort();
        if (dirtyPaths.length > 2000) throw Error('GIT_DELIVERY_LIMIT');
        const metadata = dirtyPaths.map(p => [p, this.metadata(record.repositoryRoot, p)]);
        const index = await gitCommand(record.repositoryRoot, ['ls-files', '--stage', '-z']);
        if (index.truncated) throw Error('GIT_DELIVERY_LIMIT');
        const tree = await this.tree(record.repositoryRoot, record.workspaceId, state.head, paths);
        return { head: state.head, fingerprint: fileDigest(JSON.stringify([state.head, state.status, metadata, index.text, tree])) };
    }
    async create(workspaceId: string, repositoryId: string, options: {
        conversationId: string;
        requestId: string;
        expectedBase: string;
        includeDirtyPaths?: string[];
    }): Promise<GitWorktree> {
        Id.parse(workspaceId);
        Id.parse(options.conversationId);
        Id.parse(options.requestId);
        Hash.parse(options.expectedBase);
        const selected = options.includeDirtyPaths ?? [];
        if (selected.length > 200 || new Set(selected).size !== selected.length)
            throw Error('GIT_DIRTY_SELECTION_INVALID');
        const requestHash = fileDigest(JSON.stringify([workspaceId, repositoryId, options])), id = 'wt-' + fileDigest(JSON.stringify([workspaceId, options.conversationId, options.requestId])).slice(0, 40);
        if (existsSync(this.file(id))) {
            const old = this.read(id);
            if (old.requestHash !== requestHash) throw Error('REQUEST_ID_CONFLICT');
            return old;
        }
        const intent = path.join(this.records(), id + '-intent.json');
        if (existsSync(intent)) throw Error('GIT_ROOT_PREPARATION_UNKNOWN');
        const repo = (await this.git.discover(workspaceId)).find(r => r.id === repositoryId);
        if (!repo || repo.error || !repo.head)
            throw Error('GIT_REPOSITORY_UNAVAILABLE');
        if (repo.head !== options.expectedBase)
            throw Error('GIT_BASE_STALE');
        return this.withPermit([repo.root], async mutate => {
            if (existsSync(this.file(id))) {
                const old = this.read(id);
                if (old.requestHash !== requestHash)
                    throw Error('REQUEST_ID_CONFLICT');
                return old;
            }
            if (existsSync(intent)) throw Error('GIT_ROOT_PREPARATION_UNKNOWN');
            const fresh = await this.state(repo.root);
            if (fresh.head !== options.expectedBase)
                throw Error('GIT_BASE_STALE');
            const sourceTree = await this.tree(repo.root, workspaceId, fresh.head, selected);
            for (const p of selected)
                if (!fresh.status.some(s => s.path === p || s.oldPath === p))
                    throw Error('GIT_DIRTY_SELECTION_STALE');
            const targetParent = path.join(path.dirname(this.authorityRoot), 'execution-v1', workspaceId);
            mkdirSync(targetParent, { recursive: true, mode: 0o700 });
            if (realpathSync(targetParent) !== targetParent)
                throw Error('GIT_EXECUTION_PARENT_INVALID');
            const target = path.join(targetParent, id);
            if (existsSync(target))
                throw Error('GIT_ROOT_PREPARATION_UNKNOWN');
            writeStorageFile(intent, JSON.stringify({ id, workspaceId, repositoryId, requestHash, path: target, base: fresh.head }));
            await mutate(repo.root, ['worktree', 'add', '--detach', target, fresh.head!]);
            const sourceFiles = this.files(repo.root, workspaceId), targetFiles = this.files(target, workspaceId);
            for (const p of selected) {
                const from = this.targetPath(repo.root, workspaceId, p), s = lstatSync(from, { throwIfNoEntry: false }), to = this.targetPath(target, workspaceId, p, true), before = lstatSync(to, { throwIfNoEntry: false });
                if (!s) {
                    if (before)
                        targetFiles.delete(workspaceId, p, fileDigest(targetFiles.read(workspaceId, p).bytes));
                    continue;
                }
                const bytes = sourceFiles.read(workspaceId, p);
                if (bytes.size > bytes.bytes.length)
                    throw Error('GIT_FILE_LIMIT');
                if (realpathSync(path.dirname(to)) !== path.dirname(to))
                    throw Error('GIT_PATH_DENIED');
                if (before && (!before.isFile() || before.nlink !== 1))
                    throw Error('GIT_PATH_DENIED');
                writeFileSync(to, bytes.bytes, { mode: s.mode & 0o777 });
                chmodSync(to, s.mode & 0o777);
            }
            if ((await this.state(repo.root)).head !== fresh.head || await this.tree(repo.root, workspaceId, fresh.head, selected) !== sourceTree)
                throw Error('GIT_SOURCE_CHANGED_DURING_PREPARATION');
            const baselineTree = await this.tree(target, workspaceId, fresh.head!, selected), identity = readDirectoryIdentity(target), source = readDirectoryIdentity(repo.root), record: GitWorktree = { schemaVersion: 1, id, requestHash, workspaceId, conversationId: options.conversationId, repositoryId, repositoryRoot: repo.root, sourceDev: source.dev, sourceIno: source.ino, ...(source.volumeId ? { sourceVolumeId: source.volumeId, sourceBirthtimeMs: source.birthtimeMs } : {}), path: target, ...identity, base: fresh.head!, baselineTree, includeDirtyPaths: selected, state: 'active' };
            writeStorageFile(this.file(id), JSON.stringify(record));
            return record;
        });
    }
    async preview(record: GitWorktree) {
        this.assertCurrent(record);
        return this.withPermit([record.path, record.repositoryRoot], async () => {
            const resultTree = await this.tree(record.path, record.workspaceId, (await this.state(record.path)).head);
            const target = await this.targetState(record, await this.deliveryPaths(record, resultTree));
            const patch = await gitCommand(record.path, ['diff', '--binary', '--no-ext-diff', '--no-textconv', record.baselineTree, resultTree, '--'], { limit: 2 * 1024 * 1024 });
            if (patch.truncated) throw Error('GIT_DELIVERY_DIFF_LIMIT');
            const targetTree = target.fingerprint, head = target.head;
            const token = fileDigest(JSON.stringify([record.id, resultTree, targetTree, head, patch.text]));
            const value = { rootId: record.id, resultTree, targetTree, targetHead: head, token, patch: patch.text };
            const file = path.join(this.records(), 'preview-' + token + '.json');
            if (!existsSync(file)) writeStorageFile(file, JSON.stringify(value));
            return value;
        });
    }
    async removeConversation(workspaceId: string, conversationId: string): Promise<void> {
        const directory = path.join(this.authorityRoot, 'activity', 'git-execution-roots');
        if (!existsSync(directory)) return;
        const records = readdirSync(directory).flatMap(name => {
            if (!/^wt-[a-f0-9]{40}\.json$/.test(name)) return [];
            try { const record = RecordSchema.parse(JSON.parse(readFileSync(path.join(directory, name), 'utf8'))); return record.workspaceId === workspaceId && record.conversationId === conversationId ? [record] : []; }
            catch { return []; }
        });
        for (const record of records) {
            const executionRoot = path.join(path.dirname(this.authorityRoot), 'execution-v1', workspaceId);
            const relative = path.relative(executionRoot, record.path);
            if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw Error('GIT_ROOT_RECORD_INVALID');
            if (existsSync(record.path)) {
                await this.withPermit([record.path, record.repositoryRoot], async mutate => {
                    await mutate(record.repositoryRoot, ['worktree', 'remove', '--force', record.path]);
                });
            }
            for (const name of readdirSync(directory)) {
                const file = path.join(directory, name);
                if (name === `${record.id}.json` || name === `${record.id}-intent.json`) { if (existsSync(file)) unlinkSync(file); continue; }
                if (!/\.(?:json|intent)$/.test(name)) continue;
                try { const value = JSON.parse(readFileSync(file, 'utf8')); if (value?.rootId === record.id) unlinkSync(file); }
                catch { /* Unrelated malformed evidence is retained. */ }
            }
        }
    }
    async apply(record: GitWorktree, token: string, requestId: string) {
        Id.parse(requestId);
        if (!/^[a-f0-9]{64}$/.test(token))
            throw Error('GIT_PREVIEW_INVALID');
        const receipt = path.join(this.records(), 'apply-' + fileDigest(JSON.stringify([record.id, requestId])) + '.json');
        if (existsSync(receipt)) {
            const r = JSON.parse(readFileSync(receipt, 'utf8'));
            if (r.token !== token)
                throw Error('REQUEST_ID_CONFLICT');
            return r;
        }
        return this.withPermit([record.path, record.repositoryRoot], async mutate => { if (existsSync(receipt)) {
            const r = JSON.parse(readFileSync(receipt, 'utf8'));
            if (r.token !== token)
                throw Error('REQUEST_ID_CONFLICT');
            return r;
        } const intent = receipt + '.intent'; if (existsSync(intent))
            throw Error('GIT_MERGE_OUTCOME_UNKNOWN'); this.assertCurrent(record); const p = JSON.parse(readFileSync(path.join(this.records(), 'preview-' + token + '.json'), 'utf8')); if (p.rootId !== record.id || p.token !== token)
            throw Error('GIT_PREVIEW_INVALID'); const resultTree = await this.tree(record.path, record.workspaceId, (await this.state(record.path)).head), target = await this.targetState(record, await this.deliveryPaths(record, resultTree)); if (resultTree !== p.resultTree || target.head !== p.targetHead || target.fingerprint !== p.targetTree)
            throw Error('GIT_MERGE_PREVIEW_STALE'); if (!p.patch.trim())
            throw Error('GIT_NO_DELIVERY_CHANGES'); await gitCommand(record.repositoryRoot, ['apply', '--check', '--binary', '--whitespace=nowarn', '-'], { input: p.patch }); writeStorageFile(intent, JSON.stringify({ rootId: record.id, token, requestId })); await mutate(record.repositoryRoot, ['apply', '--binary', '--whitespace=nowarn', '-'], p.patch); const result = { rootId: record.id, token, requestId, applied: true, sourceIndexUnchanged: true }; writeStorageFile(receipt, JSON.stringify(result)); return result; });
    }
}
