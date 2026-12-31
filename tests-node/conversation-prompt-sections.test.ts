import assert from "node:assert/strict";
import { testExecutionBudget } from "./helpers/execution-budget.js";
import test from "node:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Conversation } from "@agentmesh/core";
import { buildConversationPrompt, PROTOCOL_REFRESH_TURNS } from "../packages/runtime/src/conversations/prompt.js";
import { conversationContext } from "../packages/runtime/src/conversations/context.js";
import { ConversationContextDelivery } from "../packages/runtime/src/conversations/context-delivery.js";
import { RoomMemberSessionStore } from "../packages/runtime/src/member-sessions/member-session.js";
import type { ConversationTurn } from "../packages/runtime/src/conversations/executor.js";
import { roundActivity } from "../apps/studio-web/src/features/workspaces/round-activity.js";

const execution = (extra: Record<string, unknown> = {}) => ({ id: "x", rootMessageId: "root", ownerParticipantId: "lead", revision: 1, state: "running",
  budget: testExecutionBudget(2, 8, 0, 300000, "lead", { coordinated: true, members: ["lead", "child"] }), closingMessageId: null,
  delegations: [{ id: "d", ownerParticipantId: "child", state: "running", dependsOn: [] }], ...extra });
function conversation(extra: Record<string, unknown> = {}): any {
  return { id: "c", workspaceId: "w", participants: [{ id: "lead", name: "gpt", enabled: true }, { id: "child", name: "claude", enabled: true, toolId: "claude-code-cli" }],
    executions: [execution()], executionRoot: { kind: "source" },
    transport: { messages: [{ id: "root", sequence: 1, text: "推荐打野", addressedParticipantIds: ["lead", "child"], routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "lead" } },
      { id: "dispatch", sequence: 2, text: "给出两个候选", addressedParticipantIds: ["child"], executionId: "x" }, { id: "close", sequence: 3, text: "汇总", addressedParticipantIds: ["lead"], executionId: "x" }], events: [] }, ...extra };
}
const context = (messageId: string, extra: Record<string, unknown> = {}): any => ({ messages: [{ id: messageId, sequence: 9, text: "当前请求" }], inputMessageIds: [messageId], bytes: 1, omittedCount: 0, requestStates: [], omittedStateCount: 0, ...extra });
const turn = (extra: Record<string, unknown>): ConversationTurn => ({ id: "t", participantId: "lead", channel: "control", epoch: 1, messageId: "root", executionId: "x", permissionMode: "workspace-write", ...extra } as any);

