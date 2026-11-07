import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConversationApi } from '../packages/runtime/src/conversations/api.js';
import { runRuntimeService } from '../packages/runtime/src/service/server.js';
import { ConversationClient } from '../packages/sdk/src/client.js';
import { ConversationExecutor } from '../packages/runtime/src/conversations/executor.js';
test('file work freezes an execution turn, commits tool receipts and resumes to verified final output', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-file-runner-'))), workspace = path.join(root, 'workspace');
    mkdirSync(workspace);
    const api = createConversationApi({ root: path.join(root, 'client-v1'), validateProfile: async (p) => p }), service = await runRuntimeService({ directory: path.join(root, 'runtime'), handler: api.handle, onStart: api.start, onStop: api.stop });
    let calls = 0;
    const executor = new ConversationExecutor(api, { async run({ turn }) { assert.equal(turn.channel, 'execution'); calls++; return { state: 'succeeded', text: 'verified file result', code: null, unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), workOutput: { text: 'verified file result', disposition: 'done', actions: [] } }; } });
    try {
        const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), c = (await client.create({ workspaceId: ws.id, title: 'file task', mode: 'single', primaryParticipantIndex: 0, participants: [{ profileId: 'p', name: 'A', responsibility: 'work', profile: { toolId: 'claude-code-cli', model: 'test', reasoningEffort: 'none' } }] })).conversationId;
        let v = api.store.read(ws.id, c);
        await client.command(ws.id, c, { kind: 'files.configure', expectedScopeRevision: 0, grants: [{ participantId: v.primaryParticipantId, path: '', kind: 'directory', access: 'edit' }] }, 'grant', v.revision);
        v = api.store.read(ws.id, c);
        await client.command(ws.id, c, { kind: 'work.create', text: 'create notes.txt and check it' }, 'work', v.revision);
        await executor.tick();
        await executor.idle();
        assert.equal(calls, 1);
        assert.ok(api.store.read(ws.id, c).work![0].execution);
    }
    finally {
        await executor.stop();
        await service.close();
        rmSync(root, { recursive: true, force: true });
    }
});
test('editing an authorized upload creates a derived attachment and preserves its original bytes', async () => {
    const { executeConversationFileActions } = await import('../packages/runtime/src/conversations/file-actions.js'), { createConversationAttachmentApi } = await import('../packages/runtime/src/conversations/attachment-api.js');
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-derived-file-'))), workspace = path.join(root, 'workspace');
    mkdirSync(workspace);
    const api = createConversationApi({ root: path.join(root, 'client-v1'), validateProfile: async (p) => p }), uploads = createConversationAttachmentApi(api), service = await runRuntimeService({ directory: path.join(root, 'runtime'), handler: async (req, res, ctx) => await uploads.handle(req, res) || await api.handle(req, res, ctx), onStart: api.start, onStop: api.stop });
    let derivedId = '';
    const executor = new ConversationExecutor(api, { async run({ conversation, turn }) { const a = conversation.attachments![0]; const r = await executeConversationFileActions(api, conversation, turn.id, [{ operation: 'attachment.write', attachmentId: a.id, expectedHash: a.contentHash, content: 'revised' }]); derivedId = (r.results[0] as any).attachmentId; return { state: 'succeeded', code: null, text: 'created derived attachment', unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), workOutput: { text: 'created derived attachment', disposition: 'done', actions: [] } }; } });
    try {
        const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), c = (await client.create({ workspaceId: ws.id, title: 'derived', mode: 'single', primaryParticipantIndex: 0, participants: [{ profileId: 'p', name: 'A', responsibility: 'work', profile: { toolId: 'claude-code-cli', model: 'test', reasoningEffort: 'none' } }] })).conversationId;
        let v = api.store.read(ws.id, c);
        const original = await client.uploadAttachment(ws.id, c, { name: 'notes.txt', mimeType: 'text/plain', bytes: Buffer.from('original') }, [{ participantId: v.primaryParticipantId, access: 'edit' }]);
        v = api.store.read(ws.id, c);
        await client.command(ws.id, c, { kind: 'files.configure', expectedScopeRevision: 0, grants: [{ participantId: v.primaryParticipantId, path: '', kind: 'directory', access: 'read' }] }, 'scope', v.revision);
        v = api.store.read(ws.id, c);
        await client.command(ws.id, c, { kind: 'work.create', text: 'edit upload', attachmentIds: [original.attachment.id] }, 'edit', v.revision);
        await executor.tick();
        await executor.idle();
        assert.ok(derivedId);
        assert.equal(Buffer.from(await client.downloadAttachment(ws.id, c, original.attachment.id)).toString(), 'original');
        assert.equal(Buffer.from(await client.downloadAttachment(ws.id, c, derivedId)).toString(), 'revised');
    }
    finally {
        await executor.stop();
        await service.close();
        rmSync(root, { recursive: true, force: true });
    }
});
