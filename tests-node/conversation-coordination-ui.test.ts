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
  const html = show(true), articles = html.split('<article ').slice(1);
  assert.equal(articles.length, 4);
  assert.doesNotMatch(articles.slice(0,3).join(''), /查看详情|未能解析|执行回执|投递证据与恢复/);
  assert.match(articles[3], /B 的回复未能解析，本次汇总未包含它的结果/);
  const interrupted = show(false).split('<article ').slice(1);
  assert.match(interrupted[1], /未生成最终汇总/);
  assert.doesNotMatch(interrupted[2], /未生成最终汇总/);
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
