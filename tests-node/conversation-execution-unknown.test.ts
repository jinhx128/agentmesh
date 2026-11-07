import assert from'node:assert/strict';import test from'node:test';import{mkdtempSync,mkdirSync,realpathSync,writeFileSync,rmSync,readFileSync}from'node:fs';import os from'node:os';import path from'node:path';import{execFileSync}from'node:child_process';import{createConversationApi}from'../packages/runtime/src/conversations/api.js';import{runRuntimeService}from'../packages/runtime/src/service/server.js';import{ConversationClient}from'../packages/sdk/src/client.js';import{fileDigest}from'../packages/runtime/src/workspaces/files.js';
test('unknown Git apply outcome keeps a durable pending fence that ordinary resume cannot thaw',async()=>{const root=realpathSync(mkdtempSync(path.join(os.tmpdir(),'am-git-unknown-'))),repo=path.join(root,'repo');mkdirSync(repo);for(const args of [['init','-q'],['config','user.name','Test'],['config','user.email','test@example.com']])execFileSync('git',args,{cwd:repo});writeFileSync(path.join(repo,'a.txt'),'before');execFileSync('git',['add','.'],{cwd:repo});execFileSync('git',['commit','-qm','init'],{cwd:repo});const api=createConversationApi({root:path.join(root,'client-v1')}),service=await runRuntimeService({directory:path.join(root,'runtime'),handler:api.handle,onStart:api.start,onStop:api.stop});try{const client=new ConversationClient(service.endpoint),ws=await client.openWorkspace(repo),c=(await client.create({workspaceId:ws.id,title:'unknown',mode:'single',primaryParticipantIndex:0,participants:[{profileId:'p',name:'A',responsibility:'test'}]})).conversationId,r=(await client.gitRepositories(ws.id)).repositories[0];let v=api.store.read(ws.id,c);const wt=(await client.execution(ws.id,c,{operation:'configure',mode:'worktree',requestId:'root',expectedRevision:v.revision,repositoryId:r.id,expectedBase:r.head})).root;writeFileSync(path.join(wt.path,'a.txt'),'after');const preview=await client.execution(ws.id,c,{operation:'preview'}),intent=path.join(root,'client-v1','activity','git-execution-roots','apply-'+fileDigest(JSON.stringify([wt.id,'unknown']))+'.json.intent');writeFileSync(intent,JSON.stringify({rootId:wt.id,requestId:'unknown',token:preview.token}),{mode:0o600});v=api.store.read(ws.id,c);await assert.rejects(client.execution(ws.id,c,{operation:'apply',requestId:'unknown',expectedRevision:v.revision,token:preview.token}),/GIT_MERGE_OUTCOME_UNKNOWN/);v=api.store.read(ws.id,c);assert.equal(v.executionPending?.requestId,'unknown');assert.equal(v.transport!.queue.frozen,true);await assert.rejects(client.command(ws.id,c,{kind:'resume'},'resume',v.revision),/EXECUTION_CHANGE_PENDING/);assert.equal(readFileSync(path.join(repo,'a.txt'),'utf8'),'before');}finally{await service.close();rmSync(root,{recursive:true,force:true});}});

