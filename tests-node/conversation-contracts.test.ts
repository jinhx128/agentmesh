import assert from "node:assert/strict";
import test from "node:test";
import { ConversationSchema, CreateConversationInputSchema, WorkItemSchema, projectWorkItem, assertConversationCreation, assertHistoryGrantExpansion, assertWorkAuthorityChange, assertWorkItemScope } from "@agentmesh/core";
const participant=(id:string)=>({id,profileId:id,name:id,responsibility:'work',enabled:true,joinedSequence:0,leftSequence:null,sessionEpoch:1,configHash:null});
test('single and team creation enforce initial participant count while later state is unified',()=>{
  assert.doesNotThrow(()=>assertConversationCreation({workspaceId:'ws',title:'one',mode:'single',primaryParticipantIndex:0,participants:[{profileId:'a',name:'A',responsibility:'work'}]}));
  assert.throws(()=>assertConversationCreation({workspaceId:'ws',title:'bad',mode:'single',primaryParticipantIndex:0,participants:[{profileId:'a',name:'A',responsibility:'work'},{profileId:'b',name:'B',responsibility:'review'}]}),/exactly one/);
  assert.throws(()=>assertConversationCreation({workspaceId:'ws',title:'bad',mode:'team',primaryParticipantIndex:0,participants:[{profileId:'a',name:'A',responsibility:'work'}]}),/at least two/);
  assert.doesNotThrow(()=>assertConversationCreation({workspaceId:'ws',title:'reuse',mode:'team',primaryParticipantIndex:0,participants:[{profileId:'a',name:'A plan',responsibility:'plan'},{profileId:'a',name:'A review',responsibility:'review'}]}));
});
test('conversation participants no longer require a responsibility field',()=>{
  assert.doesNotThrow(()=>assertConversationCreation({workspaceId:'ws',title:'without role text',mode:'single',primaryParticipantIndex:0,participants:[{profileId:'a',name:'A'}]}));
});
test('conversation primary and participant grants are scoped and validated',()=>{
  const value=ConversationSchema.parse({schemaVersion:1,id:'c',workspaceId:'ws',title:'task',state:'active',primaryParticipantId:'a',primaryRevision:0,participants:[participant('a'),participant('b')],historyGrants:[],providerSessionBindings:[],executionRootId:null,executionEpoch:1,revision:0});
  assert.equal(value.participants.length,2);assert.throws(()=>ConversationSchema.parse({...value,primaryParticipantId:'missing'}),/primary/);
});
test('work item separates current primary from per-work coordinator authority',()=>{
  const item=WorkItemSchema.parse({id:'g',conversationId:'c',originMessageId:null,presentation:'lightweight',ownerParticipantId:'a',coordinatorParticipantId:'b',authorityRevision:2,budgetRevision:0});assert.equal(item.coordinatorParticipantId,'b');
  const conversation=ConversationSchema.parse({schemaVersion:1,id:'c',workspaceId:'ws',title:'task',state:'active',primaryParticipantId:'a',primaryRevision:0,participants:[participant('a'),participant('b')],historyGrants:[],providerSessionBindings:[],executionRootId:null,executionEpoch:1,revision:0});assert.doesNotThrow(()=>assertWorkItemScope(item,conversation));assert.throws(()=>assertWorkItemScope({...item,conversationId:'other'},conversation),/another/);
  assert.equal(WorkItemSchema.safeParse({...item,goalId:'different'}).success,false);assert.equal(Object.hasOwn(item,'goalId'),false);
  assert.equal(WorkItemSchema.safeParse({...item,state:'paused'}).success,false);assert.equal(projectWorkItem({id:'g',state:'active'},item).state,'active');assert.throws(()=>projectWorkItem({id:'other',state:'paused'},item),/canonical goal|goal identity/i);
});

test('history grants expand only within the same recipient epoch',()=>{
  const base={id:'g1',conversationId:'c',recipientParticipantId:'a',boundarySequence:2,selectedMessageIds:['m1'],summaryRef:null,sourceRefs:['s1'],scopeRevision:1,createdBy:'user' as const,epoch:1};
  assert.doesNotThrow(()=>assertHistoryGrantExpansion(base,{...base,id:'g2',boundarySequence:3,selectedMessageIds:['m1','m2'],sourceRefs:['s1','s2'],scopeRevision:2}));
  assert.throws(()=>assertHistoryGrantExpansion(base,{...base,id:'g2',scopeRevision:2,selectedMessageIds:[],sourceRefs:[]}),/shrink|contain|grant/);
});
test('work authority changes require current work scope, enabled target, and an exact next revision',()=>{
  const work=WorkItemSchema.parse({id:'w',conversationId:'c',originMessageId:null,presentation:'lightweight',ownerParticipantId:'a',coordinatorParticipantId:'a',authorityRevision:2,budgetRevision:0});
  const conversation=ConversationSchema.parse({schemaVersion:1,id:'c',workspaceId:'ws',title:'task',state:'active',primaryParticipantId:'a',primaryRevision:0,participants:[participant('a'),participant('b')],historyGrants:[],providerSessionBindings:[],executionRootId:null,executionEpoch:1,revision:0});
  const change={workItemId:'w',fromCoordinatorParticipantId:'a',toCoordinatorParticipantId:'b',expectedAuthorityRevision:2,reason:'handoff',requestId:'r'};
  assert.doesNotThrow(()=>assertWorkAuthorityChange(change,work,conversation));assert.throws(()=>assertWorkAuthorityChange(change,work,conversation,4),/advance/);
  assert.throws(()=>assertWorkAuthorityChange({...change,workItemId:'other'},work,conversation),/another work item/);assert.throws(()=>assertWorkAuthorityChange({...change,toCoordinatorParticipantId:'missing'},work,conversation),/enabled/);
});

