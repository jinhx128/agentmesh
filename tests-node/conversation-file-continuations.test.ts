import assert from 'node:assert/strict';import test from 'node:test';
import{mkdtempSync,mkdirSync,realpathSync,rmSync}from'node:fs';import os from'node:os';import path from'node:path';
import{createConversationApi}from'../packages/runtime/src/conversations/api.js';import{runRuntimeService}from'../packages/runtime/src/service/server.js';import{ConversationClient}from'../packages/sdk/src/client.js';
import{ConversationExecutor,type ConversationTurnRunner}from'../packages/runtime/src/conversations/executor.js';import{applyWorkControl}from'../packages/runtime/src/conversations/work-controls.js';
const result=(tools=false,actions:any[]=[])=>({state:'succeeded' as const,code:null,text:'committed result',unspawned:false,startedAt:new Date().toISOString(),endedAt:new Date().toISOString(),workOutput:{text:'committed result',disposition:tools?'continue' as const:'done' as const,actions},...(tools?{toolResults:[{passed:true}]}:{})});
async function fixture(team=false){const root=realpathSync(mkdtempSync(path.join(os.tmpdir(),'am-file-continuation-'))),workspace=path.join(root,'workspace');mkdirSync(workspace);const api=createConversationApi({root:path.join(root,'client-v1'),validateProfile:async p=>p}),service=await runRuntimeService({directory:path.join(root,'runtime'),handler:api.handle,onStart:api.start,onStop:api.stop}),client=new ConversationClient(service.endpoint),ws=await client.openWorkspace(workspace),c=(await client.create({workspaceId:ws.id,title:'continuation',mode:team?'team':'single',primaryParticipantIndex:0,participants:(team?['A','B']:['A']).map(name=>({profileId:'direct',name,responsibility:'test',profile:{toolId:'claude-code-cli',model:'test',reasoningEffort:'none'}}))})).conversationId;let v=api.store.read(ws.id,c);await client.command(ws.id,c,{kind:'files.configure',expectedScopeRevision:0,grants:v.participants.map(p=>({participantId:p.id,path:'',kind:'directory' as const,access:'edit' as const}))},'grant',v.revision);v=api.store.read(ws.id,c);await client.command(ws.id,c,{kind:'work.create',text:'file work'},'work',v.revision);return{root,api,service,client,ws,c,read:()=>api.store.read(ws.id,c)};}
for(const action of ['cancel','pause'] as const)test(`file results cannot revive a work with pending ${action}`,async()=>{const f=await fixture(),executor=new ConversationExecutor(f.api,{async run({turn}){await f.api.update(f.ws.id,f.c,v=>{const w=v.work![0];applyWorkControl(v,{kind:'work.control',workItemId:w.goal.id,action,expectedWorkRevision:w.goal.revision,expectedAuthorityRevision:w.authority.authorityRevision});},'test.control');return result(true);}});try{await executor.tick();await executor.idle();const v=f.read();assert.equal(v.work![0].goal.state,action==='cancel'?'cancelled':'paused');assert.equal(v.transport!.messages.filter(m=>m.internal&&m.status==='queued').length,action==='pause'?1:0);await executor.tick();await executor.idle();assert.equal(f.read().turns!.length,1);}finally{await executor.stop().catch(()=>{});await f.service.close();rmSync(f.root,{recursive:true,force:true});}});
test('file continuation exhaustion durably preserves results without executing beyond budget', async () => {
    const f = await fixture(); let calls = 0, resumedText = '';
    const executor = new ConversationExecutor(f.api, { async run({ context }) {
        if (++calls === 1) {
            await f.api.update(f.ws.id, f.c, v => { v.work![0].goal.budget.activeElapsedMs = v.work![0].goal.budget.activeDurationMs; }, 'test.exhausted');
            return result(true);
        }
        resumedText = context.messages.at(-1)!.text;
        return result();
    } });
    try {
        await executor.tick(); await executor.idle();
        let v = f.read();
        assert.equal(v.work![0].goal.state, 'waiting_user');
        assert.equal(v.transport!.messages.filter(m => m.internal && m.status === 'queued').length, 1);
        assert.match(v.work![0].tasks[0].nextStep!, /预算已用尽/);
        assert.doesNotMatch(v.work![0].tasks[0].nextStep!, /恢复后继续/);
        await executor.tick(); await executor.idle(); assert.equal(calls, 1);
        // Simulate a separate explicit budget increase; resume itself must never grant budget.
        await f.api.update(f.ws.id, f.c, value => { value.work![0].goal.budget.activeDurationMs += 60000; }, 'test.budget-increased');
        v = f.read(); const work = v.work![0];
        await f.client.command(f.ws.id, f.c, { kind: 'work.control', workItemId: work.goal.id, action: 'resume', expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision }, 'resume-increased', v.revision);
        await executor.tick(); await executor.idle();
        assert.equal(calls, 2); assert.match(resumedText, /Runtime file tool results/); assert.match(resumedText, /"passed":true/);
    } finally { await executor.stop().catch(() => {}); await f.service.close(); rmSync(f.root, { recursive: true, force: true }); }
});
test('delegated file continuation stays with its task owner until checks complete',async()=>{const f=await fixture(true),calls:string[]=[];const executor=new ConversationExecutor(f.api,{async run({conversation,turn}){const name=conversation.participants.find(p=>p.id===turn.participantId)!.name;calls.push(name);if(calls.length===1)return result(false,[{kind:'task.delegate',id:'write',ownerParticipantId:conversation.participants[1].id,title:'edit',request:'edit and check',dependsOn:[]}]);return result(calls.length===2);}});try{await executor.tick();await executor.idle();await executor.tick();await executor.idle();let v=f.read(),w=v.work![0],task=w.tasks.find(t=>t.id==='write')!;assert.equal(task.state,'ready');assert.equal(task.acceptance,null);const follow=v.transport!.messages.find(m=>m.internal&&m.status==='queued')!;assert.equal(follow.taskId,'write');assert.deepEqual(follow.addressedParticipantIds,[v.participants[1].id]);await executor.tick();await executor.idle();assert.deepEqual(calls,['A','B','B']);}finally{await executor.stop().catch(()=>{});await f.service.close();rmSync(f.root,{recursive:true,force:true});}});
test('a new execution epoch inherits no old provider inputs or file sources',async()=>{const f=await fixture();let called=false;let observed:any;await f.api.update(f.ws.id,f.c,v=>{v.executionEpoch=2;const p=v.participants[0];v.transport!.messages.push({id:'old-message',sequence:2,text:'old root content',inputMessageIds:[v.transport!.messages[0].id],senderParticipantId:p.id,addressedParticipantIds:[p.id],primaryRevision:0,status:'succeeded',fileSources:[{rootId:'old-root',path:'secret.txt',access:'read',hash:'a'.repeat(64)}]});v.turns=[{id:'old-turn',messageId:'old-message',participantId:p.id,workItemId:null,channel:'execution',epoch:p.sessionEpoch,executionEpoch:1,configRevision:0,profileHash:p.configHash!,profile:p.profile!,state:'succeeded',inputMessageIds:['old-message'],fileSources:[{rootId:'old-root',path:'secret.txt',access:'read',hash:'a'.repeat(64)}]}];},'test.old-root');const executor=new ConversationExecutor(f.api,{async run({turn}){called=true;observed=turn;return result();}});try{await executor.tick();await executor.idle();assert.equal(called,true);assert.equal(observed.fileSources?.some((s:any)=>s.rootId==='old-root'),false);assert.equal(observed.inputMessageIds?.includes('old-message'),false);assert.equal(f.read().turns!.at(-1)!.state,'succeeded');}finally{await executor.stop().catch(()=>{});await f.service.close();rmSync(f.root,{recursive:true,force:true});}});
test('known file-action preflight refusals return tool errors without unknown side effects',async()=>{const f=await fixture();try{const{freezeConversationTurn}=await import('../packages/runtime/src/conversations/lifecycle.js'),{executeConversationFileActions}=await import('../packages/runtime/src/conversations/file-actions.js');const turn=await f.api.update(f.ws.id,f.c,v=>freezeConversationTurn(v,v.transport!.messages[0].id,v.primaryParticipantId),'test.freeze'),snapshot=f.read();const missing=await executeConversationFileActions(f.api,snapshot,turn.id,[{operation:'attachment.write',attachmentId:'missing',expectedHash:'a'.repeat(64),content:'denied'}]);assert.deepEqual(missing.results,[{error:'ATTACHMENT_SCOPE_DENIED'}]);await f.api.update(f.ws.id,f.c,v=>{v.fileScope!.revision++;},'test.scope-expanded');const changed=await executeConversationFileActions(f.api,snapshot,turn.id,[{operation:'read',path:'none'}]);assert.deepEqual(changed.results,[{error:'FILE_SCOPE_CHANGED'}]);}finally{await f.service.close();rmSync(f.root,{recursive:true,force:true});}});

