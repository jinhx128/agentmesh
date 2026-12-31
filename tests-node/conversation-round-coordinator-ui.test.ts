import assert from "node:assert/strict";
import { testExecutionBudget } from "./helpers/execution-budget.js";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import type { ConversationView, MessageExecution } from "../packages/sdk/src/index.js";
import { ConversationTimeline } from "../apps/studio-web/src/features/workspaces/ConversationTimeline.js";
import { ReplyDisplayPreference } from "../apps/studio-web/src/features/workspaces/ReplyDisplayPreference.js";
import { DEFAULT_STUDIO_GENERAL_SETTINGS, loadStudioGeneralSettings } from "../apps/studio-web/src/api/general-settings.js";
import type { TimelineMessage } from "../apps/studio-web/src/features/workspaces/reply-rounds.js";

const members = ["a", "b", "c"].map(id => ({ id, name: id.toUpperCase(), enabled: true }));
function display(messages: TimelineMessage[], { executions = [], primaryParticipantId = "b", primaryRevision = 2, history = messages, participants = members, receipts }: {
  executions?: MessageExecution[]; primaryParticipantId?: string; primaryRevision?: number; history?: TimelineMessage[]; participants?: typeof members; receipts?: ReadonlyMap<string, any>;
} = {}) {
  const timeline = React.createElement(ConversationTimeline, {
    conversation: { state: "active", primaryParticipantId, primaryRevision, participants, executions, transport: { queue: { frozen: false }, messages: history } } as unknown as ConversationView,
    messages, receipts, async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {},
  });
  return renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ReplyDisplayPreference, { children: timeline })));
}
const peerRoot = (source: "first_selected" | "explicit" = "explicit"): TimelineMessage => ({ id: "root", sequence: 1, primaryRevision: 1, text: "work", status: "succeeded",
  addressedParticipantIds: source === "explicit" ? ["c", "b"] : ["b", "c"], effectiveParticipantIds: ["b"],
  routing: { version: 2, mode: "coordinated", primaryRevision: 1, coordinatorSource: source, coordinatorParticipantId: "b" },
});
const answer: TimelineMessage = { id: "result", sequence: 2, primaryRevision: 1, text: "B 的最终结论", status: "succeeded", addressedParticipantIds: ["b"], senderParticipantId: "b", executionId: "e", inputMessageIds: ["close"] };
const execution = { id: "e", rootMessageId: "root", ownerParticipantId: "b", resultMessageId: "result", closingMessageId: "close", state: "failed", delegations: [{ id: "d", ownerParticipantId: "c", state: "failed" }], budget: testExecutionBudget(3, 8, 0) } as MessageExecution;

for (const source of ["first_selected", "explicit"] as const) test(`the ${source} coordinator stays selected and named after a primary change, including when its root is off page`, () => {
  const root = peerRoot(source);
  for (const page of [[root, answer], [answer]]) {
    const html = display(page, { executions: [execution], history: [root, answer] });
    assert.match(html, /aria-label="B · 本轮协调者"/);
    assert.match(html, /class="reply-tab-coordinator"/);
    assert.doesNotMatch(html, /主 Agent|aria-label="A[^"]*"/);
    assert.match(html, /B 的最终结论/);
    assert.match(html, /本轮由 B 协调。/);
    assert.match(html, /title="由本轮协调者 B [^"]*"/);
    assert.match(html, /execution-retry-action[\s\S]*?>重试<\/span>/);
    const retryAt = html.indexOf('class="message-execution-retry"');
    assert.ok(retryAt > html.indexOf("B 的最终结论"), "the exception row renders below the reply content");
    assert.match(html.slice(retryAt), /class="execution-action-state"[\s\S]*?<span>[^<]+<\/span>[\s\S]*?execution-retry-action[\s\S]*?>重试<\/span>/, "reason precedes its retry button");
    assert.doesNotMatch(html.slice(html.indexOf('class="message-execution-actions"'), html.indexOf('class="execution-detail-body')), /execution-retry-action|>重试<\/span>/, "retry no longer shares the details toggle row");
  }
});

test("a round whose coordinator failed before delegating still offers coordinator retry", () => {
  const at = "2026-12-18T07:04:43.000Z";
  const root: TimelineMessage = { ...peerRoot(), id: "failed-root", status: "failed", attempts: [{ id: "t", epoch: 1, state: "failed", code: "PROVIDER_FAILED", cliError: "401 Unauthorized", unspawned: false, startedAt: at, endedAt: at }], deliveries: [{ participantId: "b", turnId: "t", state: "failed", outputMessageId: null }] };
  const failed = { id: "ef", rootMessageId: root.id, ownerParticipantId: "b", state: "failed", delegations: [], budget: testExecutionBudget(1, 8, 42510, 1800000), nonParticipation: [] } as unknown as MessageExecution;
  const html = display([root], { executions: [failed], history: [root] });
  assert.match(html, /title="由本轮协调者 B [^"]*"/);
  assert.match(html, /execution-retry-action[\s\S]*?>重试<\/span>/);
  assert.doesNotMatch(html, /重试这条消息/);
});

