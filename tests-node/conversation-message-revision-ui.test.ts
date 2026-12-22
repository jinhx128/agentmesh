import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { ConversationTimeline } from "../apps/studio-web/src/features/workspaces/ConversationTimeline.js";
import { MessageRevisionComposer, revisionImpact } from "../apps/studio-web/src/features/workspaces/MessageRevisionComposer.js";
import * as composer from "../apps/studio-web/src/features/workspaces/composer.js";
import { conversationErrorMessage } from "../apps/studio-web/src/features/workspaces/errors.js";

const message: any = { id: "m", sequence: 1, text: "original", addressedParticipantIds: ["a"], status: "succeeded" };
const conversation: any = { id: "c", workspaceId: "w", revision: 4, primaryRevision: 2, primaryParticipantId: "a", state: "active", lastUserMessageId: "m", capabilities: { messageRevisions: true }, participants: [{ id: "a", name: "Alpha", enabled: true }, { id: "b", name: "Beta", enabled: true }] };
const render = (c: any, messages = [message]) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, { conversation: c, messages, onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {}, onEdit() {} } as any)));

test("timeline exposes one edit action per user message only while the session is safe", () => {
  const older = { ...message, id: "older", sequence: 0 };
  const idle = render(conversation, [message, older]);
  assert.equal((idle.match(/aria-label="修改消息"/g) ?? []).length, 2);
  const paused = render({ ...conversation, state: "paused", transport: { queue: { frozen: true, reason: "user" }, messages: [message, older] } }, [message, older]);
  assert.equal((paused.match(/aria-label="修改消息"/g) ?? []).length, 2);
  const running = render({ ...conversation, executions: [{ id: "x", rootMessageId: "m", ownerParticipantId: "a", state: "active", delegations: [], budget: { calls: 0, maxCalls: 8, elapsedMs: 0, maxDurationMs: 1000 }, resultMessageId: null, closingMessageId: null }] }, [message, older]);
  assert.doesNotMatch(running, /aria-label="修改消息"/);
  assert.match(running, /aria-label="复制消息"/);
});

test("a draft stays visible with a copy action after the original starts", () => {
  const c = { ...conversation, executions: [{ id: "x", rootMessageId: "m", ownerParticipantId: "a", state: "active", delegations: [], budget: { calls: 0, maxCalls: 8, elapsedMs: 0, maxDurationMs: 1000 }, resultMessageId: null, closingMessageId: null }] };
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
  const c: any = { ...conversation, state: "paused", executions: [{ id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "paused", delegations: [], budget: { calls: 1, maxCalls: 8, elapsedMs: 0, maxDurationMs: 1000 }, resultMessageId: null, closingMessageId: null }],
    transport: { queue: { frozen: true, reason: "user" }, messages: [cancelledRoot, queued] } };
  const html = render(c, [cancelledRoot, queued]);
  assert.equal((html.match(/>继续<\/span>/g) ?? []).length, 1);
  assert.ok(html.indexOf('data-message-id="root"') < html.indexOf(">继续</span>"));
  assert.equal((html.match(/aria-label="修改消息"/g) ?? []).length, 2);
});

test("old request and old agent replies render as collapsed versions while the correction stays current", () => {
  const old = { ...message, supersededBy: "new" }, reply = { ...message, id: "reply", sequence: 2, text: "old reply", senderParticipantId: "a", executionId: "x" };
  const c = { ...conversation, lastUserMessageId: "new", executions: [{ id: "x", rootMessageId: "m", delegations: [], budget: { calls: 1 }, state: "completed" }] };
  const html = render(c, [old, reply, { ...message, id: "new", sequence: 3, revisionOf: "m", text: "corrected" }]);
  assert.match(html, /class="timeline-message-version"/); assert.match(html, /旧版本/); assert.match(html, /修正版/);
  assert.match(html, /old reply/); assert.match(html, /corrected/);
  assert.doesNotMatch(html, /<details[^>]*class="timeline-message-version"[^>]*open/);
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
  for (const [code, pattern] of [["MESSAGE_NOT_LAST_USER", /最后.*草稿/], ["MESSAGE_REVISION_CONFLICT", /消息.*修改.*草稿/], ["MESSAGE_REVISION_LOCKED", /正在处理.*草稿/], ["MESSAGE_REVISION_WAITING", /原请求.*停止/], ["MESSAGE_REVISION_LIMIT", /版本.*上限/]] as const) {
    assert.match(conversationErrorMessage(new Error(code)), pattern);
    assert.doesNotMatch(conversationErrorMessage(new Error(code)), new RegExp(code));
  }
});

test("revision projection folds replies whose source is outside the page and explains the stop barrier", () => {
  const c = { ...conversation, lastUserMessageId: "new", messageRevisionStatus: { supersededMessageIds: ["reply"], waitingMessageIds: ["new"] } };
  const html = render(c, [{ ...message, id: "reply", senderParticipantId: "a" }, { ...message, id: "new", revisionOf: "old", status: "queued" }]);
  assert.match(html, /旧版本 · Alpha的回复/);
  assert.match(html, /等待原请求停止/);
});

test("revision impact explains affected members, later inputs and real tool effects", () => {
  const source = { ...message, executionId: "x", deliveries: [{ participantId: "a", turnId: "t", state: "succeeded", outputMessageId: "reply" }], attempts: [{ id: "t", tools: [
    { kind: "edit", title: "src/a.ts", status: "succeeded" }, { kind: "command", title: "npm test", status: "succeeded" },
  ] }] };
  const c: any = { ...conversation, executions: [{ id: "x", rootMessageId: "m", ownerParticipantId: "a", state: "completed", delegations: [{ id: "d", ownerParticipantId: "b", reviewerParticipantId: "c" }] }],
    transport: { messages: [source, { ...message, id: "later", sequence: 5, text: "later user input" }] } };
  assert.deepEqual(revisionImpact(c, source), { consumed: true, members: ["a", "b", "c"], laterUserMessages: 1, edits: 1, external: 1, startedToolCount: 0, unconfirmedStarts: 0 });
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageRevisionComposer, { client: {} as any, conversation: c,
    draft: { message: source, text: "corrected", options: { attachmentIds: [] } }, onDraft() {}, onCancel() {}, onDone() {}, onRefresh() {} })));
  assert.match(html, /3 个受影响成员会在各自再次调用前恢复上下文/); assert.match(html, /已消费后续 1 条用户消息/); assert.match(html, /1 个已确认文件修改和 1 个命令或外部工具调用记录/);
});
