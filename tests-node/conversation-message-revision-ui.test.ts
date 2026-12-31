import assert from "node:assert/strict";
import { testExecutionBudget } from "./helpers/execution-budget.js";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { ConversationTimeline } from "../apps/studio-web/src/features/workspaces/ConversationTimeline.js";
import { MessageRevisionComposer, revisionDraftChanged, revisionImpact, revisionSubmitGuard } from "../apps/studio-web/src/features/workspaces/MessageRevisionComposer.js";
import * as composer from "../apps/studio-web/src/features/workspaces/composer.js";
import { conversationErrorMessage } from "../apps/studio-web/src/features/workspaces/errors.js";

const message: any = { id: "m", sequence: 1, text: "original", addressedParticipantIds: ["a"], status: "succeeded" };
const impact: any = { consumed: true, memberIds: ["a"], laterUserInputIds: [], startedToolCount: 0, confirmedEditCount: 0, externalToolCount: 0, unconfirmedStarts: 0 };
const revisionStatus = (messageId: string | null): any => ({ supersededMessageIds: [], waitingMessageIds: [], editable: messageId ? { messageId, impact } : null, continueMessageId: null });
const conversation: any = { id: "c", workspaceId: "w", revision: 4, primaryRevision: 2, primaryParticipantId: "a", state: "active", lastUserMessageId: "m", messageRevisionStatus: revisionStatus("m"), capabilities: { messageRevisions: true }, participants: [{ id: "a", name: "Alpha", enabled: true }, { id: "b", name: "Beta", enabled: true }] };
const render = (c: any, messages = [message], onQueueEdit?: (value: any) => void) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, { conversation: c, messages, onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {}, onEdit() {}, onQueueEdit } as any)));

test("timeline exposes one edit action per user message only while the session is safe", () => {
  const older = { ...message, id: "older", sequence: 0 };
  const idle = render(conversation, [message, older]);
  assert.equal((idle.match(/aria-label="修改消息"/g) ?? []).length, 1);
  assert.doesNotMatch(render({ ...conversation, messageRevisionStatus: undefined }, [message, older]), /aria-label="修改消息"/, "a missing server projection never widens edit access");
  const paused = render({ ...conversation, state: "paused", transport: { queue: { frozen: true, reason: "user" }, messages: [message, older] } }, [message, older]);
  assert.equal((paused.match(/aria-label="修改消息"/g) ?? []).length, 1);
  const running = render({ ...conversation, messageRevisionStatus: revisionStatus(null), executions: [{ id: "x", rootMessageId: "m", ownerParticipantId: "a", state: "active", delegations: [], budget: testExecutionBudget(0, 8, 0, 1000), resultMessageId: null, closingMessageId: null }] }, [message, older]);
  assert.doesNotMatch(running, /aria-label="修改消息"/);
  assert.match(running, /aria-label="复制消息"/);
  const olderQueued = { ...message, id: "queued-old", sequence: 0, status: "queued", deliveryIds: undefined };
  const queuedHtml = render(conversation, [message, olderQueued], () => {});
  assert.equal((queuedHtml.match(/aria-label="修改消息"/g) ?? []).length, 2, "the authoritative latest target and a separate older queue edit entry both remain available");
});

test("unchanged revision content disables only the send action", () => {
  const original = { text: message.text, options: { participantIds: ["a"], attachmentIds: [] } };
  assert.equal(revisionDraftChanged({ message, ...original }), false);
  assert.equal(revisionDraftChanged({ message, text: `  ${message.text}  `, options: original.options }), false);
  assert.equal(revisionDraftChanged({ message, text: "changed", options: original.options }), true);
  assert.equal(revisionDraftChanged({ message, ...original, options: { ...original.options, participantIds: ["b"] } }), true);
  assert.equal(revisionDraftChanged({ message, ...original, options: { ...original.options, attachmentIds: ["file"] } }), true);
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageRevisionComposer, {
    client: {} as any, conversation, draft: { message, ...original }, onDraft() {}, onCancel() {}, onDone() {}, onRefresh() {},
  })));
  const send = html.match(/<button[^>]*aria-label="发送"[^>]*>/)?.[0] ?? "";
  assert.match(send, /disabled/);
  assert.match(html, /aria-label="消息"/, "the editor itself remains available");
});

test("a draft stays visible with a copy action after the original starts", () => {
  const c = { ...conversation, executions: [{ id: "x", rootMessageId: "m", ownerParticipantId: "a", state: "active", delegations: [], budget: testExecutionBudget(0, 8, 0, 1000), resultMessageId: null, closingMessageId: null }] };
  const draft = { message, text: "correction draft", options: { attachmentIds: [] } };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageRevisionComposer, {
    client: {} as any, conversation: c, draft, onDraft() {}, onCancel() {}, onDone() {}, onRefresh() {},
  })));
  assert.match(html, /正在处理或尚待核对/);
  assert.match(html, /复制草稿/);
  assert.match(html, /correction draft/);
});

