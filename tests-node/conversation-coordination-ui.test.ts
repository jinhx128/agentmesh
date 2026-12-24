import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import type { ConversationView } from "../packages/sdk/src/client.js";
import { ConversationComposer } from "../apps/studio-web/src/features/workspaces/ConversationComposer.js";
import { initialConversationCommand, parseConversationComposer } from "../apps/studio-web/src/features/workspaces/composer.js";
import { ConversationTimeline } from "../apps/studio-web/src/features/workspaces/ConversationTimeline.js";
import { ConversationReplyRound } from "../apps/studio-web/src/features/workspaces/ConversationReplyRound.js";
import { MessageExecutionStatus } from "../apps/studio-web/src/features/workspaces/MessageExecutionStatus.js";
import { conversationErrorMessage } from "../apps/studio-web/src/features/workspaces/errors.js";

const value = { id: "c", workspaceId: "w", title: "team", state: "active", revision: 4, primaryParticipantId: "a", primaryRevision: 2,
  participants: ["a", "b", "c"].map(id => ({ id, name: id.toUpperCase(), enabled: true, sessionEpoch: 1, profileId: "p" })),
  primaryChange: { allowed: false, reasons: [{ code: "RESULT_UNKNOWN", messageId: "m" }] },
  transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "owner" }, messages: [], events: [] },
} as unknown as ConversationView;
const render = (element: React.ReactElement) => renderToStaticMarkup(React.createElement(MantineProvider, {}, element));
const composer = (text: string, participantIds: string[], conversation = value) => render(React.createElement(ConversationComposer, { client: {} as any, conversation, text, options: { participantIds, attachmentIds: [] }, busy: false, onText() {}, onOptions() {}, async onSubmit() {} }));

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

test("auto-participation previews and records selected members as candidates, not participants", () => {
  const auto = { ...value, primaryCoordination: true, coordinatorAutoParticipation: true } as unknown as ConversationView;
  assert.match(composer("work", ["b", "c"], auto), /由 A 协调，B、C 候选/);
  assert.doesNotMatch(composer("work", ["b", "c"], auto), /B、C 参与/);
  const m: any = { id: "m", text: "work", sequence: 1, primaryRevision: 2, addressedParticipantIds: ["b", "c"], effectiveParticipantIds: ["a"],
    routing: { version: 2, mode: "coordinated", coordinatorParticipantId: "a", coordinatorSource: "primary", coordinatorAutoParticipation: true, primaryRevision: 2 }, status: "succeeded" };
  const html = render(React.createElement(ConversationTimeline, { conversation: auto, messages: [m], async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {} }));
  assert.match(html, /由 A 协调，B、C 候选/);
});

