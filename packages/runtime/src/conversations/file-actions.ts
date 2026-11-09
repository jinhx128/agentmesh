import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Conversation, ConversationFileAction } from '@agentmesh/core';
import type { createConversationApi } from './api.js';
import { ConversationFileTools } from '../workspaces/file-tools.js';
import { workspaceFileService } from '../workspaces/file-api.js';
import { fileAccess } from '../workspaces/file-scope.js';
import { roomDirectory, writeRoomFile } from '../rooms/transactions.js';
import { ConversationAttachmentStore } from './attachment-store.js';
import { attachmentAccess } from './attachments.js';
import { fileDigest } from '../workspaces/files.js';
import { assertMessageExecutionTurn, messageExecution } from './message-executions.js';
class FileEvidenceCommitError extends Error {
    constructor() { super('FILE_OPERATION_OUTCOME_UNKNOWN'); }
}
export async function executeConversationFileActions(api: ReturnType<typeof createConversationApi>, value: Conversation, turnId: string, actions: ConversationFileAction[]) {
    const turn = value.turns!.find(t => t.id === turnId)!, rootId = value.executionRootId!;
    if (turn.channel !== 'execution' || !value.executionRoot)
        throw Error('FILE_EXECUTION_NOT_AUTHORIZED');
    const facts: Array<{
        rootId: string;
        path: string;
        access: 'read' | 'edit';
        hash: string;
    }> = [], results: unknown[] = [];
    const directory = roomDirectory(await api.store.activityRoot(value.workspaceId), ['file-actions'], true);
    const receipt = (current: Conversation) => turn.executionId ? messageExecution(current, turn)?.files : current.work?.find(w => w.goal.id === turn.workItemId)?.execution;
    const tools = new ConversationFileTools(workspaceFileService(api.store, value), value.workspaceId, p => fileAccess(value, turn.participantId, rootId, p), async (fact) => { try { facts.push({ rootId, path: fact.path, access: fact.access, hash: fact.hash }); writeRoomFile(path.join(directory, `${turn.id}-${randomUUID()}.json`), JSON.stringify({ turnId: turn.id, ...fact, at: new Date().toISOString() })); await api.update(value.workspaceId, value.id, current => { const execution = receipt(current); if (!execution)
        throw Error('FILE_EXECUTION_NOT_AUTHORIZED'); const evidence = execution.evidence ??= []; if (evidence.length >= 512)
        throw Error('FILE_EVIDENCE_LIMIT'); const { operation, path, hash, passed } = fact; evidence.push({ operation, path, hash, ...(passed !== undefined ? { passed } : {}) }); }, 'file.operation', { turnId: turn.id, operation: fact.operation, path: fact.path, hash: fact.hash }); } catch { throw new FileEvidenceCommitError(); } });
    for (let i = 0; i < actions.length; i++) {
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
            if (!parent || parent.source.kind === 'workspace' || parent.contentHash !== action.expectedHash || attachmentAccess(latest, parent.id, turn.participantId) !== 'edit')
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
        writeRoomFile(intentFile, JSON.stringify({ turnId: turn.id, operation: action.operation, path: action.path, state: 'prepared' }));
        try {
            results.push(await tools.call(action));
        }
        catch (error) {
            if (error instanceof FileEvidenceCommitError) throw error;
            results.push({ error: error instanceof Error ? error.message : 'FILE_ACTION_FAILED' });
            break;
        }
    }
    return { results, sources: facts };
}