test("a retried failed round hides the failed attempt and generated retry request", () => {
  const at = "2026-12-18T07:04:43.000Z";
  const root: TimelineMessage = { ...peerRoot(), id: "old-root", sequence: 1, text: "恰斯卡还有其他选择吗？", status: "failed",
    attempts: [{ id: "t1", epoch: 1, state: "failed", code: "PROVIDER_FAILED", cliError: "401 Unauthorized", unspawned: false, startedAt: at, endedAt: at }],
    deliveries: [{ participantId: "b", turnId: "t1", state: "failed", outputMessageId: null }] };
  const retry: TimelineMessage = { ...peerRoot(), id: "retry-root", sequence: 2, retryOfExecutionId: "old-exec", inputMessageIds: ["old-root"],
    text: "请重试上一条请求；上次协调者调用未产出结果。", status: "running",
    deliveries: [{ participantId: "b", turnId: "t2", state: "running", outputMessageId: null }] };
  const failed = { id: "old-exec", rootMessageId: "old-root", ownerParticipantId: "b", state: "failed", delegations: [], retryMessageId: "retry-root",
    budget: testExecutionBudget(1, 8, 1000, 1800000), nonParticipation: [] } as unknown as MessageExecution;
  const current = { id: "new-exec", rootMessageId: "retry-root", ownerParticipantId: "b", state: "active", delegations: [],
    budget: testExecutionBudget(1, 8, 1000, 1800000), nonParticipation: [] } as unknown as MessageExecution;
  const html = display([root, retry], { executions: [failed, current], history: [root, retry] });
  assert.match(html, /恰斯卡还有其他选择吗？/);
  assert.doesNotMatch(html, /请重试上一条请求/);
  assert.doesNotMatch(html, /401 Unauthorized|旧版本|execution-retry-action|已交给/);
  assert.match(html, /协调中/);
});

test("a retry that failed before creating an execution keeps its failure reason and retry entry visible", () => {
  const at = "2026-12-18T07:04:43.000Z";
  const root: TimelineMessage = { ...peerRoot(), id: "old-root", sequence: 1, text: "恰斯卡还有其他选择吗？", status: "failed",
    attempts: [{ id: "t1", epoch: 1, state: "failed", code: "PROVIDER_FAILED", cliError: "401 Unauthorized", unspawned: false, startedAt: at, endedAt: at }],
    deliveries: [{ participantId: "b", turnId: "t1", state: "failed", outputMessageId: null }] };
  const retry: TimelineMessage = { ...peerRoot(), id: "retry-root", sequence: 2, retryOfExecutionId: "old-exec", inputMessageIds: ["old-root"],
    text: "请重试第 1 条请求（ID：old-root）；上次协调者调用未产出结果。", status: "failed",
    attempts: [{ id: "t2", epoch: 1, state: "failed", code: "preflight", unspawned: true, startedAt: null, endedAt: at }],
    deliveries: [{ participantId: "b", turnId: "t2", state: "failed", outputMessageId: null }] };
  const failed = { id: "old-exec", rootMessageId: "old-root", ownerParticipantId: "b", state: "failed", delegations: [], retryMessageId: "retry-root",
    budget: testExecutionBudget(1, 8, 1000, 1800000), nonParticipation: [] } as unknown as MessageExecution;
  const receipts = new Map<string, any>([["retry-root", { messageId: "retry-root", code: "preflight", reason: "请求在启动前校验失败", attempts: retry.attempts, canRetry: true, nextAction: "retry_unspawned" }]]);
  const html = display([root, retry], { executions: [failed], history: [root, retry], receipts });
  assert.match(html, /恰斯卡还有其他选择吗？/);
  assert.match(html, /请重试第 1 条请求/);
  assert.match(html, /请求在启动前校验失败/);
  assert.match(html, /title="重试这条消息"[\s\S]*?>重试<\/span>/);
});

