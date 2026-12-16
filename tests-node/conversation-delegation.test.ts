import assert from "node:assert/strict";
import test from "node:test";
import { ConversationSchema, type ConversationIntentProposal } from "@agentmesh/core";
import { commitConversationIntent } from "../packages/runtime/src/conversations/intent-routing.js";
import { applyConversationWorkActions, scheduleConversationTasks, settleConversationTask } from "../packages/runtime/src/conversations/delegation.js";
import { prepareWorkMessage } from "../packages/runtime/src/conversations/work-state.js";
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

test("a failed step stays failed, the work stays active and the coordinator is asked once",()=>{
 const {value,work,turn}=fixture();value.turns![0].state="succeeded";value.transport!.messages[0].status="succeeded";
 applyConversationWorkActions(value,turn,[action("research","b")],"root-result");scheduleConversationTasks(value);
 settleConversationTask(value,{...turn,id:"b-turn",participantId:"b",taskId:"research",taskRevision:0},"failed",null,undefined,"timeout");
 const task=work.tasks.find(task=>task.id==="research")!;
 assert.equal(task.state,"failed");assert.equal(work.goal.state,"active");assert.equal(work.pendingControl,undefined);
 scheduleConversationTasks(value);
 const notice=value.transport!.messages.at(-1)!;
 assert.deepEqual(notice.addressedParticipantIds,["a"]);assert.equal(notice.taskId,undefined);assert.equal(notice.workItemId,work.goal.id);
 assert.match(notice.text,/执行失败：timeout/);assert.match(notice.text,/task\.rework/);
 assert.equal(work.taskInputs!.research.failure!.noticeMessageId,notice.id);
 // The coordinator answered without reworking it: the work now waits for the user instead of dying.
 notice.status="succeeded";scheduleConversationTasks(value);
 assert.equal(work.goal.state,"waiting_user");assert.equal(task.nextStep,"步骤失败，等待用户处理");
});

test("a failed step can be reworked onto another owner, including the coordinator",()=>{
 const {value,work,turn}=fixture();value.turns![0].state="succeeded";value.transport!.messages[0].status="succeeded";
 applyConversationWorkActions(value,turn,[action("research","b")],"root-result");scheduleConversationTasks(value);
 settleConversationTask(value,{...turn,id:"b-turn",participantId:"b",taskId:"research",taskRevision:0},"failed",null,undefined,"timeout");
 const failed=work.tasks.find(task=>task.id==="research")!;assert.equal(failed.revision,1);
 assert.throws(()=>applyConversationWorkActions(value,turn,[{kind:"task.rework",taskId:"research",request:"retry",expectedTaskRevision:0}],"coord"),/REWORK/);
 assert.throws(()=>applyConversationWorkActions(value,turn,[{kind:"task.rework",taskId:"research",request:"retry",ownerParticipantId:"missing"}],"coord"),/PARTICIPANT/);
 applyConversationWorkActions(value,turn,[{kind:"task.rework",taskId:"research",request:"take it over",ownerParticipantId:"a",expectedTaskRevision:1}],"coord-result");
 const task=work.tasks.find(task=>task.id==="research")!;
 assert.equal(task.ownerId,"a");assert.equal(task.state,"ready");assert.equal(work.taskInputs!.research.failure,undefined);
 scheduleConversationTasks(value);
 const dispatch=value.transport!.messages.at(-1)!;
 assert.deepEqual(dispatch.addressedParticipantIds,["a"]);assert.equal(work.taskInputs!.research.dispatchMessageId,dispatch.id);
});

test("a failed review keeps the submitted result and the rework repeats only the review",()=>{
 const {value,work,turn}=fixture();value.turns![0].state="succeeded";value.transport!.messages[0].status="succeeded";
 applyConversationWorkActions(value,turn,[{...action("draft","b"),reviewerParticipantId:"c"}],"root-result");
 const b={...turn,id:"b-turn",participantId:"b",taskId:"draft",taskRevision:0};
 settleConversationTask(value,b,"succeeded","b-result",{text:"draft",disposition:"done",actions:[]});scheduleConversationTasks(value);
 const result=work.taskInputs!.draft.resultMessageId;
 settleConversationTask(value,{...b,id:"review",participantId:"c",taskRevision:1,reviewTask:true},"failed",null,undefined,"PROVIDER_FAILED");
 assert.equal(work.tasks.find(task=>task.id==="draft")!.state,"in_review");assert.equal(work.goal.state,"active");assert.equal(work.taskInputs!.draft.failure!.stage,"review");
 assert.equal(work.taskInputs!.draft.resultMessageId,result,"the submitted result is kept");
 scheduleConversationTasks(value);
 assert.equal(work.taskInputs!.draft.failure!.noticeMessageId,value.transport!.messages.at(-1)!.id);
 assert.equal(value.transport!.messages.at(-1)!.addressedParticipantIds[0],"a");
 applyConversationWorkActions(value,turn,[{kind:"task.rework",taskId:"draft",request:"review again"}],"coord-result");
 assert.equal(work.tasks.find(task=>task.id==="draft")!.state,"in_review");assert.equal(work.taskInputs!.draft.resultMessageId,result);
 scheduleConversationTasks(value);
 const review=value.transport!.messages.at(-1)!;
 assert.deepEqual(review.addressedParticipantIds,["c"]);assert.equal(review.reviewTask,true);
});

test("a failed step cannot spend the calls reserved for the closing summary",()=>{
 const {value,work}=fixture();value.turns![0].state="succeeded";value.transport!.messages[0].status="succeeded";
 const dispatch={id:"task-message",sequence:2,text:"do it",addressedParticipantIds:["b"],primaryRevision:0,status:"queued" as const,workItemId:work.goal.id,taskId:"research"};
 value.transport!.messages.push(dispatch);
 work.tasks.push({id:"research",goalId:work.goal.id,revision:0,title:"research",ownerId:"b",reviewerId:null,reviewBaselineRevision:0,stale:false,
   criteria:["c"],required:true,waiver:null,acceptance:null,state:"ready",suspended:false,dependsOn:[],waitingOn:[],priority:1,nextStep:null});
 work.taskInputs={research:{request:"do it",parentTaskId:null,inputMessageIds:[],resultMessageId:null,depth:1,dispatchMessageId:dispatch.id}};
 work.closingMessageId="closing";
 work.goal.budget.maxCalls=8;work.goal.budget.reservedClosingCalls=1;work.goal.budget.chargedCalls=7;
 assert.throws(()=>prepareWorkMessage(value,dispatch),/BUDGET/);
 const closing={...dispatch,id:"closing",taskId:undefined,addressedParticipantIds:["a"]};
 value.transport!.messages.push(closing);work.goal.budget.chargedCalls=7;
 assert.equal(prepareWorkMessage(value,closing),true,"the closing call may spend the reserve");
});
