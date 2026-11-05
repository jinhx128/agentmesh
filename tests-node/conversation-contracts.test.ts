import assert from "node:assert/strict";
import test from "node:test";
import { ConversationSchema, CreateConversationInputSchema, WorkItemSchema, assertConversationCreation } from "@agentmesh/core";
const participant=(id:string)=>({id,profileId:id,name:id,responsibility:'work',enabled:true,joinedSequence:0,leftSequence:null,sessionEpoch:1,configHash:null});
test('single and team creation enforce initial participant count while later state is unified',()=>{
  assert.doesNotThrow(()=>assertConversationCreation({workspaceId:'ws',title:'one',mode:'single',primaryProfileId:'a',participants:[{profileId:'a',name:'A',responsibility:'work'}]}));
  assert.throws(()=>assertConversationCreation({workspaceId:'ws',title:'bad',mode:'single',primaryProfileId:'a',participants:[{profileId:'a',name:'A',responsibility:'work'},{profileId:'b',name:'B',responsibility:'review'}]}),/exactly one/);
  assert.throws(()=>assertConversationCreation({workspaceId:'ws',title:'bad',mode:'team',primaryProfileId:'a',participants:[{profileId:'a',name:'A',responsibility:'work'}]}),/at least two/);
});
test('conversation primary and participant grants are scoped and validated',()=>{
  const value=ConversationSchema.parse({schemaVersion:1,id:'c',workspaceId:'ws',title:'task',state:'active',primaryParticipantId:'a',primaryRevision:0,participants:[participant('a'),participant('b')],historyGrants:[],executionRootId:null,executionEpoch:1,revision:0});
  assert.equal(value.participants.length,2);assert.throws(()=>ConversationSchema.parse({...value,primaryParticipantId:'missing'}),/primary/);
});
test('work item separates current primary from per-work coordinator authority',()=>{
  const item=WorkItemSchema.parse({id:'w',conversationId:'c',originMessageId:null,presentation:'lightweight',ownerParticipantId:'a',coordinatorParticipantId:'b',authorityRevision:2,status:'running',goalId:'g',budgetRevision:0});assert.equal(item.coordinatorParticipantId,'b');
});
