import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { ConversationComposer } from "../apps/studio-web/src/features/workspaces/ConversationComposer.js";
import { parseConversationComposer } from "../apps/studio-web/src/features/workspaces/composer.js";
import type { ConversationView } from "../packages/sdk/src/client.js";

const conversation = {
  id: "c", workspaceId: "w", state: "active", primaryParticipantId: "a", primaryRevision: 0,
  participants: [
    { id: "a", name: "Alpha", enabled: true },
    { id: "b", name: "Beta", enabled: true },
    { id: "retired-agent", name: "Retired", enabled: false },
  ],
} as ConversationView;

function renderRecipients(participantIds?: string[]) {
  return renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationComposer, {
    conversation, client: {} as any, text: "保留的草稿", options: { participantIds, attachmentIds: [] },
    busy: false, onText() {}, onOptions() {}, async onSubmit() {},
  })));
}

test("collapsed recipient picker preserves selection order and draft without rendering an inline list", () => {
  const html = renderRecipients(["b", "retired-agent", "missing-agent", "a"]);
  assert.doesNotMatch(html, /retired-agent|missing-agent|@Retired/);
  assert.match(html, /由 Alpha 协调，Beta、Alpha 参与/);
  assert.match(html, /aria-haspopup="dialog"/);
  assert.match(html, /<button[^>]*class="composer-routing-trigger"[^>]*>成员<svg/);
  assert.doesNotMatch(html, /<details[^>]*composer-routing|type="checkbox"/);
  assert.match(html, /保留的草稿/);
});

test("fresh recipients include the enabled team, while explicit mentions, cleared selection and revisions stay scoped", () => {
  assert.match(renderRecipients(), /由 Alpha 协调，Alpha、Beta 参与/);
  const cases: [string, Parameters<typeof parseConversationComposer>[2], string[] | undefined][] = [
    ["@Beta 你好", {}, ["b"]], ["你好", { participantIds: [] }, undefined],
    ["你好", { messageOnly: true }, undefined], ["", { attachmentIds: ["file"] }, ["a", "b"]],
  ];
  for (const [text, options, expected] of cases) {
    const result = parseConversationComposer(text, conversation, options);
    assert(result.type === "command" && result.command.kind === "send");
    assert.deepEqual(result.command.participantIds, expected);
  }
});

test("when every explicit recipient leaves the composer displays the normal primary default", () => {
  const html = renderRecipients(["retired-agent", "missing-agent"]);
  assert.doesNotMatch(html, /retired-agent|missing-agent|@Retired/);
  assert.match(html, /本会话 · Alpha 接收/);
});

test("the command parser still rejects stale explicit IDs and unknown textual mentions", () => {
  assert.throws(() => parseConversationComposer("你好", conversation, { participantIds: ["retired-agent"] }), /寻址成员已变化/);
  assert.throws(() => parseConversationComposer("@Retired 你好", conversation), /不存在或已退出/);
  assert.deepEqual(parseConversationComposer("你好", conversation, { participantIds: ["b", "a"] }), {
    type: "command", command: { kind: "send", text: "你好", participantIds: ["b", "a"], attachmentIds: [], routingVersion: 1, expectedPrimaryRevision: 0 },
  });
});

test("@所有人 addresses exactly the enabled team, including when replacing recipients of a revision", () => {
  for (const messageOnly of [true, false]) {
    const parsed = parseConversationComposer("@Beta @所有人 @Alpha 一起看看", conversation, { participantIds: ["b"], messageOnly });
    assert.deepEqual(parsed, { type: "command", command: { kind: "send", text: "一起看看", participantIds: ["a", "b"], attachmentIds: [], routingVersion: 1, expectedPrimaryRevision: 0 } });
  }
  assert.throws(() => parseConversationComposer("@所有人", conversation), /请输入消息或选择附件/);
  assert.throws(() => parseConversationComposer("/主 @所有人", conversation), /不存在或已退出/);
});
