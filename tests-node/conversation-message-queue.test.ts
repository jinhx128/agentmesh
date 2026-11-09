import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationIntentDispatch } from "../packages/runtime/src/conversations/intent-dispatch.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { freezeConversationTurn } from "../packages/runtime/src/conversations/lifecycle.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { conversationContext } from "../packages/runtime/src/conversations/context.js";
import { commitConversationIntent } from "../packages/runtime/src/conversations/intent-routing.js";

async function fixture(run: (input: { api: ReturnType<typeof createConversationApi>; client: ConversationClient; w: string; c: string }) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-message-queue-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ classifyMessages: true, root: path.join(root, "client-v1"), validateProfile: async profile => profile });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace);
    const created = await client.create({ workspaceId: ws.id, title: "queue", mode: "single", primaryParticipantIndex: 0,
      participants: [{ profileId: "direct", name: "A", responsibility: "work", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } }] });
    await run({ api, client, w: ws.id, c: created.conversationId });
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
}
const command = (kind: string, messageId: string, text?: string): any => ({ kind, messageId, ...(text === undefined ? {} : { text }) });
const chat = (value: any, messageId: string, text: string): any => ({ messageId, kind: "chat", participantIds: [value.primaryParticipantId], targetWorkItemId: null, title: text, request: text, explanation: "fixture", ambiguity: "none", proposedSteps: [] });

test("queued edit preserves message identity and recipients, fences stale revisions and replays its receipt", () => fixture(async ({ api, client, w, c }) => {
  const first = await client.submitIntent(w, c, "original", "first"), second = await client.submitIntent(w, c, "second", "second");
  const before = await client.show(w, c), source = before.transport!.messages[0];
  await assert.rejects(client.command(w, c, command("message.edit", first.messageId!, "changed"), "stale", first.revision), /REVISION_CONFLICT/);
  const edit = await client.command(w, c, command("message.edit", first.messageId!, "changed"), "edit", second.revision);
  assert.deepEqual(await client.command(w, c, command("message.edit", first.messageId!, "changed"), "edit", second.revision), edit);
  const after = api.store.read(w, c).transport!.messages;
  assert.equal(after.length, 2); assert.equal(after[0].id, source.id); assert.equal(after[0].sequence, source.sequence);
  assert.equal(after[0].createdAt, source.createdAt); assert.deepEqual(after[0].addressedParticipantIds, source.addressedParticipantIds);
  assert.equal(after[0].text, "changed"); assert.equal(after[0].intentStatus, "pending");
  await api.start({ instanceId: "restart" } as any);
  const restarted = api.store.read(w, c); assert.equal(restarted.transport!.messages[0].text, "changed"); assert.equal(restarted.transport!.queue.frozen, true);
}));

test("cancelled queue head no longer blocks later classification or member dispatch", () => fixture(async ({ api, client, w, c }) => {
  const first = await client.submitIntent(w, c, "cancel me"), next = await client.submitIntent(w, c, "keep me");
  const before = await client.show(w, c);
  await client.command(w, c, command("message.cancel", first.messageId!), "cancel", before.revision);
  const called: string[] = [], executor = new ConversationExecutor(api, { async run(input) { called.push(input.turn.messageId); return {state:"succeeded",text:"answer",code:null,unspawned:false,startedAt:null,endedAt:null}; } }, { async classify(value, id, text) { return chat(value,id,text); } });
  try { await executor.tick(); await executor.idle(); await executor.tick(); await executor.idle(); assert.deepEqual(called, [next.messageId]); }
  finally { await executor.stop(); }
  assert.equal(api.store.read(w,c).transport!.messages[0].status,"cancelled");
}));