test('a Git mutation that changes files then exits unsuccessfully also keeps the unknown fence', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-git-partial-'))), repo = path.join(root, 'repo'), oldPath = process.env.PATH;
    mkdirSync(repo);
    for (const args of [['init', '-q'], ['config', 'user.name', 'Test'], ['config', 'user.email', 'test@example.com']])
        execFileSync('git', args, { cwd: repo });
    writeFileSync(path.join(repo, 'a.txt'), 'before');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });
    const api = createConversationApi({ root: path.join(root, 'client-v1') });
    const service = await runRuntimeService({ directory: path.join(root, 'runtime'), handler: api.handle, onStart: api.start, onStop: api.stop });
    try {
        const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(repo);
        const c = (await client.create({ workspaceId: ws.id, title: 'partial', mode: 'single', primaryParticipantIndex: 0, participants: [{ profileId: 'p', name: 'A', responsibility: 'test' }] })).conversationId;
        const r = (await client.gitRepositories(ws.id)).repositories[0];
        const wt = (await client.execution(ws.id, c, { operation: 'configure', mode: 'worktree', requestId: 'root', expectedRevision: api.store.read(ws.id, c).revision, repositoryId: r.id, expectedBase: r.head })).root;
        writeFileSync(path.join(wt.path, 'a.txt'), 'after');
        const preview = await client.execution(ws.id, c, { operation: 'preview' });
        const actualGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), bin = path.join(root, 'bin');
        mkdirSync(bin);
        writeFileSync(path.join(bin, 'git'), `#!${process.execPath}\nconst cp=require('node:child_process');const args=process.argv.slice(2);const r=cp.spawnSync(${JSON.stringify(actualGit)},args,{stdio:'inherit'});process.exit(args.includes('apply')&&!args.includes('--check')?1:(r.status??1));\n`, { mode: 0o700 });
        process.env.PATH = bin + path.delimiter + oldPath;
        const request = { operation: 'apply' as const, requestId: 'partial', expectedRevision: api.store.read(ws.id, c).revision, token: preview.token };
        await assert.rejects(client.execution(ws.id, c, request), /GIT_PROCESS_OUTCOME_UNKNOWN/);
        const value = api.store.read(ws.id, c);
        assert.equal(readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'after');
        assert.equal(value.executionPending?.requestId, 'partial');
        await assert.rejects(client.command(ws.id, c, { kind: 'resume' }, 'resume', value.revision), /EXECUTION_CHANGE_PENDING/);
        await api.update(ws.id, c, v => { v.transport!.queue.reason = 'service_restart'; }, 'test.restart');
        await assert.rejects(client.execution(ws.id, c, request), /GIT_MERGE_OUTCOME_UNKNOWN/);
        assert.equal(api.store.read(ws.id, c).executionPending?.requestId, 'partial');
    } finally {
        process.env.PATH = oldPath;
        await service.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test('restart recovery with no mutation intent can clear a deterministic failure while keeping the queue frozen', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-git-unspawned-'))), repo = path.join(root, 'repo'); mkdirSync(repo);
    for (const args of [['init', '-q'], ['config', 'user.name', 'Test'], ['config', 'user.email', 'test@example.com']]) execFileSync('git', args, { cwd: repo });
    writeFileSync(path.join(repo, 'a.txt'), 'before'); execFileSync('git', ['add', '.'], { cwd: repo }); execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });
    const api = createConversationApi({ root: path.join(root, 'client-v1') }), service = await runRuntimeService({ directory: path.join(root, 'runtime'), handler: api.handle, onStart: api.start, onStop: api.stop });
    try {
        const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(repo), c = (await client.create({ workspaceId: ws.id, title: 'unspawned', mode: 'single', primaryParticipantIndex: 0, participants: [{ profileId: 'p', name: 'A', responsibility: 'test' }] })).conversationId;
        const r = (await client.gitRepositories(ws.id)).repositories[0];
        const wt = (await client.execution(ws.id, c, { operation: 'configure', mode: 'worktree', requestId: 'root', expectedRevision: api.store.read(ws.id, c).revision, repositoryId: r.id, expectedBase: r.head })).root;
        writeFileSync(path.join(wt.path, 'a.txt'), 'result'); const preview = await client.execution(ws.id, c, { operation: 'preview' });
        const request = { operation: 'apply' as const, requestId: 'unspawned', expectedRevision: api.store.read(ws.id, c).revision, token: preview.token };
        await api.update(ws.id, c, v => { v.executionPending = { requestId: request.requestId, requestHash: fileDigest(JSON.stringify(request)), reason: 'apply', wasFrozen: false }; v.transport!.queue.frozen = true; v.transport!.queue.reason = 'service_restart'; }, 'test.restart');
        writeFileSync(path.join(repo, 'a.txt'), 'external edit');
        await assert.rejects(client.execution(ws.id, c, request), /GIT_MERGE_PREVIEW_STALE/);
        const value = api.store.read(ws.id, c);
        assert.equal(value.executionPending, undefined);
        assert.equal(value.transport!.queue.frozen, true);
        assert.equal(value.transport!.queue.reason, 'service_restart');
    } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a completed worktree record can recover its conversation receipt after source HEAD drift', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-git-root-receipt-'))), repo = path.join(root, 'repo'); mkdirSync(repo);
    for (const args of [['init', '-q'], ['config', 'user.name', 'Test'], ['config', 'user.email', 'test@example.com']]) execFileSync('git', args, { cwd: repo });
    writeFileSync(path.join(repo, 'a.txt'), 'before'); execFileSync('git', ['add', '.'], { cwd: repo }); execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });
    const api = createConversationApi({ root: path.join(root, 'client-v1') }), service = await runRuntimeService({ directory: path.join(root, 'runtime'), handler: api.handle, onStart: api.start, onStop: api.stop });
    const save = api.store.save.bind(api.store); let failReceipt = true;
    try {
        const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(repo), c = (await client.create({ workspaceId: ws.id, title: 'root receipt', mode: 'single', primaryParticipantIndex: 0, participants: [{ profileId: 'p', name: 'A', responsibility: 'test' }] })).conversationId, r = (await client.gitRepositories(ws.id)).repositories[0];
        const request = { operation: 'configure' as const, mode: 'worktree' as const, requestId: 'root-receipt', expectedRevision: api.store.read(ws.id, c).revision, repositoryId: r.id, expectedBase: r.head };
        api.store.save = async (v, revision) => { if (failReceipt && v.executionReceipts?.some(receipt => receipt.requestId === request.requestId)) { failReceipt = false; throw Error('TEST_RECEIPT_FAILED'); } return save(v, revision); };
        await assert.rejects(client.execution(ws.id, c, request), /TEST_RECEIPT_FAILED/);
        api.store.save = save;
        writeFileSync(path.join(repo, 'a.txt'), 'new source HEAD'); execFileSync('git', ['add', '.'], { cwd: repo }); execFileSync('git', ['commit', '-qm', 'source moved'], { cwd: repo });
        await api.update(ws.id, c, v => { v.transport!.queue.reason = 'service_restart'; }, 'test.restart');
        const result = await client.execution(ws.id, c, request);
        assert.equal(readFileSync(path.join(result.root.path, 'a.txt'), 'utf8'), 'before');
        const value = api.store.read(ws.id, c);
        assert.equal(value.executionPending, undefined);
        assert.equal(value.transport!.queue.reason, 'service_restart');
        assert.equal(value.transport!.queue.frozen, true);
    } finally { api.store.save = save; await service.close(); rmSync(root, { recursive: true, force: true }); }
});
