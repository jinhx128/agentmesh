import assert from "node:assert/strict";
import test from "node:test";
import { ConversationSchema } from "@agentmesh/core";
import { freezeConversationTurn } from "../packages/runtime/src/conversations/lifecycle.js";
import { conversationContext } from "../packages/runtime/src/conversations/context.js";
import { conversationPrompt } from "../packages/runtime/src/conversations/prompt.js";

test("current request is distinct from historical data and cannot bypass the visible input snapshot", () => {
  const value = ConversationSchema.parse({ schemaVersion: 1, id: "c", workspaceId: "w", title: "t", state: "active", primaryParticipantId: "a", primaryRevision: 0,
    participants: [{ id: "a", profileId: "direct", name: "A", responsibility: "answer", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, toolId: "claude-code-cli", configHash: "a".repeat(64), configRevision: 0, profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } }], historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0,
    transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "owner" }, messages: [{ id: "old", sequence: 1, text: "chosen drink: tea", addressedParticipantIds: ["a"], primaryRevision: 0, status: "succeeded" }, { id: "current", sequence: 2, text: "What drink did I choose?", addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued" }], events: [], receipts: [] } });
  const turn = freezeConversationTurn(value, "current", "a"), context = conversationContext(value, "a"), prompt = conversationPrompt(value, turn, context);
  assert.equal(prompt.split("Current user request:\n").at(-1), "What drink did I choose?");
  assert.ok(prompt.includes("chosen drink: tea"));
  assert.throws(() => conversationPrompt(value, turn, { ...context, messages: context.messages.filter(message => message.id !== "current") }), /HISTORY_SCOPE_DENIED/);
});

test("required current request remains in a bounded context window", () => {
  const value = ConversationSchema.parse({ schemaVersion: 1, id: "c", workspaceId: "w", title: "t", state: "active", primaryParticipantId: "a", primaryRevision: 0,
    participants: [{ id: "a", profileId: "direct", name: "A", responsibility: "answer", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, configHash: null }], historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0,
    transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "owner" }, messages: [{ id: "old", sequence: 1, text: "x".repeat(65536), addressedParticipantIds: ["a"], primaryRevision: 0, status: "succeeded" }, { id: "current", sequence: 2, text: "current request", addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued" }], events: [], receipts: [] } });
  const context = conversationContext(value, "a", 128 * 1024, "current"); assert.equal(context.messages.at(-1)?.id, "current"); assert.ok(context.inputMessageIds.includes("current"));
});

test("conversation prompt does not add the removed responsibility concept", () => {
  const value = ConversationSchema.parse({ schemaVersion: 1, id: "c", workspaceId: "w", title: "t", state: "active", primaryParticipantId: "a", primaryRevision: 0,
    participants: [{ id: "a", profileId: "direct", name: "A", responsibility: "旧职责不应进入提示", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, toolId: "claude-code-cli", configHash: "a".repeat(64), configRevision: 0, profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } }], historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0,
    transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "owner" }, messages: [{ id: "current", sequence: 1, text: "hello", addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued" }], events: [], receipts: [] } });
  const turn = freezeConversationTurn(value, "current", "a");
  const prompt = conversationPrompt(value, turn, conversationContext(value, "a"));
  assert.doesNotMatch(prompt, /旧职责不应进入提示|responsibility/);
});