test('conversation stores channel-specific provider bindings with stable cwd identity',()=>{
  const binding={workspaceId:'ws',conversationId:'c',participantId:'a',channel:'control',epoch:1,profileHash:'a'.repeat(64),cwdPath:'/tmp/agentmesh-control-a',cwdDev:1,cwdIno:2,executionRootId:null};
  const value={schemaVersion:1,id:'c',workspaceId:'ws',title:'task',state:'active',primaryParticipantId:'a',primaryRevision:0,participants:[{...participant('a'),configHash:'a'.repeat(64)}],historyGrants:[],providerSessionBindings:[binding],executionRootId:null,executionEpoch:1,revision:0};
  assert.doesNotThrow(()=>ConversationSchema.parse(value));assert.equal(ConversationSchema.safeParse({...value,providerSessionBindings:[{...binding,channel:'other'}]}).success,false);assert.equal(ConversationSchema.safeParse({...value,providerSessionBindings:[{...binding,cwdPath:'relative'}]}).success,false);assert.equal(ConversationSchema.safeParse({...value,providerSessionBindings:[{...binding,profileHash:'b'.repeat(64)}]}).success,false);assert.equal(ConversationSchema.safeParse({...value,providerSessionBindings:[binding,binding]}).success,false);
});

test('conversation contract rejects a history grant whose sequence crosses participant join or leave',()=>{
  const base={schemaVersion:1,id:'c',workspaceId:'ws',title:'task',state:'active' as const,primaryParticipantId:'a',primaryRevision:0,participants:[{id:'a',profileId:'a',name:'A',responsibility:'work',enabled:false,joinedSequence:5,leftSequence:6,sessionEpoch:2,configHash:null}],historyGrants:[],providerSessionBindings:[],executionRootId:null,executionEpoch:1,revision:10};
  const grant={id:'g',conversationId:'c',recipientParticipantId:'a',boundarySequence:7,selectedMessageIds:['m'],summaryRef:null,sourceRefs:[],scopeRevision:1,createdBy:'user' as const,epoch:2};
  const current={...base,primaryParticipantId:'primary',participants:[participant('primary'),{...base.participants[0]}]};
  assert.equal(ConversationSchema.safeParse(current).success,true);
  assert.equal(ConversationSchema.safeParse({...current,historyGrants:[{...grant,boundarySequence:5}]}).success,true);
  assert.equal(ConversationSchema.safeParse({...current,historyGrants:[grant]}).success,false);
  assert.equal(ConversationSchema.safeParse({...current,historyGrants:[{...grant,boundarySequence:4}]}).success,false);
});

 test('participant limit applies to enabled members while retaining departed identities',()=>{
 const retired=Array.from({length:32},(_,i)=>({...participant('old'+i),enabled:false,leftSequence:1}));
 const c={schemaVersion:1,id:'c',workspaceId:'ws',title:'work',state:'active',primaryParticipantId:'a',primaryRevision:0,participants:[participant('a'),...retired],historyGrants:[],providerSessionBindings:[],executionRootId:null,executionEpoch:1,revision:0};
 assert.equal(ConversationSchema.safeParse(c).success,true);
 assert.equal(ConversationSchema.safeParse({...c,participants:[participant('a'),...Array.from({length:32},(_,i)=>participant('new'+i))]}).success,false);
 });
 test('same-profile creation selects an unambiguous participant index',()=>{
 const input={workspaceId:'ws',title:'work',mode:'team' as const,primaryParticipantIndex:1,participants:[{profileId:'a',name:'Planner',responsibility:'plan'},{profileId:'a',name:'Reviewer',responsibility:'review'}]};
 assert.equal(CreateConversationInputSchema.safeParse(input).success,true);
 assert.equal(CreateConversationInputSchema.safeParse({...input,primaryParticipantIndex:2}).success,false);
 });
