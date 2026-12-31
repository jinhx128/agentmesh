import assert from "node:assert/strict";
import { testExecutionBudget } from "./helpers/execution-budget.js";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import type { ConversationView, MessageExecution } from "../packages/sdk/src/index.js";
import { ConversationTimeline } from "../apps/studio-web/src/features/workspaces/ConversationTimeline.js";
import { MessageExecutionStatus, resumePausedExecutionCommand, SessionDecisionPrompts } from "../apps/studio-web/src/features/workspaces/MessageExecutionStatus.js";
import { ReplyDisplayPreference } from "../apps/studio-web/src/features/workspaces/ReplyDisplayPreference.js";
import { DEFAULT_STUDIO_GENERAL_SETTINGS, loadStudioGeneralSettings } from "../apps/studio-web/src/api/general-settings.js";
import { roundMembers, type TimelineMessage } from "../apps/studio-web/src/features/workspaces/reply-rounds.js";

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

test("a completed round whose unstarted member was taken over keeps a bottom failure notice and retry", () => {
  const at = "2026-12-18T07:04:43.000Z";
  const root = peerRoot();
  const failed: TimelineMessage = { id: "fail", sequence: 2, primaryRevision: 1, executionId: "e", delegationId: "d", addressedParticipantIds: ["c"], senderParticipantId: "b",
    status: "failed", text: "", deliveries: [{ participantId: "c", turnId: "tc", state: "failed", outputMessageId: null }],
    attempts: [{ id: "tc", epoch: 1, state: "failed", code: "PROVIDER_PREPARE_FAILED", unspawned: true, startedAt: null, endedAt: at }] };
  const receipt: TimelineMessage = { ...answer, sequence: 3 };
  const completed = { id: "e", rootMessageId: "root", ownerParticipantId: "b", resultMessageId: "result", closingMessageId: "close", state: "completed",
    delegations: [{ id: "d", ownerParticipantId: "b", state: "done", takenOverBy: "b" }], budget: testExecutionBudget(3, 8, 0),
    nonParticipation: [{ participantId: "c", kind: "skipped", sourceMessageId: "root" }] } as unknown as MessageExecution;
  const html = display([root, failed, receipt], { executions: [completed], history: [root, failed, receipt] });
  const retryAt = html.indexOf('class="message-execution-retry"');
  assert.ok(retryAt > html.indexOf("B 的最终结论"), "the partial-failure retry row renders below the reply content");
  assert.match(html.slice(retryAt), /本次汇总缺少 C 的结果。/);
  assert.match(html.slice(retryAt), /title="由本轮协调者 B 重新分派 C 未启动的任务，沿用已完成的结果"[\s\S]*?>重试<\/span>/);
  const recovered: TimelineMessage = { id: "fix", sequence: 3, primaryRevision: 1, executionId: "e", addressedParticipantIds: ["c"], senderParticipantId: "c", status: "succeeded", text: "C 补充结果" };
  const recoveredHtml = display([root, failed, receipt, recovered], { executions: [completed], history: [root, failed, receipt, recovered] });
  assert.doesNotMatch(recoveredHtml, /本次汇总缺少 C 的结果。|execution-retry-action/);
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
  assert.match(pausedHtml, /class="execution-action-row"[\s\S]*?<span>此请求已暂停，未自动继续<\/span>/);
});

test("message retry takes precedence over coordinator retry for the same unstarted failure", () => {
  const at = "2026-12-18T07:04:43.000Z";
  const root: TimelineMessage = { ...peerRoot(), id: "failed-root", status: "failed",
    attempts: [{ id: "t", epoch: 1, state: "failed", code: "preflight", unspawned: true, startedAt: null, endedAt: at }],
    deliveries: [{ participantId: "b", turnId: "t", state: "failed", outputMessageId: null }] };
  const failed = { id: "ef", rootMessageId: root.id, ownerParticipantId: "b", state: "failed", delegations: [], budget: testExecutionBudget(1, 8, 0, 1800000), nonParticipation: [] } as unknown as MessageExecution;
  const receipts = new Map<string, any>([["failed-root", { messageId: "failed-root", code: "preflight", reason: "启动前失败", attempts: root.attempts, canRetry: true, nextAction: "retry_unspawned" }]]);
  const html = display([root], { executions: [failed], history: [root], receipts });
  assert.match(html, /title="重试这条消息"[\s\S]*?>重试<\/span>/);
  assert.doesNotMatch(html, /execution-retry-action/);
});