test('an already queued turn with exhausted budget durably waits and refuses a budgetless resume', async () => {
    const f = await fixture();
    let calls = 0;
    const executor = new ConversationExecutor(f.api, { async run() { calls++; return result(); } });
    try {
        await f.api.update(f.ws.id, f.c, v => { v.work![0].goal.budget.chargedCalls = v.work![0].goal.budget.maxCalls; }, 'test.budget');
        await executor.tick(); await executor.idle();
        const value = f.read(), work = value.work![0];
        assert.equal(calls, 0);
        assert.equal(work.goal.state, 'waiting_user');
        await assert.rejects(f.client.command(f.ws.id, f.c, { kind: 'work.control', workItemId: work.goal.id, action: 'resume', expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision }, 'resume-budget', value.revision), /WORK_BUDGET_EXHAUSTED/);
    } finally {
        await executor.stop().catch(() => {});
        await f.service.close();
        rmSync(f.root, { recursive: true, force: true });
    }
});

test('a paused delegated file continuation resumes the unfinished owner before the coordinator', async () => {
    const f = await fixture(true), calls: string[] = [];
    const executor = new ConversationExecutor(f.api, { async run({ conversation }) {
        const name = conversation.participants.find(p => p.id === conversation.turns!.at(-1)!.participantId)!.name;
        calls.push(name);
        if (calls.length === 1) return result(false, [{ kind: 'task.delegate', id: 'write', ownerParticipantId: conversation.participants[1].id, title: 'edit', request: 'edit and check', dependsOn: [] }]);
        if (calls.length === 2) {
            await f.api.update(f.ws.id, f.c, value => { const work = value.work![0]; applyWorkControl(value, { kind: 'work.control', workItemId: work.goal.id, action: 'pause', expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision }); }, 'test.pause');
            return result(true);
        }
        return result();
    } });
    try {
        await executor.tick(); await executor.idle();
        await executor.tick(); await executor.idle();
        let value = f.read(), work = value.work![0];
        assert.equal(work.goal.state, 'paused');
        await f.client.command(f.ws.id, f.c, { kind: 'work.control', workItemId: work.goal.id, action: 'resume', expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision }, 'resume-delegated', value.revision);
        await executor.tick(); await executor.idle();
        assert.deepEqual(calls, ['A', 'B', 'B']);
    } finally {
        await executor.stop().catch(() => {});
        await f.service.close();
        rmSync(f.root, { recursive: true, force: true });
    }
});

