import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, realpathSync, statSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceFileService } from '../packages/runtime/src/workspaces/files.js';
import { ConversationFileTools } from '../packages/runtime/src/workspaces/file-tools.js';
test('controlled tools enforce per-path grants, versions, checks and operation receipts without snapshots', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-file-tools-'))), workspace = path.join(root, 'workspace');
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, 'allowed.txt'), 'before');
    writeFileSync(path.join(workspace, 'secret.txt'), 'SECRET');
    const st = statSync(workspace), files = new WorkspaceFileService(() => ({ id: 'w', path: workspace, label: 'w', dev: st.dev, ino: st.ino }));
    const observed: any[] = [];
    const tools = new ConversationFileTools(files, 'w', p => p === 'allowed.txt' ? 'edit' : p === 'new.txt' ? 'edit' : null, async (fact) => { observed.push(fact); });
    try {
        await assert.rejects(tools.call({ operation: 'read', path: 'secret.txt' }), /FILE_SCOPE_DENIED/);
        const first: any = await tools.call({ operation: 'read', path: 'allowed.txt' });
        await assert.rejects(tools.call({ operation: 'write', path: 'allowed.txt', content: 'bad', expectedHash: '0' }), /FILE_VERSION_CONFLICT/);
        await tools.call({ operation: 'write', path: 'allowed.txt', content: 'after', expectedHash: first.hash });
        assert.equal(readFileSync(path.join(workspace, 'allowed.txt'), 'utf8'), 'after');
        await tools.call({ operation: 'write', path: 'new.txt', content: 'new', expectedHash: null });
        const checked: any = await tools.call({ operation: 'check', path: 'new.txt', contains: 'new' });
        assert.equal(checked.passed, true);
        await tools.call({ operation: 'delete', path: 'new.txt', expectedHash: checked.hash });
        assert.ok(observed.some(f => f.operation === 'write'));
        assert.ok(observed.every(f => !('content' in f)));
    }
    finally {
        rmSync(root, { recursive: true, force: true });
    }
});
test('file completion requires an actual check after the latest write and rejects external drift', async () => {
    const { assertFileCompletion } = await import('../packages/runtime/src/conversations/file-completion.js'), { fileDigest } = await import('../packages/runtime/src/workspaces/files.js');
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-file-done-')));
    writeFileSync(path.join(root, 'a'), 'after');
    const st = statSync(root), files = new WorkspaceFileService(() => ({ id: 'w', path: root, label: 'w', dev: st.dev, ino: st.ino })), hash = fileDigest('after'), v: any = { workspaceId: 'w', work: [{ goal: { id: 'g' }, execution: { evidence: [{ operation: 'write', path: 'a', hash }] } }] };
    try {
        assert.throws(() => assertFileCompletion(v, 'g', files), /FILE_CHECK_REQUIRED/);
        v.work[0].execution.evidence.push({ operation: 'check', path: 'a', hash, passed: true });
        assert.doesNotThrow(() => assertFileCompletion(v, 'g', files));
        writeFileSync(path.join(root, 'a'), 'external');
        assert.throws(() => assertFileCompletion(v, 'g', files), /FILE_DELIVERY_CHANGED/);
    }
    finally {
        rmSync(root, { recursive: true, force: true });
    }
});