test("a stopping execution or conversation hides coordinator retry until live calls settle", () => {
  const stopping = { ...execution, pendingControl: "cancel", closingMessageId: null, resultMessageId: null } as MessageExecution;
  const html = display([peerRoot(), answer], { executions: [stopping], history: [peerRoot(), answer] });
  assert.match(html, /未生成最终汇总/);
  assert.doesNotMatch(html, /execution-retry-action/);
  const conversation: any = { id: "c", workspaceId: "w", state: "active", revision: 5, primaryParticipantId: "b", primaryRevision: 2, participants: members,
    pendingControl: { kind: "pause", requestId: "r", requestedAt: "t", state: "stopping" },
    transport: { queue: { frozen: true, reason: "user", ownerInstanceId: "o" }, messages: [peerRoot()] } };
  const blocked = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, { execution, conversation, async onCommand() {} })));
  assert.doesNotMatch(blocked, /execution-retry-action/);
});

test("retry explains an unavailable v1 primary or departed missing member", () => {
  const root = { ...peerRoot(), routing: { version: 1, mode: "coordinated", primaryRevision: 1, coordinatorParticipantId: "b" } } as TimelineMessage;
  const v1 = display([root, answer], { executions: [execution], primaryParticipantId: "c", participants: members.map(member => ({ ...member, enabled: member.id !== "c" })), history: [root, answer] });
  assert.match(v1, /<button(?=[^>]* disabled="")(?=[^>]*title="主 Agent 已退出，不能重试此轮分工。")[^>]*execution-retry-action[^>]*>/);

  const at = "2026-12-18T07:04:43.000Z";
  const partialRoot = peerRoot();
  const failed: TimelineMessage = { id: "fail", sequence: 2, primaryRevision: 1, executionId: "e", delegationId: "d", addressedParticipantIds: ["c"], senderParticipantId: "b",
    status: "failed", text: "", deliveries: [{ participantId: "c", turnId: "tc", state: "failed", outputMessageId: null }],
    attempts: [{ id: "tc", epoch: 1, state: "failed", code: "PROVIDER_PREPARE_FAILED", unspawned: true, startedAt: null, endedAt: at }] };
  const completed = { id: "e", rootMessageId: "root", ownerParticipantId: "b", resultMessageId: "result", closingMessageId: "close", state: "completed",
    delegations: [{ id: "d", ownerParticipantId: "b", state: "done", takenOverBy: "b" }], budget: testExecutionBudget(3, 8, 0),
    nonParticipation: [{ participantId: "c", kind: "skipped", sourceMessageId: "root" }] } as unknown as MessageExecution;
  const html = display([partialRoot, failed, { ...answer, sequence: 3 }], { executions: [completed], history: [partialRoot, failed, { ...answer, sequence: 3 }],
    participants: members.map(member => ({ ...member, enabled: member.id !== "c" })) });
  assert.match(html, /<button(?=[^>]* disabled="")(?=[^>]*title="未启动任务的成员已退出，不能重新分派。")[^>]*execution-retry-action[^>]*>/);
});

test("a paused conversation admits reply and budget resume for its active dispatch grant only", () => {
  const conversation: any = { id: "c", workspaceId: "w", state: "paused", revision: 3, primaryParticipantId: "a", primaryRevision: 0,
    participants: [{ id: "a", name: "A", enabled: true }], transport: { queue: { frozen: true, reason: "user", ownerInstanceId: "o" }, messages: [] },
    dispatchGrants: [{ id: "g", rootMessageId: "m", state: "active", createdAt: "2026-12-18T07:04:43.000Z" }] };
  const waiting = { id: "e", rootMessageId: "m", ownerParticipantId: "a", state: "waiting", waitingReason: "user", revision: 1, delegations: [], budget: testExecutionBudget(1, 8, 0, 1000) } as unknown as MessageExecution;
  const render = (c: any) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, { execution: waiting, conversation: c, async onCommand() {} })));
  const granted = render(conversation);
  assert.doesNotMatch(granted, /disabled=""/);
  const blocked = render({ ...conversation, dispatchGrants: [] });
  assert.match(blocked, /disabled=""/);
  const unknownBlocked = render({ ...conversation, executionRecovery: { unconfirmedExecutionIds: ["other"], unconfirmedRootMessageIds: [], partialFailures: {}, unknownBlocked: true } });
  assert.match(unknownBlocked, /disabled=""/, "an unresolved unknown blocks paused grants in the UI too");
});