test("candidate previews require the coordination switch and never list the coordinator as a candidate", () => {
  assert.match(composer("work", ["b", "c"], { ...value, coordinatorAutoParticipation: true } as unknown as ConversationView), /由 A 协调，B、C 参与/);
  const both = { ...value, primaryCoordination: true, coordinatorAutoParticipation: true } as unknown as ConversationView;
  assert.match(composer("work", ["a", "b"], both), /由 A 协调，B 候选/);
  assert.doesNotMatch(composer("work", ["a", "b"], both), /A、B 候选|A 候选/);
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

test("participation summary and headline stay consistent before the root message page loads", () => {
  const execution: any = { id: "e", rootMessageId: "m", ownerParticipantId: "a", state: "completed", revision: 3,
    delegations: [{ id: "d", ownerParticipantId: "b", state: "done" }, { id: "d2", ownerParticipantId: "c", state: "cancelled" }],
    nonParticipation: [{ participantId: "c", kind: "skipped", reason: "跳过" }], budget: { calls: 3, maxCalls: 8, elapsedMs: 100 } };
  const html = render(React.createElement(MessageExecutionStatus, { execution, conversation: value, async onCommand() {} }));
  assert.match(html, /参与：A、B/);
  assert.match(html, /本轮参与 2 人 · 跳过 1 人/);
});

test("normal active requests do not show an unconfirmed-exit warning, and waiting roots offer a reply field", () => {
  const execution: any = { id: "e", rootMessageId: "m", ownerParticipantId: "a", state: "active", revision: 3, delegations: [], budget: { calls: 1, maxCalls: 8, elapsedMs: 0 } };
  const v: ConversationView = { ...value, primaryChange: undefined, requestClosures: [{ executionId: "e", expectedRequestRevision: 3, messageId: "m", allowed: false, participantIds: ["a"] }] };
  const active = render(React.createElement(MessageExecutionStatus, { execution, conversation: v, async onCommand() {} }));
  assert.doesNotMatch(active, /退出尚未确认/);
  const waiting = render(React.createElement(MessageExecutionStatus, { execution: { ...execution, state: "waiting", waitingReason: "user" }, conversation: v, async onCommand() {} }));
  assert.match(waiting, /回复成员的追问/);
  assert.match(waiting, />继续</);
  const childWaiting = render(React.createElement(MessageExecutionStatus, { execution: { ...execution, state: "waiting", waitingReason: "user",
    delegations: [{ id: "d", ownerParticipantId: "b", state: "queued", dispatchMessageId: null, resultMessageId: "r" }] }, conversation: v, async onCommand() {} }));
  assert.match(childWaiting, /B 需要你补充/);
  const parsed = parseConversationComposer("/继续 @A use violet", { ...v, executions: [{ ...execution, state: "waiting", waitingReason: "user" }] });
  assert.equal(parsed.type, "command");
  if (parsed.type === "command") assert.equal(parsed.command.kind, "send", "continue has one message-level entry instead of a second slash command");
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

test("coordinated candidates without an assignment or reply do not become empty member tabs", async () => {
  const { roundMembers } = await import("../apps/studio-web/src/features/workspaces/reply-rounds.js");
  const root: any = { id: "root", addressedParticipantIds: ["a", "b", "c"], routing: { mode: "coordinated", coordinatorParticipantId: "a" }, status: "cancelled" };
  const reply = { id: "reply-a", senderParticipantId: "a" } as any;
  const paused = { id: "root", root, executions: [{ id: "e", ownerParticipantId: "a", state: "paused", delegations: [] } as any], replies: [reply] };
  assert.deepEqual(roundMembers(paused).ids, ["a"], "unassigned candidates never produce blank tabs in a paused round");
  const pausedWithoutReply = { ...paused, executions: [{ ...paused.executions[0], state: "paused" }], replies: [] };
  assert.deepEqual(roundMembers(pausedWithoutReply).ids, ["a"], "a paused coordinator remains visible so its paused status does not disappear");
  const active = { ...paused, root: { ...root, status: "running" }, executions: [{ ...paused.executions[0], state: "active", delegations: [{ ownerParticipantId: "b", state: "queued" }] }] };
  assert.deepEqual(roundMembers(active).ids, ["a", "b"], "while active, only the coordinator and actually assigned members are shown");
});

test("partial history does not invent an empty coordinator tab from execution metadata", async () => {
  const { roundMembers } = await import("../apps/studio-web/src/features/workspaces/reply-rounds.js");
  const execution: any = { id: "e", rootMessageId: "older-root", ownerParticipantId: "a", state: "paused", delegations: [{ ownerParticipantId: "b", state: "done" }] };
  const empty = { id: "older-root", executions: [execution], replies: [] } as any;
  assert.deepEqual(roundMembers(empty).ids, []);
  const partial = { ...empty, replies: [{ id: "reply-b", senderParticipantId: "b" }] } as any;
  assert.deepEqual(roundMembers(partial).ids, ["b"], "only a member with a loaded reply is selectable when the root is outside the page");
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

test("a coordinated reply header lists actual participants instead of skipped candidates", () => {
  const root = { id: "root", sequence: 1, text: "work", addressedParticipantIds: ["a", "b", "c"], status: "succeeded",
    routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "a", coordinatorAutoParticipation: true } } as any;
  const execution = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "completed", revision: 1, resultMessageId: "result",
    delegations: [{ id: "b-step", ownerParticipantId: "b", state: "done", dispatchMessageId: "d-b", resultMessageId: "r-b" }],
    nonParticipation: [{ participantId: "c", reason: "协调者判断该成员无需参与；没有该成员的执行结果。", sourceMessageId: "result", kind: "skipped" }] } as any;
  const reply = (id: string, senderParticipantId: string) => ({ id, sequence: 2, text: id, senderParticipantId, executionId: "x" }) as any;
  const html = render(React.createElement(ConversationReplyRound, { round: { id: "root", root, executions: [execution], replies: [reply("ra", "a"), reply("rb", "b")] } as any,
    member: (id: string) => id.toUpperCase(), renderMessage: (message: any) => message.text, messages: new Map(), folded: true, roles: { roundLead: "a" }, statuses: null, superseded: false }));
  assert.match(html, /class="reply-participants-summary"[^>]*>实际由 A、B 参与</);
  assert.doesNotMatch(html, /实际由 [^<]*C 参与/);
  const manual = render(React.createElement(ConversationReplyRound, { round: { id: "root", root: { ...root, routing: { ...root.routing, coordinatorAutoParticipation: false } }, executions: [execution], replies: [reply("ra", "a"), reply("rb", "b")] } as any,
    member: (id: string) => id.toUpperCase(), renderMessage: (message: any) => message.text, messages: new Map(), folded: true, roles: { roundLead: "a" }, statuses: null, superseded: false }));
  assert.doesNotMatch(manual, /reply-participants-summary|实际由 .*参与/);
});

test("a failed final summary falls back to normal member replies and one compact status", () => {
  const root: any = { id: "root", sequence: 1, text: "compare", status: "succeeded", addressedParticipantIds: ["a", "b", "c"], routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "a", coordinatorAutoParticipation: false }, primaryRevision: 0 };
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "failed", revision: 1, resultMessageId: "opening", closingMessageId: "closing", delegations: [
    { id: "b-step", ownerParticipantId: "b", state: "done", dispatchMessageId: "db", resultMessageId: "rb" },
    { id: "c-step", ownerParticipantId: "c", state: "done", dispatchMessageId: "dc", resultMessageId: "rc" }], budget: { calls: 3, maxCalls: 8, elapsedMs: 1 } };
  const reply = (id: string, sender: string, text: string) => ({ id, sequence: id === "rb" ? 4 : 5, text, senderParticipantId: sender, addressedParticipantIds: [sender], primaryRevision: 0, executionId: "x", status: "succeeded" }) as any;
  const messages: any[] = [root,
    reply("rb", "b", "成员 B 的完整结论"), reply("rc", "c", "成员 C 的完整结论"),
    { id: "closing", sequence: 6, text: "summary", internal: true, executionId: "x", addressedParticipantIds: ["a"], primaryRevision: 0, status: "failed", attempts: [{ id: "t", state: "failed", code: "HISTORY_SCOPE_DENIED", unspawned: true, startedAt: null }] }];
  const conversation: any = { ...value, state: "active", executions: [execution], transport: { ...value.transport, messages } };
  const html = render(React.createElement(ConversationTimeline, { conversation, messages, onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {} }));
  assert.match(html, /class="timeline-system summary-only-failure"/);
  assert.match(html, /class="timeline-system-trigger"[^>]*aria-label="查看详情：汇总未启动"[^>]*>[\s\S]*?class="timeline-system-icon"[\s\S]*?class="timeline-system-title">汇总未启动/);
  assert.doesNotMatch(html, /summary-toggle-closed|summary-toggle-open|<details class="summary-only-failure"/);
  assert.doesNotMatch(html, /成员 B 的完整结论|HISTORY_SCOPE_DENIED|汇总没有完成|未完成，请查看执行证据/, "closed popover renders only the compact system notice");
  const source = readFileSync("apps/studio-web/src/features/workspaces/ConversationReplyRound.tsx", "utf8");
  assert.match(html, /class="text-action summary-only-failure-expand"[^>]*aria-expanded="false"[^>]*>展开<\/button>/, "the expand action sits beside the system notice");
  assert.match(source, /成员回复已保留，但汇总调用未启动/);
  assert.doesNotMatch(source, /summary-only-failure-results|summaryResults\.map/, "the detail popover stays concise");
  assert.match(source, /<\/Popover>[\s\S]*?summary-only-failure-expand[\s\S]*?summaryExpanded && <div className="summary-only-failure-expanded">\{body\}<\/div>/, "the expand action stays outside the popover and reveals full replies on demand");
  assert.match(source, /const displayDuration = summaryFailure \? undefined : duration/, "expanded summary replies omit the extra round duration");
});

test("a running coordinated round shows selected members as pending avatars until assignments are known", () => {
  const root = { id: "root", sequence: 1, text: "work", addressedParticipantIds: ["a", "b", "c"], status: "running",
    routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "a", coordinatorAutoParticipation: true } } as any;
  const execution = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "active", delegations: [] } as any;
  const html = render(React.createElement(ConversationReplyRound, { round: { id: "root", root, executions: [execution], replies: [] } as any,
    member: (id: string) => id.toUpperCase(), renderMessage: () => null, messages: new Map([["root", root]]), folded: true, roles: { roundLead: "a" }, statuses: null, superseded: false }));
  assert.match(html, /aria-label="A · 本轮协调者"/);
  assert.match(html.match(/<button[^>]*aria-label="B · 等待分配"[^>]*>/)![0], /disabled/);
  assert.match(html.match(/<button[^>]*aria-label="C · 等待分配"[^>]*>/)![0], /disabled/);
  assert.doesNotMatch(html, /实际由 A 参与/, "actual participation is shown only after assignments are known");
  const paused = render(React.createElement(ConversationReplyRound, { round: { id: "root", root: { ...root, status: "cancelled" }, executions: [{ ...execution, state: "paused" }], replies: [] } as any,
    member: (id: string) => id.toUpperCase(), renderMessage: () => null, messages: new Map([["root", root]]), folded: true, roles: { roundLead: "a" }, statuses: null, superseded: false }));
  assert.match(paused, /aria-label="B · 等待分配"/);assert.match(paused, /aria-label="C · 等待分配"/);
});

