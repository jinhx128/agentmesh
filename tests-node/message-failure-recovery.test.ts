import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RoomStore } from '../packages/runtime/src/member-sessions/store.js';
import { RoomService } from '../packages/runtime/src/member-sessions/service.js';
import { RoomScheduler } from '../packages/runtime/src/rooms/scheduler.js';
import { RoomInvocationRunner } from '../packages/runtime/src/invocations/room.js';
import * as evidence from '../packages/runtime/src/rooms/evidence.js';
async function setup(t:any){
  const workspace=realpathSync(mkdtempSync(path.join(tmpdir(),'message-failure-'))),output=path.join(workspace,'output');mkdirSync(output);t.after(()=>rmSync(workspace,{recursive:true,force:true}));
  const configPath=path.join(workspace,'config.toml');writeFileSync(configPath,'schema_version=1\n');
  const store=new RoomStore(workspace),service=new RoomService(store),created=await service.createRoom({title:'failure',outputPath:output,members:[{agentId:'absent',name:'A',role:'coordinator',responsibility:'answer'}]});
  const roomId=created.room.id,send=(command:any,idempotencyKey=randomUUID())=>service.applyRoomCommand(roomId,{idempotencyKey,goalId:null,goalGeneration:null,command},{kind:'user'});
  const message=await send({type:'message.send',to:created.members[0].id,body:'please answer'}),scheduler=new RoomScheduler(service),actor=(await scheduler.claimNext(roomId))!;
  await assert.rejects(new RoomInvocationRunner(service,{configPath}).startTurn(roomId,actor,{timeoutMs:1000}));
  return{store,service,roomId,send,scheduler,actor,configPath,messageId:message.receipt.entityId!,memberId:created.members[0].id};
}
test('preflight failure records a safe actionable code and links the receiving attempt, not the author turn',async t=>{
  const f=await setup(t),read=Reflect.get(evidence,'readMessageDeliveryEvidence');assert.equal(typeof read,'function');
  const result=read(f.store,f.roomId,f.messageId);assert.equal(result.attempts.length,1);assert.equal(result.attempts[0].attemptId,f.actor.attemptId);assert.equal(result.canRetry,true);assert.equal(result.code,'configuration');
});
test('an explicit unspawned retry creates exactly one new turn while preserving the failed attempt',async t=>{
  const f=await setup(t),command={type:'turn.retry',turnId:f.actor.turnId,expectedEpoch:f.actor.epoch};
  const [a,b]=await Promise.all([f.send(command),f.send(command)]);assert.equal(a.receipt.status,'accepted');assert.equal(b.receipt.status,'accepted');assert.equal(a.receipt.entityId,b.receipt.entityId);
  const state=f.store.read(f.roomId);assert.equal(state.turns.length,2);assert.equal(state.turns[0].state,'failed');assert.equal(state.turns[1].state,'queued');assert.equal(state.turns[1].attemptId===f.actor.attemptId,false);
  const waiting=(evidence as any).readMessageDeliveryEvidence(f.store,f.roomId,f.messageId);assert.equal(waiting.code,'queued');assert.equal(waiting.canRetry,false);
  const promoted=await f.scheduler.promoteQueued(f.roomId,state.turns[1].id,state.turns[1].epoch);assert.ok(promoted);assert.equal(f.store.read(f.roomId).messages[0].deliveryState,'claimed');
});
test('a failed attempt without proven preflight safety cannot be retried by this shortcut',async t=>{
  const f=await setup(t);
  await f.store.transact(f.roomId,{idempotencyKey:randomUUID(),commandHash:'a'.repeat(64)},state=>{delete(state.turns[0] as any).preflightFailure;return{events:[],receipt:{status:'accepted',entityId:null,entityRevision:null,reason:'fixture'}};});
  const response=await f.send({type:'turn.retry',turnId:f.actor.turnId,expectedEpoch:f.actor.epoch});assert.equal(response.receipt.status,'rejected');assert.equal(f.store.read(f.roomId).turns.length,1);
});