test("a stopping execution hides session decision actions", () => {
  const execution = { id: "e", rootMessageId: "m", ownerParticipantId: "a", state: "failed", pendingControl: "cancel", revision: 1, delegations: [], budget: testExecutionBudget(1, 8, 0, 1000) } as unknown as MessageExecution;
  const root: TimelineMessage = { id: "m", sequence: 1, primaryRevision: 0, text: "hi", status: "failed", addressedParticipantIds: ["a"],
    attempts: [{ id: "t", epoch: 1, state: "failed", code: "NATIVE_SESSION_UNAVAILABLE", unspawned: true, startedAt: null, endedAt: null }] };
  const conversation: any = { id: "c", workspaceId: "w", state: "active", revision: 4, primaryParticipantId: "a", primaryRevision: 0,
    participants: [{ id: "a", name: "A", enabled: true, profile: { toolId: "claude-code-cli" }, sessionEpoch: 1, configRevision: 0 }],
    transport: { queue: { frozen: false, reason: "none" }, messages: [root] }, executions: [execution],
    sessionDecisions: [{ id: "sd", participantId: "a", messageId: "m", attemptId: "t", epoch: 1, failureCode: "NATIVE_SESSION_UNAVAILABLE", executionId: "e" }] };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, { execution, conversation, async onCommand() {} })));
  assert.match(html, /原工具会话无法读取/);
  assert.doesNotMatch(html, /<button[^>]*>[^<]*(新建工具会话并继续|取消本次|取消并恢复原配置)/);
});

test("a paused conversation keeps coordinated retry available without resuming the global queue", () => {
  const root: TimelineMessage = { ...peerRoot(), status: "failed" };
  const conversation: any = { id: "c", workspaceId: "w", state: "paused", revision: 4, primaryParticipantId: "b", primaryRevision: 2,
    participants: members, transport: { queue: { frozen: true, reason: "user", ownerInstanceId: "o" }, messages: [root] } };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, { execution, conversation, async onCommand() {} })));
  assert.match(html, /<button(?![^>]*disabled="")[^>]*execution-retry-action[^>]*>/);
  const blocked = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, { execution,
    conversation: { ...conversation, executionRecovery: { unconfirmedExecutionIds: ["other"], unconfirmedRootMessageIds: [], partialFailures: {}, unknownBlocked: true } }, async onCommand() {} })));
  assert.match(blocked, /<button(?=[^>]*disabled="")(?=[^>]*execution-retry-action)[^>]*>/, "an unresolved unknown disables paused coordinated retry");
});

test("an active paused execution resumes itself through execution.control instead of a global resume", () => {
  const paused = { id: "e", rootMessageId: "m", ownerParticipantId: "a", state: "paused", revision: 3, delegations: [] } as unknown as MessageExecution;
  const active: any = { id: "c", state: "active", transport: { queue: { frozen: false, reason: "none" } } };
  const target = { rootMessageId: "m", executionIds: ["e"], isDefault: true };
  assert.deepEqual(resumePausedExecutionCommand(active, paused, target), { kind: "execution.control", executionId: "e", action: "resume", expectedExecutionRevision: 3 });
  assert.deepEqual(resumePausedExecutionCommand(active, paused, { ...target, executionIds: ["e", "e2"] }), { kind: "execution.control", executionId: "e", action: "resume", expectedExecutionRevision: 3 });
  assert.deepEqual(resumePausedExecutionCommand(active, { ...paused, id: "e2", revision: 4 }, { ...target, executionIds: ["e", "e2"] }), { kind: "execution.control", executionId: "e2", action: "resume", expectedExecutionRevision: 4 });
  assert.deepEqual(resumePausedExecutionCommand(active, paused, { ...target, isDefault: false }, true), { kind: "execution.control", executionId: "e", action: "resume", expectedExecutionRevision: 3 });
  assert.deepEqual(resumePausedExecutionCommand({ ...active, state: "paused" }, paused, target), { kind: "resume" });
  assert.deepEqual(resumePausedExecutionCommand({ ...active, state: "paused" }, paused, { ...target, isDefault: false }, true), { kind: "resume", target: { kind: "roots", rootMessageIds: ["m"] } });
});

