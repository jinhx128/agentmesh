import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os"; import path from "node:path"; import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { ConversationExecutor, type ConversationTurnRunner } from "../packages/runtime/src/conversations/executor.js";
const succeeded = (text: string, actions: any[] = []) => ({ state: "succeeded" as const, code: null, text, unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), workOutput: { text, disposition: "done" as const, actions } });
test("A delegates B and C concurrently, their committed results return to A and one canonical goal completes", async () => {
 const root=realpathSync(mkdtempSync(path.join(os.tmpdir(),"am-delegation-dispatch-"))),workspace=path.join(root,"workspace");mkdirSync(workspace);
 const api=createConversationApi({classifyMessages:true,root:path.join(root,"client-v1"),validateProfile:async profile=>profile}),service=await runRuntimeService({directory:path.join(root,"runtime"),handler:api.handle,onStart:api.start,onStop:api.stop});
 let release!:()=>void;const waiting=new Promise<void>(resolve=>{release=resolve;});const calls:string[]=[];
 const runner:ConversationTurnRunner={async run({conversation,turn}){const name=conversation.participants.find(p=>p.id===turn.participantId)!.name;calls.push(name);
   if(calls.length===1)return succeeded("delegated",[...conversation.participants.filter(p=>p.name!=="A").map(p=>({kind:"task.delegate",id:`task-${p.name}`,ownerParticipantId:p.id,title:p.name,request:`Text contribution ${p.name}`,dependsOn:[]}))]);
   if(turn.taskId)await waiting;return succeeded(`result ${name}`);
 }};
 const executor=new ConversationExecutor(api,runner,{async classify(value,id,text){return{messageId:id,kind:"work.create",participantIds:[value.primaryParticipantId],targetWorkItemId:null,title:"collaboration",request:text,explanation:"request",ambiguity:"none",proposedSteps:[]};}});
 try{
  const client=new ConversationClient(service.endpoint),ws=await client.openWorkspace(workspace),created=await client.create({workspaceId:ws.id,title:"collaborate",mode:"team",primaryParticipantIndex:0,participants:["A","B","C"].map(name=>({profileId:"p",name,responsibility:"work",profile:{toolId:"claude-code-cli",model:"test",reasoningEffort:"none"}}))});
  await client.submitIntent(ws.id,created.conversationId,"Produce a report together");await executor.tick();await executor.idle();await executor.tick();await executor.idle();
  await executor.tick();await executor.tick();assert.deepEqual(calls,["A","B","C"]);release();await executor.idle();
  await executor.tick();await executor.idle();const value=api.store.read(ws.id,created.conversationId),work=value.work![0];
  assert.deepEqual(calls,["A","B","C","A"]);assert.equal(work.goal.state,"completed");assert.ok(work.tasks.every(task=>task.state==="done"));assert.equal(work.goal.budget.chargedCalls,4);
  assert.equal(value.work!.length,1);assert.equal(value.transport!.messages.filter(message=>message.senderParticipantId).length,4);assert.ok(work.goal.completion?.deliveryVersionIds.length);
 }finally{release();await executor.stop();await service.close();rmSync(root,{recursive:true,force:true});}
});

test("a failed member step returns to the coordinator, who reworks it onto another member and still completes", async () => {
 const root=realpathSync(mkdtempSync(path.join(os.tmpdir(),"am-delegation-handover-"))),workspace=path.join(root,"workspace");mkdirSync(workspace);
 const api=createConversationApi({classifyMessages:true,root:path.join(root,"client-v1"),validateProfile:async profile=>profile}),service=await runRuntimeService({directory:path.join(root,"runtime"),handler:api.handle,onStart:api.start,onStop:api.stop});
 const calls:string[]=[];let bRuns=0;
 const failed={state:"failed" as const,code:"timeout",text:"",unspawned:false,startedAt:new Date().toISOString(),endedAt:new Date().toISOString()};
 const runner:ConversationTurnRunner={async run({conversation,turn}){const name=conversation.participants.find(p=>p.id===turn.participantId)!.name;calls.push(`${name}:${turn.taskId??"coordinate"}`);
   if(name==="A"){const text=conversation.transport?.messages.find(m=>m.id===turn.messageId)?.text??"";
     if(text.startsWith("以下步骤失败")){const c=conversation.participants.find(p=>p.name==="C")!;return succeeded("rewriting",[{kind:"task.rework",taskId:"task-B",request:"redo the missing step",ownerParticipantId:c.id}]);}
     if(text.startsWith("根据本工作"))return succeeded("closing");
     return succeeded("delegated",conversation.participants.filter(p=>p.name!=="A").map(p=>({kind:"task.delegate",id:`task-${p.name}`,ownerParticipantId:p.id,title:p.name,request:`Text contribution ${p.name}`,dependsOn:[]})));}
   if(name==="B"&&turn.taskId==="task-B"&&++bRuns===1)return failed;
   return succeeded(`result ${name}`);
 }};
 const executor=new ConversationExecutor(api,runner,{async classify(value,id,text){return{messageId:id,kind:"work.create",participantIds:[value.primaryParticipantId],targetWorkItemId:null,title:"handover",request:text,explanation:"request",ambiguity:"none",proposedSteps:[]};}});
 try{
  const client=new ConversationClient(service.endpoint),ws=await client.openWorkspace(workspace),created=await client.create({workspaceId:ws.id,title:"handover",mode:"team",primaryParticipantIndex:0,participants:["A","B","C"].map(name=>({profileId:"p",name,responsibility:"work",profile:{toolId:"claude-code-cli",model:"test",reasoningEffort:"none"}}))});
  await client.submitIntent(ws.id,created.conversationId,"Produce a report together");
  for(let i=0;i<14;i++){await executor.tick();await executor.idle();}
  const value=api.store.read(ws.id,created.conversationId),work=value.work![0],task=work.tasks.find(task=>task.id==="task-B")!;
  assert.deepEqual(calls.filter(name=>name.startsWith("A:")),["A:coordinate","A:coordinate","A:coordinate"],"A plans, handles the failure and closes");
  assert.equal(calls.filter(name=>name==="B:task-B").length,1,"B is not retried automatically");
  assert.equal(calls.filter(name=>name==="C:task-B").length,1,"C takes the failed step over");
  const cId=value.participants.find(participant=>participant.name==="C")!.id;
  assert.equal(task.ownerId,cId,"the step was reassigned");
  assert.equal(task.state,"done");assert.equal(work.goal.state,"completed");assert.ok(work.tasks.every(task=>task.state==="done"));
 }finally{await executor.stop();await service.close();rmSync(root,{recursive:true,force:true});}
});