test("edit during classification fences its late proposal and classifies the new text", () => fixture(async ({ api, client, w, c }) => {
  let release!: () => void; const held = new Promise<void>(resolve => {release=resolve;}); const texts: string[]=[];
  const dispatch = new ConversationIntentDispatch(api,{async classify(value,id,text) {texts.push(text); if(texts.length===1)await held; return {...chat(value,id,text),kind:"work.create"};}});
  try {
    const sent=await client.submitIntent(w,c,"old text"); await dispatch.tick(await api.snapshot());
    const before=await client.show(w,c); await client.command(w,c,command("message.edit",sent.messageId!,"new text"),"edit",before.revision);
    release(); await dispatch.idle(); let value=api.store.read(w,c);
    assert.equal(value.work?.length??0,0); assert.equal(value.transport!.messages[0].intentStatus,"pending");
    assert.equal(value.transport!.messages[0].classificationAttempts![0].state,"failed");
    await dispatch.tick(await api.snapshot()); await dispatch.idle(); value=api.store.read(w,c);
    assert.deepEqual(texts,["old text","new text"]); assert.equal(value.work![0].goal.request,"new text");
  } finally {release();await dispatch.stop();}
}));

test("queued changes reject a frozen member turn and preserve original text", () => fixture(async ({api,client,w,c})=>{
  const sent=await client.send(w,c,"already starting"),value=api.store.read(w,c);
  commitConversationIntent(value,chat(value,sent.messageId!,"already starting"));
  freezeConversationTurn(value,sent.messageId!,value.primaryParticipantId); value.revision++; await api.store.save(value,value.revision-1);
  for(const kind of ["message.edit","message.cancel"])await assert.rejects(client.command(w,c,command(kind,sent.messageId!,kind==="message.edit"?"bad":undefined),kind,value.revision),/MESSAGE_ALREADY_STARTED/);
  assert.equal(api.store.read(w,c).transport!.messages[0].text,"already starting");
}));

test("an untouched queued work request can be edited and cancelled without leaving runnable work",()=>fixture(async({api,client,w,c})=>{
  const sent=await client.command(w,c,{kind:"work.create",text:"old task"},"task",0); let value=await client.show(w,c); const workId=value.work![0].goal.id;
  await client.command(w,c,command("message.edit",sent.messageId!,"new task"),"edit",value.revision); value=await client.show(w,c);
  assert.equal(value.work![0].goal.id,workId); assert.equal(api.store.read(w,c).work![0].goal.request,"new task");
  await client.command(w,c,command("message.cancel",sent.messageId!),"cancel",value.revision);
  const after=api.store.read(w,c); assert.equal(after.work![0].goal.state,"cancelled"); assert.equal(after.transport!.messages[0].status,"cancelled");
}));

test("cancelling an active classifier aborts it and retains its failure evidence",()=>fixture(async({api,client,w,c})=>{
  let aborted=false;
  const dispatch=new ConversationIntentDispatch(api,{classify(value,id,text,ids,signal){return new Promise((resolve,reject)=>signal!.addEventListener("abort",()=>{aborted=true;reject(new Error("INTENT_CLASSIFIER_CANCELLED"));},{once:true}));}});
  const sent=await client.submitIntent(w,c,"cancel classification"); await dispatch.tick(await api.snapshot()); const value=await client.show(w,c);
  await client.command(w,c,command("message.cancel",sent.messageId!),"cancel",value.revision); await dispatch.tick(await api.snapshot()); await dispatch.idle();
  assert.equal(aborted,true); const after=api.store.read(w,c).transport!.messages[0]; assert.equal(after.status,"cancelled"); assert.equal(after.classificationAttempts![0].state,"failed"); await dispatch.stop();
}));