test("a normal paused execution keeps continue without the manual close action", () => {
  const execution = { id: "e", rootMessageId: "m", ownerParticipantId: "a", state: "paused", suspendedState: "active", revision: 2, delegations: [], budget: testExecutionBudget(1, 8, 0, 1000) } as unknown as MessageExecution;
  const conversation: any = { id: "c", workspaceId: "w", state: "paused", revision: 4, primaryParticipantId: "a", primaryRevision: 0,
    participants: [{ id: "a", name: "A", enabled: true }], transport: { queue: { frozen: true, reason: "user" }, messages: [] },
    messageRevisionStatus: { continueMessageId: "m", resumeTargets: [{ rootMessageId: "m", sequence: 1, preview: "hi", executionIds: ["e"], workItemIds: [], isDefault: true }], resumeQueue: { count: 0, messageIds: [] } },
    requestClosures: [{ executionId: "e", expectedRequestRevision: 2, messageId: "m", allowed: true, participantIds: ["a"] }] };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, { execution, conversation, async onCommand() {} })));
  assert.match(html, /execution-resume-action/);
  assert.doesNotMatch(html, /结束此请求（结果未核实）/);
  const unresolved = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, { execution,
    conversation: { ...conversation, executionRecovery: { unconfirmedExecutionIds: ["e"], unconfirmedRootMessageIds: ["m"], partialFailures: {}, unknownBlocked: true } }, async onCommand() {} })));
  assert.match(unresolved, /结束此请求（结果未核实）/);
  assert.doesNotMatch(unresolved, /execution-resume-action/);
});

test("session decisions stay actionable off page and hide while the work is stopping", () => {
  const decision = { id: "sd", participantId: "a", messageId: "off-page", attemptId: "t", epoch: 1, failureCode: "NATIVE_SESSION_UNAVAILABLE", workItemId: "w" };
  const conversation: any = { id: "c", workspaceId: "w", state: "active", revision: 3, primaryParticipantId: "a", primaryRevision: 0,
    participants: [{ id: "a", name: "A", enabled: true, profile: { toolId: "claude-code-cli" }, sessionEpoch: 1, configRevision: 0 }],
    transport: { queue: { frozen: false, reason: "none" }, messages: [] },
    work: [{ goal: { id: "w", title: "W", state: "active", revision: 1 }, authority: { originMessageId: "off-page", coordinatorParticipantId: "a", authorityRevision: 0 }, tasks: [] }] };
  const render = (c: any) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(SessionDecisionPrompts, { decisions: [decision], conversation: c, onCommand: async () => {} })));
  const html = render(conversation);
  assert.match(html, /<button[^>]*>[^<]*新建工具会话并继续/);
  assert.match(html, /<button[^>]*>[^<]*取消本次/);
  const blocked = render({ ...conversation, work: [{ ...conversation.work[0], pendingControl: { kind: "cancel", requestedAt: "t" } }] });
  assert.match(blocked, /原工具会话无法读取/);
  assert.doesNotMatch(blocked, /<button[^>]*>[^<]*(新建工具会话并继续|取消本次|取消并恢复原配置)/);
});

test("an active unknown execution offers manual close when runtime evidence allows it", () => {
  const execution = { id: "e", rootMessageId: "m", ownerParticipantId: "a", state: "active", revision: 2, delegations: [], budget: testExecutionBudget(1, 8, 0, 1800000) } as unknown as MessageExecution;
  const conversation: any = { id: "c", workspaceId: "w", state: "active", revision: 4, primaryParticipantId: "a", primaryRevision: 0,
    participants: [{ id: "a", name: "A", enabled: true }], transport: { queue: { frozen: false, reason: "none" }, messages: [] },
    requestClosures: [{ executionId: "e", expectedRequestRevision: 2, messageId: "m", allowed: true, participantIds: ["a"] }],
    executionRecovery: { unconfirmedExecutionIds: ["e"], unconfirmedRootMessageIds: ["m"], partialFailures: {} } };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, { execution, conversation, async onCommand() {} })));
  assert.match(html, /A · 结果待核对/);
  assert.match(html, /结束此请求（结果未核实）/);
});

