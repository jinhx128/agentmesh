import assert from "node:assert/strict";
import test from "node:test";
import { ConversationSchema, type ConversationIntentProposal } from "@agentmesh/core";
import { commitConversationIntent } from "../packages/runtime/src/conversations/intent-routing.js";
import { prepareWorkMessage, settleWorkTurn } from "../packages/runtime/src/conversations/work-state.js";
import { freezeConversationTurn } from "../packages/runtime/src/conversations/lifecycle.js";
import { applyWorkControl, settleWorkControl } from "../packages/runtime/src/conversations/work-controls.js";
const profile = { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" };
function fixture() { return ConversationSchema.parse({ schemaVersion: 1, id: "c", workspaceId: "w", title: "t", state: "active", primaryParticipantId: "a", primaryRevision: 0,
 participants: ["a", "b"].map(id => ({ id, profileId: "p", name: id, responsibility: "work", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, configHash: "a".repeat(64), profile, toolId: profile.toolId, configRevision: 0 })),
 historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0, transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "owner" }, messages: [{ id: "m1", sequence: 1, text: "report", addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued", intentStatus: "pending" }], events: [], receipts: [] } }); }
const p = (messageId: string, kind: "work.create" | "work.update", target: string | null = null): ConversationIntentProposal => ({ messageId, kind, targetWorkItemId: target, participantIds: ["a"], title: "report", request: "report", ambiguity: "none", explanation: "explicit", proposedSteps: [] });
test("a late pending supplement prevents old output from completing work and is consumed by the next committed turn", () => {
 const value = fixture(); commitConversationIntent(value, p("m1", "work.create")); const work = value.work![0];
 assert.equal(prepareWorkMessage(value, value.transport!.messages[0]), true); const first = freezeConversationTurn(value, "m1", "a");
 value.transport!.messages.push({ id: "m2", sequence: 2, text: "add a chart", addressedParticipantIds: ["b"], primaryRevision: 1, status: "queued", intentStatus: "pending" });
 commitConversationIntent(value, p("m2", "work.update", work.goal.id)); value.turns![0].state = "succeeded"; value.transport!.messages[0].status = "succeeded"; value.transport!.messages[0].deliveries![0].state = "succeeded";
 settleWorkTurn(value, value.turns![0], "succeeded", "out1"); assert.equal(work.goal.state, "active"); assert.equal(work.supplements![0].state, "pending");
 assert.equal(prepareWorkMessage(value, value.transport!.messages[1]), true); const next = freezeConversationTurn(value, "m2", "a");
 assert.deepEqual(next.supplementIds, [work.supplements![0].id]); value.turns![1].state = "succeeded";
 settleWorkTurn(value, value.turns![1], "succeeded", "out2"); assert.equal(work.supplements![0].state, "consumed"); assert.equal(work.supplements![0].consumedTurnId, next.id); assert.equal(work.goal.state, "completed");
});
test("failure leaves supplements undelivered, and a paused work keeps its queue without creating a member turn", () => {
 const value = fixture(); commitConversationIntent(value, p("m1", "work.create")); const work = value.work![0]; work.goal.state = "paused";
 assert.equal(prepareWorkMessage(value, value.transport!.messages[0]), false); assert.equal(value.turns?.length ?? 0, 0);
 work.goal.state = "active"; prepareWorkMessage(value, value.transport!.messages[0]); freezeConversationTurn(value, "m1", "a");
 value.transport!.messages.push({ id: "m2", sequence: 2, text: "add chart", addressedParticipantIds: ["b"], primaryRevision: 1, status: "queued", intentStatus: "pending" }); commitConversationIntent(value, p("m2", "work.update", work.goal.id));
 settleWorkTurn(value, value.turns![0], "failed", null); assert.equal(work.goal.state, "failed"); assert.equal(work.supplements![0].state, "undelivered");
});
test("explicit cancellation waits for a running turn and then marks pending supplements undelivered", () => {
 const value=fixture();commitConversationIntent(value,p("m1","work.create"));const work=value.work![0];prepareWorkMessage(value,value.transport!.messages[0]);freezeConversationTurn(value,"m1","a");
 value.transport!.messages.push({id:"m2",sequence:2,text:"supplement",addressedParticipantIds:["b"],primaryRevision:1,status:"queued",intentStatus:"pending"});commitConversationIntent(value,p("m2","work.update",work.goal.id));
 applyWorkControl(value,{kind:"work.control",workItemId:work.goal.id,action:"cancel",expectedAuthorityRevision:0,expectedWorkRevision:work.goal.revision});
 assert.equal(work.goal.state,"active");assert.equal(work.pendingControl?.kind,"cancel");value.turns![0].state="cancelled";settleWorkControl(value,work.goal.id);
 assert.equal(work.goal.state,"cancelled");assert.equal(work.supplements![0].state,"undelivered");
});

test("a supplement to a waiting or awaiting-acceptance work becomes deliverable while an explicit pause stays frozen", () => {
  for (const state of ["waiting_user", "ready_for_user", "paused"] as const) {
    const value = fixture(); commitConversationIntent(value, p("m1", "work.create")); const work = value.work![0];
    value.transport!.messages[0].status = "succeeded"; work.goal.state = state;
    value.transport!.messages.push({ id: "m2", sequence: 2, text: "revise the conclusion", addressedParticipantIds: ["b"], primaryRevision: 0, status: "queued", intentStatus: "pending" });
    commitConversationIntent(value, p("m2", "work.update", work.goal.id));
    assert.equal(work.goal.state, state === "paused" ? "paused" : "active");
    assert.equal(prepareWorkMessage(value, value.transport!.messages[1]), state !== "paused");
    assert.equal(work.supplements![0].state, "pending");
  }
});