test("a queue edit that wins the turn-claim race is reclassified before member execution", () => fixture(async ({api,client,w,c}) => {
  const sent = await client.submitIntent(w,c,"original");
  await api.update(w,c,value => { const m=value.transport!.messages[0]; m.intentStatus="classified"; m.intentKind="chat"; },"fixture");
  const originalUpdate = api.update.bind(api); let edited=false; const seen:string[]=[];
  api.update = (async (workspaceId:string,conversationId:string,operation:any,kind:string,payload:any) => {
    if (kind === "turn.prepared" && !edited) { edited=true; const current=await client.show(w,c); await client.command(w,c,{kind:"message.edit",messageId:sent.messageId!,text:"changed"},"edit-race",current.revision); }
    return originalUpdate(workspaceId,conversationId,operation,kind,payload);
  }) as typeof api.update;
  const executor = new ConversationExecutor(api,{async run(input){seen.push(input.context.messages.find(m=>m.id===sent.messageId)!.text);return {state:"succeeded",text:"ok",code:null,unspawned:false,startedAt:null,endedAt:null};}},{async classify(value,id,text){return chat(value,id,text);}});
  try {
    await executor.tick(); await executor.idle(); assert.deepEqual(seen,[]);
    const queued=api.store.read(w,c).transport!.messages[0]; assert.equal(queued.intentStatus,"pending"); assert.equal(queued.deliveries?.length??0,0);
    await executor.tick(); await executor.idle(); await executor.tick(); await executor.idle(); assert.deepEqual(seen,["changed"]);
  } finally {await executor.stop();}
}));

test("cancelled messages stay cancelled across an interrupted classifier restart and leave future context",()=>fixture(async({api,client,w,c})=>{
  const sent=await client.submitIntent(w,c,"cancel this text"), value=api.store.read(w,c);
  value.transport!.messages[0].intentStatus="classifying";
  value.transport!.messages[0].intentClaim={id:"claim",revision:value.revision,startedAt:new Date().toISOString()};
  value.transport!.messages[0].classificationAttempts=[{id:"claim",state:"running",code:null,startedAt:new Date().toISOString(),endedAt:null}];
  value.revision++; await api.store.save(value,value.revision-1);
  await client.command(w,c,{kind:"message.cancel",messageId:sent.messageId!},"cancel-restart",value.revision);
  await api.start({instanceId:"next-owner"}); const restarted=api.store.read(w,c), message=restarted.transport!.messages[0];
  assert.equal(message.status,"cancelled"); assert.equal(message.classificationAttempts![0].state,"failed");
  assert.equal(conversationContext(restarted,restarted.primaryParticipantId).messages.some(m=>m.id===sent.messageId),false);
}));

test("an unknown classifier after cancel freezes the queue and survives restart without replay",()=>fixture(async({api,client,w,c})=>{
  let reject!: (error:Error)=>void; const dispatch=new ConversationIntentDispatch(api,{classify(){return new Promise((_,fail)=>{reject=fail;});}});
  const sent=await client.submitIntent(w,c,"unknown cancellation"); await dispatch.tick(await api.snapshot()); let value=await client.show(w,c);
  await client.command(w,c,{kind:"message.cancel",messageId:sent.messageId!},"cancel-unknown",value.revision);
  reject(new Error("INTENT_CLASSIFIER_EXECUTION_UNKNOWN")); await dispatch.idle();
  await api.start({instanceId:"unknown-restart"}); value=await client.show(w,c);
  assert.equal(value.transport!.messages[0].status,"cancelled"); assert.equal(value.transport!.messages[0].classificationAttempts![0].state,"unknown");
  await assert.rejects(client.command(w,c,{kind:"resume"},"resume-unknown",value.revision),/WAITING_RECONCILE/);
  let calls=0; const restarted=new ConversationIntentDispatch(api,{async classify(v,id,text){calls++;return chat(v,id,text);}});
  await restarted.tick(await api.snapshot()); assert.equal(calls,0); await assert.rejects(restarted.stop(),/WAITING_RECONCILE/); await assert.rejects(dispatch.stop(),/WAITING_RECONCILE/);
}));