test("v1 retains its frozen primary badge and explicit primary retry", () => {
  const root = { ...peerRoot(), routing: { version: 1, mode: "coordinated", primaryRevision: 1, coordinatorParticipantId: "b" } } as TimelineMessage;
  const html = display([root, answer], { executions: [execution], primaryParticipantId: "c" });
  assert.match(html, /aria-label="B · 主 Agent"/);
  assert.match(html, /title="由当前主 Agent [^"]*"/);
  assert.match(html, /execution-retry-action[\s\S]*?>重试<\/span>/);
  assert.doesNotMatch(html, /C · 主 Agent|本轮协调者/);
});

test("an ungrouped historical reply never acquires today's primary role", () => {
  const legacyReply = { ...answer, executionId: undefined };
  assert.doesNotMatch(display([legacyReply]), /主 Agent|本轮协调者/);
  assert.match(display([legacyReply], { primaryRevision: 1 }), /主 Agent/);
});

test("when history omits the root entirely, an execution owner alone does not establish either role", () => {
  const html = display([answer], { executions: [execution] });
  assert.match(html, /B 的最终结论/);
  assert.doesNotMatch(html, /主 Agent|本轮协调者|让 B 重试/);
});

test("a v2 primary-led round identifies both historical roles and retries its original coordinator", () => {
  const root = { ...peerRoot(), routing: { version: 2, mode: "coordinated", primaryRevision: 1, coordinatorParticipantId: "b", coordinatorSource: "primary" } } as TimelineMessage;
  const html = display([root, answer], { executions: [execution], primaryParticipantId: "c" });
  assert.match(html, /aria-label="B · 主 Agent · 本轮协调者"/);
  assert.match(html, /title="由本轮协调者 B [^"]*"/);
  assert.match(html, /execution-retry-action[\s\S]*?>重试<\/span>/);
  assert.doesNotMatch(html, /由当前主 Agent|C · 主 Agent/);
});

