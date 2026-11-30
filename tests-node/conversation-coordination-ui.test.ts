import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import type { ConversationView } from "../packages/sdk/src/client.js";
import { ConversationComposer } from "../apps/studio-web/src/features/workspaces/ConversationComposer.js";
import { initialConversationCommand, parseConversationComposer } from "../apps/studio-web/src/features/workspaces/composer.js";
import { ConversationTimeline } from "../apps/studio-web/src/features/workspaces/ConversationTimeline.js";
import { MessageExecutionStatus } from "../apps/studio-web/src/features/workspaces/MessageExecutionStatus.js";
import { conversationErrorMessage } from "../apps/studio-web/src/features/workspaces/errors.js";

const value = { id: "c", workspaceId: "w", title: "team", state: "active", revision: 4, primaryParticipantId: "a", primaryRevision: 2,
  participants: ["a", "b", "c"].map(id => ({ id, name: id.toUpperCase(), enabled: true, sessionEpoch: 1, profileId: "p" })),
  primaryChange: { allowed: false, reasons: [{ code: "RESULT_UNKNOWN", messageId: "m" }] },
  transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "owner" }, messages: [], events: [] },
} as unknown as ConversationView;
const render = (element: React.ReactElement) => renderToStaticMarkup(React.createElement(MantineProvider, {}, element));
const composer = (text: string, participantIds: string[]) => render(React.createElement(ConversationComposer, { client: {} as any, conversation: value, text, options: { participantIds, attachmentIds: [] }, busy: false, onText() {}, onOptions() {}, async onSubmit() {} }));

test("new conversations and fresh chat drafts address all enabled members", () => {
  const created = { ...value, primaryParticipantId: "c", participants: value.participants.map(member => ({ ...member, enabled: member.id !== "b" })) };
  assert.deepEqual(initialConversationCommand(created, "start", ["file"]), {
    kind: "intent.submit", text: "start", participantIds: ["a", "c"], attachmentIds: ["file"], routingVersion: 1, expectedPrimaryRevision: 2,
  });
  const later = parseConversationComposer("continue", created);
  assert.equal(later.type, "command");
  if (later.type === "command" && later.command.kind === "send") assert.deepEqual(later.command.participantIds, ["a", "c"]);
  else assert.fail("expected send");
});

test("composer previews the unselected frozen primary for multiple recipients, including typed mentions", () => {
  for (const html of [composer("work", ["b", "c"]), composer("@B @C work", [])]) assert.match(html, /由 A 协调，B、C 参与/);
  assert.doesNotMatch(composer("work", ["b"]), /由 A 协调/);
  assert.doesNotMatch(composer("work", []), /协调/);
  assert.match(composer("work", ["b", "c"]), /附件需授权给：A、B、C/);
});

test("composer sends the displayed primary revision and routing contract without silently refreshing authority", () => {
  const result = parseConversationComposer("@B @C work", value);
  assert.equal(result.type, "command");
  if (result.type !== "command" || result.command.kind !== "send") throw new Error("expected send");
  assert.equal(result.command.routingVersion, 1); assert.equal(result.command.expectedPrimaryRevision, 2);
  assert.deepEqual(result.command.participantIds, ["b", "c"]);
});

test("timeline renders the coordinator accepted for the message even after the current primary changes", () => {
  const m: any = { id: "m", text: "work", sequence: 1, primaryRevision: 2, addressedParticipantIds: ["b", "c"], effectiveParticipantIds: ["a"], routing: { version: 1, mode: "coordinated", primaryRevision: 2, coordinatorParticipantId: "a" }, status: "succeeded" };
  const html = render(React.createElement(ConversationTimeline, { conversation: { ...value, primaryParticipantId: "b" }, messages: [m], async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {} }));
  assert.match(html, /由 A 协调，B、C 参与/);
});

