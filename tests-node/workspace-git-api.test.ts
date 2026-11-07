import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createConversationApi } from '../packages/runtime/src/conversations/api.js';
import { runRuntimeService } from '../packages/runtime/src/service/server.js';
import { ConversationClient } from '../packages/sdk/src/client.js';
test('workspace git endpoint keeps root and direct child repository states separate', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-git-api-'))), workspace = path.join(root, 'workspace'), child = path.join(workspace, 'service');
    mkdirSync(child, { recursive: true });
    for (const dir of [workspace, child]) {
        execFileSync('git', ['init', '-q'], { cwd: dir });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
        execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir });
    }
    writeFileSync(path.join(workspace, 'root.txt'), 'root');
    writeFileSync(path.join(child, 'child.txt'), 'child');
    const api = createConversationApi({ root: path.join(root, 'client-v1') }), service = await runRuntimeService({ directory: path.join(root, 'runtime'), handler: api.handle, onStart: api.start, onStop: api.stop });
    try {
        const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), repositories = await client.gitRepositories(ws.id) as any;
        assert.deepEqual(repositories.repositories.map((r: any) => r.relativePath).sort(), ['.', 'service']);
    }
    finally {
        await service.close();
        rmSync(root, { recursive: true, force: true });
    }
});
