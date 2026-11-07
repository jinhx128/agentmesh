import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { lstatSync } from 'node:fs';
import type { Conversation } from '@agentmesh/core';
import type { ConversationStorage } from '../conversations/storage.js';
import { assertConversationQuiescent } from '../conversations/lifecycle.js';
import { GitWorktreeService } from './git-worktree.js';
import { WorkspaceGitService } from './git.js';
import { fileDigest } from './files.js';
const Id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/);
const Input = z.discriminatedUnion('operation', [
    z.strictObject({ operation: z.literal('configure'), mode: z.enum(['source', 'worktree']), requestId: Id,
        expectedRevision: z.number().int().nonnegative(), repositoryId: Id, expectedBase: z.string().regex(/^[a-f0-9]{40,64}$/),
        includeDirtyPaths: z.array(z.string().min(1).max(4096)).max(200).default([]) }),
    z.strictObject({ operation: z.literal('preview') }),
    z.strictObject({ operation: z.literal('apply'), requestId: Id, expectedRevision: z.number().int().nonnegative(), token: z.string().regex(/^[a-f0-9]{64}$/) }),
]);
const send = (r: ServerResponse, status: number, value: unknown) => {
    r.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    r.end(JSON.stringify(value));
};
type Update = <T>(w: string, c: string, op: (v: Conversation) => T, kind: string, payload?: Record<string, unknown>) => Promise<T>;
export async function handleExecutionApi(req: IncomingMessage, res: ServerResponse, store: ConversationStorage, update: Update) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const match = /^\/api\/v1\/conversations\/([a-zA-Z0-9_.:-]+)\/execution$/.exec(url.pathname);
    if (!match)
        return false;
    try {
        const workspaceId = Id.parse(url.searchParams.get('workspaceId')), c = match[1];
        const read = () => store.read(workspaceId, c);
        const resolve = (id: string) => store.listClientWorkspaces().find(w => w.id === id);
        const service = new GitWorktreeService(resolve, store.root), git = new WorkspaceGitService(resolve);
        let value = read();
        if (req.method === 'GET') {
            send(res, 200, { root: value.executionRoot ?? null, pending: value.executionPending ?? null,
                executionEpoch: value.executionEpoch, scopeRevision: value.fileScope?.revision ?? 0 });
            return true;
        }
        if (req.method !== 'POST')
            throw Error('METHOD_NOT_ALLOWED');
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const b of req) {
            size += Buffer.byteLength(b);
            if (size > 32768)
                throw Error('EXECUTION_BODY_LIMIT');
            chunks.push(Buffer.from(b));
        }
        const input = Input.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        if (value.state === 'deleted')
            throw Error('CONVERSATION_DELETED');
        const recordFor = (v: Conversation) => {
            if (v.executionRoot?.kind !== 'worktree')
                throw Error('EXECUTION_WORKTREE_REQUIRED');
            const record = service.read(v.executionRoot.id);
            if (record.workspaceId !== workspaceId || record.conversationId !== c)
                throw Error('EXECUTION_SCOPE_DENIED');
            return record;
        };
        if (input.operation === 'preview') {
            if (value.executionPending)
                throw Error('EXECUTION_CHANGE_PENDING');
            assertConversationQuiescent(value);
            send(res, 200, await service.preview(recordFor(value)));
            return true;
        }
        const requestHash = fileDigest(JSON.stringify(input));
        const replay = (v: Conversation) => {
            const receipt = v.executionReceipts?.find(r => r.requestId === input.requestId);
            if (receipt && receipt.requestHash !== requestHash)
                throw Error('REQUEST_ID_CONFLICT');
            return receipt;
        };
        const receipt = replay(value);
        if (receipt) {
            send(res, 200, receipt.result);
            return true;
        }
        const quiescent = (v: Conversation) => {
            if (v.pendingControl || v.transport?.messages.some(m => m.intentStatus === 'classifying'))
                throw Error('EXECUTION_CHANGE_PENDING');
            assertConversationQuiescent(v);
            if (v.work?.some(w => !['completed', 'failed', 'cancelled'].includes(w.goal.state)))
                throw Error('EXECUTION_WORK_ACTIVE');
        };
        // Recovery may complete a prepared request, but never thaw a restarted queue.
        const recovering = value.executionPending?.requestId === input.requestId && value.transport?.queue.reason === 'service_restart';
        if (value.executionPending && value.executionPending.requestHash !== requestHash && value.executionPending.requestId === input.requestId)
            throw Error('REQUEST_ID_CONFLICT');
        if (recovering) {
            quiescent(value);
        }
        else {
            await update(workspaceId, c, current => {
                if (replay(current))
                    throw Error('EXECUTION_REQUEST_COMPLETED');
                if (current.executionPending)
                    throw Error('EXECUTION_CHANGE_PENDING');
                if (current.revision !== input.expectedRevision)
                    throw Error('REVISION_CONFLICT');
                if ((current.executionReceipts?.length ?? 0) >= 1000)
                    throw Error('EXECUTION_REQUEST_LIMIT');
                quiescent(current);
                current.executionPending = { requestId: input.requestId, reason: input.operation, requestHash, wasFrozen: current.transport?.queue.frozen ?? true };
                if (current.transport) {
                    current.transport.queue.frozen = true;
                    current.transport.queue.reason = 'user';
                }
            }, 'execution.preparing', { operation: input.operation, requestId: input.requestId });
        }
        let resultPrepared = false;
        const finish = async (result: NonNullable<Conversation['executionReceipts']>[number]['result'], configure?: Conversation['executionRoot']) => {
            resultPrepared = true;
            await update(workspaceId, c, current => {
                const pending = current.executionPending;
                if (pending?.requestId !== input.requestId || pending.requestHash !== requestHash)
                    throw Error('EXECUTION_CHANGE_FENCED');
                if (configure) {
                    current.executionRoot = configure;
                    current.executionRootId = configure.id;
                    current.executionEpoch++;
                    current.fileScope = { revision: (current.fileScope?.revision ?? 0) + 1, grants: [] };
                }
                (current.executionReceipts ??= []).push({ requestId: input.requestId, requestHash, result });
                delete current.executionPending;
                if (current.transport && current.transport.queue.reason !== 'service_restart') {
                    current.transport.queue.frozen = pending.wasFrozen;
                    current.transport.queue.reason = pending.wasFrozen ? 'user' : 'none';
                }
            }, input.operation === 'configure' ? 'execution.configured' : 'execution.applied', { requestId: input.requestId });
            send(res, 200, result);
        };
        try {
            if (input.operation === 'configure') {
                if (input.mode === 'source' && input.includeDirtyPaths.length)
                    throw Error('DIRTY_SELECTION_ONLY_FOR_WORKTREE');
                const wt = input.mode === 'worktree' ? await service.create(workspaceId, input.repositoryId, {
                    conversationId: c, requestId: input.requestId, expectedBase: input.expectedBase, includeDirtyPaths: input.includeDirtyPaths,
                }) : undefined;
                const repo = wt ? undefined : (await git.discover(workspaceId)).find(r => r.id === input.repositoryId);
                if (!wt && (!repo || repo.error || repo.head !== input.expectedBase))
                    throw Error('GIT_BASE_STALE');
                const rootPath = wt?.path ?? repo!.root, stat = lstatSync(rootPath);
                const root = { id: wt?.id ?? `source:${workspaceId}:${repo!.id}`, path: rootPath, dev: stat.dev, ino: stat.ino,
                    kind: input.mode === 'worktree' ? 'worktree' as const : 'source' as const, workspaceId };
                await finish({ root, permissionsReset: true, executionEpoch: read().executionEpoch + 1 }, root);
            }
            else {
                value = read();
                await finish(await service.apply(recordFor(value), input.token, input.requestId));
            }
        }
        catch (error) {
            await update(workspaceId, c, current => {
                const unknown = /_(OUTCOME|PREPARATION|BINDING)_UNKNOWN$/.test(error instanceof Error ? error.message : '');
                const mayHaveMutated = recovering && service.hasMutationEvidence(workspaceId, c, input.requestId, input.operation, current.executionRoot?.id);
                if (current.executionPending?.requestId === input.requestId && !unknown && !resultPrepared && !mayHaveMutated)
                    delete current.executionPending;
                // Failed/unknown delivery stays frozen and preserves all work files.
            }, 'execution.failed', { requestId: input.requestId, code: error instanceof Error ? error.message : 'EXECUTION_FAILED' });
            throw error;
        }
        return true;
    }
    catch (error) {
        const code = error instanceof Error ? error.message : 'EXECUTION_UNAVAILABLE';
        send(res, 409, { code: /^[A-Z0-9_]+$/.test(code) ? code : 'EXECUTION_UNAVAILABLE' });
        return true;
    }
}