test("each kind of turn gets only the instructions it can use", () => {
  const value = conversation();
  const lead = buildConversationPrompt(value, turn({}), context("root"));
  assert.match(lead.text, /Delegation actions:/); assert.match(lead.text, /Participants: .*"tool":.*"permission":/); assert.match(lead.text, /You are the only coordinator/);
  assert.match(lead.text, /delivered to every member allowed to read them/, "the coordinator leaves attached files to the members who receive them");
  assert.match(lead.text, /with your own tools\. Permission: /); assert.match(lead.text, /Remaining coordinator calls: 4/);
  assert.doesNotMatch(lead.text, /Review Gate \(w-9d94d0db\)/, "conversation coordinators keep member delegation instead of replacing participation with a workflow");
  assert.match(lead.text, /Never invoke provider CLIs such as `codex exec` or `claude -p` directly/, "coordinators use AgentMesh instead of provider CLIs");

  const child = buildConversationPrompt(value, turn({ participantId: "child", messageId: "dispatch", delegationId: "d" }), context("dispatch"));
  assert.doesNotMatch(child.text, /Delegation actions:|Participants:|Delegations:|You are the only coordinator|Remaining coordinator calls|Review Gate \(w-9d94d0db\)/);
  assert.match(child.text, /Remaining calls for this member: 2/);
  assert.match(child.text, /plain Markdown, without JSON/); assert.match(child.text, /Lead with your conclusion/);
  assert.match(child.text, /with your own tools\. Permission: /, "a delegated step may still need to change files");

  const closingValue = conversation({ executions: [execution({ closingMessageId: "close" })] });
  const closing = buildConversationPrompt(closingValue, turn({ messageId: "close" }), context("close"));
  assert.doesNotMatch(closing.text, /Delegation actions:|You are the only coordinator|"permission":|Review Gate \(w-9d94d0db\)/);
  assert.match(closing.text, /coordinationSummary/); assert.match(closing.text, /Participants: \[\{"id":"lead","name":"gpt"\}/);
  // The closing request carries each member's assignment, result and state; the graph and the budget reminder would repeat it.
  assert.doesNotMatch(closing.text, /Delegations:|reserve one final summary call/);
  assert.match(closing.text, /about 800 to 1200 characters/);

  const review = buildConversationPrompt(value, turn({ participantId: "child", messageId: "dispatch", delegationId: "d", reviewTask: true }), context("dispatch"));
  assert.match(review.text, /"review":"pass" or "changes_requested"/); assert.doesNotMatch(review.text, /plain Markdown|Delegation actions:/);

  // History reading and material notes appear only when something was left out or attached.
  assert.doesNotMatch(lead.text, /History read tool|TEXT_PROVIDED contains file text/);
  assert.match(buildConversationPrompt(value, turn({}), context("root", { omittedCount: 3 })).text, /History read tool: .*48KiB per page/);
  assert.match(buildConversationPrompt(value, turn({}), context("root"), new Set(), { materials: true }).text, /TEXT_PROVIDED contains file text/);
});

test("auto participation prompts default complex work to collaborators and limit the roster to candidates", () => {
  const value = conversation();
  value.transport.messages[0].routing = { ...value.transport.messages[0].routing, coordinatorAutoParticipation: true };
  value.participants.push({ id: "outsider", name: "outsider", enabled: true });
  const prompt = buildConversationPrompt(value, turn({}), context("root"));
  assert.match(prompt.text, /Candidate participants/);
  assert.match(prompt.text, /default to involving at least one independent contributor/);
  assert.match(prompt.text, /Delegate early, before completing your own research/);
  assert.match(prompt.text, /Follow-up messages inherit the original task's goal, constraints and complexity/);
  assert.match(prompt.text, /Before answering alone, re-check the default delegation guidance/);
  const roster = prompt.text.match(/Participants: (\[.*?\])\nDelegations:/)?.[1] ?? "";
  assert.match(roster, /"id":"lead"/); assert.match(roster, /"id":"child"/);
  assert.doesNotMatch(roster, /"outsider"/, "auto rounds only list frozen candidates and the coordinator as possible owners");
  const nonAuto = conversation();
  nonAuto.participants.push({ id: "outsider", name: "outsider", enabled: true });
  assert.match(buildConversationPrompt(nonAuto, turn({}), context("root")).text, /"id":"outsider"/);
});

test("a session that already has a block is reminded of it instead of receiving it again", () => {
  const value = conversation(), first = buildConversationPrompt(value, turn({}), context("root"));
  assert.ok(first.sections.some(key => key.startsWith("coordinator:")) && first.sections.some(key => key.startsWith("delegation:")));
  const sent = new Map(first.sections.map(key => [key, 0]));
  const second = buildConversationPrompt(value, turn({}), context("root"), new Set(), { protocol: { sent, turns: 1 } });
  assert.deepEqual(second.sections, []);
  assert.doesNotMatch(second.text, /Delegation actions:|You are the only coordinator/);
  assert.match(second.text, /already given earlier in this session still apply: .*delegation:/);
  // What changes per call is always restated.
  assert.match(second.text, /Permission: workspace-write\. You may change files/); assert.match(second.text, /You work in /);
  assert.match(second.text, /Remaining coordinator calls: 4/); assert.match(second.text, /Reply JSON/); assert.match(second.text, /Current user request:\n当前请求$/);
  // A block is sent again after the refresh window, or when its text changes (another key).
  assert.deepEqual(buildConversationPrompt(value, turn({}), context("root"), new Set(), { protocol: { sent, turns: PROTOCOL_REFRESH_TURNS } }).sections.sort(), [...first.sections].sort());
  const renamed = new Map([...sent].map(([key, at]) => [key.replace(/:.*/, ":000000000000"), at]));
  assert.deepEqual(buildConversationPrompt(value, turn({}), context("root"), new Set(), { protocol: { sent: renamed, turns: 1 } }).sections.sort(), [...first.sections].sort());
});

test("request states and history senders are compact and readable", () => {
  const value = conversation();
  const states = [{ executionId: "x", rootMessageId: "root", executionRevision: 3, stateRevision: "f".repeat(64), state: "running", sourceMessageIds: ["root", "dispatch"],
    members: [{ participantId: "child", state: "failed", code: "PROVIDER_RESPONSE_INVALID" }] }];
  const ctx = context("root", { messages: [{ id: "old", sequence: 1, text: "之前的回答", senderParticipantId: "child" }, { id: "root", sequence: 9, text: "当前请求" }], requestStates: states });
  const text = buildConversationPrompt(value, turn({}), ctx).text;
  assert.match(text, /Authorized request status data: \[\{"request":"root","state":"running","members":\[\{"member":"claude","state":"failed","code":"PROVIDER_RESPONSE_INVALID"\}\]\}\]/);
  assert.doesNotMatch(text, /stateRevision|executionRevision|sourceMessageIds/);
  assert.match(text, /\{"id":"old","sender":"claude","text":"之前的回答"\}/);
});

test("records that do not fit are listed by excerpt so they can be read by ID", () => {
  const value: Conversation = { ...conversation(), participants: [{ id: "lead", name: "gpt", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1 }] as any,
    historyGrants: [], executions: [], transport: { messages: [
      ...Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, sequence: i + 1, text: `第${i}条 ` + "长".repeat(30 * 1024), addressedParticipantIds: ["lead"], primaryRevision: 0, status: "succeeded" })),
      { id: "now", sequence: 7, text: "现在的问题", addressedParticipantIds: ["lead"], primaryRevision: 0, status: "queued" }], events: [] } as any } as any;
  const ctx = conversationContext(value, "lead", 128 * 1024, "now");
  assert.ok(ctx.omittedCount > 0);
  assert.equal(ctx.omittedIndex!.length, ctx.omittedCount);
  for (const entry of ctx.omittedIndex!) { assert.match(entry.id, /^m\d$/); assert.ok(entry.excerpt.length <= 81); assert.ok(!ctx.messages.some(m => m.id === entry.id)); }
  assert.ok(ctx.bytes <= 128 * 1024);
  // An excerpt is part of what the member sees, so it counts as a source of the reply.
  for (const entry of ctx.omittedIndex!) assert.ok(ctx.inputMessageIds.includes(entry.id));
  const text = buildConversationPrompt(value, { id: "t", participantId: "lead", channel: "control", epoch: 1, messageId: "now" } as any, ctx).text;
  assert.match(text, /Earlier history index .*"id":"m0".*"excerpt":"第0条 长+…"/);
  assert.match(text, /History read tool/);
});

