import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { MantineProvider } from "@mantine/core";
import { renderToStaticMarkup } from "react-dom/server";
import { Conversation } from "../apps/studio-web/src/features/rooms/Conversation.js";
import { allChatMessages, chatIsNearBottom, chatMessageTimes, chatTimelineMessages } from "../apps/studio-web/src/features/rooms/chat-timeline.js";

const messages = [
  { id: "old", sequence: 1, goalId: "old-goal", authorId: "alice", to: "bob", body: "历史目标提问", taskId: "old-task", turnId: "turn", inReplyTo: null, deliveryState: "responded" },
  { id: "idle", sequence: 2, goalId: null, authorId: "user", to: "alice", body: "闲聊用户消息", taskId: null, turnId: null, inReplyTo: null, deliveryState: "delivered" },
  { id: "new", sequence: 3, goalId: "new-goal", authorId: "bob", to: "alice", body: "当前目标答复<script>unsafe</script>", taskId: "new-task", turnId: "turn2", inReplyTo: "old", deliveryState: "responded" },
];
const data = { room: { id: "room", currentGoalId: "new-goal" }, workspace: { id: "workspace" }, overview: { members: [{ id: "alice", name: "爱丽丝" }, { id: "bob", name: "鲍勃" }] }, members: [{ id: "alice", name: "爱丽丝" }, { id: "bob", name: "鲍勃" }], goals: [{ id: "old-goal", title: "历史目标" }, { id: "new-goal", title: "当前目标" }], tasks: [{ id: "old-task", goalId: "old-goal", title: "历史任务" }, { id: "new-task", goalId: "new-goal", title: "当前任务" }] } as any;
const history = { messages: [...messages].reverse(), events: [{ id: "e1", entityId: "old", sequence: 1, type: "message.sent", at: "2026-11-05T08:00:00.000Z" }, { id: "e2", entityId: "idle", sequence: 2, type: "message.sent", at: "2026-11-05T08:01:00.000Z" }, { id: "e3", entityId: "new", sequence: 8, type: "message.responded", at: "2026-11-05T09:00:00.000Z" }] } as any;
function render(extra: object = {}) { return renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(Conversation, { data, history, goalId: "new-goal", onOlder() {}, onContext() {}, onMessage() {}, onTask() {}, ...extra }))); }
test("team chat defaults to all public authors across idle and every goal in sequence order", () => {
  const html = render();
  assert.match(html, /历史目标提问/); assert.match(html, /闲聊用户消息/); assert.match(html, /当前目标答复/);
  assert.ok(html.indexOf("历史目标提问") < html.indexOf("闲聊用户消息")); assert.ok(html.indexOf("闲聊用户消息") < html.indexOf("当前目标答复"));
  assert.match(html, /筛选消息/); assert.match(html, /消息详情/); assert.doesNotMatch(html, /→/);
  assert.match(html, /&lt;script&gt;unsafe/); assert.doesNotMatch(html, /<script>unsafe/);
});
test("chat timestamps only use the original message event and label missing capture", () => {
  const html = render();
  assert.match(html, /dateTime="2026-11-05T08:00:00.000Z"/i); assert.match(html, /时间未捕获/);
  assert.doesNotMatch(html, /dateTime="2026-11-05T09:00:00.000Z"/i);
});
test("chat renders every loaded message without discarding newer rows when older history is available", () => {
  const many = Array.from({ length: 135 }, (_, i) => ({ ...messages[1], id: `m${i}`, sequence: i + 201, body: `完整消息-${i}` }));
  const html = render({ history: { messages: many, events: [{ sequence: 201, entityId: "m0", at: "2026-11-05T08:00:00Z" }] } });
  assert.match(html, /完整消息-0</); assert.match(html, /完整消息-134</); assert.match(html, /加载更早记录/);
});
test("chat distinguishes loading, empty and history failure", () => {
  assert.match(render({ history: null }), /正在读取群聊/);
  assert.match(render({ history: { messages: [], events: [] } }), /暂无公开消息/);
  assert.match(render({ history: null, error: "读取历史失败" }), /读取历史失败/);
});
test("chat filters only project messages and preserve original goal and recipient routing", () => {
  const before = structuredClone(history);
  assert.deepEqual(chatTimelineMessages(history).map(message => message.id), ["old", "idle", "new"]);
  assert.deepEqual(chatTimelineMessages(history, { ...allChatMessages, goal: "idle" }).map(message => message.id), ["idle"]);
  assert.deepEqual(chatTimelineMessages(history, { ...allChatMessages, goal: "goal:old-goal" }).map(message => message.id), ["old"]);
  assert.deepEqual(chatTimelineMessages(history, { ...allChatMessages, member: "bob" }).map(message => message.id), ["old", "new"]);
  assert.deepEqual(chatTimelineMessages(history, { ...allChatMessages, task: "new-task" }).map(message => message.id), ["new"]);
  assert.deepEqual(history, before);
  assert.equal(chatTimelineMessages(history)[0].to, "bob"); assert.equal(chatTimelineMessages(history)[0].goalId, "old-goal");
});
test("timestamps require both matching message identity and original sequence, never later activity", () => {
  const times = chatMessageTimes(history);
  assert.equal(times.get("old"), "2026-11-05T08:00:00.000Z"); assert.equal(times.has("new"), false);
  const wrong = { ...history, events: [{ ...history.events[0], entityId: "wrong" }, { ...history.events[1], at: "invalid" }] };
  assert.equal(chatMessageTimes(wrong).size, 0);
});
test("automatic follow only applies within the bottom threshold", () => {
  assert.equal(chatIsNearBottom({ scrollHeight: 1000, scrollTop: 550, clientHeight: 400 }), false);
  assert.equal(chatIsNearBottom({ scrollHeight: 1000, scrollTop: 560, clientHeight: 400 }), true);
  assert.equal(chatIsNearBottom({ scrollHeight: 200, scrollTop: 0, clientHeight: 400 }), true);
});

test('failed delivery exposes a direct evidence action in the public message timeline',()=>{
  const html=render({history:{...history,messages:[{...messages[1],deliveryState:'failed'}]}});
  assert.match(html,/投递失败/);assert.match(html,/投递证据与恢复/);assert.doesNotMatch(html,/自动重试/);
});