test("unknown request offers whole-root manual close only when runtime exit evidence allows it", () => {
  const execution: any = { id: "e", rootMessageId: "m", ownerParticipantId: "a", state: "failed", revision: 3, delegations: [], budget: { calls: 1, maxCalls: 8, elapsedMs: 0 } };
  const v: ConversationView = { ...value, requestClosures: [{ executionId: "e", expectedRequestRevision: 3, messageId: "m", allowed: true, participantIds: ["a", "b"] }], transport: { ...value.transport!, messages: [{ id: "m", text: "work", sequence: 1, addressedParticipantIds: ["a"], primaryRevision: 2, status: "unknown" }] } };
  const html = render(React.createElement(MessageExecutionStatus, { execution, conversation: v, async onCommand() {} }));
  assert.match(html, /结束此请求（结果未核实）/);
  const blocked = render(React.createElement(MessageExecutionStatus, { execution, conversation: { ...v, requestClosures: [{ ...v.requestClosures![0], allowed: false }] }, async onCommand() {} }));
  assert.match(blocked, /退出尚未确认/);
  const closed = render(React.createElement(MessageExecutionStatus, { execution: { ...execution, state: "cancelled", manualClose: { requestId: "closed", closedAt: new Date().toISOString(), resultUnverified: true, turnProofs: [] } }, conversation: value, async onCommand() {} }));
  assert.match(closed, /已结束 · 结果未核实/); assert.doesNotMatch(closed, />继续<|aria-label="暂停这条请求"|新建工具会话/);
});

test("coordination failures give actionable Chinese feedback", () => {
  for (const [code, expected] of [
    ["PRIMARY_CHANGE_BUSY", /完成或取消.*请求/], ["PRIMARY_REVISION_CONFLICT", /主 Agent.*变化.*草稿/],
    ["HISTORY_SCOPE_DENIED", /授权.*协调.*成员/], ["REQUEST_EXIT_UNCONFIRMED", /进程.*退出.*核对/],
    ["REQUEST_REVISION_CONFLICT", /请求状态.*更新/], ["DELEGATION_WAIT_CYCLE", /等待.*循环/],
  ] as const) assert.match(conversationErrorMessage(new Error(code)), expected, code);
});

test("normal active requests do not show an unconfirmed-exit warning, and waiting roots offer a reply field", () => {
  const execution: any = { id: "e", rootMessageId: "m", ownerParticipantId: "a", state: "active", revision: 3, delegations: [], budget: { calls: 1, maxCalls: 8, elapsedMs: 0 } };
  const v: ConversationView = { ...value, primaryChange: undefined, requestClosures: [{ executionId: "e", expectedRequestRevision: 3, messageId: "m", allowed: false, participantIds: ["a"] }] };
  const active = render(React.createElement(MessageExecutionStatus, { execution, conversation: v, async onCommand() {} }));
  assert.doesNotMatch(active, /退出尚未确认/);
  const waiting = render(React.createElement(MessageExecutionStatus, { execution: { ...execution, state: "waiting", waitingReason: "user" }, conversation: v, async onCommand() {} }));
  assert.match(waiting, /补充这条请求/);
  const parsed = parseConversationComposer("/继续 @A use violet", { ...v, executions: [{ ...execution, state: "waiting", waitingReason: "user" }] });
  assert.equal(parsed.type, "command");
  if (parsed.type === "command") assert.deepEqual(parsed.command, { kind: "execution.control", executionId: "e", action: "resume", expectedExecutionRevision: 3, text: "use violet" });
});

test("a request uses one progress indicator from queue to team replies and clears it on completion", () => {
  const root = { id: "m", text: "work", sequence: 1, addressedParticipantIds: ["a"], status: "queued" };
  const reply = { ...root, id: "r", sequence: 2, senderParticipantId: "a", executionId: "e", status: "succeeded" };
  const execution = { id: "e", state: "active", rootMessageId: root.id, ownerParticipantId: "a", revision: 1,
    delegations: [{ id: "d", ownerParticipantId: "b", state: "running" }], budget: { calls: 1, maxCalls: 8, elapsedMs: 0 } };
  const show = (state?: string, replies = false) => render(React.createElement(ConversationTimeline, {
    conversation: { ...value, executions: state ? [{ ...execution, state } as any] : [], requestClosures: [{ executionId: "e", expectedRequestRevision: 1, messageId: "m", allowed: false, participantIds: ["a"] }] },
    messages: (replies ? [root, reply] : [root]) as any, async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {},
  }));
  for (const html of [show(), show("active"), show("active", true)]) {
    assert.equal(html.match(/class="timeline-message-progress"/g)?.length, 1);
    assert.doesNotMatch(html, /取消排队|取消本次请求|关联进程的退出尚未确认|已保存 · 排队中/);
  }
  assert.doesNotMatch(show("completed", true), /class="timeline-message-progress"/);
});

