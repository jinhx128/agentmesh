import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { ConversationTimeline } from "../apps/studio-web/src/features/workspaces/ConversationTimeline.js";
import { MessageRevisionComposer } from "../apps/studio-web/src/features/workspaces/MessageRevisionComposer.js";
import * as composer from "../apps/studio-web/src/features/workspaces/composer.js";
import { conversationErrorMessage } from "../apps/studio-web/src/features/workspaces/errors.js";

const message: any = { id: "m", sequence: 1, text: "original", addressedParticipantIds: ["a"], status: "succeeded" };
const conversation: any = { id: "c", workspaceId: "w", revision: 4, primaryRevision: 2, primaryParticipantId: "a", state: "active", lastUserMessageId: "m", capabilities: { messageRevisions: true }, participants: [{ id: "a", name: "Alpha", enabled: true }, { id: "b", name: "Beta", enabled: true }] };
const render = (c: any, messages = [message]) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, { conversation: c, messages, onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {}, onEdit() {} } as any)));

test("timeline respects the server edit decision even when its message page still says queued", () => {
  const queued = { ...message, status: "queued" };
  const available = { ...conversation, editableMessageId: "m" };
  const html = render(available, [queued, { ...queued, id: "older" }]);
  assert.equal((html.match(/aria-label="修改消息"/g) ?? []).length, 1);
  assert.match(render({ ...available, state: "paused" }, [queued]), /aria-label="修改消息"/);
  const locked = render({ ...available, editableMessageId: null }, [queued]);
  assert.doesNotMatch(locked, /aria-label="修改消息"/);
  assert.match(locked, /aria-label="复制消息"/);
});

test("a draft stays visible with a copy action after the original starts", () => {
  const c = { ...conversation, editableMessageId: null };
  const draft = { message, text: "correction draft", options: { attachmentIds: [] } };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageRevisionComposer, {
    client: {} as any, conversation: c, draft, onDraft() {}, onCancel() {}, onDone() {}, onRefresh() {},
  })));
  assert.match(html, /已开始处理，无法再修改/);
  assert.match(html, /复制草稿/);
  assert.match(html, /correction draft/);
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
  for (const [code, pattern] of [["MESSAGE_NOT_LAST_USER", /最后.*草稿/], ["MESSAGE_REVISION_CONFLICT", /消息.*修改.*草稿/], ["MESSAGE_REVISION_LOCKED", /已开始处理.*草稿/], ["MESSAGE_REVISION_WAITING", /原请求.*停止/], ["MESSAGE_REVISION_LIMIT", /版本.*上限/]] as const) {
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