test("editing a natural-language work origin cancels the untouched work and classifies the replacement",()=>fixture(async({api,client,w,c})=>{
  const sent=await client.submitIntent(w,c,"build a feature");
  await api.update(w,c,value=>commitConversationIntent(value,{...chat(value,sent.messageId!,"build a feature"),kind:"work.create"}),"fixture");
  let current=await client.show(w,c);const old=current.work![0].goal.id;
  await client.command(w,c,{kind:"message.edit",messageId:sent.messageId!,text:"what is this?"},"edit-natural-work",current.revision);
  let value=api.store.read(w,c);assert.equal(value.work![0].goal.state,"cancelled");assert.equal(value.transport!.messages[0].intentStatus,"pending");
  const dispatch=new ConversationIntentDispatch(api,{async classify(v,id,text){return chat(v,id,text);}});
  await dispatch.tick(await api.snapshot());await dispatch.idle();value=api.store.read(w,c);
  assert.equal(value.transport!.messages[0].intentKind,"chat");assert.equal(value.transport!.messages[0].workItemId,undefined);assert.equal(value.work!.filter(w=>w.goal.state!=="cancelled").length,0);assert.equal(value.work![0].goal.id,old);await dispatch.stop();
}));

test("withdrawal of the last unconsumed supplement restores the waiting or acceptance state",()=>fixture(async({api,client,w,c})=>{
  for(const state of ["waiting_user","ready_for_user"] as const)for(const kind of ["message.edit","message.cancel"] as const){
    const value=api.store.read(w,c),origin=await client.command(w,c,{kind:"work.create",text:"origin"},`origin-${state}-${kind}`,value.revision);
    const workId=api.store.read(w,c).transport!.messages.find(m=>m.id===origin.messageId)!.workItemId!;
    await api.update(w,c,v=>{v.work!.find(w=>w.goal.id===workId)!.goal.state=state;v.transport!.messages.find(m=>m.id===origin.messageId)!.status="succeeded";},"fixture");
    const supplement=await client.submitIntent(w,c,"supplement");
    await api.update(w,c,v=>commitConversationIntent(v,{...chat(v,supplement.messageId!,"supplement"),kind:"work.update",targetWorkItemId:workId}),"fixture");
    let current=await client.show(w,c);assert.equal(current.work!.find(w=>w.goal.id===workId)!.goal.state,"active");
    await client.command(w,c,command(kind,supplement.messageId!,kind==="message.edit"?"different":undefined),`withdraw-${state}-${kind}`,current.revision);
    assert.equal(api.store.read(w,c).work!.find(w=>w.goal.id===workId)!.goal.state,state);
  }
}));

test("an unconsumed control proposal remains cancellable after its target work ends",()=>fixture(async({api,client,w,c})=>{
  const origin=await client.command(w,c,{kind:"work.create",text:"target"},"target",0),workId=api.store.read(w,c).transport!.messages[0].workItemId!;
  const sent=await client.submitIntent(w,c,"cancel target");
  await api.update(w,c,v=>{commitConversationIntent(v,{...chat(v,sent.messageId!,"cancel target"),kind:"control",action:"work.cancel",targetWorkItemId:workId});v.work![0].goal.state="completed";},"fixture");
  const current=await client.show(w,c);await client.command(w,c,{kind:"message.cancel",messageId:sent.messageId!},"cancel-proposal",current.revision);
  const after=api.store.read(w,c);assert.equal(after.transport!.messages.find(m=>m.id===sent.messageId)!.status,"cancelled");assert.equal(after.work![0].goal.state,"completed");
}));

test("queue timeouts preserve all explicit retry attempts without pretending the classifier ran",()=>fixture(async({api,client,w,c})=>{
  const sent=await client.submitIntent(w,c,"wait for a slot");
  for(let i=0;i<5;i++){
    await api.update(w,c,v=>{const m=v.transport!.messages[0];m.status="failed";m.intentStatus="failed";m.intentFailureCode="INTENT_CLASSIFIER_QUEUE_TIMEOUT";},"intent.failed",{messageId:sent.messageId,code:"INTENT_CLASSIFIER_QUEUE_TIMEOUT"});
    const current=await client.show(w,c);await client.command(w,c,{kind:"intent.resolve",messageId:sent.messageId!,decision:"retry_classification"},`wait-retry-${i}`,current.revision);
    assert.equal(api.store.read(w,c).transport!.messages[0].classificationAttempts?.length??0,0);
  }
}));