test("continue appears only under the first recoverable message and resumes the whole paused conversation", () => {
  const cancelledRoot = { ...message, id: "root", status: "cancelled" }, queued = { ...message, id: "queued", sequence: 4, text: "queued", status: "queued" };
  const c: any = { ...conversation, state: "paused", messageRevisionStatus: { ...revisionStatus("queued"), continueMessageId: "root" }, executions: [{ id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "paused", delegations: [], budget: testExecutionBudget(1, 8, 0, 1000), resultMessageId: null, closingMessageId: null }],
    transport: { queue: { frozen: true, reason: "user" }, messages: [cancelledRoot, queued] } };
  const html = render(c, [cancelledRoot, queued]);
  assert.equal((html.match(/>继续<\/span>/g) ?? []).length, 1);
  assert.ok(html.indexOf('data-message-id="root"') < html.indexOf(">继续</span>"));
  assert.equal((html.match(/aria-label="修改消息"/g) ?? []).length, 1);
});

test("old requests and agent replies stay out while the correction marker is inline", () => {
  const old = { ...message, supersededBy: "new" }, reply = { ...message, id: "reply", sequence: 2, text: "old reply", senderParticipantId: "a", executionId: "x" };
  const c = { ...conversation, lastUserMessageId: "new", executions: [{ id: "x", rootMessageId: "m", delegations: [], budget: testExecutionBudget(1, 8, 0, 1000), state: "completed" }] };
  const html = render(c, [old, reply, { ...message, id: "new", sequence: 3, revisionOf: "m", text: "corrected" }]);
  assert.doesNotMatch(html, /timeline-message-version|旧版本|old reply/);
  assert.match(html, /timeline-message-text">corrected<span class="message-revision-corner" role="img" aria-label="已修改" title="已修改">改<\/span>/);
  assert.doesNotMatch(html, /message-revision-badge|>修正版</);
  assert.match(readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8"), /\.message-revision-corner \{[^}]*width: 19px[^}]*height: 19px[^}]*color: var\(--mantine-color-red-7\)/);
});


test("revision parses @ recipients and attachments, treats slash text as content, and keeps the captured message version", () => {
  const build = (composer as any).messageRevisionCommand; assert.equal(typeof build, "function");
  const command = build(conversation, { ...message, messageRevision: 3 }, "/取消", { participantIds: ["b"], attachmentIds: ["file"] });
  assert.deepEqual(command, { kind: "message.revise", messageId: "m", expectedMessageRevision: 3, text: "/取消", participantIds: ["b"], attachmentIds: ["file"], routingVersion: 1, expectedPrimaryRevision: 2 });
  assert.deepEqual(build(conversation, message, "@Beta corrected", { participantIds: [], attachmentIds: [] }).participantIds, ["b"]);
  assert.equal(build(conversation, message, "@Beta corrected", {}).text, "corrected");
  assert.throws(() => build(conversation, message, "body", { participantIds: ["removed"] }), /成员.*变化/);
});

test("revision errors explain retained drafts and unknown execution without internal codes", () => {
  for (const [code, pattern] of [["MESSAGE_NOT_LATEST", /最近一条.*草稿/], ["MESSAGE_REVISION_CONFLICT", /消息.*修改.*草稿/], ["MESSAGE_REVISION_LOCKED", /正在处理.*草稿/], ["MESSAGE_REVISION_WAITING", /原请求.*停止/], ["MESSAGE_REVISION_LIMIT", /版本.*上限/]] as const) {
    assert.match(conversationErrorMessage(new Error(code)), pattern);
    assert.doesNotMatch(conversationErrorMessage(new Error(code)), new RegExp(code));
  }
});

test("revision projection hides superseded replies while keeping the stop barrier", () => {
  const c = { ...conversation, lastUserMessageId: "new", messageRevisionStatus: { supersededMessageIds: ["reply"], waitingMessageIds: ["new"] } };
  const html = render(c, [{ ...message, id: "reply", senderParticipantId: "a" }, { ...message, id: "new", revisionOf: "old", status: "queued" }]);
  assert.doesNotMatch(html, /旧版本|timeline-message-version/);
  assert.match(html, /等待原请求停止/);
});

test("a missing server impact keeps the draft but disables the edit", () => {
  const draft = { message, text: "keep this draft", options: { attachmentIds: [] } };
  assert.equal(revisionImpact({ ...conversation, messageRevisionStatus: undefined }, message), undefined);
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageRevisionComposer, {
    client: {} as any, conversation: { ...conversation, messageRevisionStatus: undefined }, draft, onDraft() {}, onCancel() {}, onDone() {}, onRefresh() {},
  })));
  assert.match(html, /服务端未返回影响范围/);
  assert.match(html, /keep this draft/);
});