test('retry chains stop after three explicit retries and never erase original diagnostics',async t=>{
  const f=await setup(t);let prior=f.actor;
  for(let i=0;i<3;i++){
    const response=await f.send({type:'turn.retry',turnId:prior.turnId,expectedEpoch:prior.epoch});assert.equal(response.receipt.status,'accepted');
    const turn=f.store.read(f.roomId).turns.find(t=>t.id===response.receipt.entityId)!;
    prior=(await f.scheduler.promoteQueued(f.roomId,turn.id,turn.epoch))!;assert.ok(prior);
    await assert.rejects(new RoomInvocationRunner(f.service,{configPath:f.configPath}).startTurn(f.roomId,prior,{timeoutMs:1000}));
  }
  const denied=await f.send({type:'turn.retry',turnId:prior.turnId,expectedEpoch:prior.epoch});assert.equal(denied.receipt.status,'rejected');assert.match(denied.receipt.reason,/3次/);
  const delivery=(evidence as any).readMessageDeliveryEvidence(f.store,f.roomId,f.messageId);assert.equal(delivery.canRetry,false);assert.match(delivery.reason,/3次/);
  assert.equal(f.store.read(f.roomId).turns.length,4);assert.equal(f.store.read(f.roomId).turns[0].preflightFailure?.code,'configuration');
});
test('unknown-start failure cannot become a safe retry merely because no PID was captured',async t=>{
  const f=await setup(t);
  await f.store.transact(f.roomId,{idempotencyKey:randomUUID(),commandHash:'b'.repeat(64)},state=>{state.turns[0].preflightFailure={code:'preflight',unspawned:false};state.turns[0].state='interrupted';state.turns[0].interruptionReason='unknown spawn';return{events:[],receipt:{status:'accepted',entityId:null,entityRevision:null,reason:'fixture'}};});
  const view=(evidence as any).readMessageDeliveryEvidence(f.store,f.roomId,f.messageId);assert.equal(view.canRetry,false);
  const response=await f.send({type:'turn.retry',turnId:f.actor.turnId,expectedEpoch:f.actor.epoch});assert.equal(response.receipt.status,'rejected');
});

test('resource and capability preparation failures are classified without storing raw diagnostics',async t=>{
  const f=await setup(t);
  const runner=new RoomInvocationRunner(f.service,{configPath:f.configPath}) as any;
  for(const [code,error] of [['resource','invocation resource is busy; claim=private'],['capability','成员配置、CLI 或能力证据已变化，需要重新探针']]){
    const request=await f.send({type:'turn.retry',turnId:f.store.read(f.roomId).turns.at(-1)!.id,expectedEpoch:1});assert.equal(request.receipt.status,'accepted');
    const turn=f.store.read(f.roomId).turns.at(-1)!,actor=await f.scheduler.promoteQueued(f.roomId,turn.id,turn.epoch);assert.ok(actor);
    await runner.failBeforeSpawn(f.roomId,actor,null,{bytes:error.length,hash:'a'.repeat(64)},true,error);
    const view=(evidence as any).readMessageDeliveryEvidence(f.store,f.roomId,f.messageId);assert.equal(view.code,code);assert.equal(view.canRetry,true);assert.equal(JSON.stringify(view).includes('claim=private'),false);
  }
});

test('delivery retry eligibility follows disabled member and archived conversation state',async t=>{
  const f=await setup(t);
  await f.store.transact(f.roomId,{idempotencyKey:randomUUID(),commandHash:'c'.repeat(64)},state=>{state.room.state='archived';return{events:[],receipt:{status:'accepted',entityId:null,entityRevision:null,reason:'fixture'}};});
  const view=(evidence as any).readMessageDeliveryEvidence(f.store,f.roomId,f.messageId);assert.equal(view.canRetry,false);assert.match(view.reason,/关闭/);
});