test("participation counts follow the runtime's receipt-derived record", () => {
  const attempt = (id: string, fields: Record<string, unknown> = {}) => ({ id, epoch: 1, state: "failed", code: "timeout", unspawned: false, startedAt: "2026-12-15T10:00:00.000Z", endedAt: "2026-12-15T10:01:00.000Z", ...fields });
  const step = (id: string, state: string) => ({ id, ownerParticipantId: id, reviewerParticipantId: null, state, dependsOn: [], dispatchMessageId: `d-${id}`, resultMessageId: null, reviewMessageId: null, inputMessageIds: [] });
  const messages = new Map<string, any>([
    ["d-b", { id: "d-b", deliveries: [{ participantId: "b", turnId: "t-b" }], attempts: [attempt("t-b")] }],
    ["d-c", { id: "d-c", deliveries: [{ participantId: "c", turnId: "t-c" }], attempts: [attempt("t-c", { unspawned: true, startedAt: null, endedAt: null })] }],
    ["d-d", { id: "d-d", deliveries: [{ participantId: "d", turnId: "t-d" }], attempts: [attempt("t-d", { state: "cancelled" })] }],
  ]);
  const conversation = { ...value, participants: [...value.participants, { id: "d", name: "D", enabled: true, sessionEpoch: 1 }] } as unknown as ConversationView;
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "cancelled", revision: 1, resultMessageId: null, closingMessageId: null,
    delegations: [step("b", "failed"), step("c", "failed"), step("d", "cancelled")], budget: { calls: 3, maxCalls: 8, elapsedMs: 0 },
    // The runtime lists only members that never started; D started before it was cancelled.
    nonParticipation: [{ participantId: "c", reason: "执行未启动（该步骤没有产出）；没有该成员的执行结果。", sourceMessageId: "m", kind: "not-started" }] };
  const html = render(React.createElement(MessageExecutionStatus, { execution, conversation, messages, async onCommand() {} }));
  // A, B and D started; C never got past preflight.
  assert.match(html, /本轮参与 3 人/);
  assert.match(html, /跳过 1 人/);
  assert.doesNotMatch(html, /D<\/strong> · 未参与/);
});