test("editor submission rejects semantic drift before adopting a refreshed CAS", () => {
  const target = { ...message, messageRevision: 1 }, opened: any = { ...conversation, messageRevisionStatus: revisionStatus("m"), transport: { messages: [target] } };
  Object.assign(opened.messageRevisionStatus.editable.impact, { consumed: true });
  const impact = revisionImpact(opened, target)!;
  const semantic = { revision: opened.revision, primaryRevision: opened.primaryRevision, primaryParticipantId: opened.primaryParticipantId, primaryCoordination: false, coordinatorAutoParticipation: false, confirmChanges: false, commandNetwork: false };
  assert.equal(revisionSubmitGuard({ ...opened, revision: opened.revision + 1 }, target, semantic, impact, opened.revision + 1), undefined);
  assert.equal(revisionSubmitGuard({ ...opened, revision: opened.revision + 1 }, target, semantic, impact), "REVISION_CONFLICT");
  assert.equal(revisionSubmitGuard({ ...opened, revision: opened.revision + 2 }, target, semantic, impact, opened.revision + 1), "REVISION_CONFLICT");
  assert.equal(revisionSubmitGuard({ ...opened, confirmChanges: true }, target, semantic, impact), "CONFIRM_SETTING_CHANGED");
  assert.equal(revisionSubmitGuard({ ...opened, messageRevisionStatus: revisionStatus(null) }, target, semantic, impact), "MESSAGE_NOT_LATEST");
  assert.equal(revisionSubmitGuard({ ...opened, primaryRevision: semantic.primaryRevision + 1 }, target, semantic, impact), "PRIMARY_REVISION_CONFLICT");
  assert.equal(revisionSubmitGuard({ ...opened, messageRevisionStatus: { ...revisionStatus("m"), editable: { messageId: "m", impact: { ...impact, laterUserInputIds: ["new"] } } } }, target, semantic, impact), "MESSAGE_REVISION_LOCKED");
  assert.equal(revisionSubmitGuard({ ...opened, transport: { messages: [{ ...target, messageRevision: 2 }] } }, target, semantic, impact), "MESSAGE_REVISION_CONFLICT");
});

test("revision impact explains affected members, later inputs and real tool effects", () => {
  const source = { ...message, executionId: "x", deliveries: [{ participantId: "a", turnId: "t", state: "succeeded", outputMessageId: "reply" }], attempts: [{ id: "t", tools: [
    { kind: "edit", title: "src/a.ts", status: "succeeded" }, { kind: "command", title: "npm test", status: "succeeded" },
  ] }] };
  const c: any = { ...conversation, messageRevisionStatus: revisionStatus("m"), executions: [{ id: "x", rootMessageId: "m", ownerParticipantId: "a", state: "completed", delegations: [{ id: "d", ownerParticipantId: "b", reviewerParticipantId: "c" }] }],
    transport: { messages: [source, { ...message, id: "later", sequence: 5, text: "later user input" }] } };
  c.messageRevisionStatus = { ...revisionStatus("m"), editable: { messageId: "m", impact: { consumed: true, memberIds: ["a", "b", "c"], laterUserInputIds: ["later"], startedToolCount: 0, confirmedEditCount: 1, externalToolCount: 1, unconfirmedStarts: 0 } } };
  assert.deepEqual(revisionImpact(c, source), { consumed: true, members: ["a", "b", "c"], laterUserInputIds: ["later"], laterUserMessages: 1, edits: 1, external: 1, startedToolCount: 0, unconfirmedStarts: 0 });
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageRevisionComposer, { client: {} as any, conversation: c,
    draft: { message: source, text: "corrected", options: { attachmentIds: [] } }, onDraft() {}, onCancel() {}, onDone() {}, onRefresh() {} })));
  assert.match(html, /message-revision-bar/);
  assert.doesNotMatch(html, /message-revision-heading|message-revision-summary/);
  assert.match(html, /<span>修改<\/span>/);
  assert.match(html, />取消<\/span>/);
  assert.match(readFileSync("apps/studio-web/src/features/workspaces/MessageRevisionComposer.tsx", "utf8"), /onPointerDown=\{event => \{[\s\S]*?onCancel\(\);/, "cancel responds on pointer down so an active IME composition cannot swallow the first click");
  assert.doesNotMatch(html, /修改消息|放弃修改/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /message-revision-popover[^>]*hidden/);
  assert.ok(html.indexOf("发送后将影响") > html.indexOf('class="message-revision-popover"'), "the middle copy lives only inside the detail popover");
  assert.match(html, /发送后将影响 <strong>3 个成员<\/strong>.*旧回复、验证和自动动作结果将失效/);
  assert.match(html, /已绑定成员会在再次调用前恢复上下文/);
  assert.match(html, /另有 1 条后续消息待重新提交/);
  assert.match(html, /已记录 1 个文件修改和 1 个外部调用/);
  const css = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(css, /\.message-revision-popover \{[^}]*position: absolute[^}]*bottom: calc\(100% \+ 14px\)/);
  assert.doesNotMatch(css, /message-revision-(?:details-panel|notes|summary)/);
});