test('a delegated file result cannot settle a changed task revision', async () => {
    const f = await fixture(true); let calls = 0;
    const executor = new ConversationExecutor(f.api, { async run({ conversation }) {
        if (++calls === 1) return result(false, [{ kind: 'task.delegate', id: 'write', ownerParticipantId: conversation.participants[1].id, title: 'edit', request: 'edit', dependsOn: [] }]);
        await f.api.update(f.ws.id, f.c, value => { value.work![0].tasks.find(t => t.id === 'write')!.revision++; }, 'test.task-changed');
        return result(true);
    } });
    try {
        await executor.tick(); await executor.idle(); await executor.tick(); await executor.idle();
        const value = f.read();
        assert.equal(value.turns!.at(-1)!.state, 'failed');
        assert.equal(value.transport!.messages.find(m => m.taskId === 'write')!.attempts!.at(-1)!.code, 'TASK_OWNERSHIP_CONFLICT');
    } finally { await executor.stop().catch(() => {}); await f.service.close(); rmSync(f.root, { recursive: true, force: true }); }
});

test('a sibling file result preserves another task waiting for user input', async () => {
    const f = await fixture(true); let releaseWait!: () => void, releaseFile!: () => void;
    const wait = new Promise<void>(r => { releaseWait = r; }), file = new Promise<void>(r => { releaseFile = r; });
    const executor = new ConversationExecutor(f.api, { async run({ conversation, turn }) {
        if (!turn.taskId) return result(false, conversation.participants.map((p, i) => ({ kind: 'task.delegate', id: i ? 'file' : 'wait', ownerParticipantId: p.id, title: p.name, request: 'step', dependsOn: [] })));
        if (turn.taskId === 'wait') { await wait; return { ...result(), workOutput: { text: 'need user input', disposition: 'wait' as const, actions: [] } }; }
        await file; return result(true);
    } });
    try {
        await executor.tick(); await executor.idle(); await executor.tick(); await executor.tick();
        releaseWait();
        const deadline = Date.now() + 2000;
        while (f.read().work![0].goal.state !== 'waiting_user' && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
        assert.equal(f.read().work![0].goal.state, 'waiting_user');
        releaseFile(); await executor.idle();
        assert.equal(f.read().work![0].goal.state, 'waiting_user');
        const v = f.read(), w = v.work![0];
        await f.client.command(f.ws.id, f.c, { kind: 'work.control', workItemId: w.goal.id, action: 'resume', expectedWorkRevision: w.goal.revision, expectedAuthorityRevision: w.authority.authorityRevision }, 'resume-sibling', v.revision);
        assert.equal(f.read().transport!.messages.filter(m => m.internal && !m.taskId && !m.senderParticipantId && m.status === 'queued').length, 1, 'delegated results must not suppress coordinator continuation');
    } finally { releaseWait(); releaseFile(); await executor.stop().catch(() => {}); await f.service.close(); rmSync(f.root, { recursive: true, force: true }); }
});

test('conversation pause and resume preserve and dispatch the delegated file result', async () => {
    const f = await fixture(true), calls: string[] = [];
    let resumedText = '';
    const executor = new ConversationExecutor(f.api, { async run({ conversation, turn, context }) {
        calls.push(conversation.participants.find(p => p.id === turn.participantId)!.name);
        if (calls.length === 1) return result(false, [{ kind: 'task.delegate', id: 'write', ownerParticipantId: conversation.participants[1].id, title: 'edit', request: 'edit and check', dependsOn: [] }]);
        if (calls.length === 2) {
            await f.client.command(f.ws.id, f.c, { kind: 'pause' }, 'conversation-pause', f.read().revision);
            return result(true);
        }
        resumedText = context.messages.at(-1)!.text;
        return result();
    } });
    try {
        await executor.tick(); await executor.idle(); await executor.tick(); await executor.idle();
        let v = f.read(); assert.equal(v.state, 'paused'); assert.equal(v.work![0].goal.state, 'paused');
        assert.equal(v.work![0].tasks.find(t => t.id === 'write')!.state, 'interrupted');
        await executor.tick(); await executor.idle(); assert.deepEqual(calls, ['A', 'B']);
        await f.client.command(f.ws.id, f.c, { kind: 'resume' }, 'conversation-resume', v.revision);
        await executor.tick(); await executor.idle();
        assert.deepEqual(calls, ['A', 'B', 'B']); assert.match(resumedText, /Runtime file tool results/);
    } finally { await executor.stop().catch(() => {}); await f.service.close(); rmSync(f.root, { recursive: true, force: true }); }
});

test('file evidence capacity refuses writes before effects and a receipt commit failure stays unknown', async () => {
    const f = await fixture();
    const { freezeConversationTurn } = await import('../packages/runtime/src/conversations/lifecycle.js');
    const { executeConversationFileActions } = await import('../packages/runtime/src/conversations/file-actions.js');
    const { existsSync, readFileSync } = await import('node:fs');
    const originalUpdate = f.api.update;
    try {
        const turn = await f.api.update(f.ws.id, f.c, v => freezeConversationTurn(v, v.transport!.messages[0].id, v.primaryParticipantId), 'test.freeze');
        await f.api.update(f.ws.id, f.c, v => { v.work![0].execution!.evidence = Array.from({ length: 512 }, () => ({ operation: 'read', path: 'a.txt', hash: 'a'.repeat(64) })); }, 'test.evidence-full');
        const refused = await executeConversationFileActions(f.api, f.read(), turn.id, [{ operation: 'write', path: 'blocked.txt', content: 'must not write', expectedHash: null }]);
        assert.deepEqual(refused.results, [{ error: 'FILE_EVIDENCE_LIMIT' }]);
        assert.equal(existsSync(path.join(f.root, 'workspace', 'blocked.txt')), false);
        await f.api.update(f.ws.id, f.c, v => { v.work![0].execution!.evidence = []; }, 'test.reset');
        (f.api as any).update = (...args: any[]) => args[3] === 'file.operation' ? Promise.reject(Error('TEST_RECEIPT_FAILED')) : (originalUpdate as any)(...args);
        await assert.rejects(executeConversationFileActions(f.api, f.read(), turn.id, [{ operation: 'write', path: 'changed.txt', content: 'applied before receipt failed', expectedHash: null }]), /FILE_OPERATION_OUTCOME_UNKNOWN/);
        assert.equal(readFileSync(path.join(f.root, 'workspace', 'changed.txt'), 'utf8'), 'applied before receipt failed');
    } finally { f.api.update = originalUpdate; await f.service.close(); rmSync(f.root, { recursive: true, force: true }); }
});
