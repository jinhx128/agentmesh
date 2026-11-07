import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createConversationApi } from '../packages/runtime/src/conversations/api.js';
import { runRuntimeService } from '../packages/runtime/src/service/server.js';
import { ConversationClient } from '../packages/sdk/src/client.js';
test('conversation selects an isolated fixed root, clears old scopes and applies only an explicitly previewed delivery', async () => { const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-p53-api-'))), source = path.join(root, 'repo'); mkdirSync(source); const git = (a: string[]) => execFileSync('git', a, { cwd: source }); git(['init', '-q']); git(['config', 'user.name', 'test']); git(['config', 'user.email', 'test@example.com']); writeFileSync(path.join(source, 'a.txt'), 'before'); git(['add', '.']); git(['commit', '-qm', 'init']); const api = createConversationApi({ root: path.join(root, 'client-v1') }), service = await runRuntimeService({ directory: path.join(root, 'runtime'), handler: api.handle, onStart: api.start, onStop: api.stop }); try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(source), c = (await client.create({ workspaceId: ws.id, title: 'git work', mode: 'single', primaryParticipantIndex: 0, participants: [{ profileId: 'p', name: 'A', responsibility: 'work' }] })).conversationId, repo = (await client.gitRepositories(ws.id)).repositories[0];
    let v = api.store.read(ws.id, c);
    const configured = await client.execution(ws.id, c, { operation: 'configure', requestId: 'root', mode: 'worktree', expectedRevision: v.revision, repositoryId: repo.id, expectedBase: repo.head, includeDirtyPaths: [] });
    assert.notEqual(configured.root.path, source);
    v = api.store.read(ws.id, c);
    assert.equal(v.fileScope!.grants.length, 0);
    assert.equal(v.executionEpoch, 2);
    writeFileSync(path.join(configured.root.path, 'a.txt'), 'after');
    const response = await fetch(service.endpoint.url + '/api/v1/workspaces/' + ws.id + '/git?conversationId=' + c + '&rootId=' + configured.root.id, { headers: { authorization: 'Bearer ' + service.endpoint.token, 'x-agentmesh-instance-id': service.endpoint.instanceId, 'x-agentmesh-epoch': String(service.endpoint.epoch), 'x-agentmesh-protocol-version': '1', 'x-agentmesh-data-version': '1' } });
    assert.equal(response.status, 200);
    const scopedGit: any = await response.json();
    assert.equal(scopedGit.repositories[0].root, configured.root.path);
    assert.ok(scopedGit.repositories[0].status.some((s: any) => s.path === 'a.txt'));
    const preview = await client.execution(ws.id, c, { operation: 'preview' });
    assert.match(preview.patch, /after/);
    assert.equal(readFileSync(path.join(source, 'a.txt'), 'utf8'), 'before');
    v = api.store.read(ws.id, c);
    const result = await client.execution(ws.id, c, { operation: 'apply', requestId: 'apply', expectedRevision: v.revision, token: preview.token });
    assert.equal(result.applied, true);
    assert.deepEqual(await client.execution(ws.id, c, { operation: 'apply', requestId: 'apply', expectedRevision: v.revision, token: preview.token }), result);
    await assert.rejects(client.execution(ws.id, c, { operation: 'configure', requestId: 'root', mode: 'source', expectedRevision: 0, repositoryId: repo.id, expectedBase: repo.head, includeDirtyPaths: [] }), /REQUEST_ID_CONFLICT/);
    assert.equal(readFileSync(path.join(source, 'a.txt'), 'utf8'), 'after');
    assert.equal(api.store.read(ws.id, c).executionRootId, configured.root.id);
    v=api.store.read(ws.id,c);await client.command(ws.id,c,{kind:'delete'},'delete-keeping-files',v.revision);assert.equal(api.store.read(ws.id,c).state,'deleted');assert.equal(readFileSync(path.join(configured.root.path,'a.txt'),'utf8'),'after');assert.equal(readFileSync(path.join(source,'a.txt'),'utf8'),'after');
}
finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
} });
test('an unversioned execution binding is rejected instead of silently starting fresh', async () => {
    const { executionBindingEpochGuard } = await import('../packages/runtime/src/conversations/native-runner.js');
    const conversation: any = { providerSessionBindings: [{ participantId: 'a', channel: 'execution', epoch: 1 }] };
    assert.equal(executionBindingEpochGuard(conversation, { participantId: 'a', channel: 'execution', epoch: 1, executionEpoch: 1 } as any), 'EXECUTION_BINDING_EPOCH_REQUIRED');
    assert.equal(executionBindingEpochGuard({ providerSessionBindings: [] } as any, { participantId: 'a', channel: 'execution', epoch: 1, executionEpoch: 1 } as any), null);
});