test("a completed coordinated round headline names who participated, not who skipped", () => {
  const root = { id: "root", sequence: 1, text: "work", addressedParticipantIds: ["b", "c"], status: "succeeded" };
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "completed", revision: 1, resultMessageId: "result", closingMessageId: null,
    delegations: [{ id: "b-step", ownerParticipantId: "b", reviewerParticipantId: null, state: "done", dependsOn: [], dispatchMessageId: "d-b", resultMessageId: "r-b", reviewMessageId: null, inputMessageIds: [] }],
    budget: { calls: 2, maxCalls: 8, elapsedMs: 0 },
    nonParticipation: [{ participantId: "c", reason: "协调者判断该成员无需参与；没有该成员的执行结果。", sourceMessageId: "result", kind: "skipped" }] };
  const html = render(React.createElement(MessageExecutionStatus, { execution, conversation: value, messages: new Map<string, any>([["root", root]]), async onCommand() {} }));
  const summary = html.split("<details")[0];
  assert.match(summary, /参与：A、B/);
  assert.doesNotMatch(summary, /未参与：C/);
});

test("a coordinator whose original call was cancelled before start still participates after its recovery succeeds", () => {
  const root = { id: "root", sequence: 1, text: "work", addressedParticipantIds: ["a", "b"], status: "succeeded", executionId: "x",
    routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "a", coordinatorAutoParticipation: true },
    deliveries: [{ participantId: "a", turnId: "t0" }], attempts: [{ id: "t0", state: "cancelled", code: "CANCELLED_SESSION_REUSABLE", unspawned: true, startedAt: null }] };
  const recovery = { id: "recovery", sequence: 2, text: "recover", addressedParticipantIds: ["a"], status: "succeeded", executionId: "x",
    deliveries: [{ participantId: "a", turnId: "t1" }], attempts: [{ id: "t1", state: "succeeded", startedAt: "2026-12-18T00:00:00.000Z" }] };
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "completed", revision: 1, resultMessageId: null, closingMessageId: null,
    delegations: [], budget: { calls: 2, maxCalls: 8, elapsedMs: 0 },
    nonParticipation: [{ participantId: "b", reason: "协调者判断该成员无需参与。", sourceMessageId: "root", kind: "skipped" }] };
  const conversation = { ...value, transport: { ...value.transport!, messages: [root, recovery] } } as unknown as ConversationView;
  const html = render(React.createElement(MessageExecutionStatus, { execution, conversation, messages: new Map<string, any>([["root", root], ["recovery", recovery]]), async onCommand() {} }));
  const summary = html.split("<details")[0];
  assert.match(summary, /参与：A/);
  assert.doesNotMatch(summary, /参与：无/);
  assert.match(html, /本轮参与 1 人/);
  assert.match(html, /主 Agent 直接完成/);
});

