import assert from "node:assert/strict";
import test from "node:test";
import { conversationSlashCommands, insertConversationSlash, parseConversationComposer } from "../apps/studio-web/src/features/workspaces/composer.js";
const view: any = { id: "c", workspaceId: "w", primaryParticipantId: "a", primaryRevision: 2, revision: 4, participants: [{ id: "a", name: "A", enabled: true }, { id: "b", name: "B", enabled: true }], work: [{ goal: { id: "old", title: "historical work", state: "active", revision: 3 } }], executions: [{ id: "x", rootMessageId: "m", ownerParticipantId: "a", revision: 1, state: "active", delegations: [] }] };

test("slash controls act on the conversation or an explicit message execution without choosing a task", () => {
  assert.equal(insertConversationSlash("暂停"), "/暂停 ");
  assert.equal(insertConversationSlash("进度", "/"), "/进度 ");
  assert.equal(insertConversationSlash("进度", "preserve draft"), "/进度 preserve draft");
  assert.deepEqual(parseConversationComposer("/暂停", view), { type: "command", command: { kind: "pause" } });
  assert.deepEqual(parseConversationComposer("/暂停 @A", view), { type: "command", command: { kind: "execution.control", executionId: "x", action: "pause", expectedExecutionRevision: 1 } });
  assert.equal(parseConversationComposer("/进度", view).type, "progress");
  assert.ok(!conversationSlashCommands.some(item => ["交办", "补充", "采纳", "转交", "复核"].includes(item)));
});
test("ordinary text, mentions and old draft shortcuts send directly without creating WorkItems", () => {
  for (const text of ["@B write a report", "/交办 @B write a report", "/补充 @B write a report"]) {
    assert.deepEqual(parseConversationComposer(text, view), { type: "command", command: { kind: "send", text: "write a report", participantIds: ["b"], attachmentIds: [], routingVersion: 1, expectedPrimaryRevision: 2 } });
  }
  assert.equal(view.primaryParticipantId, "a");
  assert.deepEqual(parseConversationComposer("/主 @B", view), { type: "command", command: { kind: "primary.set", targetParticipantId: "b", expectedPrimaryRevision: 2 } });
  for (const text of ["/tmp/project --option", "```\n/取消\n```", "请暂停并总结"]) {
    const parsed = parseConversationComposer(text, view);
    if (parsed.type !== "command" || parsed.command.kind !== "send") assert.fail("must remain a normal message");
    assert.equal(parsed.command.text, text);
  }
});
test("execution cancellation is explicit, ambiguous targets refuse and continue is not a second slash entry", () => {
  const cancel = parseConversationComposer("/取消", view); assert.equal(cancel.type, "command");
  if (cancel.type === "command") { assert.ok(cancel.confirm); assert.equal(cancel.command.kind, "execution.control"); }
  assert.throws(() => parseConversationComposer("/取消", { ...view, executions: [...view.executions, { ...view.executions[0], id: "other" }] }), /原消息旁/);
  const continueText = parseConversationComposer("/继续 @A", { ...view, executions: [{ ...view.executions[0], state: "waiting", waitingReason: "budget" }] });
  assert.equal(continueText.type, "command"); if (continueText.type === "command") assert.equal(continueText.command.kind, "send");
});