test("the history index lists only records a later read can still return", () => {
  const value: Conversation = { ...conversation(), participants: [{ id: "lead", name: "gpt", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1 }] as any,
    historyGrants: [], executions: [], transport: { messages: [
      ...Array.from({ length: 120 }, (_, i) => ({ id: `m${i}`, sequence: i + 1, text: `第${i}条`, addressedParticipantIds: ["lead"], primaryRevision: 0, status: "succeeded" })),
      { id: "now", sequence: 121, text: "现在的问题", addressedParticipantIds: ["lead"], primaryRevision: 0, status: "queued" }], events: [] } as any } as any;
  const ctx = conversationContext(value, "lead", 128 * 1024, "now");
  assert.equal(ctx.messages.length + (ctx.requestStates?.length ?? 0), 100);
  // The turn is full, so nothing listed could be read back; the index stays empty instead of promising it.
  assert.equal(ctx.omittedIndex?.length ?? 0, 0);
  assert.ok(ctx.omittedCount > 0);
});

test("the delivery receipt keeps which blocks the native session received, per session", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-protocol-receipt-")));
  const value = { turns: [], transport: { messages: [] } } as unknown as Conversation;
  const t = { id: "turn1", participantId: "a", channel: "control", epoch: 1 } as ConversationTurn;
  const ctx = { messages: [{ id: "m1", sequence: 1, text: "x" }], inputMessageIds: ["m1"], bytes: 1, omittedCount: 0 } as any;
  try {
    const sessions = new RoomMemberSessionStore(root, { directory: root });
    let binding = await sessions.open("c", "a.control.1", "claude-code-cli", false);
    let claim = await sessions.claim(binding, t.id, "route");
    const first = new ConversationContextDelivery(value, t, claim, "route");
    assert.equal(first.turns, 0); assert.equal(first.protocol.size, 0);
    await first.acknowledge(sessions, claim, t.id, ctx, [], ["files:aaa", "delegation:bbb"]);
    await sessions.settle(claim, "ready");
    binding = await sessions.open("c", "a.control.1", "claude-code-cli", true);
    claim = await sessions.claim(binding, "turn2", "route");
    const second = new ConversationContextDelivery(value, t, claim, "route");
    assert.equal(second.turns, 1); assert.deepEqual([...second.protocol], [["files:aaa", 0], ["delegation:bbb", 0]]);
    await second.acknowledge(sessions, claim, "turn2", ctx, [], ["closing:ccc"]);
    await sessions.settle(claim, "ready");
    binding = await sessions.open("c", "a.control.1", "claude-code-cli", true);
    claim = await sessions.claim(binding, "turn3", "route");
    const third = new ConversationContextDelivery(value, t, claim, "route");
    assert.equal(third.turns, 2); assert.equal(third.protocol.get("closing:ccc"), 1); assert.equal(third.protocol.get("files:aaa"), 0);
    // Another native session (fresh start, replacement or another route) starts with nothing.
    for (const changed of [{ ...claim, mode: "fresh" as const }, { ...claim, sessionId: "another-session-1" }]) assert.equal(new ConversationContextDelivery(value, t, changed, "route").protocol.size, 0);
    assert.equal(new ConversationContextDelivery(value, t, claim, "other-route").protocol.size, 0);
    await sessions.settle(claim, "unspawned");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the round log shows how long each step waited and ran", () => {
  const at = (s: number) => new Date(Date.UTC(2026, 10, 30, 3, 0, s)).toISOString();
  const root: any = { id: "root", sequence: 1, createdAt: at(0), addressedParticipantIds: ["a"], deliveries: [{ participantId: "a", turnId: "t1", state: "succeeded", outputMessageId: "r" }],
    attempts: [{ id: "t1", state: "succeeded", startedAt: at(3), endedAt: at(15) }] };
  const reply: any = { id: "r", sequence: 2, senderParticipantId: "a", createdAt: at(15) };
  const entries = roundActivity("root", [], new Map([["root", root], ["r", reply]]));
  assert.equal(entries.find(e => e.id === "t1:start")?.timing, "排队 3秒");
  assert.equal(entries.find(e => e.id === "t1:end")?.timing, "耗时 12秒");
});

