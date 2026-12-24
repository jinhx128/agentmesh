import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { ConversationComposer } from "../apps/studio-web/src/features/workspaces/ConversationComposer.js";
import { composerRoute, initialConversationCommand, messageRevisionCommand, parseConversationComposer, revisionDraftOptions, toggleMentionSelection, type DraftAddressing } from "../apps/studio-web/src/features/workspaces/composer.js";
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
  assert.match(html, /<button[^>]*class="composer-routing-trigger"[^>]*>成员<\/button>/);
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

const team: ConversationView = { ...conversation, capabilities: { routingVersions: [1, 2] }, primaryCoordination: false,
  participants: ["a", "b", "c", "d"].map(id => ({ ...conversation.participants[0], id, name: id.toUpperCase() })) };
function send(text: string, options: DraftAddressing, view = team) {
  const result = parseConversationComposer(text, view, options);
  assert(result.type === "command" && result.command.kind === "send");
  return result.command;
}

test("@ suggestions toggle selected members and @所有人 removes the full selection", () => {
  const teamIds = ["a", "b", "c", "d"];
  assert.deepEqual(toggleMentionSelection({ participantIds: teamIds, mentionIds: [], id: "b", memberIds: teamIds, routingVersion: 2 }), { participantIds: ["a", "c", "d"], mentionIds: [] });
  assert.deepEqual(toggleMentionSelection({ participantIds: ["a", "c"], mentionIds: ["c"], id: "d", memberIds: teamIds, routingVersion: 2 }), { participantIds: ["c", "d", "a"], mentionIds: ["c", "d"] });
  assert.deepEqual(toggleMentionSelection({ participantIds: teamIds, mentionIds: [], id: null, memberIds: teamIds, routingVersion: 2 }), { participantIds: [], mentionIds: [] });
  assert.deepEqual(toggleMentionSelection({ participantIds: ["a"], mentionIds: [], id: null, memberIds: teamIds, routingVersion: 2 }), { participantIds: teamIds, mentionIds: [] });
});

test("explicit @ order precedes picker order, and previews agree with the v2 command before text is complete", () => {
  const options = { participantIds: ["b", "c", "d"] };
  const html = (text: string, draft: DraftAddressing) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationComposer, {
    conversation: team, client: {} as any, text, options: { ...draft, attachmentIds: [] }, busy: false, onText() {}, onOptions() {}, async onSubmit() {},
  })));
  assert.match(html("", options), /由 B 协调，B、C、D 参与/);
  assert.match(html("@D @C", options), /由 D 协调，D、C、B 参与/);
  assert.match(html("@D @C", { ...options, coordinatorParticipantId: "c" }), /由 C 协调，D、C、B 参与/);
  assert.match(html("@D @C", options), /附件需授权给：D、C、B/);
  assert.deepEqual(send("@D @C @D help", options).participantIds, ["d", "c", "b"]);
  assert.deepEqual(send("@D help", { ...options, mentionIds: ["c"] }).participantIds, ["c", "d", "b"]);
  assert.equal(send("help", options).routingVersion, 2);
  assert.equal(send("help", options).coordinatorParticipantId, undefined);
  assert.equal(send("help", { ...options, coordinatorParticipantId: "c" }).coordinatorParticipantId, "c");
  const initial = initialConversationCommand(team, "hello"); assert(initial.kind === "intent.submit"); assert.equal(initial.routingVersion, 2);
});

test("when a chosen v2 coordinator leaves, the draft cannot silently submit to the remaining first member", () => {
  const view = { ...team, participants: team.participants.map(member => member.id === "c" ? { ...member, enabled: false } : member) };
  const draft = { participantIds: ["b", "c", "d"], coordinatorParticipantId: "c", attachmentIds: [] };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationComposer, {
    conversation: view, client: {} as any, text: "keep me", options: draft, busy: false, onText() {}, onOptions() {}, async onSubmit() {},
  })));
  assert.match(html, /所选成员已退出/); assert.doesNotMatch(html, /由 B 协调/); assert.match(html, /keep me/);
  assert.throws(() => send("keep me", draft, view), /寻址成员已变化/);
  assert.deepEqual(send("keep me", { ...draft, participantIds: ["b", "d"] }, view).participantIds, ["b", "d"]);
});

test("the per-draft override is dropped when its recipient leaves or when the primary must lead", () => {
  for (const [ids, lead, on] of [
    [["d", "b"], "d", false], [["b"], undefined, false], [["c", "a"], "a", false], [["d", "c"], "a", true], [["b"], undefined, true], [[], undefined, false],
  ] as const) {
    const view = { ...team, primaryCoordination: on }, selected = [...ids];
    assert.equal(composerRoute(view, selected, "c").coordinator, lead);
    assert.equal(send("hi", { participantIds: selected, coordinatorParticipantId: "c" }, view).coordinatorParticipantId, undefined);
  }
  const everyone = send("@所有人 hello", { participantIds: ["c"], coordinatorParticipantId: "c" });
  assert.deepEqual(everyone.participantIds, ["a", "b", "c", "d"]); assert.equal(everyone.coordinatorParticipantId, undefined);
  const legacy = { ...team, capabilities: { routingVersions: [1] } };
  assert.equal(composerRoute(legacy, ["c", "b"], "b").coordinator, undefined);
  assert.equal(send("hello", { participantIds: ["c", "b"], coordinatorParticipantId: "b" }, legacy).routingVersion, 1);
});

test("editing restores the frozen explicit choice but keeps automatically chosen coordinators automatic", () => {
  const message = { id: "m", text: "hi", sequence: 1, status: "succeeded", primaryRevision: 1, addressedParticipantIds: ["b", "c"], attachmentIds: ["file"] } as const;
  for (const [source, expected] of [["explicit", "c"], ["first_selected", undefined]] as const) {
    const original = { ...message, addressedParticipantIds: [...message.addressedParticipantIds], attachmentIds: [...message.attachmentIds],
      routing: { version: 2, mode: "coordinated", primaryRevision: 1, coordinatorSource: source, coordinatorParticipantId: expected ?? "b" } as const };
    const draft = revisionDraftOptions(original), command = messageRevisionCommand(team, original, "updated", draft);
    assert.equal(command.routingVersion, 2); assert.equal(command.coordinatorParticipantId, expected);
    assert.deepEqual(command.participantIds, ["b", "c"]); assert.deepEqual(command.attachmentIds, ["file"]);
    assert.equal(messageRevisionCommand(team, original, "updated", { ...draft, participantIds: ["b"] }).coordinatorParticipantId, undefined);
  }
});