test("partial team failures stay with their final summary across overlapping requests", () => {
  const make = (id: string, sequence: number, fields = {}): any => ({ id, sequence, text: id, addressedParticipantIds: ["a"], status: "succeeded", ...fields });
  const root = make("question", 1), interim = make("interim", 2, { senderParticipantId: "a", executionId: "e" });
  const failed = make("assigned", 3, { internal: true, executionId: "e", status: "failed", deliveries: [{ participantId: "b", turnId: "turn" }], attempts: [{ id: "turn", code: "PROVIDER_RESPONSE_INVALID" }] });
  const other = make("unrelated", 4), closing = make("closing", 5, { internal: true, executionId: "e", deliveries: [{ outputMessageId: "summary" }] });
  const final = make("summary", 6, { senderParticipantId: "a", executionId: "e", inputMessageIds: [closing.id] });
  const show = (summarized: boolean) => {
    const messages = [root, interim, failed, other, ...(summarized ? [closing, final] : [])];
    const execution: any = { id: "e", rootMessageId: root.id, state: "failed", ownerParticipantId: "a", resultMessageId: summarized ? final.id : interim.id, closingMessageId: closing.id,
      delegations: [{ id: "work", ownerParticipantId: "b", state: "failed", dispatchMessageId: failed.id }], budget: { calls: 3, elapsedMs: 120, maxCalls: 8 } };
    return render(React.createElement(ConversationTimeline, { conversation: { ...value, executions: [execution] }, messages, async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {} }));
  };
  for (const [summarized, expected] of [[true, /B 的回复未能解析，本次汇总未包含它的结果/], [false, /未生成最终汇总/]] as const) {
    const html = show(summarized);
    const [before, after] = html.split('data-message-id="unrelated"');
    assert.ok(after);
    assert.match(before, /data-round-id="question"/);
    assert.match(before, expected);
    assert.doesNotMatch(after, /查看详情|未生成最终汇总|未能解析/);
    if (summarized) assert.match(before, /data-message-id="interim"[^]*data-message-id="summary"/);
  }
});

test("multiple failed assignments show each dispatch receipt, independent of the coordinator's successful retry", () => {
  const steps = ["b", "c"].map(id => ({ id, state: "failed", ownerParticipantId: id, dispatchMessageId: `dispatch-${id}` }));
  const messages = steps.map((step, i) => ({ id: step.dispatchMessageId,
    deliveries: [{ participantId: step.ownerParticipantId, turnId: step.id }],
    attempts: [{ id: step.id, state: "failed", code: i ? "PROVIDER_PREPARE_FAILED" : "NATIVE_BINDING_CONFIG_CHANGED" }],
  }));
  const html = render(React.createElement(MessageExecutionStatus, {
    execution: { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "failed", delegations: steps, budget: { calls: 4, maxCalls: 8, elapsedMs: 0 } } as any,
    messages: new Map(messages.map(m => [m.id, m as any])), conversation: value, async onCommand() {}, onDetails() {}, renderEvidence: id => `receipt:${id}`,
  }));
  assert.match(html, /B<\/strong>[^<]*未完成[^]*?工具配置与原会话不匹配/);
  assert.match(html, /C<\/strong>[^<]*未完成[^]*?工具准备失败/);
  assert.doesNotMatch(html, /receipt:root/);
});