test("a whole-conversation partial-failure projection keeps retry available when the failed dispatch is off page", () => {
  const execution = { id: "e", rootMessageId: "root", ownerParticipantId: "b", state: "completed", resultMessageId: "result", closingMessageId: "close",
    delegations: [{ id: "d", ownerParticipantId: "b", state: "done", takenOverBy: "b" }], budget: testExecutionBudget(3, 8, 0), nonParticipation: [] } as unknown as MessageExecution;
  const word = peerRoot();
  const conversation: any = { id: "c", workspaceId: "w", state: "active", revision: 5, primaryParticipantId: "b", primaryRevision: 2,
    participants: members, transport: { queue: { frozen: false, reason: "none" }, messages: [word] },
    executionRecovery: { unconfirmedExecutionIds: [], unconfirmedRootMessageIds: [], partialFailures: { e: [{ participantId: "c", messageId: "off-page" }] } } };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, { execution, conversation, async onCommand() {} })));
  assert.match(html, /本次汇总缺少 C 的结果。/);
  assert.match(html, /execution-retry-action[\s\S]*?>重试<\/span>/);
});

test("a summary-only failure with an unconfirmed result keeps manual close available", () => {
  const root = peerRoot();
  const reply: TimelineMessage = { id: "res-c", sequence: 2, primaryRevision: 1, text: "C 已完成", status: "succeeded", addressedParticipantIds: ["c"], senderParticipantId: "c", executionId: "e" };
  const failed = { id: "e", rootMessageId: "root", ownerParticipantId: "b", resultMessageId: null, closingMessageId: "close", state: "failed",
    delegations: [{ id: "d", ownerParticipantId: "c", state: "done", dispatchMessageId: "dispatch", resultMessageId: "res-c" }],
    budget: testExecutionBudget(4, 8, 100), nonParticipation: [] } as unknown as MessageExecution;
  const conversation: any = { id: "c", workspaceId: "w", state: "active", revision: 5, primaryParticipantId: "b", primaryRevision: 2, participants: members,
    transport: { queue: { frozen: false, reason: "none" }, messages: [root, reply] }, executions: [failed],
    requestClosures: [{ executionId: "e", expectedRequestRevision: 0, messageId: "root", allowed: true, participantIds: ["b", "c"] }],
    executionRecovery: { unconfirmedExecutionIds: ["e"], unconfirmedRootMessageIds: ["root"], partialFailures: {}, unknownBlocked: true } };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ReplyDisplayPreference, { children:
    React.createElement(ConversationTimeline, { conversation, messages: [root, reply], async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {} }) })));
  assert.match(html, /结束此请求（结果未核实）/);
});

test("work session decisions stay actionable after their dispatch message leaves the page", () => {
  const decision = { id: "sd-work", participantId: "a", messageId: "off-page", attemptId: "t", epoch: 1, failureCode: "NATIVE_SESSION_UNAVAILABLE", workItemId: "w" };
  const conversation: any = { id: "c", workspaceId: "w", state: "active", revision: 3, primaryParticipantId: "a", primaryRevision: 0,
    participants: [{ id: "a", name: "A", enabled: true, profile: { toolId: "claude-code-cli" }, sessionEpoch: 1, configRevision: 0 }],
    transport: { queue: { frozen: false, reason: "none" }, messages: [] }, sessionDecisions: [decision],
    work: [{ goal: { id: "w", title: "W", state: "active", revision: 1 }, authority: { originMessageId: "off-page", coordinatorParticipantId: "a", authorityRevision: 0 }, tasks: [] }] };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ReplyDisplayPreference, { children:
    React.createElement(ConversationTimeline, { conversation, messages: [], async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {} }) })));
  assert.match(html, /原工具会话无法读取/);
  assert.match(html, /<button[^>]*>[^<]*新建工具会话并继续/);
  assert.match(html, /<button[^>]*>[^<]*取消本次/);
});

test("work unresolved projection shows manual close when only an off-page internal work message is unknown", () => {
  const root: TimelineMessage = { id: "root", sequence: 1, primaryRevision: 1, text: "do work", status: "succeeded", addressedParticipantIds: ["a"] };
  const work = { goal: { id: "w", title: "W", state: "active", revision: 1 }, authority: { originMessageId: "root", coordinatorParticipantId: "a", authorityRevision: 0 }, tasks: [] };
  const conversation: any = { id: "c", workspaceId: "w", state: "active", revision: 4, primaryParticipantId: "a", primaryRevision: 1, participants: members,
    transport: { queue: { frozen: true, reason: "user" }, messages: [root] }, work: [work],
    requestClosures: [{ workItemId: "w", expectedRequestRevision: 1, messageId: "root", allowed: true, participantIds: ["a"] }],
    executionRecovery: { unconfirmedExecutionIds: [], unconfirmedRootMessageIds: [], unconfirmedWorkItemIds: ["w"], partialFailures: {}, unknownBlocked: true } };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ReplyDisplayPreference, { children:
    React.createElement(ConversationTimeline, { conversation, messages: [root], async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {} }) })));
  assert.match(html, /结束此请求（结果未核实）/);
});

