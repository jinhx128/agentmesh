import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import type { ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../apps/studio-web/src/api/client.js";
import { ConversationComposer } from "../apps/studio-web/src/features/workspaces/ConversationComposer.js";

const idle: ConversationView = { id: "c", workspaceId: "w", title: "Team", state: "active", revision: 1,
  primaryParticipantId: "a", primaryRevision: 0, participants: [],
  transport: { messages: [], events: [], queue: { frozen: false, reason: "none", ownerInstanceId: "runtime" } } };
const active: ConversationView = { ...idle, primaryChange: { allowed: false, reasons: [{ code: "MEMBER_RUNNING" }] } };
function actions(conversation: ConversationView, text = "", extra: Partial<React.ComponentProps<typeof ConversationComposer>> = {}) {
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationComposer, {
    client: {} as StudioApiClient, conversation, text, busy: false, options: { participantIds: [], attachmentIds: [] },
    onText() {}, onOptions() {}, async onSubmit() {}, async onControl() {}, ...extra,
  })));
  return Array.from(html.slice(html.indexOf('composer-send-actions')).matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g),
    ([, attributes, content]) => ({ label: /aria-label="([^"]+)"/.exec(attributes)?.[1] ?? content.replace(/<[^>]+>/g, ""), disabled: /\bdisabled(?:\s|=|$)/.test(attributes) }));
}
const enabled = (label: string) => ({ label, disabled: false });
const disabled = (label: string) => ({ label, disabled: true });

test("the primary button follows actual activity, and queued input can still be sent to another member", () => {
  assert.deepEqual(actions(idle), [disabled("发送")]);
  assert.deepEqual(actions(idle, "草稿"), [enabled("发送")]);
  assert.deepEqual(actions(active), [enabled("暂停当前会话的全部成员")]);
  const queued: ConversationView = { ...idle, transport: { ...idle.transport!, messages: [{ id: "next", sequence: 1, text: "任务", addressedParticipantIds: ["b"], primaryRevision: 0, status: "queued" }] } };
  assert.deepEqual(actions(queued, "给另一位成员"), [enabled("发送消息"), enabled("暂停当前会话的全部成员")]);
  queued.transport!.messages[0].status = "succeeded";
  assert.deepEqual(actions(queued), [disabled("发送")]);
});

test("the composer sends a new message while paused and never becomes a second continue button", () => {
  const paused: ConversationView = { ...active, state: "paused", transport: { ...idle.transport!, queue: { ...idle.transport!.queue, frozen: true, reason: "user" } } };
  assert.deepEqual(actions(paused, "新消息"), [enabled("发送")]);
  assert.deepEqual(actions(paused, "新消息", { reconnecting: true }), [disabled("发送")]);
  const pending = { kind: "pause", requestId: "r", requestedAt: "t", state: "stopping" } as const;
  assert.deepEqual(actions({ ...active, pendingControl: pending }, "草稿"), [disabled("正在停止")]);
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationComposer, { client: {} as StudioApiClient, conversation: { ...active, pendingControl: pending }, text: "草稿", busy: false, options: { participantIds: [], attachmentIds: [] }, onText() {}, onOptions() {}, async onSubmit() {}, async onControl() {} }))), /停止中/);
  assert.deepEqual(actions({ ...paused, pendingControl: { ...pending, state: "waiting_reconcile" } }), [disabled("待核对")]);
  assert.deepEqual(actions({ ...idle, transport: { ...idle.transport!, queue: { ...paused.transport!.queue, reason: "service_restart" } } }), [disabled("恢复中")]);
});

test("editing the last message during execution keeps the dedicated resubmit action", () => {
  assert.deepEqual(actions(active, "修改后的内容", { messageOnly: true, submitLabel: "修改并重新发送" }), [enabled("修改并重新发送")]);
});
