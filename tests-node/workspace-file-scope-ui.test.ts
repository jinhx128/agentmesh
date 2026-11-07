import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConversationApi } from '../packages/runtime/src/conversations/api.js';
import { runRuntimeService } from '../packages/runtime/src/service/server.js';
import { ConversationClient } from '../packages/sdk/src/client.js';
import { ConversationExecutor } from '../packages/runtime/src/conversations/executor.js';
import { fileScopeChange } from '../apps/studio-web/src/features/workspaces/WorkspaceFilesPanel.js';

test('GUI scope commands safely downgrade and revoke a member after a completed session turn', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-file-scope-ui-'))), workspace = path.join(root, 'workspace');
    mkdirSync(workspace);
    const api = createConversationApi({ root: path.join(root, 'client-v1'), validateProfile: async p => p });
    const service = await runRuntimeService({ directory: path.join(root, 'runtime'), handler: api.handle, onStart: api.start, onStop: api.stop });
    const executor = new ConversationExecutor(api, { async run() { return { state: 'succeeded', code: null, text: 'session response', unspawned: false, startedAt: null, endedAt: new Date().toISOString() }; } });
    try {
        const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace);
        const c = (await client.create({ workspaceId: ws.id, title: 'scope', mode: 'single', primaryParticipantIndex: 0, participants: [{ profileId: 'direct', name: 'A', responsibility: 'test', profile: { toolId: 'claude-code-cli', model: 'test', reasoningEffort: 'none' } }] })).conversationId;
        let value = await client.show(ws.id, c);
        const id = value.primaryParticipantId, epoch = value.participants[0].sessionEpoch;
        await client.command(ws.id, c, fileScopeChange(value, [id], 'notes.txt', 'file', 'edit').command, 'grant', value.revision);
        await client.send(ws.id, c, 'hello', 'hello');
        await executor.tick(); await executor.idle();
        value = await client.show(ws.id, c);
        const downgrade = fileScopeChange(value, [id], 'notes.txt', 'file', 'read');
        assert.deepEqual(downgrade.shrinkingMembers.map(p => p.id), [id]);
        await assert.rejects(client.command(ws.id, c, { ...downgrade.command, replaceSessions: [] }, 'no-confirmation', value.revision), /SESSION_REPLACEMENT_CONFIRMATION_REQUIRED/);
        await client.command(ws.id, c, downgrade.command, 'downgrade', value.revision);
        value = await client.show(ws.id, c);
        assert.equal(value.participants[0].sessionEpoch, epoch + 1);
        assert.equal(value.fileScope!.grants[0].access, 'read');
        await client.send(ws.id, c, 'new session', 'new-session');
        await executor.tick(); await executor.idle();
        value = await client.show(ws.id, c);
        const revoke = fileScopeChange(value, [id], 'notes.txt', 'file', 'none');
        await client.command(ws.id, c, revoke.command, 'revoke', value.revision);
        value = await client.show(ws.id, c);
        assert.equal(value.participants[0].sessionEpoch, epoch + 2);
        assert.deepEqual(value.fileScope!.grants, []);
    } finally {
        await executor.stop();
        await service.close();
        rmSync(root, { recursive: true, force: true });
    }
});