test("a paused request hides continue while any unverified result remains", () => {
  const root: TimelineMessage = { id: "root", sequence: 1, primaryRevision: 0, text: "paused request", status: "succeeded", addressedParticipantIds: ["a"] };
  const base: any = { id: "c", workspaceId: "w", state: "paused", revision: 4, primaryParticipantId: "a", primaryRevision: 0, participants: members,
    transport: { queue: { frozen: true, reason: "user" }, messages: [root] },
    messageRevisionStatus: { supersededMessageIds: [], waitingMessageIds: [], continueMessageId: "root", resumeTargets: [{ rootMessageId: "root", sequence: 1, preview: "paused request", executionIds: ["e"], workItemIds: [], isDefault: true }], resumeQueue: { count: 0, messageIds: [] } } };
  const render = (conversation: any) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ReplyDisplayPreference, { children:
    React.createElement(ConversationTimeline, { conversation, messages: [root], async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {} }) })));
  assert.match(render(base), /继续<\/span>/);
  assert.doesNotMatch(render({ ...base, executionRecovery: { unconfirmedExecutionIds: ["other"], unconfirmedRootMessageIds: [], partialFailures: {}, unknownBlocked: true } }), /继续<\/span>/);
});

test("cached message retry is hidden while the conversation is stopping, frozen or unresolved", () => {
  const root: TimelineMessage = { id: "failed-root", sequence: 1, primaryRevision: 0, text: "retry me", status: "failed", addressedParticipantIds: ["a"],
    attempts: [{ id: "t", epoch: 1, state: "failed", code: "PROVIDER_PREPARE_FAILED", unspawned: true, startedAt: null, endedAt: new Date().toISOString() }],
    deliveries: [{ participantId: "a", turnId: "t", state: "failed", outputMessageId: null }] };
  const receipts = new Map<string, any>([["failed-root", { messageId: "failed-root", code: "PROVIDER_PREPARE_FAILED", reason: "启动前失败", attempts: root.attempts, canRetry: true, nextAction: "retry_unspawned" }]]);
  const render = (conversation: any) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ReplyDisplayPreference, { children:
    React.createElement(ConversationTimeline, { conversation, messages: [root], receipts, async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {} }) })));
  const base: any = { id: "c", workspaceId: "w", state: "active", revision: 4, primaryParticipantId: "a", primaryRevision: 0, participants: members,
    transport: { queue: { frozen: false, reason: "none" }, messages: [root] } };
  assert.match(render(base), /title="重试这条消息"/);
  assert.doesNotMatch(render({ ...base, pendingControl: { kind: "pause", requestId: "r", requestedAt: "t", state: "stopping" } }), /title="重试这条消息"/);
  assert.doesNotMatch(render({ ...base, transport: { queue: { frozen: true, reason: "service_restart" }, messages: [root] } }), /title="重试这条消息"/);
  assert.doesNotMatch(render({ ...base, executionRecovery: { unconfirmedExecutionIds: ["other"], unconfirmedRootMessageIds: [], partialFailures: {}, unknownBlocked: true } }), /title="重试这条消息"/);
});

test("a running round keeps its member phase even when primaryChange also reports RESULT_UNKNOWN", () => {
  const root: TimelineMessage = { ...peerRoot(), status: "running" };
  const running = { id: "e", rootMessageId: "root", ownerParticipantId: "b", state: "active", revision: 1, budget: testExecutionBudget(1, 8, 0),
    delegations: [{ id: "d", ownerParticipantId: "c", state: "running", dependsOn: [] }] } as unknown as MessageExecution;
  const conversation: any = { id: "c", workspaceId: "w", state: "active", revision: 4, primaryParticipantId: "b", primaryRevision: 2, participants: members,
    transport: { queue: { frozen: false, reason: "none" }, messages: [root] }, executions: [running],
    primaryChange: { allowed: false, reasons: [{ code: "RESULT_UNKNOWN", messageId: "root" }] },
    executionRecovery: { unconfirmedExecutionIds: [], unconfirmedRootMessageIds: [], partialFailures: {}, unknownBlocked: false } };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ReplyDisplayPreference, { children:
    React.createElement(ConversationTimeline, { conversation, messages: [root], async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {} }) })));
  assert.match(html, /C\s*处理中/);
});