test("a coordinator-only retry runs as a normal coordinated turn instead of closing", () => {
  const value = conversation({
    executions: [
      execution({ id: "prior", rootMessageId: "failed-root", delegations: [], closingMessageId: null, resultMessageId: null, state: "failed" }),
      execution({ id: "retry", rootMessageId: "retry-root", delegations: [], closingMessageId: null, resultMessageId: null, state: "completed" }),
    ],
  });
  value.transport.messages.push(
    { id: "failed-root", sequence: 0, text: "原请求", status: "failed", addressedParticipantIds: ["lead", "child"], routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "lead" } },
    { id: "retry-root", sequence: 4, text: "请重试上一条请求", status: "succeeded", addressedParticipantIds: ["lead", "child"], effectiveParticipantIds: ["lead"], retryOfExecutionId: "prior", inputMessageIds: ["failed-root"], routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "lead" } },
  );
  const prompt = buildConversationPrompt(value, turn({ messageId: "retry-root", executionId: "retry" }), context("retry-root", { messages: [{ id: "failed-root", sequence: 1, text: "原请求" }, { id: "retry-root", sequence: 4, text: "请重试上一条请求" }] }));
  assert.match(prompt.text, /Delegation actions:/);
  assert.match(prompt.text, /You are the only coordinator/);
  assert.match(prompt.text, /Retry the linked original request/);
  assert.doesNotMatch(prompt.text, /coordinationSummary/);
});

test("a member-failure coordinated retry can redelegate instead of closing", () => {
  const value = conversation({
    executions: [
      execution({ id: "prior", rootMessageId: "failed-root", delegations: [{ id: "d", ownerParticipantId: "child", state: "failed", dependsOn: [] }], closingMessageId: null, resultMessageId: null, state: "failed" }),
      execution({ id: "retry", rootMessageId: "retry-root", delegations: [], closingMessageId: null, resultMessageId: null, state: "completed" }),
    ],
  });
  value.transport.messages.push(
    { id: "failed-root", sequence: 0, text: "原请求", status: "failed", addressedParticipantIds: ["lead", "child"], routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "lead" } },
    { id: "retry-root", sequence: 4, text: "请本轮协调成员重试未完成的分工，沿用已完成的结果。", status: "succeeded", addressedParticipantIds: ["lead", "child"], effectiveParticipantIds: ["lead"], retryOfExecutionId: "prior", inputMessageIds: ["failed-root"], routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "lead" } },
  );
  const prompt = buildConversationPrompt(value, turn({ messageId: "retry-root", executionId: "retry" }), context("retry-root", { messages: [{ id: "failed-root", sequence: 1, text: "原请求" }, { id: "retry-root", sequence: 4, text: "请本轮协调成员重试未完成的分工，沿用已完成的结果。" }] }));
  assert.match(prompt.text, /Delegation actions:/);
  assert.match(prompt.text, /coordinating an explicit retry/);
  assert.doesNotMatch(prompt.text, /coordinationSummary/);
});