test("a review that started and failed is attributed to the reviewer instead of being called never started", () => {
  const step = { id: "work", ownerParticipantId: "b", reviewerParticipantId: "c", state: "failed", dependsOn: [], dispatchMessageId: "review", resultMessageId: "done-b", reviewMessageId: null, inputMessageIds: [] };
  const messages = new Map<string, any>([
    ["done-b", { id: "done-b", sequence: 2, text: "result", status: "succeeded" }],
    ["review", { id: "review", deliveries: [{ participantId: "c", turnId: "t-review" }], attempts: [{ id: "t-review", state: "failed", code: "PROVIDER_FAILED", unspawned: false, startedAt: "2026-12-15T10:00:00.000Z", endedAt: "2026-12-15T10:01:00.000Z" }] }],
  ]);
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "failed", revision: 1, resultMessageId: null, closingMessageId: null, delegations: [step], budget: { calls: 2, maxCalls: 8, elapsedMs: 0 },
    nonParticipation: [] };
  const html = render(React.createElement(MessageExecutionStatus, { execution, conversation: value, messages, async onCommand() {} }));
  assert.match(html, /B<\/strong> · 已回复/);
  assert.match(html, /C<\/strong> · 复核未完成/);
  assert.match(html, /本轮参与 3 人/);
  assert.doesNotMatch(html, /未参与：C|跳过/);
});

test("only a completed frozen auto round claims the primary agent finished directly", () => {
  const route = { version: 2, mode: "coordinated", coordinatorParticipantId: "a", coordinatorSource: "primary", coordinatorAutoParticipation: true, primaryRevision: 2 };
  const source = (routing: any): any => ({ id: "root", sequence: 1, text: "work", primaryRevision: 2, addressedParticipantIds: ["b", "c"], status: "succeeded", routing });
  const execution = (state: string): any => ({ id: "x", rootMessageId: "root", ownerParticipantId: "a", state, revision: 1, resultMessageId: "r", closingMessageId: null, delegations: [], budget: { calls: 2, maxCalls: 8, elapsedMs: 0 },
    nonParticipation: [{ participantId: "b", reason: "协调者判断该成员无需参与；没有该成员的执行结果。", sourceMessageId: "r", kind: "skipped" }] });
  const show = (state: string, routing: any) => render(React.createElement(MessageExecutionStatus, { execution: execution(state), conversation: value, messages: new Map([["root", source(routing)]]), async onCommand() {} }));
  assert.match(show("completed", route), /主 Agent 直接完成/);
  assert.doesNotMatch(show("cancelled", route), /主 Agent 直接完成/);
  assert.doesNotMatch(show("completed", { version: 2, mode: "coordinated", coordinatorParticipantId: "b", coordinatorSource: "first_selected", primaryRevision: 2 }), /主 Agent 直接完成/);
});

test("a coordinator whose own call never started is not counted as participating", () => {
  const root = { id: "root", sequence: 1, text: "work", addressedParticipantIds: ["a"], status: "failed",
    deliveries: [{ participantId: "a", turnId: "t-root" }],
    attempts: [{ id: "t-root", state: "failed", code: "preflight", unspawned: true, startedAt: null, endedAt: "2026-12-15T10:00:00.000Z" }] };
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "failed", revision: 1, resultMessageId: null, closingMessageId: null, delegations: [],
    budget: { calls: 1, maxCalls: 8, elapsedMs: 0 }, nonParticipation: [] };
  const html = render(React.createElement(MessageExecutionStatus, { execution, conversation: value, messages: new Map([["root", root as any]]), async onCommand() {} }));
  assert.match(html, /本轮参与 0 人/);
});