const renderTimeline = (conversation: any, messages: TimelineMessage[]) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ReplyDisplayPreference, { children:
  React.createElement(ConversationTimeline, { conversation, messages, async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {} }) })));

test("a failed execution with an unconfirmed result renders exactly one manual close action", () => {
  const at = new Date().toISOString();
  const root: TimelineMessage = { ...peerRoot(), status: "failed",
    attempts: [{ id: "t", epoch: 1, state: "failed", code: "RESULT_UNCONFIRMED", cliError: undefined, unspawned: false, startedAt: at, endedAt: at }],
    deliveries: [{ participantId: "b", turnId: "t", state: "failed", outputMessageId: null }] };
  const failed = { id: "e", rootMessageId: "root", ownerParticipantId: "b", state: "failed", revision: 2, budget: testExecutionBudget(1, 8, 0), delegations: [], resultMessageId: null, closingMessageId: null } as unknown as MessageExecution;
  const conversation: any = { id: "c", workspaceId: "w", state: "active", revision: 4, primaryParticipantId: "b", primaryRevision: 2, participants: members,
    transport: { queue: { frozen: false, reason: "none" }, messages: [root] }, executions: [failed],
    requestClosures: [{ executionId: "e", expectedRequestRevision: 2, messageId: "root", allowed: true, participantIds: ["b"] }],
    executionRecovery: { unconfirmedExecutionIds: ["e"], unconfirmedRootMessageIds: ["root"], partialFailures: {}, unknownBlocked: true } };
  const html = renderTimeline(conversation, [root]);
  assert.equal((html.match(/结束此请求（结果未核实）/g) ?? []).length, 1, "status and retry sections must not duplicate the close button");
});

test("a completed execution carrying an unconfirmed result still renders its manual close action", () => {
  const at = new Date().toISOString();
  const root: TimelineMessage = { ...peerRoot(), status: "succeeded" };
  const reply: TimelineMessage = { ...answer, status: "succeeded", text: "done", executionId: "e" };
  const completed = { id: "e", rootMessageId: "root", ownerParticipantId: "b", state: "completed", revision: 4, budget: testExecutionBudget(1, 8, 0), delegations: [],
    resultMessageId: "reply", closingMessageId: null } as unknown as MessageExecution;
  const conversation: any = { id: "c", workspaceId: "w", state: "active", revision: 4, primaryParticipantId: "b", primaryRevision: 2, participants: members,
    transport: { queue: { frozen: false, reason: "none" }, messages: [root, reply] }, executions: [completed],
    requestClosures: [{ executionId: "e", expectedRequestRevision: 4, messageId: "root", allowed: true, participantIds: ["b"] }],
    executionRecovery: { unconfirmedExecutionIds: ["e"], unconfirmedRootMessageIds: ["root"], partialFailures: {}, unknownBlocked: true } };
  const html = renderTimeline(conversation, [root, reply]);
  assert.match(html, /结束此请求（结果未核实）/);
});

test("waiting reply and budget continue controls are disabled while an unrelated result is unknown", () => {
  const root: TimelineMessage = { id: "root", sequence: 1, primaryRevision: 0, text: "q", status: "succeeded", addressedParticipantIds: ["a"] };
  const renderStatus = (execution: MessageExecution) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ReplyDisplayPreference, { children:
    React.createElement(MessageExecutionStatus, { execution, conversation: { id: "c", workspaceId: "w", state: "active", revision: 2, primaryParticipantId: "a", primaryRevision: 0,
      participants: members, transport: { queue: { frozen: false, reason: "none" }, messages: [root] }, executions: [execution],
      executionRecovery: { unconfirmedExecutionIds: ["other"], unconfirmedRootMessageIds: [], partialFailures: {}, unknownBlocked: true } } as any,
      async onCommand() {} }) })));
  const waiting = { id: "e", rootMessageId: "root", ownerParticipantId: "a", state: "waiting", waitingReason: "user", revision: 1, budget: testExecutionBudget(1, 8, 0), delegations: [], resultMessageId: null, closingMessageId: null } as unknown as MessageExecution;
  const replyHtml = renderStatus(waiting);
  assert.match(replyHtml, /<button[^>]*disabled[^>]*>[\s\S]*?继续[\s\S]*?<\/button>/, "waiting reply button must be disabled");
  const budget = { ...waiting, waitingReason: "budget" } as MessageExecution;
  const budgetHtml = renderStatus(budget);
  assert.match(budgetHtml, /<button[^>]*disabled[^>]*>[\s\S]*?继续[\s\S]*?<\/button>/, "budget continue button must be disabled");
});

