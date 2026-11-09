import type { Conversation } from '@agentmesh/core';
import { WorkspaceFileService, fileDigest } from '../workspaces/files.js';
export function assertFileCompletion(value: Conversation, workId: string, files: WorkspaceFileService) { const receipt = value.work?.find(w => w.goal.id === workId)?.execution ?? value.executions?.find(e => e.id === workId)?.files; if (!receipt)
    return; if (receipt.rootId !== value.executionRootId) throw Error('EXECUTION_ROOT_CHANGED'); const evidence = receipt.evidence ?? [], last = new Map<string, typeof evidence[number]>(); for (const item of evidence)
    if (item.operation === 'write' || item.operation === 'delete')
        last.set(item.path, item); for (const item of last.values()) {
    if (item.operation === 'delete') {
        try {
            files.read(value.workspaceId, item.path);
            throw Error('FILE_DELIVERY_CHANGED');
        }
        catch (e) {
            if (/FILE_NOT_FOUND|ENOENT/.test(String(e)))
                continue;
            throw e;
        }
    }
    const checked = evidence.filter(e => e.path === item.path && e.operation === 'check').at(-1);
    if (!checked?.passed || checked.hash !== item.hash)
        throw Error('FILE_CHECK_REQUIRED');
    const current = files.read(value.workspaceId, item.path);
    if (current.size > current.bytes.length || fileDigest(current.bytes) !== item.hash)
        throw Error('FILE_DELIVERY_CHANGED');
} }
