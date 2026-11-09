import assert from "node:assert/strict";
import test from "node:test";
import { ConversationSchema, type ConversationIntentProposal } from "@agentmesh/core";
import { commitConversationIntent } from "../packages/runtime/src/conversations/intent-routing.js";

const member = (id: string) => ({ id, profileId: "direct", name: id.toUpperCase(), responsibility: "work", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, configHash: null });
function fixture() {
  return ConversationSchema.parse({ schemaVersion: 1, id: "c", workspaceId: "w", title: "t", state: "active", primaryParticipantId: "a", primaryRevision: 0, participants: [member("a"), member("b"), member("c")], historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0,
    transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "owner" }, messages: [{ id: "m1", sequence: 1, text: "Produce a report", addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued", intentStatus: "pending" }], events: [], receipts: [] } });
}
const proposal = (messageId = "m1", overrides: Partial<ConversationIntentProposal> = {}): ConversationIntentProposal => ({ messageId, kind: "work.create", participantIds: ["a"], targetWorkItemId: null, title: "report", request: "Produce a report", explanation: "explicit request", ambiguity: "none", proposedSteps: [], ...overrides });

test("origin message identity is the only work creation key, changed model kinds cannot apply twice", () => {
  const value = fixture(); commitConversationIntent(value, proposal()); const goal = value.work![0].goal.id;
  commitConversationIntent(value, proposal("m1", { kind: "chat" }));
  assert.equal(value.work!.length, 1); assert.equal(value.transport!.messages[0].workItemId, goal);
  assert.equal(value.work![0].authority.coordinatorParticipantId, "a");
});

test("switching primary cannot reroute a message accepted before classification", () => {
  const value = fixture(); value.primaryParticipantId = "b"; value.primaryRevision++;
  commitConversationIntent(value, proposal()); assert.equal(value.work![0].authority.coordinatorParticipantId, "a");
  assert.deepEqual(value.transport!.messages[0].addressedParticipantIds, ["a"]);
});

test("supplements route to existing coordinator with a persisted pending receipt and terminal-first choice", () => {
  const value = fixture(); commitConversationIntent(value, proposal()); const work = value.work![0];
  value.primaryParticipantId = "b";
  value.transport!.messages.push({ id: "m2", sequence: 2, text: "add citations", addressedParticipantIds: ["b"], primaryRevision: 1, status: "queued", intentStatus: "pending" });
  commitConversationIntent(value, proposal("m2", { kind: "work.update", participantIds: ["b"], targetWorkItemId: work.goal.id }));
  assert.deepEqual(value.transport!.messages[1].addressedParticipantIds, ["b"]);
  assert.deepEqual(value.transport!.messages[1].effectiveParticipantIds, ["a"]);
  assert.equal(work.supplements![0].state, "pending");
  work.goal.state = "cancelled";
  value.transport!.messages.push({ id: "m3", sequence: 3, text: "add tables", addressedParticipantIds: ["b"], primaryRevision: 1, status: "queued", intentStatus: "pending" });
  commitConversationIntent(value, proposal("m3", { kind: "work.update", participantIds: ["b"], targetWorkItemId: work.goal.id }));
  assert.equal(value.transport!.messages[2].intentStatus, "needs_user_choice"); assert.equal(work.supplements!.length, 1);
});

test("another member's paused work does not queue new work and structured progress calls no member", () => {
  const value = fixture(); commitConversationIntent(value, proposal()); value.work![0].goal.state = "paused";
  value.transport!.messages.push({ id: "m2", sequence: 2, text: "second report", addressedParticipantIds: ["b"], primaryRevision: 0, status: "queued", intentStatus: "pending" });
  commitConversationIntent(value, proposal("m2", { participantIds: ["b"] }));
  assert.equal(value.work![1].goal.state, "active");
  value.transport!.messages.push({ id: "m3", sequence: 3, text: "progress", addressedParticipantIds: ["b"], primaryRevision: 0, status: "queued", intentStatus: "pending" });
  commitConversationIntent(value, proposal("m3", { kind: "control", action: "work.progress", targetWorkItemId: value.work![0].goal.id }));
  assert.equal(value.transport!.messages[2].status, "succeeded"); assert.equal(value.turns?.length ?? 0, 0);
});

test("model candidates must be enabled and runtime alone supplies request text and primary authority", () => {
  const value = fixture(); value.participants[1].enabled = false; value.participants[1].leftSequence = 0;
  assert.throws(() => commitConversationIntent(value, proposal("m1", { participantIds: ["b"] })), /RECIPIENT/);
  assert.equal(value.work?.length ?? 0, 0);
});
