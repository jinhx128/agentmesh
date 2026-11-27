import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Conversation, ConversationFileAction } from '@agentmesh/core';
import type { createConversationApi } from './api.js';
import { ConversationFileTools } from '../workspaces/file-tools.js';
import { workspaceFileService } from '../workspaces/file-api.js';
import { ManagedCommandOutcomeUnknown, runManagedCommand } from '../workspaces/managed-command.js';
import { installWorkspaceDependencies } from '../workspaces/managed-npm.js';
import { fileAccess } from '../workspaces/file-scope.js';
import { roomDirectory, writeRoomFile } from '../rooms/transactions.js';
import { ConversationAttachmentStore } from './attachment-store.js';
import { attachmentAccess } from './attachments.js';
import { readUserWebReference } from './web-reference.js';
import { fileDigest } from '../workspaces/files.js';
import { assertMessageExecutionTurn, messageExecution } from './message-executions.js';
class FileEvidenceCommitError extends Error {
    constructor() { super('FILE_OPERATION_OUTCOME_UNKNOWN'); }
}
export async function executeConversationFileActions(api: ReturnType<typeof createConversationApi>, value: Conversation, turnId: string, actions: ConversationFileAction[], signal?: AbortSignal) {
    const turn = value.turns!.find(t => t.id === turnId)!, rootId = value.executionRootId!;
    if ((turn.channel !== 'execution' && !turn.permissionMode) || !value.executionRoot)
        throw Error('FILE_EXECUTION_NOT_AUTHORIZED');
    const facts: Array<{
        rootId: string;
        path: string;
        access: 'read' | 'edit';
        hash: string;
    }> = [], results: unknown[] = [];
    const directory = roomDirectory(await api.store.activityRoot(value.workspaceId), ['file-actions'], true);
    const receipt = (current: Conversation) => turn.executionId ? messageExecution(current, turn)?.files : current.work?.find(w => w.goal.id === turn.workItemId)?.execution;
    const files = workspaceFileService(api.store, value, turn.permissionMode);
    const tools = new ConversationFileTools(files, value.workspaceId, p => turn.permissionMode ? (turn.permissionMode === 'read-only' ? 'read' : 'edit') : fileAccess(value, turn.participantId, rootId, p), async (fact) => { try { facts.push({ rootId, path: fact.path, access: fact.access, hash: fact.hash }); writeRoomFile(path.join(directory, `${turn.id}-${randomUUID()}.json`), JSON.stringify({ turnId: turn.id, ...fact, at: new Date().toISOString() })); await api.update(value.workspaceId, value.id, current => { const execution = receipt(current); if (!execution)
        throw Error('FILE_EXECUTION_NOT_AUTHORIZED'); const evidence = execution.evidence ??= []; if (evidence.length >= 512)
        throw Error('FILE_EVIDENCE_LIMIT'); const { operation, path, hash, passed } = fact; evidence.push({ operation, path, hash, ...(passed !== undefined ? { passed } : {}) }); }, 'file.operation', { turnId: turn.id, operation: fact.operation, path: fact.path, hash: fact.hash }); } catch { throw new FileEvidenceCommitError(); } });
    for (let i = 0; i < actions.length; i++) {
        signal?.throwIfAborted();
        const action = actions[i], latest = api.store.read(value.workspaceId, value.id);
        if (turn.executionId) {
            try { const execution = assertMessageExecutionTurn(latest, turn); if (execution.pendingControl || execution.state !== 'active') throw Error('EXECUTION_STOPPING'); }
            catch { results.push({ error: 'FILE_SCOPE_CHANGED' }); break; }
        }
        if (!['starting', 'running'].includes(latest.turns?.find(t => t.id === turnId)?.state ?? '') || turn.executionEpoch !== undefined && latest.executionEpoch !== turn.executionEpoch || latest.executionRootId !== rootId || latest.fileScope?.revision !== value.fileScope?.revision || latest.participants.find(m => m.id === turn.participantId)?.sessionEpoch !== turn.epoch || latest.pendingControl || latest.work?.find(w => w.goal.id === turn.workItemId)?.pendingControl)
            { results.push({ error: 'FILE_SCOPE_CHANGED' }); break; }
        if (action.operation !== 'attachment.write' && (receipt(latest)?.evidence?.length ?? 0) >= 512)
            { results.push({ error: 'FILE_EVIDENCE_LIMIT' }); break; }
        if (action.operation === 'attachment.write') {
            const parent = latest.attachments?.find(a => a.id === action.attachmentId);
            if (turn.permissionMode === 'read-only' || !parent || parent.source.kind === 'workspace' || parent.contentHash !== action.expectedHash || attachmentAccess(latest, parent.id, turn.participantId) !== 'edit')
                { results.push({ error: 'ATTACHMENT_SCOPE_DENIED' }); break; }
            const store = new ConversationAttachmentStore(api.store.root), bytes = Buffer.from(action.content), upload = await store.begin(value.workspaceId, value.id, { requestId: `derived-${turn.id}-${i}`, name: parent.name, mimeType: 'text/plain', size: bytes.length, contentHash: fileDigest(bytes) });
            for (let offset = upload.offset; offset < bytes.length; offset += 128 * 1024)
                await store.chunk(value.workspaceId, value.id, upload.id, offset, bytes.subarray(offset, offset + 128 * 1024));
            const completed = await store.complete(value.workspaceId, value.id, upload.id);
            await api.update(value.workspaceId, value.id, current => { if (attachmentAccess(current, parent.id, turn.participantId) !== 'edit')
                throw Error('ATTACHMENT_SCOPE_DENIED'); if (!current.attachments?.some(a => a.id === upload.id))
                (current.attachments ??= []).push({ ...completed, conversationId: value.id, uploaderParticipantId: 'user', source: { kind: 'derived', parentAttachmentIds: [parent.id], operation: 'edit' }, permissions: parent.permissions.map(p => ({ ...p, revision: 0 })), permissionRevision: 0, createdAt: new Date().toISOString() }); }, 'attachment.derived', { attachmentId: upload.id, parentId: parent.id });
            results.push({ attachmentId: upload.id, hash: completed.contentHash, state: 'ready', sourceUnchanged: true });
            continue;
        }
        const intentFile = path.join(directory, `${turn.id}-${i}-intent.json`);
        try {
            writeRoomFile(intentFile, JSON.stringify({ turnId, operation: action.operation, ...('path' in action && { path: action.path }), state: 'prepared' }));
        } catch (error) {
            // O_EXCL is the cross-process claim. Never re-execute a claimed action.
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new FileEvidenceCommitError();
            throw error;
        }
        try {
            if (action.operation === 'web.read') {
                if (!turn.permissionMode) throw Error('FILE_EXECUTION_NOT_AUTHORIZED');
                results.push(await readUserWebReference(latest, turn, action, signal));
            } else if (action.operation === 'terminal.run' || action.operation === 'dependencies.install') {
                if (!turn.permissionMode || !receipt(latest)) throw Error('FILE_EXECUTION_NOT_AUTHORIZED');
                const root = files.root(value.workspaceId);
                files.target(value.workspaceId, '');
                const entry = turnId + '-' + i;
                await api.update(value.workspaceId, value.id, current => {
                    const execution = receipt(current);
                    if (!execution) throw Error('FILE_EXECUTION_NOT_AUTHORIZED');
                    const evidence = execution.evidence ??= [];
                    if (evidence.length >= 512) throw Error('FILE_EVIDENCE_LIMIT');
                    evidence.push({ operation: 'managed.pending', path: entry, hash: fileDigest(JSON.stringify(action)) });
                }, 'file.operation', { turnId, operation: action.operation, entry, state: 'prepared' });
                const perform = () => action.operation === 'terminal.run'
                    ? runManagedCommand({ ...action, mode: turn.permissionMode!, root: root.path, rootIdentity: root, protectedPaths: [api.store.root], signal })
                    : installWorkspaceDependencies({ root, mode: turn.permissionMode!, trustedOrigins: api.store.listClientWorkspaces().find(w => w.id === value.workspaceId)?.trustedPackageOrigins ?? [], signal });
                const result = await perform().catch((error: unknown) => error instanceof ManagedCommandOutcomeUnknown ? { ...error.result, cause: error.result.error, error: error.message } : { error: error instanceof Error ? error.message : 'MANAGED_ACTION_FAILED' });
                const code = 'error' in result ? result.error : 'code' in result ? result.code : '';
                const unknown = /(?:RESULT|OUTCOME)_UNKNOWN$/.test(code ?? '');
                const failed = 'status' in result ? result.status !== 'installed' : Boolean('error' in result && result.error) || !('exitCode' in result) || result.exitCode !== 0 || result.timedOut || result.cancelled || result.overflow;
                // Once the effect has run, a missing receipt must stop the turn for reconciliation.
                try {
                    writeRoomFile(path.join(directory, turn.id + '-' + i + '-result.json'), JSON.stringify({ turnId, operation: action.operation, result }));
                    await api.update(value.workspaceId, value.id, current => {
                        const pending = receipt(current)?.evidence?.find(e => e.operation === 'managed.pending' && e.path === entry);
                        if (!pending) throw new FileEvidenceCommitError();
                        Object.assign(pending, { operation: unknown ? 'managed.unknown' : action.operation === 'terminal.run' ? 'terminal.run' : 'npm.install', hash: fileDigest(JSON.stringify(result)), passed: !failed });
                    }, 'file.operation', { turnId, operation: action.operation, entry, state: unknown ? 'unknown' : failed ? 'blocked' : 'completed' });
                } catch { throw new FileEvidenceCommitError(); }
                if (unknown) throw new FileEvidenceCommitError();
                // Shell output can reflect any ordinary project file. Legacy grants for a
                // single relative path do not authorize that output or an external input.
                const sourceHash = fileDigest(JSON.stringify(result));
                const sourcePaths = 'sourcePaths' in result ? result.sourcePaths : [root.path];
                for (const source of new Set(sourcePaths)) facts.push({ rootId, path: source, access: 'read', hash: sourceHash });
                results.push(result);
                if (failed) break;
            } else {
                if (turn.permissionMode) {
                    // Record the resolved source when a workspace link points to another project.
                    const absolute = files.target(value.workspaceId, action.path, action.operation === 'write');
                    const relative = path.relative(files.root(value.workspaceId).path, absolute);
                    const source = relative === '..' || relative.startsWith('..' + path.sep) ? absolute : relative;
                    results.push(await tools.call({ ...action, path: source }));
                } else results.push(await tools.call(action));
            }
        }
        catch (error) {
            if (signal?.aborted || error instanceof FileEvidenceCommitError || error instanceof Error && /(?:RESULT|OUTCOME)_UNKNOWN$/.test(error.message)) throw error;
            results.push({ error: error instanceof Error ? error.message : 'FILE_ACTION_FAILED' });
            break;
        }
    }
    return { results, sources: facts };
}
