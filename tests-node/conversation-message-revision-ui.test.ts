import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { ConversationTimeline } from "../apps/studio-web/src/features/workspaces/ConversationTimeline.js";
import * as composer from "../apps/studio-web/src/features/workspaces/composer.js";
import { conversationErrorMessage } from "../apps/studio-web/src/features/workspaces/errors.js";

const message: any = { id: "m", sequence: 1, text: "original", addressedParticipantIds: ["a"], status: "succeeded" };
const conversation: any = { id: "c", workspaceId: "w", revision: 4, primaryRevision: 2, primaryParticipantId: "a", state: "active", lastUserMessageId: "m", capabilities: { messageRevisions: true }, participants: [{ id: "a", name: "Alpha", enabled: true }, { id: "b", name: "Beta", enabled: true }] };
const render = (c: any, messages = [message]) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, { conversation: c, messages, onEarlier() {}, onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {}, onEdit() {} } as any)));

test("the last user message has one edit entry in every outcome, including unknown and paused conversation", () => {
  for (const status of ["queued", "running", "succeeded", "failed", "cancelled", "unknown", "needs_user_choice"]) {
    const html = render(conversation, [{ ...message, status }]);
    assert.equal((html.match(/aria-label="修改消息"/g) ?? []).length, 1, status);
  }
  assert.match(render({ ...conversation, state: "paused" }), /aria-label="修改消息"/);
  assert.doesNotMatch(render({ ...conversation, state: "deleted" }), /aria-label="修改消息"/);
  assert.doesNotMatch(render({ ...conversation, lastUserMessageId: "new" }), /aria-label="修改消息"/);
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
  for (const [code, pattern] of [["MESSAGE_NOT_LAST_USER", /最后.*草稿/], ["MESSAGE_REVISION_CONFLICT", /消息.*修改.*草稿/], ["MESSAGE_REVISION_WAITING", /原请求.*停止/], ["MESSAGE_REVISION_LIMIT", /版本.*上限/]] as const) {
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
