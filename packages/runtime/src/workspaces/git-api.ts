import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ConversationStorage } from '../conversations/storage.js';
import { WorkspaceGitService } from './git.js';
import { workspaceFileService } from './file-api.js';
/** Workspace discovery uses the source root; a conversation query uses its fixed execution root. */
export async function handleWorkspaceGit(req: IncomingMessage, res: ServerResponse, store: ConversationStorage): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const match = /^\/api\/v1\/workspaces\/([a-zA-Z0-9_.:-]+)\/git(?:\/(diff))?$/.exec(url.pathname);
    if (!match || req.method !== 'GET')
        return false;
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
        const workspaceId = match[1], conversationId = url.searchParams.get('conversationId');
        let workspace = store.listClientWorkspaces().find(w => w.id === workspaceId);
        if (conversationId) {
            const value = store.read(workspaceId, conversationId);
            const expected = value.executionRootId ?? `source:${workspaceId}`;
            if (value.state === 'deleted' || url.searchParams.get('rootId') !== expected)
                throw Error('FILE_ROOT_STALE');
            workspace = workspaceFileService(store, value).root(workspaceId);
        }
        else if (url.searchParams.has('rootId'))
            throw Error('CONVERSATION_REQUIRED');
        const git = new WorkspaceGitService(id => id === workspaceId ? workspace : undefined);
        const result = match[2] ? await git.fileDiff(workspaceId, url.searchParams.get('repositoryId') ?? '', url.searchParams.get('path') ?? '', (url.searchParams.get('stage') ?? 'unstaged') as 'staged' | 'unstaged' | 'untracked', controller.signal) : { repositories: await git.discover(workspaceId, controller.signal) };
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(result));
    }
    catch (error) {
        if (!res.destroyed) {
            res.writeHead(409, { 'content-type': 'application/json', 'cache-control': 'no-store' });
            res.end(JSON.stringify({ code: error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'GIT_UNAVAILABLE' }));
        }
    }
    return true;
}
