import assert from "node:assert/strict";
import test from "node:test";
import { ConversationSchema, type ConversationIntentProposal } from "@agentmesh/core";
import { commitConversationIntent } from "../packages/runtime/src/conversations/intent-routing.js";
import { applyConversationWorkActions, scheduleConversationTasks, settleConversationTask } from "../packages/runtime/src/conversations/delegation.js";
import { applyMemberControl, freezeConversationTurn } from "../packages/runtime/src/conversations/lifecycle.js";
const profile={toolId:"claude-code-cli",model:"test",reasoningEffort:"none"};
function fixture(){const value=ConversationSchema.parse({schemaVersion:1,id:"c",workspaceId:"w",title:"work",state:"active",primaryParticipantId:"a",primaryRevision:0,participants:["a","b","c"].map(id=>({id,profileId:"p",name:id,responsibility:"work",enabled:true,joinedSequence:0,leftSequence:null,sessionEpoch:1,configHash:"a".repeat(64),toolId:profile.toolId,profile,configRevision:0})),historyGrants:[],providerSessionBindings:[],executionRootId:null,executionEpoch:1,revision:0,transport:{queue:{frozen:false,reason:"none",ownerInstanceId:"owner"},messages:[{id:"m1",sequence:1,text:"Produce a report",addressedParticipantIds:["a"],primaryRevision:0,status:"queued",intentStatus:"pending"}],events:[],receipts:[]}});const proposal:ConversationIntentProposal={messageId:"m1",kind:"work.create",participantIds:["a"],targetWorkItemId:null,title:"report",request:"report",explanation:"request",ambiguity:"none",proposedSteps:[]};commitConversationIntent(value,proposal);const turn=freezeConversationTurn(value,"m1","a");value.turns![0].inputMessageIds=["m1"];return{value,work:value.work![0],turn:value.turns![0]};}
const action=(id:string,ownerParticipantId:string,dependsOn:string[]=[])=>({kind:"task.delegate" as const,id,ownerParticipantId,title:id,request:`Produce ${id}`,dependsOn});

test("delegation builds one canonical dependency graph and ready siblings dispatch to their actual owners",()=>{
 const {value,work,turn}=fixture();applyConversationWorkActions(value,turn,[action("research","b"),action("review","c",["research"])],"result-a");
 scheduleConversationTasks(value);const internal=value.transport!.messages.filter(message=>message.internal);assert.equal(internal.length,1);assert.deepEqual(internal[0].addressedParticipantIds,["b"]);assert.equal(work.tasks.find(task=>task.id==="review")!.state,"waiting_dependency");
 const research=work.tasks.find(task=>task.id==="research")!;research.state="done";work.taskInputs![research.id].resultMessageId="b-result";scheduleConversationTasks(value);
 assert.deepEqual(value.transport!.messages.filter(message=>message.internal).at(-1)!.addressedParticipantIds,["c"]);
});
test("dependency cycles and cross-work references are rejected atomically",()=>{
 const {value,work,turn}=fixture();assert.throws(()=>applyConversationWorkActions(value,turn,[action("one","b",["two"]),action("two","c",["one"])],"r"),/CYCLE/);assert.equal(work.tasks.length,1);
 assert.throws(()=>applyConversationWorkActions(value,turn,[action("one","b",["other-work-task"])],"r"),/DEPENDENCY/);assert.equal(work.tasks.length,1);
});
test("only the current coordinator or bound task owner may delegate and depth/call budgets stop chains",()=>{
 const {value,work,turn}=fixture();work.authority.authorityRevision++;
 assert.throws(()=>applyConversationWorkActions(value,turn,[action("one","b")],"r"),/AUTHORITY/);
 work.authority.authorityRevision=0;work.goal.budget.chargedCalls=work.goal.budget.maxCalls-1;
 assert.throws(()=>applyConversationWorkActions(value,turn,[action("one","b")],"r"),/BUDGET/);
 work.goal.budget.chargedCalls=1;applyConversationWorkActions(value,turn,[action("one","b")],"r");
 work.taskInputs!["one"].depth=3;
 const bound={...turn,participantId:"b",taskId:"one",taskRevision:0};assert.throws(()=>applyConversationWorkActions(value,bound,[action("two","c")],"r"),/DEPTH/);
});

test("review is bound to the designated reviewer and changes requested require coordinator rework",()=>{
 const {value,work,turn}=fixture();applyConversationWorkActions(value,turn,[{...action("draft","b"),reviewerParticipantId:"c"}],"root-result");
 const b={...turn,id:"b-turn",participantId:"b",taskId:"draft",taskRevision:0};settleConversationTask(value,b,"succeeded","b-result",{text:"draft",disposition:"done",actions:[]});
 assert.equal(work.tasks.find(task=>task.id==="draft")!.state,"in_review");scheduleConversationTasks(value);
 const message=value.transport!.messages.find(message=>message.reviewTask)!;assert.deepEqual(message.addressedParticipantIds,["c"]);
 const review={...b,id:"review",participantId:"c",taskRevision:1,reviewTask:true};
 assert.throws(()=>settleConversationTask(value,{...review,participantId:"a"},"succeeded","bad",{text:"pass",disposition:"done",actions:[],review:"pass"}),/OWNERSHIP/);
 settleConversationTask(value,review,"succeeded","review-result",{text:"revise",disposition:"done",actions:[],review:"changes_requested"});
 assert.equal(work.tasks.find(task=>task.id==="draft")!.state,"needs_revision");
 applyConversationWorkActions(value,turn,[{kind:"task.rework",taskId:"draft",request:"Address the review"}],"coord-result");
 assert.equal(work.tasks.find(task=>task.id==="draft")!.state,"ready");assert.equal(work.taskInputs!["draft"].resultMessageId,null);
});

test("explicit handoff fences the old coordinator while an unrelated bound execution task may finish",()=>{
 const {value,work,turn}=fixture();applyConversationWorkActions(value,turn,[action("draft","b")],"r");
 value.turns![0].state="succeeded";value.transport!.messages[0].status="succeeded";value.transport!.messages[0].deliveries![0].state="succeeded";
 applyMemberControl(value,{kind:"work.handoff",workItemId:work.goal.id,targetParticipantId:"c",expectedAuthorityRevision:0,reason:"explicit transfer"},"handoff");
 assert.equal(work.authority.coordinatorParticipantId,"c");assert.equal(work.tasks.find(task=>task.id==="draft")!.ownerId,"b");
 assert.throws(()=>applyConversationWorkActions(value,turn,[action("late","b")],"late-r"),/AUTHORITY/);
 settleConversationTask(value,{...turn,id:"b-turn",participantId:"b",taskId:"draft",taskRevision:0},"succeeded","b-result",{text:"done",disposition:"done",actions:[]});
 assert.equal(work.tasks.find(task=>task.id==="draft")!.state,"done");
});
