import assert from "node:assert/strict";
import test from "node:test";
import { ConversationSchema, CreateConversationInputSchema, WorkItemSchema, assertConversationCreation, assertHistoryGrantExpansion, assertWorkAuthorityChange, assertWorkItemScope } from "@agentmesh/core";
const participant=(id:string)=>({id,profileId:id,name:id,responsibility:'work',enabled:true,joinedSequence:0,leftSequence:null,sessionEpoch:1,configHash:null});
test('single and team creation enforce initial participant count while later state is unified',()=>{
  assert.doesNotThrow(()=>assertConversationCreation({workspaceId:'ws',title:'one',mode:'single',primaryProfileId:'a',participants:[{profileId:'a',name:'A',responsibility:'work'}]}));
  assert.throws(()=>assertConversationCreation({workspaceId:'ws',title:'bad',mode:'single',primaryProfileId:'a',participants:[{profileId:'a',name:'A',responsibility:'work'},{profileId:'b',name:'B',responsibility:'review'}]}),/exactly one/);
  assert.throws(()=>assertConversationCreation({workspaceId:'ws',title:'bad',mode:'team',primaryProfileId:'a',participants:[{profileId:'a',name:'A',responsibility:'work'}]}),/at least two/);
  assert.doesNotThrow(()=>assertConversationCreation({workspaceId:'ws',title:'reuse',mode:'team',primaryProfileId:'a',participants:[{profileId:'a',name:'A plan',responsibility:'plan'},{profileId:'a',name:'A review',responsibility:'review'}]}));
});
test('conversation primary and participant grants are scoped and validated',()=>{
  const value=ConversationSchema.parse({schemaVersion:1,id:'c',workspaceId:'ws',title:'task',state:'active',primaryParticipantId:'a',primaryRevision:0,participants:[participant('a'),participant('b')],historyGrants:[],executionRootId:null,executionEpoch:1,revision:0});
  assert.equal(value.participants.length,2);assert.throws(()=>ConversationSchema.parse({...value,primaryParticipantId:'missing'}),/primary/);
});
test('work item separates current primary from per-work coordinator authority',()=>{
  const item=WorkItemSchema.parse({id:'w',conversationId:'c',originMessageId:null,presentation:'lightweight',ownerParticipantId:'a',coordinatorParticipantId:'b',authorityRevision:2,status:'running',goalId:'g',budgetRevision:0});assert.equal(item.coordinatorParticipantId,'b');
  const conversation=ConversationSchema.parse({schemaVersion:1,id:'c',workspaceId:'ws',title:'task',state:'active',primaryParticipantId:'a',primaryRevision:0,participants:[participant('a'),participant('b')],historyGrants:[],executionRootId:null,executionEpoch:1,revision:0});assert.doesNotThrow(()=>assertWorkItemScope(item,conversation));assert.throws(()=>assertWorkItemScope({...item,conversationId:'other'},conversation),/another/);
});

test('history grants expand only within the same recipient epoch',()=>{
  const base={id:'g1',conversationId:'c',recipientParticipantId:'a',boundarySequence:2,selectedMessageIds:['m1'],summaryRef:null,sourceRefs:['s1'],scopeRevision:1,createdBy:'user' as const,epoch:1};
  assert.doesNotThrow(()=>assertHistoryGrantExpansion(base,{...base,id:'g2',boundarySequence:3,selectedMessageIds:['m1','m2'],sourceRefs:['s1','s2'],scopeRevision:2}));
  assert.throws(()=>assertHistoryGrantExpansion(base,{...base,id:'g2',scopeRevision:2,selectedMessageIds:[],sourceRefs:[]}),/shrink|contain|grant/);
});
test('work authority CAS requires exact next revision',()=>{const change={workItemId:'w',fromCoordinatorParticipantId:'a',toCoordinatorParticipantId:'b',expectedAuthorityRevision:2,reason:'handoff',requestId:'r'};assert.doesNotThrow(()=>assertWorkAuthorityChange(change,'a',2));assert.throws(()=>assertWorkAuthorityChange(change,'a',2,4),/advance/);});

test('conversation contract rejects a history grant whose sequence crosses participant join or leave',()=>{
  const base={schemaVersion:1,id:'c',workspaceId:'ws',title:'task',state:'active' as const,primaryParticipantId:'a',primaryRevision:0,participants:[{id:'a',profileId:'a',name:'A',responsibility:'work',enabled:false,joinedSequence:5,leftSequence:6,sessionEpoch:2,configHash:null}],historyGrants:[],executionRootId:null,executionEpoch:1,revision:10};
  const grant={id:'g',conversationId:'c',recipientParticipantId:'a',boundarySequence:7,selectedMessageIds:['m'],summaryRef:null,sourceRefs:[],scopeRevision:1,createdBy:'user' as const,epoch:2};
  const current={...base,participants:[{...base.participants[0]}]};
  assert.equal(ConversationSchema.safeParse({...current,historyGrants:[grant]}).success,false);
  assert.equal(ConversationSchema.safeParse({...current,historyGrants:[{...grant,boundarySequence:4}]}).success,false);
});