test("unfolded replies show the peer's round role in the header, and cannot retry a departed coordinator", async () => {
  const client = (folded: boolean) => ({ getJson: async () => ({ ...DEFAULT_STUDIO_GENERAL_SETTINGS, defaultReplyFolded: folded }) }) as any;
  await loadStudioGeneralSettings(client(false));
  try {
    const html = display([peerRoot(), answer], { executions: [execution], primaryParticipantId: "c", participants: members.map(p => ({ ...p, enabled: p.id !== "b" })) });
    assert.match(html, /class="timeline-message-role">本轮协调者</);
    assert.match(html, /<button(?=[^>]* disabled="")(?=[^>]*title="本轮协调者已退出)[^>]*execution-retry-action[^>]*>[^]*?>重试<\/span>/);
    assert.doesNotMatch(html, /主 Agent|role="tab"/);
  } finally {
    await loadStudioGeneralSettings(client(true));
  }
});

test("an older final shows each contributor’s own public finding even when the reply is off page", () => {
  const root = peerRoot(), source: TimelineMessage = { ...answer, id: "child", senderParticipantId: "c", text: "背景信息。\n\n**建议：分批上线，先观察错误率。**" };
  const done = { ...execution.delegations[0], state: "done" as const, resultMessageId: source.id };
  const run = { ...execution, delegations: [done, { ...done, id: "d2", ownerParticipantId: "a", state: "failed" as const, resultMessageId: null }] };
  const show = (m: TimelineMessage) => display([root, answer], { executions: [run], history: [root, m, answer] });
  assert.match(show(source), /C：.*建议：分批上线，先观察错误率。/);
  assert.match(show(source), /A.*未完成/);
  for (const bad of [{ internal: true }, { senderParticipantId: "a" }, { executionId: "different" }, { status: "cancelled" as const }])
    assert.doesNotMatch(show({ ...source, ...bad }), /分批上线/);
});

test("a structured recap keeps an existing member finding and fills a missing member without repeating the detailed answer", () => {
  const root = peerRoot(), child = (id: string, text: string): TimelineMessage => ({ ...answer, id, senderParticipantId: id, text });
  const a = child("a", "建议：先检查备份。"), c = child("c", "建议：先观察流量。");
  const run = { ...execution, delegations: [a,c].map(m=>({ ...execution.delegations[0], ownerParticipantId: m.id, state: "done" as const, resultMessageId: m.id })) };
  const final = { ...answer, text: "### 协作小结\n\n- A：优先验证备份可用。\n\n### 详细结论\n\n最终方案在这里。" };
  const html = display([root, final], { executions: [run], history: [root, a, c, final] });
  assert.match(html, /C：.*先观察流量。/); assert.match(html, /A：优先验证备份可用/); assert.doesNotMatch(html, /先检查备份/);
  assert(html.indexOf("先观察流量") < html.indexOf("详细结论"));
});

test("a retry shows only explicitly linked completed findings and labels them as reused", () => {
  const root = { ...peerRoot(), retryOfExecutionId: "prior", inputMessageIds: ["carried"] };
  const previous = { ...execution, id: "prior", rootMessageId: "old-root", resultMessageId: "old-final", delegations: ["carried", "unrelated"].map((id, i) => ({ ...execution.delegations[0], id, ownerParticipantId: i ? "c" : "a", resultMessageId: id, state: "done" as const })) };
  const history = [root, answer, ...previous.delegations.map(d => ({ ...answer, executionId: previous.id, senderParticipantId: d.ownerParticipantId, id: d.id, text: d.id === "carried" ? "已核对样本。" : "不应展示。" }))];
  const html = display([root, answer], { history, executions: [previous, execution] });
  assert.match(html, /A：.*沿用上轮.*已核对样本/); assert.doesNotMatch(html, /不应展示/);
});

test("a coordinator's public update while delegating is labelled as a progress note, never the answer", () => {
  const root = peerRoot("explicit");
  const progress: TimelineMessage = { id: "progress", sequence: 2, primaryRevision: 1, text: "先给个初步判断", status: "succeeded", addressedParticipantIds: ["b"], senderParticipantId: "b", executionId: "e" };
  const running = display([root, progress], { executions: [{ ...execution, state: "active", resultMessageId: null } as MessageExecution], history: [root, progress] });
  assert.match(running, /进度说明/);
  const finished = display([root, answer], { executions: [execution], history: [root, answer] });
  assert.doesNotMatch(finished, /进度说明/, "the final answer keeps its normal role");
});

test("a round whose closing summary failed offers retry and says finished findings are reused", () => {
  const at = "2026-12-18T07:04:43.000Z";
  const root = peerRoot();
  const finding: TimelineMessage = { ...answer, id: "child", senderParticipantId: "c", executionId: "e", text: "C 的结果" };
  const closing: TimelineMessage = { ...answer, id: "close", senderParticipantId: undefined, addressedParticipantIds: ["b"], text: "", status: "failed",
    attempts: [{ id: "tc", epoch: 1, state: "failed", code: "PROVIDER_RESPONSE_INVALID", unspawned: false, startedAt: at, endedAt: at }],
    deliveries: [{ participantId: "b", turnId: "tc", state: "failed", outputMessageId: null }] };
  const run = { id: "e", rootMessageId: "root", ownerParticipantId: "b", closingMessageId: "close", state: "failed", delegations: [{ id: "d", ownerParticipantId: "c", state: "done", resultMessageId: "child", dispatchMessageId: "disp" }], budget: testExecutionBudget(4, 8, 0, 1800000) } as MessageExecution;
  const receipts = new Map<string, any>([["close", { messageId: "close", code: "PROVIDER_RESPONSE_INVALID", reason: "回复格式有误", attempts: closing.attempts, canRetry: false, nextAction: "inspect_evidence" }]]);
  const html = display([root, closing], { executions: [run], history: [root, finding, closing], receipts });
  assert.match(html, /title="由本轮协调者 B 沿用已有成员结果，重新生成最终汇总"/);
  assert.match(html, /execution-action-state[\s\S]*?未生成最终汇总 · 协调者回复格式有误[\s\S]*?execution-retry-action[\s\S]*?>重试<\/span>/);
});

test("a refused member reply shows what was withheld and its draft in the failure details", () => {
  const at = "2026-12-18T07:04:43.000Z";
  const root = peerRoot();
  const dispatch: TimelineMessage = { id: "disp", sequence: 2, primaryRevision: 1, text: "", status: "failed", executionId: "e", addressedParticipantIds: ["c"],
    attempts: [{ id: "t", epoch: 1, state: "failed", code: "PROVIDER_RESPONSE_INVALID", unspawned: false, startedAt: at, endedAt: at }],
    deliveries: [{ participantId: "c", turnId: "t", state: "failed", outputMessageId: null }] };
  const run = { id: "e", rootMessageId: "root", ownerParticipantId: "b", state: "failed", delegations: [{ id: "d", ownerParticipantId: "c", state: "failed", dispatchMessageId: "disp" }], budget: testExecutionBudget(2, 8, 0, 1800000) } as MessageExecution;
  const receipts = new Map<string, any>([["disp", { messageId: "disp", code: "PROVIDER_RESPONSE_INVALID", reason: "回复格式有误", attempts: dispatch.attempts, canRetry: false, nextAction: "inspect_evidence",
    withheld: { text: "草稿正文内容", actions: [{ title: "检查样本", ownerParticipantId: "c" }], contextRead: true, review: false } }]]);
  const html = display([root, dispatch], { executions: [run], history: [root, dispatch], receipts });
  assert.match(html, /aria-label="未执行的内容"/);
  assert.match(html, /以下内容未执行：1 项分工、历史读取请求。/);
  assert.match(html, /检查样本/);
  assert.match(html, /查看未执行的公开回复/);
  assert.match(html, /草稿正文内容/);
});

test("a failed coordinator disposition outranks the member failure in headline, details and retry text", () => {
  const at = "2026-12-18T07:04:43.000Z";
  const root = peerRoot();
  const memberDispatch: TimelineMessage = { id: "claude-disp", sequence: 2, primaryRevision: 1, text: "", status: "failed", executionId: "e", delegationId: "d", internal: true, addressedParticipantIds: ["c"],
    attempts: [{ id: "tm", epoch: 1, state: "failed", code: "PROVIDER_PREPARE_FAILED", unspawned: true, startedAt: null, endedAt: at }],
    deliveries: [{ participantId: "c", turnId: "tm", state: "failed", outputMessageId: null }] };
  const disposition: TimelineMessage = { ...answer, id: "disposition", senderParticipantId: undefined, addressedParticipantIds: ["b"], text: "以下步骤失败，需要你处置：", status: "failed", internal: true, executionId: "e",
    attempts: [{ id: "td", epoch: 1, state: "failed", code: "PROVIDER_RESPONSE_INVALID", unspawned: false, startedAt: at, endedAt: at }],
    deliveries: [{ participantId: "b", turnId: "td", state: "failed", outputMessageId: null }] };
  const run = { id: "e", rootMessageId: "root", ownerParticipantId: "b", state: "failed", closingMessageId: null, resultMessageId: null, dispositionMessageId: "disposition",
    delegations: [{ id: "d", ownerParticipantId: "c", state: "failed", dispatchMessageId: "claude-disp" }], budget: testExecutionBudget(4, 8, 0, 1800000) } as MessageExecution;
  const receipts = new Map<string, any>([["disposition", { messageId: "disposition", code: "PROVIDER_RESPONSE_INVALID", reason: "回复中的操作指令（actions）格式不符合要求。", attempts: disposition.attempts, canRetry: false, nextAction: "inspect_evidence" }]]);
  const html = display([root], { executions: [run], history: [root, memberDispatch, disposition], receipts });
  assert.match(html, /未生成最终汇总 · 协调者处置回复格式有误/);
  assert.doesNotMatch(html, /· 成员回复格式有误/);
  assert.match(html, /class="execution-action-state"[\s\S]*?未生成最终汇总 · 协调者处置回复格式有误[\s\S]*?execution-retry-action[\s\S]*?>重试<\/span>/);
  assert.match(html, /title="由本轮协调者 B 重新处置失败步骤并生成最终汇总，沿用已完成的成员结果"/);
  assert.doesNotMatch(html, /重试协调者处置/);
  assert.match(html, /回复中的操作指令（actions）格式不符合要求/);
});

test("cancelled, manually closed and paused rounds use the same bottom action row", () => {
  const root = { ...peerRoot(), id: "cancel-root", text: "cancel", status: "cancelled" } as TimelineMessage;
  const reply = { ...answer, id: "cancelled-reply", text: "取消前的回复", executionId: "ec", addressedParticipantIds: ["b"] } as TimelineMessage;
  const cancelled = { id: "ec", rootMessageId: "cancel-root", ownerParticipantId: "b", state: "cancelled", delegations: [], budget: testExecutionBudget(1, 8, 0), nonParticipation: [] } as unknown as MessageExecution;
  const cancelledHtml = display([root, reply], { executions: [cancelled], history: [root, reply] });
  assert.match(cancelledHtml, /class="execution-action-row"[\s\S]*?class="execution-action-state"[\s\S]*?<span>B · 已取消<\/span>/);
  assert.doesNotMatch(cancelledHtml, /execution-retry-action/);
  const closed = { ...cancelled, id: "em", manualClose: { requestId: "closed", closedAt: new Date().toISOString(), resultUnverified: true, turnProofs: [] } } as unknown as MessageExecution;
  const closedReply = { ...reply, executionId: "em" } as TimelineMessage;
  const closedHtml = display([root, closedReply], { executions: [closed], history: [root, closedReply] });
  assert.match(closedHtml, /class="execution-action-row"[\s\S]*?<span>B · 已结束 · 结果未核实<\/span>/);
  const paused = { ...cancelled, id: "ep", state: "paused" } as unknown as MessageExecution;
  const pausedHtml = display([root], { executions: [paused], history: [root] });
  assert.match(pausedHtml, /class="execution-action-row"[\s\S]*?<span>会话已暂停<\/span>/);
});
