import { createLegacyConversation } from './helpers/legacy-conversation.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,realpathSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createConversationApi} from '../packages/runtime/src/conversations/api.js';
import {NativeConversationRunner} from '../packages/runtime/src/conversations/native-runner.js';
import {freezeConversationTurn} from '../packages/runtime/src/conversations/lifecycle.js';
import {conversationContext} from '../packages/runtime/src/conversations/context.js';
import {runRuntimeService} from '../packages/runtime/src/service/server.js';
import {ConversationClient} from '../packages/sdk/src/client.js';

for(const mode of ['work', 'message'] as const) for(const channel of ['control','execution'] as const)test(`${mode} ${channel} invalid file actions fail before effects instead of requiring unknown reconciliation`,async()=>{
 const root=realpathSync(mkdtempSync(path.join(os.tmpdir(),'am-native-protocol-'))),workspace=path.join(root,'workspace'),bin=path.join(root,'bin'),oldPath=process.env.PATH;
 mkdirSync(workspace);mkdirSync(bin);
 const body={text:'invalid action combination',disposition:'continue',actions:channel==='execution'?[{kind:'task.delegate',id:'t',ownerParticipantId:'unused',title:'task',request:'task',dependsOn:[]}]:[],fileActions:[{operation:'write',path:'output.txt',content:'must not write',expectedHash:null}]};
 // Synthetic CLI emits a completed process and a well-formed provider lifecycle.
 writeFileSync(path.join(bin,'claude'),`#!${process.execPath}\nconst args=process.argv.slice(2);if(args.includes('--version')){console.log('fixture 1');}else if(args.includes('--help')){console.log('--bare auto-memory --safe-mode --tools --session-id --resume');}else{let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{const id=args[args.indexOf('--session-id')+1];console.log(JSON.stringify({type:'system',subtype:'init',cwd:process.cwd(),tools:[],mcp_servers:[],session_id:id}));console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:id,result:JSON.stringify(${JSON.stringify(body)})}));});}`,{mode:0o700});
 process.env.PATH=bin+path.delimiter+oldPath;
 const api=createConversationApi({root:path.join(root,'client-v1'),validateProfile:async p=>p}),service=await runRuntimeService({directory:path.join(root,'runtime'),handler:api.handle,onStart:api.start,onStop:api.stop});
 try{
  const client=new ConversationClient(service.endpoint),ws=await client.openWorkspace(workspace),profile={toolId:'claude-code-cli',model:'test',reasoningEffort:'none'};
  const c=(await createLegacyConversation(api, client, {workspaceId:ws.id,title:'protocol fixture',mode:'single',primaryParticipantIndex:0,participants:[{profileId:'direct',name:'A',responsibility:'test',profile}]})).conversationId;
  let v=api.store.read(ws.id,c);
  if(channel==='execution'){await client.command(ws.id,c,{kind:'files.configure',expectedScopeRevision:0,grants:[{participantId:v.primaryParticipantId,path:'output.txt',kind:'file',access:'edit'}]},'files',v.revision);v=api.store.read(ws.id,c);}
  await client.command(ws.id,c,{kind:mode === 'work' ? 'work.create' : 'send',text:'produce a result'},'work',v.revision);
  const turn=await api.update(ws.id,c,current=>freezeConversationTurn(current,current.transport!.messages[0].id,current.primaryParticipantId),'test.freeze');
  v=api.store.read(ws.id,c);const result=await new NativeConversationRunner(api).run({conversation:v,turn,context:conversationContext(v,v.primaryParticipantId),signal:new AbortController().signal});
  assert.equal(result.state,'failed');assert.equal(result.code,'PROVIDER_RESPONSE_INVALID');assert.ok(result.endedAt);assert.equal(result.unspawned,false);
  const diagnostic=JSON.parse(readFileSync(path.join(root,'client-v1','activity',ws.id,'conversation-failures',turn.id+'.json'),'utf8'));
  assert.equal(diagnostic.stage,'response.validate');assert.equal(diagnostic.code,result.code);
  assert.equal(diagnostic.conversationId,c);assert.match(diagnostic.causeHash,/^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(diagnostic).includes('invalid action combination'),false);
  const{existsSync}=await import('node:fs');assert.equal(existsSync(path.join(workspace,'output.txt')),false);
 }finally{await service.close();process.env.PATH=oldPath;rmSync(root,{recursive:true,force:true});}
});
