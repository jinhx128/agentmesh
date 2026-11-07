import assert from "node:assert/strict";
import test from "node:test";
import { ConversationSchema, type ConversationIntentProposal } from "@agentmesh/core";
import { commitConversationIntent } from "../packages/runtime/src/conversations/intent-routing.js";
import { applyWorkControl, settleWorkControl } from "../packages/runtime/src/conversations/work-controls.js";
import { freezeConversationTurn } from "../packages/runtime/src/conversations/lifecycle.js";
import { prepareWorkMessage } from "../packages/runtime/src/conversations/work-state.js";

function fixture() {
  const profile = { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" };
  const value = ConversationSchema.parse({ schemaVersion: 1, id: "c", workspaceId: "w", title: "controls", state: "active", primaryParticipantId: "a", primaryRevision: 0,
    participants: [{ id: "a", profileId: "p", name: "A", responsibility: "work", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, configHash: "a".repeat(64), profile, toolId: profile.toolId, configRevision: 0 }], historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0,
    transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "owner" }, messages: [{ id: "origin", sequence: 1, text: "write report", addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued", intentStatus: "pending" }], events: [], receipts: [] } });
  commitConversationIntent(value, { messageId: "origin", kind: "work.create", participantIds: ["a"], targetWorkItemId: null, title: "report", request: "write report", explanation: "fixture", ambiguity: "none", proposedSteps: [] });
  return value;
}
const proposal = (messageId: string, workItemId: string, action: ConversationIntentProposal["action"]): ConversationIntentProposal => ({ messageId, kind: "control", action, targetWorkItemId: workItemId, participantIds: ["a"], title: "control", request: "control", ambiguity: "none", explanation: "explicit target", proposedSteps: [] });

test("natural language pause requests the same safe stop as structured pause while a work turn is running", () => {
  const value = fixture(), work = value.work![0];
  freezeConversationTurn(value, "origin", "a");
  value.transport!.messages.push({ id: "pause", sequence: 2, text: "暂停这个工作", addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued", intentStatus: "pending" });
  commitConversationIntent(value, proposal("pause", work.goal.id, "work.pause"));
  assert.equal(work.pendingControl?.kind, "pause");
  assert.equal(value.transport!.messages[1].status, "succeeded");
  assert.equal(work.goal.state, "active");
  value.turns![0].state = "cancelled";
  settleWorkControl(value, work.goal.id);
  assert.equal(work.goal.state, "paused");
});

test("explicit resume after a committed wait queues one authorized continuation without replaying the old turn", () => {
  const value = fixture(), work = value.work![0];
  value.transport!.messages[0].status = "succeeded";
  value.transport!.messages.push({ id: "result", sequence: 2, text: "waiting for your confirmation", senderParticipantId: "a", addressedParticipantIds: ["a"], primaryRevision: 0, status: "succeeded", inputMessageIds: ["origin"] });
  work.goal.state = "waiting_user"; work.resultMessageId = "result";
  const command = () => ({ kind: "work.control" as const, workItemId: work.goal.id, action: "resume" as const, expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: 0 });
  applyWorkControl(value, command());
  const queued = value.transport!.messages.filter(message => message.status === "queued");
  assert.equal(queued.length, 1);
  assert.notEqual(queued[0].id, "origin");
  assert.deepEqual(queued[0].inputMessageIds, ["origin", "result"]);
  assert.equal(prepareWorkMessage(value, queued[0]), true);
  applyWorkControl(value, command());
  assert.equal(value.transport!.messages.filter(message => message.status === "queued").length, 1);
  assert.equal(work.goal.budget.chargedCalls, 0);
});

test("summarizing terminal work uses an authorized discussion without reopening its goal", () => {
  const value = fixture(), work = value.work![0];
  value.transport!.messages[0].status = "succeeded";
  value.transport!.messages.push({ id: "result", sequence: 2, text: "delivered report", senderParticipantId: "a", addressedParticipantIds: ["a"], primaryRevision: 0, status: "succeeded", inputMessageIds: ["origin"] });
  work.goal.state = "completed"; work.resultMessageId = "result";
  value.transport!.messages.push({ id: "summary", sequence: 3, text: "总结这个工作", addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued", intentStatus: "pending" });
  commitConversationIntent(value, proposal("summary", work.goal.id, "work.summary"));
  const message = value.transport!.messages[2];
  assert.equal(message.intentStatus, "classified");
  assert.equal(message.workItemId ?? null, null);
  assert.equal(message.status, "queued");
  assert.ok(message.inputMessageIds?.includes("result"));
  assert.equal(work.goal.state, "completed");
});