test("a paused conversation renders only one continue button for multiple paused executions on the same root", () => {
  const root: TimelineMessage = { id: "root", sequence: 1, primaryRevision: 0, text: "q", status: "succeeded", addressedParticipantIds: ["b", "c"] };
  const executions = ["e1", "e2"].map(id => ({ id, rootMessageId: "root", ownerParticipantId: "b", state: "paused", suspendedState: "active", revision: 1,
    budget: testExecutionBudget(1, 8, 0), delegations: [], resultMessageId: null, closingMessageId: null })) as unknown as MessageExecution[];
  const conversation: any = { id: "c", workspaceId: "w", state: "paused", revision: 4, primaryParticipantId: "b", primaryRevision: 0, participants: members,
    transport: { queue: { frozen: true, reason: "user" }, messages: [root] }, executions,
    executionRecovery: { unconfirmedExecutionIds: [], unconfirmedRootMessageIds: [], partialFailures: {}, unknownBlocked: false },
    messageRevisionStatus: { supersededMessageIds: [], waitingMessageIds: [], continueMessageId: "root",
      resumeTargets: [{ rootMessageId: "root", sequence: 1, preview: "q", executionIds: ["e1", "e2"], workItemIds: [], isDefault: true }], resumeQueue: { count: 0, messageIds: [] } } };
  const html = renderTimeline(conversation, [root]);
  assert.equal((html.match(/class="[^"]*execution-resume-action[^"]*"/g) ?? []).length, 1);
});

test("independently paused Work offers a work.control continue action while the conversation is active", () => {
  const root: TimelineMessage = { id: "root", sequence: 1, primaryRevision: 0, text: "do work", status: "succeeded", addressedParticipantIds: ["a"] };
  const work = { goal: { id: "w", title: "W", state: "paused", revision: 3 }, authority: { originMessageId: "root", coordinatorParticipantId: "a", authorityRevision: 1 },
    tasks: [], workSuspendedState: "active" };
  const conversation: any = { id: "c", workspaceId: "w", state: "active", revision: 4, primaryParticipantId: "a", primaryRevision: 0, participants: members,
    transport: { queue: { frozen: false, reason: "none" }, messages: [root] }, work: [work],
    executionRecovery: { unconfirmedExecutionIds: [], unconfirmedRootMessageIds: [], partialFailures: {}, unknownBlocked: false } };
  const html = renderTimeline(conversation, [root]);
  assert.match(html, /title="继续此工作"/);
});

test("an execution session decision whose round left the page stays actionable", () => {
  const decision = { id: "sd-exec", participantId: "a", messageId: "off-page", attemptId: "t", epoch: 1, failureCode: "NATIVE_SESSION_UNAVAILABLE", executionId: "e" };
  const conversation: any = { id: "c", workspaceId: "w", state: "active", revision: 3, primaryParticipantId: "a", primaryRevision: 0,
    participants: [{ id: "a", name: "A", enabled: true, profile: { toolId: "claude-code-cli" }, sessionEpoch: 1, configRevision: 0 }],
    transport: { queue: { frozen: false, reason: "none" }, messages: [] }, sessionDecisions: [decision],
    executions: [{ id: "e", rootMessageId: "off-page", ownerParticipantId: "a", state: "active", revision: 1, budget: testExecutionBudget(1, 8, 0), delegations: [] }] };
  const html = renderTimeline(conversation, []);
  assert.match(html, /原工具会话无法读取/);
  assert.match(html, /<button[^>]*>[^<]*新建工具会话并继续/);
  assert.match(html, /<button[^>]*>[^<]*取消本次/);
});

test("a manually closed coordinated round keeps its coordinator column instead of disappearing", () => {
  const root = peerRoot();
  const closed = { id: "e", rootMessageId: "root", ownerParticipantId: "b", state: "cancelled", revision: 2, budget: testExecutionBudget(1, 8, 0), delegations: [], resultMessageId: null, closingMessageId: null,
    manualClose: { requestId: "r", closedAt: new Date().toISOString(), resultUnverified: true, turnProofs: [] } } as unknown as MessageExecution;
  const facts = roundMembers({ id: "root", root, executions: [closed], replies: [] });
  assert.deepEqual(facts.ids, ["b"]);
});
