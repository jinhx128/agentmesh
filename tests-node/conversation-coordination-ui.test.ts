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
import { testExecutionBudget } from "./helpers/execution-budget.js";
import { groupedScenarios } from "./helpers/grouped-tests.js";

const value = { id: "c", workspaceId: "w", title: "team", state: "active", revision: 4, primaryParticipantId: "a", primaryRevision: 2,
  participants: ["a", "b", "c"].map(id => ({ id, name: id.toUpperCase(), enabled: true, sessionEpoch: 1, profileId: "p" })),
  primaryChange: { allowed: false, reasons: [{ code: "RESULT_UNKNOWN", messageId: "m" }] },
  transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "owner" }, messages: [], events: [] },
} as unknown as ConversationView;
const render = (element: React.ReactElement) => renderToStaticMarkup(React.createElement(MantineProvider, {}, element));
const composer = (text: string, participantIds: string[], conversation = value) => render(React.createElement(ConversationComposer, { client: {} as any, conversation, text, options: { participantIds, attachmentIds: [] }, busy: false, onText() {}, onOptions() {}, async onSubmit() {} }));

test("conversation coordination ui scenarios", groupedScenarios([
  ["new conversations and fresh chat drafts address all enabled members", () => {
  const created = { ...value, primaryParticipantId: "c", participants: value.participants.map(member => ({ ...member, enabled: member.id !== "b" })) };
  assert.deepEqual(initialConversationCommand(created, "start", ["file"]), {
    kind: "intent.submit", text: "start", participantIds: ["a", "c"], attachmentIds: ["file"], routingVersion: 1, expectedPrimaryRevision: 2,
  });
  const later = parseConversationComposer("continue", created);
  assert.equal(later.type, "command");
  if (later.type === "command" && later.command.kind === "send") assert.deepEqual(later.command.participantIds, ["a", "c"]);
  else assert.fail("expected send");
}],
  ["composer previews the unselected frozen primary for multiple recipients, including typed mentions", () => {
  for (const html of [composer("work", ["b", "c"]), composer("@B @C work", [])]) assert.match(html, /由 A 协调，B、C 参与/);
  assert.doesNotMatch(composer("work", ["b"]), /由 A 协调/);
  assert.doesNotMatch(composer("work", []), /协调/);
  assert.match(composer("work", ["b", "c"]), /附件需授权给：A、B、C/);
}],
  ["auto-participation previews and records selected members as candidates, not participants", () => {
  const auto = { ...value, primaryCoordination: true, coordinatorAutoParticipation: true } as unknown as ConversationView;
  assert.match(composer("work", ["b", "c"], auto), /由 A 协调，B、C 候选/);
  assert.doesNotMatch(composer("work", ["b", "c"], auto), /B、C 参与/);
  const m: any = { id: "m", text: "work", sequence: 1, primaryRevision: 2, addressedParticipantIds: ["b", "c"], effectiveParticipantIds: ["a"],
    routing: { version: 2, mode: "coordinated", coordinatorParticipantId: "a", coordinatorSource: "primary", coordinatorAutoParticipation: true, primaryRevision: 2 }, status: "succeeded" };
  const html = render(React.createElement(ConversationTimeline, { conversation: auto, messages: [m], async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {} }));
  assert.match(html, /由 A 协调，B、C 候选/);
}],
  ["candidate previews require the coordination switch and never list the coordinator as a candidate", () => {
  assert.match(composer("work", ["b", "c"], { ...value, coordinatorAutoParticipation: true } as unknown as ConversationView), /由 A 协调，B、C 参与/);
  const both = { ...value, primaryCoordination: true, coordinatorAutoParticipation: true } as unknown as ConversationView;
  assert.match(composer("work", ["a", "b"], both), /由 A 协调，B 候选/);
  assert.doesNotMatch(composer("work", ["a", "b"], both), /A、B 候选|A 候选/);
}],
  ["composer sends the displayed primary revision and routing contract without silently refreshing authority", () => {
  const result = parseConversationComposer("@B @C work", value);
  assert.equal(result.type, "command");
  if (result.type !== "command" || result.command.kind !== "send") throw new Error("expected send");
  assert.equal(result.command.routingVersion, 1); assert.equal(result.command.expectedPrimaryRevision, 2);
  assert.deepEqual(result.command.participantIds, ["b", "c"]);
}],
  ["timeline renders the coordinator accepted for the message even after the current primary changes", () => {
  const m: any = { id: "m", text: "work", sequence: 1, primaryRevision: 2, addressedParticipantIds: ["b", "c"], effectiveParticipantIds: ["a"], routing: { version: 1, mode: "coordinated", primaryRevision: 2, coordinatorParticipantId: "a" }, status: "succeeded" };
  const html = render(React.createElement(ConversationTimeline, { conversation: { ...value, primaryParticipantId: "b" }, messages: [m], async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {} }));
  assert.match(html, /由 A 协调，B、C 参与/);
}],
  ["unknown request offers whole-root manual close only when runtime exit evidence allows it", () => {
  const execution: any = { id: "e", rootMessageId: "m", ownerParticipantId: "a", state: "failed", revision: 3, delegations: [], budget: testExecutionBudget(1, 8, 0) };
  const v: ConversationView = { ...value, requestClosures: [{ executionId: "e", expectedRequestRevision: 3, messageId: "m", allowed: true, participantIds: ["a", "b"] }], transport: { ...value.transport!, messages: [{ id: "m", text: "work", sequence: 1, addressedParticipantIds: ["a"], primaryRevision: 2, status: "unknown" }] } };
  const html = render(React.createElement(MessageExecutionStatus, { execution, conversation: v, async onCommand() {} }));
  assert.match(html, /结束此请求（结果未核实）/);
  const blocked = render(React.createElement(MessageExecutionStatus, { execution, conversation: { ...v, requestClosures: [{ ...v.requestClosures![0], allowed: false }] }, async onCommand() {} }));
  assert.match(blocked, /退出尚未确认/);
  const closed = render(React.createElement(MessageExecutionStatus, { execution: { ...execution, state: "cancelled", manualClose: { requestId: "closed", closedAt: new Date().toISOString(), resultUnverified: true, turnProofs: [] } }, conversation: value, async onCommand() {} }));
  assert.match(closed, /已结束 · 结果未核实/); assert.doesNotMatch(closed, />继续<|aria-label="暂停这条请求"|新建工具会话/);
}],
  ["coordination failures give actionable Chinese feedback", () => {
  for (const [code, expected] of [
    ["PRIMARY_CHANGE_BUSY", /完成或取消.*请求/], ["PRIMARY_REVISION_CONFLICT", /主 Agent.*变化.*草稿/],
    ["HISTORY_SCOPE_DENIED", /授权.*协调.*成员/], ["REQUEST_EXIT_UNCONFIRMED", /进程.*退出.*核对/],
    ["REQUEST_REVISION_CONFLICT", /请求状态.*更新/], ["DELEGATION_WAIT_CYCLE", /等待.*循环/],
    ["EXECUTION_REVISION_CONFLICT", /请求状态.*更新.*刷新/], ["RESUME_TARGET_UNAVAILABLE", /继续目标.*变化|继续目标.*不可恢复/],
    ["MEMBERS_RUNNING", /仍有成员请求正在运行/],
  ] as const) assert.match(conversationErrorMessage(new Error(code)), expected, code);
}],
  ["participation summary and headline stay consistent before the root message page loads", () => {
  const execution: any = { id: "e", rootMessageId: "m", ownerParticipantId: "a", state: "completed", revision: 3,
    delegations: [{ id: "d", ownerParticipantId: "b", state: "done" }, { id: "d2", ownerParticipantId: "c", state: "cancelled" }],
    nonParticipation: [{ participantId: "c", kind: "skipped", reason: "跳过" }], budget: testExecutionBudget(3, 8, 100) };
  const html = render(React.createElement(MessageExecutionStatus, { execution, conversation: value, async onCommand() {} }));
  assert.match(html, /参与：A、B/);
  assert.match(html, /本轮参与 2 人 · 跳过 1 人/);
}],
  ["normal active requests do not show an unconfirmed-exit warning, and waiting roots offer a reply field", () => {
  const execution: any = { id: "e", rootMessageId: "m", ownerParticipantId: "a", state: "active", revision: 3, delegations: [], budget: testExecutionBudget(1, 8, 0) };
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
}],
  ["a request uses one progress indicator from queue to team replies and clears it on completion", () => {
  const root = { id: "m", text: "work", sequence: 1, addressedParticipantIds: ["a"], status: "queued" };
  const reply = { ...root, id: "r", sequence: 2, senderParticipantId: "a", executionId: "e", status: "succeeded" };
  const execution = { id: "e", state: "active", rootMessageId: root.id, ownerParticipantId: "a", revision: 1,
    delegations: [{ id: "d", ownerParticipantId: "b", state: "running" }], budget: testExecutionBudget(1, 8, 0) };
  const show = (state?: string, replies = false) => render(React.createElement(ConversationTimeline, {
    conversation: { ...value, executions: state ? [{ ...execution, state } as any] : [], requestClosures: [{ executionId: "e", expectedRequestRevision: 1, messageId: "m", allowed: false, participantIds: ["a"] }] },
    messages: (replies ? [root, reply] : [root]) as any, async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {},
  }));
  for (const html of [show(), show("active"), show("active", true)]) {
    assert.equal(html.match(/class="timeline-message-progress"/g)?.length, 1);
    assert.doesNotMatch(html, /取消排队|取消本次请求|关联进程的退出尚未确认|已保存 · 排队中/);
  }
  assert.doesNotMatch(show("completed", true), /class="timeline-message-progress"/);
}],
  ["partial team failures stay with their final summary across overlapping requests", () => {
  const make = (id: string, sequence: number, fields = {}): any => ({ id, sequence, text: id, addressedParticipantIds: ["a"], status: "succeeded", ...fields });
  const root = make("question", 1), interim = make("interim", 2, { senderParticipantId: "a", executionId: "e" });
  const failed = make("assigned", 3, { internal: true, executionId: "e", status: "failed", deliveries: [{ participantId: "b", turnId: "turn" }], attempts: [{ id: "turn", code: "PROVIDER_RESPONSE_INVALID" }] });
  const other = make("unrelated", 4), closing = make("closing", 5, { internal: true, executionId: "e", deliveries: [{ outputMessageId: "summary" }] });
  const final = make("summary", 6, { senderParticipantId: "a", executionId: "e", inputMessageIds: [closing.id] });
  const show = (summarized: boolean) => {
    const messages = [root, interim, failed, other, ...(summarized ? [closing, final] : [])];
    const execution: any = { id: "e", rootMessageId: root.id, state: "failed", ownerParticipantId: "a", resultMessageId: summarized ? final.id : interim.id, closingMessageId: closing.id,
      delegations: [{ id: "work", ownerParticipantId: "b", state: "failed", dispatchMessageId: failed.id }], budget: testExecutionBudget(3, 8, 120) };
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
}],
  ["multiple failed assignments show each dispatch receipt, independent of the coordinator's successful retry", () => {
  const steps = ["b", "c"].map(id => ({ id, state: "failed", ownerParticipantId: id, dispatchMessageId: `dispatch-${id}` }));
  const messages = steps.map((step, i) => ({ id: step.dispatchMessageId,
    deliveries: [{ participantId: step.ownerParticipantId, turnId: step.id }],
    attempts: [{ id: step.id, state: "failed", code: i ? "PROVIDER_PREPARE_FAILED" : "NATIVE_BINDING_CONFIG_CHANGED" }],
  }));
  const html = render(React.createElement(MessageExecutionStatus, {
    execution: { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "failed", delegations: steps, budget: testExecutionBudget(4, 8, 0) } as any,
    messages: new Map(messages.map(m => [m.id, m as any])), conversation: value, async onCommand() {}, onDetails() {}, renderEvidence: id => `receipt:${id}`,
  }));
  assert.match(html, /B<\/strong>[^<]*未完成[^]*?工具配置与原会话不匹配/);
  assert.match(html, /C<\/strong>[^<]*未完成[^]*?工具准备失败/);
  assert.doesNotMatch(html, /receipt:root/);
}],
  ["direct executions share one round while overlapping requests and unrelated legacy replies stay distinct", async () => {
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
}],
  ["coordinated candidates without an assignment or reply do not become empty member tabs", async () => {
  const { roundMembers } = await import("../apps/studio-web/src/features/workspaces/reply-rounds.js");
  const root: any = { id: "root", addressedParticipantIds: ["a", "b", "c"], routing: { mode: "coordinated", coordinatorParticipantId: "a" }, status: "cancelled" };
  const reply = { id: "reply-a", senderParticipantId: "a" } as any;
  const paused = { id: "root", root, executions: [{ id: "e", ownerParticipantId: "a", state: "paused", delegations: [] } as any], replies: [reply] };
  assert.deepEqual(roundMembers(paused).ids, ["a"], "unassigned candidates never produce blank tabs in a paused round");
  const pausedWithoutReply = { ...paused, executions: [{ ...paused.executions[0], state: "paused" }], replies: [] };
  assert.deepEqual(roundMembers(pausedWithoutReply).ids, ["a"], "a paused coordinator remains visible so its paused status does not disappear");
  const active = { ...paused, root: { ...root, status: "running" }, executions: [{ ...paused.executions[0], state: "active", delegations: [{ ownerParticipantId: "b", state: "queued" }] }] };
  assert.deepEqual(roundMembers(active).ids, ["a", "b"], "while active, only the coordinator and actually assigned members are shown");
}],
  ["partial history does not invent an empty coordinator tab from execution metadata", async () => {
  const { roundMembers } = await import("../apps/studio-web/src/features/workspaces/reply-rounds.js");
  const execution: any = { id: "e", rootMessageId: "older-root", ownerParticipantId: "a", state: "paused", delegations: [{ ownerParticipantId: "b", state: "done" }] };
  const empty = { id: "older-root", executions: [execution], replies: [] } as any;
  assert.deepEqual(roundMembers(empty).ids, []);
  const partial = { ...empty, replies: [{ id: "reply-b", senderParticipantId: "b" }] } as any;
  assert.deepEqual(roundMembers(partial).ids, ["b"], "only a member with a loaded reply is selectable when the root is outside the page");
}],
  ["failed delegated members stay listed after a takeover even without a current reply", async () => {
  const { roundMembers } = await import("../apps/studio-web/src/features/workspaces/reply-rounds.js");
  const at = "2026-12-30T10:50:00.000Z";
  const root: any = { id: "root", sequence: 1, status: "succeeded", text: "work",
    addressedParticipantIds: ["a", "b", "c", "d"], routing: { version: 2, mode: "coordinated", coordinatorParticipantId: "a" } };
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "completed", resultMessageId: "ra", closingMessageId: "close",
    delegations: [
      { id: "b-step", ownerParticipantId: "b", state: "done", dispatchMessageId: "db", resultMessageId: "rb" },
      { id: "c-step", ownerParticipantId: "c", state: "done", dispatchMessageId: "dc", resultMessageId: "rc" },
      { id: "takeover", ownerParticipantId: "a", state: "done", takenOverBy: "a", dispatchMessageId: "dc-takeover", resultMessageId: "ra" },
    ] };
  const reply = (id: string, sender: string, sequence: number) => ({ id, sequence, senderParticipantId: sender, executionId: "x", text: id, status: "succeeded" }) as any;
  const replies = [reply("ra", "a", 8), reply("rb", "b", 5), reply("rc", "c", 6)];
  const lookup = new Map<string, any>([
    ["root", root],
    ["failed-d", { id: "failed-d", sequence: 4, internal: true, executionId: "x", delegationId: "takeover", addressedParticipantIds: ["d"], status: "failed",
      deliveries: [{ participantId: "d", turnId: "td", state: "failed", outputMessageId: null }],
      attempts: [{ id: "td", state: "failed", code: "PROVIDER_FAILED", startedAt: at, endedAt: at }] }],
    ...replies.map(m => [m.id, m] as [string, any]),
  ]);
  const round: any = { id: "root", root, executions: [execution], replies };
  assert.deepEqual(roundMembers(round).ids, ["a", "b", "c"]);
  const members = roundMembers(round, lookup);
  assert.deepEqual(members.ids, ["a", "b", "c", "d"], "a failed member stays visible after its step is taken over");
  assert.equal(members.failed.has("d"), true);
  const html = render(React.createElement(ConversationReplyRound, { round, member: (id: string) => id.toUpperCase(), renderMessage: (m: any) => React.createElement("p", { key: m.id }, m.text),
    messages: lookup, folded: true, roles: { roundLead: "a" }, statuses: null, superseded: false }));
  assert.match(html, /aria-label="D · 执行未完成"/);
  assert.match(html, /class="reply-tab-failure" aria-hidden="true">!<\/span>/);
}],
  ["a failed member without a reply shows the same reply frame with failure details", () => {
  const root: any = { id: "root", sequence: 1, status: "succeeded", text: "work", addressedParticipantIds: ["a", "b"], routing: { version: 2, mode: "coordinated", coordinatorParticipantId: "a" } };
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "completed",
    delegations: [{ id: "b-step", ownerParticipantId: "b", state: "done", resultMessageId: "rb" },
      { id: "takeover", ownerParticipantId: "a", state: "done", takenOverBy: "a", resultMessageId: "ra" }], budget: testExecutionBudget(2, 8, 5000) };
  const lookup = new Map<string, any>([
    ["root", root],
    ["failed-a", { id: "failed-a", sequence: 2, internal: true, executionId: "x", addressedParticipantIds: ["a"], status: "failed",
      deliveries: [{ participantId: "a", turnId: "ta", state: "failed", outputMessageId: null }],
      attempts: [{ id: "ta", state: "failed", code: "PROVIDER_FAILED", cliError: "API Error: 400 模型不可用",
        startedAt: "2026-12-30T10:00:00.000Z", endedAt: "2026-12-30T10:00:05.000Z",
        tools: [{ kind: "web", title: "搜索一", status: "failed", detail: "API Error: 400 模型不可用" }, { kind: "web", title: "搜索二", status: "denied", detail: "用户拒绝联网搜索" }] }] }],
    ["rb", { id: "rb", sequence: 3, senderParticipantId: "b", executionId: "x", text: "B 的回复", status: "succeeded" }],
  ]);
  const round: any = { id: "root", root, executions: [execution], replies: [lookup.get("rb")] };
  const html = render(React.createElement(ConversationReplyRound, { round, member: () => "A", renderMessage: () => null,
    messages: lookup, folded: true, roles: { roundLead: "a" }, statuses: null, superseded: false }));
  assert.match(html, /<div class="timeline-message-text reply-placeholder is-failure">/);
  assert.match(html, /class="reply-failure-title">该成员未完成本轮回复<\/p>/);
  assert.match(html, /class="reply-failure-reason">CLI 报错：API Error: 400 模型不可用<\/p>/);
  assert.match(html, /class="reply-failure-meta">耗时 5秒 · 调用工具 2 项（2 项失败）<\/p>/);
  assert.match(html, /class="reply-failure-tools" aria-label="失败的工具调用"/);
  assert.match(html, /class="reply-failure-tool-kind">联网<\/span><code class="reply-failure-tool-name" title="搜索一">搜索一<\/code>/);
  assert.match(html, /class="reply-failure-tool-reason">API Error: 400 模型不可用<\/p>/);
  assert.match(html, /class="reply-failure-tool-status">被拒绝<\/span>/);
  assert.match(html, /class="reply-failure-tool-reason">用户拒绝联网搜索<\/p>/);
  const css = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(css, /\.timeline-round > \.reply-tabs > \.mantine-Tabs-panel > \.message-execution-status\{margin-inline-start:0/,"member details align with the indented reply column");
  assert.match(css, /\.reply-placeholder \{[^}]*width: fit-content[^}]*max-width: 100%[^}]*font-size: var\(--studio-fs-sm\)/,"failed reply uses the message frame");
  assert.match(css, /\.reply-failure-title \{[^}]*font-weight: 600/);
  assert.match(css, /\.reply-placeholder\.is-failure \.reply-failure-reason \{[^}]*color: var\(--studio-danger-7\)/,"the failure reason in the placeholder is red");
  assert.match(css, /\.reply-failure-tools \{ display: flex; flex-direction: column; gap: 4px/);
  assert.match(css, /\.reply-failure-tool-reason \{[^}]*white-space: pre-wrap/);
}],
  ["a paused status does not repeat a member failure already shown in the reply placeholder", () => {
  const conversation: any = { ...value, state: "paused", transport: { ...value.transport, queue: { frozen: true, reason: "user" } } };
  const execution: any = { id: "x", rootMessageId: "m", ownerParticipantId: "a", revision: 1, state: "paused", budget: testExecutionBudget(1, 8, 1000),
    delegations: [{ id: "d", ownerParticipantId: "b", state: "failed", dispatchMessageId: "dm", dependsOn: [], resultMessageId: null }] };
  const messages: any[] = [
    { id: "m", sequence: 1, text: "request", addressedParticipantIds: ["a", "b"], status: "cancelled" },
    { id: "dm", sequence: 2, addressedParticipantIds: ["b"], status: "failed",
      deliveries: [{ participantId: "b", turnId: "tb", state: "failed" }],
      attempts: [{ id: "tb", state: "failed", code: "PROVIDER_FAILED", cliError: "CLI 报错：启动失败" }] },
  ];
  const html = render(React.createElement(MessageExecutionStatus, { execution, conversation, messages: new Map(messages.map(m => [m.id, m])), onCommand: async () => {} }));
  assert.match(html, /会话已暂停/);
  assert.doesNotMatch(html, /成员报错|CLI 报错/);
}],
  ["a delayed coordinator stays selected and queued, executing and summarizing stages use runtime evidence", async () => {
  const { roundPhase } = await import("../apps/studio-web/src/features/workspaces/reply-rounds.js");
  const root: any = { id: "root", text: "request", sequence: 1, addressedParticipantIds: ["b","c"], routing: { mode: "coordinated", coordinatorParticipantId: "a" }, status: "running", deliveries: [{participantId:"a",state:"running"}] };
  const b: any = { ...root, text: "B is already done", sequence: 2, id: "b-reply", senderParticipantId: "b", executionId:"e" };
  const e: any = { id: "e", rootMessageId: root.id, ownerParticipantId: "a", state: "active", delegations: [], budget: testExecutionBudget(1, 8, 0) };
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
}],
  ["failed members show the CLI's exact reason without opening receipts, grouped only when the messages match", () => {
  const steps = ["b", "c"].map(id => ({ id, state: "failed", ownerParticipantId: id, dispatchMessageId: `dispatch-${id}` }));
  const renderErrors = (reasons: string[]) => render(React.createElement(MessageExecutionStatus, {
    execution: { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "failed", delegations: steps, budget: testExecutionBudget(3, 8, 0) } as any,
    messages: new Map(steps.map((s, i) => [s.dispatchMessageId, { deliveries: [{participantId:s.id, turnId:s.id}], attempts: [{id:s.id, state:"failed", code:"PROVIDER_FAILED", cliError:reasons[i]}] } as any])), conversation: value, async onCommand() {},
  })).split("<details")[0];
  const quota = "HTTP 403 · 本周期配额已用完";
  assert.match(renderErrors([quota,quota]), /B、C<\/strong> · CLI 报错：HTTP 403 · 本周期配额已用完/);
  const distinct = renderErrors([quota,"getaddrinfo ENOTFOUND"]);
  assert.match(distinct, /B<\/strong> · CLI 报错：HTTP 403/); assert.match(distinct, /C<\/strong> · CLI 报错：getaddrinfo ENOTFOUND/);
}],
  ["a coordinated reply header lists actual participants instead of skipped candidates", () => {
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
}],
  ["a failed final summary falls back to normal member replies and one compact status", () => {
  const root: any = { id: "root", sequence: 1, text: "compare", status: "succeeded", addressedParticipantIds: ["a", "b", "c"], routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "a", coordinatorAutoParticipation: false }, primaryRevision: 0 };
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "failed", revision: 1, resultMessageId: "opening", closingMessageId: "closing", delegations: [
    { id: "b-step", ownerParticipantId: "b", state: "done", dispatchMessageId: "db", resultMessageId: "rb" },
    { id: "c-step", ownerParticipantId: "c", state: "done", dispatchMessageId: "dc", resultMessageId: "rc" }], budget: testExecutionBudget(3, 8, 1) };
  const reply = (id: string, sender: string, text: string) => ({ id, sequence: id === "rb" ? 4 : 5, text, senderParticipantId: sender, addressedParticipantIds: [sender], primaryRevision: 0, executionId: "x", status: "succeeded" }) as any;
  const messages: any[] = [root,
    reply("rb", "b", "成员 B 的完整结论"), reply("rc", "c", "成员 C 的完整结论"),
    { id: "closing", sequence: 6, text: "summary", internal: true, executionId: "x", addressedParticipantIds: ["a"], primaryRevision: 0, status: "failed", attempts: [{ id: "t", state: "failed", code: "HISTORY_SCOPE_DENIED", unspawned: true, startedAt: null }] }];
  const conversation: any = { ...value, state: "active", executions: [execution], transport: { ...value.transport, messages } };
  const html = render(React.createElement(ConversationTimeline, { conversation, messages, onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {} }));
  assert.match(html, /class="summary-failure-entry"/);
  assert.match(html, /class="execution-action-row"[\s\S]*?class="execution-action-state"[\s\S]*?未生成最终汇总[\s\S]*?execution-retry-action[\s\S]*?>重试<\/span>/);
  assert.match(html, /title="由本轮协调者 A 沿用已有成员结果，重新生成最终汇总"/);
  assert.doesNotMatch(html, /成员 B 的完整结论|HISTORY_SCOPE_DENIED|汇总没有完成|未完成，请查看执行证据/, "collapsed summary failure shows only the action row");
  const source = readFileSync("apps/studio-web/src/features/workspaces/ConversationReplyRound.tsx", "utf8");
  assert.match(html, /class="text-action summary-only-failure-expand"[^>]*aria-expanded="false"[^>]*>展开成员回复<\/button>/, "member replies expand on demand below the action row");
  assert.doesNotMatch(source, /Popover|summary-only-failure-results|summaryResults\.map/, "summary failure uses the shared action row");
  assert.match(source, /summary-only-failure-controls[\s\S]*?summaryExpanded && <div className="summary-only-failure-expanded">\{body\}<\/div>/, "the expand control reveals full replies on demand");
  assert.match(source, /const displayDuration = summaryFailure \? undefined : duration/, "expanded summary replies omit the extra round duration");
}],
  ["a running coordinated round shows selected members as pending avatars until assignments are known", () => {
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
}],
  ["participation counts follow the runtime's receipt-derived record", () => {
  const attempt = (id: string, fields: Record<string, unknown> = {}) => ({ id, epoch: 1, state: "failed", code: "timeout", unspawned: false, startedAt: "2026-12-15T10:00:00.000Z", endedAt: "2026-12-15T10:01:00.000Z", ...fields });
  const step = (id: string, state: string) => ({ id, ownerParticipantId: id, reviewerParticipantId: null, state, dependsOn: [], dispatchMessageId: `d-${id}`, resultMessageId: null, reviewMessageId: null, inputMessageIds: [] });
  const messages = new Map<string, any>([
    ["d-b", { id: "d-b", deliveries: [{ participantId: "b", turnId: "t-b" }], attempts: [attempt("t-b")] }],
    ["d-c", { id: "d-c", deliveries: [{ participantId: "c", turnId: "t-c" }], attempts: [attempt("t-c", { unspawned: true, startedAt: null, endedAt: null })] }],
    ["d-d", { id: "d-d", deliveries: [{ participantId: "d", turnId: "t-d" }], attempts: [attempt("t-d", { state: "cancelled" })] }],
  ]);
  const conversation = { ...value, participants: [...value.participants, { id: "d", name: "D", enabled: true, sessionEpoch: 1 }] } as unknown as ConversationView;
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "cancelled", revision: 1, resultMessageId: null, closingMessageId: null,
    delegations: [step("b", "failed"), step("c", "failed"), step("d", "cancelled")], budget: testExecutionBudget(3, 8, 0),
    // The runtime lists only members that never started; D started before it was cancelled.
    nonParticipation: [{ participantId: "c", reason: "执行未启动（该步骤没有产出）；没有该成员的执行结果。", sourceMessageId: "m", kind: "not-started" }] };
  const html = render(React.createElement(MessageExecutionStatus, { execution, conversation, messages, async onCommand() {} }));
  // A, B and D started; C never got past preflight.
  assert.match(html, /本轮参与 3 人/);
  assert.match(html, /跳过 1 人/);
  assert.doesNotMatch(html, /D<\/strong> · 未参与/);
}],
  ["a completed coordinated round headline names who participated, not who skipped", () => {
  const root = { id: "root", sequence: 1, text: "work", addressedParticipantIds: ["b", "c"], status: "succeeded" };
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "completed", revision: 1, resultMessageId: "result", closingMessageId: null,
    delegations: [{ id: "b-step", ownerParticipantId: "b", reviewerParticipantId: null, state: "done", dependsOn: [], dispatchMessageId: "d-b", resultMessageId: "r-b", reviewMessageId: null, inputMessageIds: [] }],
    budget: testExecutionBudget(2, 8, 0),
    nonParticipation: [{ participantId: "c", reason: "协调者判断该成员无需参与；没有该成员的执行结果。", sourceMessageId: "result", kind: "skipped" }] };
  const html = render(React.createElement(MessageExecutionStatus, { execution, conversation: value, messages: new Map<string, any>([["root", root]]), async onCommand() {} }));
  const summary = html.split("<details")[0];
  assert.match(summary, /参与：A、B/);
  assert.doesNotMatch(summary, /未参与：C/);
}],
  ["a coordinator whose original call was cancelled before start still participates after its recovery succeeds", () => {
  const root = { id: "root", sequence: 1, text: "work", addressedParticipantIds: ["a", "b"], status: "succeeded", executionId: "x",
    routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "a", coordinatorAutoParticipation: true },
    deliveries: [{ participantId: "a", turnId: "t0" }], attempts: [{ id: "t0", state: "cancelled", code: "CANCELLED_SESSION_REUSABLE", unspawned: true, startedAt: null }] };
  const recovery = { id: "recovery", sequence: 2, text: "recover", addressedParticipantIds: ["a"], status: "succeeded", executionId: "x",
    deliveries: [{ participantId: "a", turnId: "t1" }], attempts: [{ id: "t1", state: "succeeded", startedAt: "2026-12-18T00:00:00.000Z" }] };
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "completed", revision: 1, resultMessageId: null, closingMessageId: null,
    delegations: [], budget: testExecutionBudget(2, 8, 0),
    nonParticipation: [{ participantId: "b", reason: "协调者判断该成员无需参与。", sourceMessageId: "root", kind: "skipped" }] };
  const conversation = { ...value, transport: { ...value.transport!, messages: [root, recovery] } } as unknown as ConversationView;
  const html = render(React.createElement(MessageExecutionStatus, { execution, conversation, messages: new Map<string, any>([["root", root], ["recovery", recovery]]), async onCommand() {} }));
  const summary = html.split("<details")[0];
  assert.match(summary, /参与：A/);
  assert.doesNotMatch(summary, /参与：无/);
  assert.match(html, /本轮参与 1 人/);
  assert.match(html, /主 Agent 直接完成/);
}],
  ["a review that started and failed is attributed to the reviewer instead of being called never started", () => {
  const step = { id: "work", ownerParticipantId: "b", reviewerParticipantId: "c", state: "failed", dependsOn: [], dispatchMessageId: "review", resultMessageId: "done-b", reviewMessageId: null, inputMessageIds: [] };
  const messages = new Map<string, any>([
    ["done-b", { id: "done-b", sequence: 2, text: "result", status: "succeeded" }],
    ["review", { id: "review", deliveries: [{ participantId: "c", turnId: "t-review" }], attempts: [{ id: "t-review", state: "failed", code: "PROVIDER_FAILED", unspawned: false, startedAt: "2026-12-15T10:00:00.000Z", endedAt: "2026-12-15T10:01:00.000Z" }] }],
  ]);
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "failed", revision: 1, resultMessageId: null, closingMessageId: null, delegations: [step], budget: testExecutionBudget(2, 8, 0),
    nonParticipation: [] };
  const html = render(React.createElement(MessageExecutionStatus, { execution, conversation: value, messages, async onCommand() {} }));
  assert.match(html, /B<\/strong> · 已回复/);
  assert.match(html, /C<\/strong> · 复核未完成/);
  assert.match(html, /本轮参与 3 人/);
  assert.doesNotMatch(html, /未参与：C|跳过/);
}],
  ["only a completed frozen auto round claims the primary agent finished directly", () => {
  const route = { version: 2, mode: "coordinated", coordinatorParticipantId: "a", coordinatorSource: "primary", coordinatorAutoParticipation: true, primaryRevision: 2 };
  const source = (routing: any): any => ({ id: "root", sequence: 1, text: "work", primaryRevision: 2, addressedParticipantIds: ["b", "c"], status: "succeeded", routing });
  const execution = (state: string): any => ({ id: "x", rootMessageId: "root", ownerParticipantId: "a", state, revision: 1, resultMessageId: "r", closingMessageId: null, delegations: [], budget: testExecutionBudget(2, 8, 0),
    nonParticipation: [{ participantId: "b", reason: "协调者判断该成员无需参与；没有该成员的执行结果。", sourceMessageId: "r", kind: "skipped" }] });
  const show = (state: string, routing: any) => render(React.createElement(MessageExecutionStatus, { execution: execution(state), conversation: value, messages: new Map([["root", source(routing)]]), async onCommand() {} }));
  assert.match(show("completed", route), /主 Agent 直接完成/);
  assert.doesNotMatch(show("cancelled", route), /主 Agent 直接完成/);
  assert.doesNotMatch(show("completed", { version: 2, mode: "coordinated", coordinatorParticipantId: "b", coordinatorSource: "first_selected", primaryRevision: 2 }), /主 Agent 直接完成/);
}],
  ["a coordinator whose own call never started is not counted as participating", () => {
  const root = { id: "root", sequence: 1, text: "work", addressedParticipantIds: ["a"], status: "failed",
    deliveries: [{ participantId: "a", turnId: "t-root" }],
    attempts: [{ id: "t-root", state: "failed", code: "preflight", unspawned: true, startedAt: null, endedAt: "2026-12-15T10:00:00.000Z" }] };
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "failed", revision: 1, resultMessageId: null, closingMessageId: null, delegations: [],
    budget: testExecutionBudget(1, 8, 0), nonParticipation: [] };
  const html = render(React.createElement(MessageExecutionStatus, { execution, conversation: value, messages: new Map([["root", root as any]]), async onCommand() {} }));
  assert.match(html, /本轮参与 0 人/);
}],
  ["failed member state follows the newest attempt and ignores superseded failures", async () => {
  const { roundMembers, roundMemberAttempts, executionMessageIndex } = await import("../apps/studio-web/src/features/workspaces/reply-rounds.js");
  const root: any = { id: "root", sequence: 1, addressedParticipantIds: ["a", "b"], routing: { mode: "coordinated", coordinatorParticipantId: "a" }, status: "running" };
  const replyB: any = { id: "rb", sequence: 3, senderParticipantId: "b", executionId: "x", text: "B 结果", status: "succeeded" };
  const oldFail: any = { id: "old", sequence: 4, executionId: "x", addressedParticipantIds: ["a"],
    deliveries: [{ participantId: "a", turnId: "t-old", state: "failed" }],
    attempts: [{ id: "t-old", state: "failed", code: "PROVIDER_FAILED", cliError: "旧失败", startedAt: "2026-12-30T10:00:00.000Z", endedAt: "2026-12-30T10:00:05.000Z" }] };
  const retryRunning: any = { id: "retry", sequence: 5, executionId: "x", addressedParticipantIds: ["a"],
    deliveries: [{ participantId: "a", turnId: "t-new", state: "running" }],
    attempts: [{ id: "t-new", state: "running", startedAt: "2026-12-30T10:01:00.000Z", endedAt: null }] };
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "active", delegations: [{ id: "a-work", ownerParticipantId: "a", state: "running" }] };
  const round: any = { id: "root", root, executions: [execution], replies: [replyB] };
  const lookup = new Map<string, any>([["root", root], ["rb", replyB], ["old", oldFail], ["retry", retryRunning]]);
  const attempts = roundMemberAttempts(round, lookup);
  assert.equal(attempts.get("a")?.state, "running");
  assert.equal(attempts.get("a")?.failed, false);
  assert.equal(roundMembers(round, lookup).failed.has("a"), false, "a running retry clears the historical failure marker");
  const renderRound = (messages: Map<string, any>) => render(React.createElement(ConversationReplyRound, { round, member: (id: string) => id.toUpperCase(), renderMessage: (m: any) => m.text,
    messages, folded: true, roles: { roundLead: "a" }, statuses: null, superseded: false }));
  const runningHtml = renderRound(lookup);
  assert.doesNotMatch(runningHtml, /旧失败|该成员未完成本轮回复/);
  const retryFailed: any = { ...retryRunning, id: "retry-failed", sequence: 6, deliveries: [{ participantId: "a", turnId: "t-fail-2", state: "failed" }],
    attempts: [{ id: "t-fail-2", state: "failed", code: "PROVIDER_FAILED", cliError: "新失败", startedAt: "2026-12-30T10:02:00.000Z", endedAt: "2026-12-30T10:02:05.000Z" }] };
  const failedHtml = renderRound(new Map([...lookup, ["retry-failed", retryFailed]]));
  assert.match(failedHtml, /CLI 报错：新失败/);
  assert.doesNotMatch(failedHtml, /旧失败/);
  const retrySucceeded: any = { ...retryRunning, id: "retry-ok", sequence: 7, deliveries: [{ participantId: "a", turnId: "t-ok", state: "succeeded" }],
    attempts: [{ id: "t-ok", state: "succeeded", startedAt: "2026-12-30T10:03:00.000Z", endedAt: "2026-12-30T10:03:05.000Z" }] };
  const succeededLookup = new Map([...lookup, ["retry-ok", retrySucceeded]]);
  assert.equal(roundMemberAttempts(round, succeededLookup).get("a")?.state, "succeeded");
  assert.equal(roundMembers(round, succeededLookup).failed.has("a"), false);
  assert.equal(executionMessageIndex(lookup), executionMessageIndex(lookup), "execution message index is shared per lookup map");
}],
]));

test("long recipient labels stay capped at 80% with ellipsis and merged results stay inside the reply bubble", () => {
  const css = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(css, /\.timeline-message\.is-user \.timeline-message-role\{[^}]*max-width:80%[^}]*overflow:hidden[^}]*text-overflow:ellipsis/);
  assert.doesNotMatch(css, /\.timeline-message\.is-user \.timeline-message-role::-webkit-scrollbar/);
  assert.match(css, /\.message-execution-retry\{[^}]*justify-content:center/);
  assert.match(css, /\.execution-action-row\{[^}]*align-items:center[^}]*justify-content:center[^}]*flex-wrap:wrap[^}]*text-align:center/,"exception rows use the centered compact layout");
  assert.match(css, /\.execution-action-row \.mantine-Button-root\{[^}]*height:20px[^}]*background:var\(--studio-danger-0\)[^}]*color:var\(--studio-danger-7\)/,"retry controls match the compact red-tinted continue button");
  assert.match(css, /\.round-results \{[^}]*border-top: 1px solid var\(--studio-n-2\)/);
});
