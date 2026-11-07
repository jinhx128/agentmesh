// Explicit synthetic real-provider smoke. Never run as part of the incremental test runner.
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,realpathSync,writeFileSync} from 'node:fs';
import path from 'node:path';import os from 'node:os';
import {createConversationApi} from '../dist-node/packages/runtime/src/conversations/api.js';
import {ConversationExecutor} from '../dist-node/packages/runtime/src/conversations/executor.js';
import {ConversationIntentClassifier} from '../dist-node/packages/runtime/src/conversations/intent-classifier.js';
import {runRuntimeService} from '../dist-node/packages/runtime/src/service/server.js';
import {ConversationClient} from '../dist-node/packages/sdk/src/client.js';
const root=realpathSync(mkdtempSync(path.join(os.tmpdir(),'am-p41-classified-'))),workspace=path.join(root,'workspace');mkdirSync(workspace,{mode:0o700});
const api=createConversationApi({root:path.join(root,'client-v1'),validateProfile:async p=>p});
const classifierProfile={toolId:'claude-code-cli',model:'claude-sonnet-4-6',reasoningEffort:'none'};
const service=await runRuntimeService({directory:path.join(root,'runtime'),handler:api.handle,onStart:api.start,onStop:api.stop});
let memberCalls=0;
const executor=new ConversationExecutor(api,{async run(){memberCalls++;throw new Error('this smoke verifies classification only');}},new ConversationIntentClassifier(64,20000,classifierProfile));
try {
 const client=new ConversationClient(service.endpoint),ws=await client.openWorkspace(workspace),created=await client.create({workspaceId:ws.id,title:'Real intent smoke',mode:'single',primaryParticipantIndex:0,participants:[{profileId:'direct',name:'A',responsibility:'coordinator',profile:{toolId:'claude-code-cli',model:'claude-sonnet-5',reasoningEffort:'none'}}]});
 const receipt=await client.submitIntent(ws.id,created.conversationId,'Please make a checklist for testing a login form.','classify-one');
 const started=Date.now();await executor.tick();await executor.idle();
 const value=api.store.read(ws.id,created.conversationId),message=value.transport.messages[0];
 const facts={root,classifierProfile,memberCalls,elapsedMs:Date.now()-started,originMessageId:receipt.messageId,intentStatus:message.intentStatus,kind:message.intentKind,workCount:value.work?.length??0,classificationAttempts:message.classificationAttempts,canonicalIdentity:value.work?.[0]?.goal.id===value.work?.[0]?.authority.id,coordinator:value.work?.[0]?.authority.coordinatorParticipantId===value.primaryParticipantId};
 writeFileSync(path.join(root,'evidence.json'),JSON.stringify(facts,null,2),{mode:0o600});console.log(JSON.stringify(facts));
 assert.equal(message.intentStatus,'classified');assert.equal(message.intentKind,'work.create');assert.equal(facts.workCount,1);assert.equal(memberCalls,0);assert.equal(value.work[0].authority.originMessageId,receipt.messageId);
} finally {await executor.stop();await service.close();}