test("direct executions share one round while overlapping requests and unrelated legacy replies stay distinct", async () => {
  const { replyRows, roundMembers, roundPhase } = await import("../apps/studio-web/src/features/workspaces/reply-rounds.js");
  const message = (id: string, sequence: number, fields = {}): any => ({ id, sequence, text: id, addressedParticipantIds: ["b", "c"], status: "succeeded", ...fields });
  const first = message("first", 1, { routing: { mode: "direct" }, deliveries: ["b", "c"].map(participantId => ({ participantId, state: "running" })) });
  const second = message("second", 2);
  const b = message("answer-b", 3, { senderParticipantId: "b", executionId: "eb", inputMessageIds: [second.id] });
  const c = message("answer-c", 4, { senderParticipantId: "c", executionId: "ec" });
  const orphan = message("legacy", 5, { senderParticipantId: "a", inputMessageIds: [first.id] });
  const executions = ["c", "b"].map(id => ({ id: `e${id}`, rootMessageId: first.id, ownerParticipantId: id, delegations: [], state: "active" }) as any);
  for (const loaded of [[b,c], [first,second,b,c,orphan]]) {
    const lookup = new Map(loaded.map(m => [m.id, m]));
    const entries = loaded.map(m => ({ type: "message" as const, message: m, position: m.sequence }));
    const { rows } = replyRows(entries, lookup, executions);
    const flat = replyRows(entries, lookup, executions, false).rows;
    assert.deepEqual(flat.map(row => row.type === "message" ? row.message.id : row.type), lookup.has(first.id)
      ? ["first", "second", "answer-b", "answer-c", "round", "legacy"] : ["answer-b", "answer-c", "round"]);
    const groups = rows.filter(r => r.type === "round");
    assert.equal(groups.length, 1); const round = groups[0].round;
    assert.equal(round.id, first.id); assert.deepEqual(round.replies.map(m => m.id), [b.id,c.id]);
    if (lookup.has(first.id)) {
      assert.deepEqual(rows.map(r => r.type === "message" ? r.message.id : r.type), ["first","round","second","legacy"]);
      assert.deepEqual(roundMembers(round).ids, ["b", "c"]);
      assert.equal(roundMembers(round).coordinator, undefined);
      assert.equal(roundPhase(round, executions, lookup, id => id), "c、b处理中");
    }
  }
});

test("a delayed coordinator stays selected and queued, executing and summarizing stages use runtime evidence", async () => {
  const { roundPhase } = await import("../apps/studio-web/src/features/workspaces/reply-rounds.js");
  const root: any = { id: "root", text: "request", sequence: 1, addressedParticipantIds: ["b","c"], routing: { mode: "coordinated", coordinatorParticipantId: "a" }, status: "running", deliveries: [{participantId:"a",state:"running"}] };
  const b: any = { ...root, text: "B is already done", sequence: 2, id: "b-reply", senderParticipantId: "b", executionId:"e" };
  const e: any = { id: "e", rootMessageId: root.id, ownerParticipantId: "a", state: "active", delegations: [], budget: {calls: 1,maxCalls: 8} };
  const round = { id:root.id, root, executions:[e], replies:[b] }, lookup = new Map([[root.id,root]]);
  const phase = () => roundPhase(round,[e],lookup,id=>id.toUpperCase());
  assert.equal(phase(), "A协调中");
  e.delegations = [{ownerParticipantId:"c",state:"queued"}]; assert.equal(phase(), "C排队中");
  e.delegations[0].state="running"; assert.equal(phase(), "C处理中");
  e.delegations[0].state="done"; e.closingMessageId="closing"; assert.equal(phase(), "A等待汇总");
  lookup.set("closing", {deliveries:[{participantId:"a",state:"running"}]}); assert.equal(phase(), "A汇总中");
  const html = render(React.createElement(ConversationTimeline, { conversation:{...value,primaryParticipantId:"c",executions:[e]}, messages:[root,b], async onCommand(){},onEvidence(){},onRecovery(){},onAttachment(){} }));
  // A coordinator still working shows no placeholder text, and never another member's reply.
  assert.doesNotMatch(html, /暂无回复|reply-placeholder/); assert.doesNotMatch(html,/B is already done/);
});

test("failed members show the CLI's exact reason without opening receipts, grouped only when the messages match", () => {
  const steps = ["b", "c"].map(id => ({ id, state: "failed", ownerParticipantId: id, dispatchMessageId: `dispatch-${id}` }));
  const renderErrors = (reasons: string[]) => render(React.createElement(MessageExecutionStatus, {
    execution: { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "failed", delegations: steps, budget: {calls:3, maxCalls:8, elapsedMs:0} } as any,
    messages: new Map(steps.map((s, i) => [s.dispatchMessageId, { deliveries: [{participantId:s.id, turnId:s.id}], attempts: [{id:s.id, state:"failed", code:"PROVIDER_FAILED", cliError:reasons[i]}] } as any])), conversation: value, async onCommand() {},
  })).split("<details")[0];
  const quota = "HTTP 403 · 本周期配额已用完";
  assert.match(renderErrors([quota,quota]), /B、C<\/strong> · CLI 报错：HTTP 403 · 本周期配额已用完/);
  const distinct = renderErrors([quota,"getaddrinfo ENOTFOUND"]);
  assert.match(distinct, /B<\/strong> · CLI 报错：HTTP 403/); assert.match(distinct, /C<\/strong> · CLI 报错：getaddrinfo ENOTFOUND/);
});
