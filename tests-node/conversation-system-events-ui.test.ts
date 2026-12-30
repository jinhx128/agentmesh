import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { ConversationTimeline } from "../apps/studio-web/src/features/workspaces/ConversationTimeline.js";
import { MessageProgress } from "../apps/studio-web/src/features/workspaces/MessageProgress.js";
import { mergeTimelinePages, refreshConversationConnection } from "../apps/studio-web/src/features/workspaces/connection.js";

test("system entries render between messages with details, source and real time; legacy records stay separate", () => {
  const conversation: any = { participants: [{ id: "a", name: "A" }], primaryParticipantId: "a", state: "active", revision: 1 };
  const message: any = { id: "m", sequence: 1, text: "正文", status: "queued", addressedParticipantIds: ["a"] };
  const event = { sequence: 1, kind: "conversation.created", createdAt: "2026-11-12T01:02:03.000Z", notice: { title: "创建了会话", details: ["初始成员 A"], actor: "desktop", category: "membership" } };
  const props: any = { conversation, messages: [message], entries: [{ type: "system", position: 1, event }, { type: "message", position: 2, message },
    { type: "system", position: 3, event: { ...event, sequence: 2, notice: { ...event.notice, title: "切换了主 Agent" } } },
    { type: "system", position: 4, legacy: true, event: { ...event, sequence: 3, createdAt: undefined } }], onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {} };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, props)));
  assert.match(html, /timeline-system/); assert.match(html, /<svg/); assert.match(html, /<details/);
  assert.match(html, /datetime="2026-11-12T01:02:03.000Z"/i); assert.match(html, /查看系统记录：创建了会话/);
  assert.ok(html.indexOf("创建了会话") < html.indexOf("正文")); assert.ok(html.indexOf("正文") < html.indexOf("切换了主 Agent"));
  assert.ok(html.indexOf('class="timeline-progress-footer"') > html.lastIndexOf("切换了主 Agent"));
  assert.match(html, /早期操作记录（未记录时间）/);
  assert.equal((html.match(/data-message-id=/g) ?? []).length, 1);
});

test("overlapping timeline pages deduplicate by position and update edited message snapshots", () => {
  const message: any = { id: "m", sequence: 1, text: "old" };
  const event: any = { sequence: 1 };
  const older: any = { entries: [{ type: "system", position: 1, event }, { type: "message", position: 2, message }], messages: [message], nextBefore: 1, hasMore: false };
  const latest: any = { entries: [{ type: "message", position: 2, message: { ...message, text: "edited" } }, { type: "system", position: 3, event: { sequence: 2 } }], messages: [{ ...message, text: "edited" }], nextBefore: 2, hasMore: true };
  const merged = mergeTimelinePages(older, latest);
  assert.deepEqual(merged.entries.map(e => e.position), [1, 2, 3]); assert.equal(merged.messages[0].text, "edited");
  assert.equal(merged.hasMore, false); assert.equal(merged.nextBefore, 1);
  assert.deepEqual(mergeTimelinePages(merged, latest), merged);
  const updated = mergeTimelinePages(merged, { entries: [], messages: [], revision: 5, updates: [{ ...message, text: "changed off-page" }], nextBefore: 4, hasMore: true });
  assert.equal(updated.messages[0].text, "changed off-page");
  assert.equal(mergeTimelinePages(updated, { ...older, revision: 2 }).messages[0].text, "changed off-page", "late older snapshots cannot overwrite a newer edit");
  const running = mergeTimelinePages(updated, { ...latest, revision: 6, entries: [{ type: "message", position: 2, message: { ...message, text: "changed off-page", status: "running" } }] });
  assert.equal(running.messages[0].status, "running", "new delivery state must override an earlier queue edit snapshot");
});

test("polls backfill a burst of system-only pages without skipping events or resuming stale selections", async () => {
  const entries: any[] = Array.from({ length: 65 }, (_, i) => ({ type: "system", position: i + 1, event: { sequence: i + 1 } }));
  const requests: string[] = [];
  const client: any = { getJson: async (route: string) => {
    requests.push(route);
    if (!route.includes("/timeline?")) return { state: "active", participants: [], transport: { queue: { frozen: false } } };
    const before = Number(new URL(route, "http://test").searchParams.get("before") ?? 66), page = entries.filter(e => e.position < before).slice(-20);
    return { entries: page, messages: [], nextBefore: page[0]?.position ?? before, hasMore: page[0]?.position > 1 };
  } };
  const snapshot = await refreshConversationConnection(client, "w", "c", () => true, 1);
  assert.deepEqual(snapshot?.history.entries.map(e => e.position), entries.map(e => e.position));
  assert.equal(snapshot?.history.hasMore, false); assert.equal(requests.length, 5);
  requests.length = 0;
  assert.equal(await refreshConversationConnection(client, "w", "c", () => false, 1), undefined);
  assert.equal(requests.length, 2, "a stale read must not backfill");
});

test("quiet reconnect history backfills across invisible pages, preserving manual controls, unknown interruptions and raw poll cursors", async () => {
  const event = (position: number, kind: string, requestId?: string, reason?: string) => ({ position, type: 'system', event: { sequence: position, kind, requestId, payload: { reason }, notice: { actor: 'desktop' } } });
  const rows = [event(1, 'conversation.pause'), event(2, 'conversation.resume', 'human'), event(3, 'turn.settled'), event(4, 'queue.frozen', undefined, 'user'), event(5, 'queue.frozen', undefined, 'service_restart'), event(6, 'conversation.resume', 'auto-resume:c:27'), event(7, 'queue.frozen', undefined, 'service_restart'), event(8, 'conversation.resume', 'auto-resume:c:29'), event(9, 'conversation.coordination.set'), event(10, 'conversation.coordination.set'),
    event(11, 'conversation.permission.set'), event(12, 'conversation.member.permission.set')];
  const cursors: number[] = [];
  const client: any = { getJson: async (url: string) => {
    if (!url.includes('/timeline?')) return { state: 'active' };
    const before = Number(new URL(url, 'http://test').searchParams.get('before') ?? 13); cursors.push(before);
    const entries = rows.filter(r => r.position < before).slice(-2);
    return { entries, messages: [], nextBefore: entries[0].position, hasMore: entries[0].position > 1 };
  } };
  const initial = await refreshConversationConnection(client, 'w', 'c', () => true);
  assert.deepEqual(initial?.history.entries.map(e => e.position), [3,4]); assert.equal(initial?.lastPosition, 12);
  assert.deepEqual(cursors, [13,11,9,7,5]); cursors.length = 0;
  const poll = await refreshConversationConnection(client, 'w', 'c', () => true, 12);
  assert.deepEqual(cursors, [13]); assert.deepEqual(poll?.history.entries, []);
  const { readChatHistory } = await import('../apps/studio-web/src/features/workspaces/connection.js');
  const earlier = await readChatHistory(client, 'w', 'c', () => true, { before: initial!.history.nextBefore });
  assert.deepEqual(earlier.history.entries.map(e => e.position), [1,2]);
});

test("initial history backfills the hole between a pinned editable message and the latest page before rendering replies", async () => {
  const root = { id: "root", sequence: 1, text: "写代码优先用谁呢？", status: "succeeded", addressedParticipantIds: ["a"] };
  const reply = { id: "reply", sequence: 2, text: "协作小结", senderParticipantId: "a", status: "succeeded", addressedParticipantIds: ["a"], executionId: "x" };
  const rows: any[] = [
    { type: "message", position: 1, message: root },
    { type: "message", position: 2, message: reply },
    ...Array.from({ length: 60 }, (_, i) => ({ type: "system", position: i + 3, event: { sequence: i + 1, kind: "queue.frozen", payload: { reason: "service_restart" }, notice: { actor: "desktop" } } })),
  ];
  // 80 raw entries: pinned root at 1 plus the last 19 housekeeping entries (62..80).
  rows.push(...Array.from({ length: 18 }, (_, i) => ({ type: "system", position: i + 63, event: { sequence: i + 61, kind: "queue.frozen", payload: { reason: "service_restart" }, notice: { actor: "desktop" } } })));
  const cursors: number[] = [];
  const client: any = { getJson: async (url: string) => {
    const before = Number(new URL(url, "http://test").searchParams.get("before") ?? 81);
    cursors.push(before);
    if (before === 81) return { entries: [rows[0], ...rows.slice(-19)], messages: [root], nextBefore: 62, hasMore: true };
    const end = before - 1, start = Math.max(0, end - 20), page = rows.slice(start, end);
    return { entries: page, messages: page.filter((entry: any) => entry.type === "message").map((entry: any) => entry.message), nextBefore: page[0]?.position ?? before, hasMore: start > 0 };
  } };
  const { readChatHistory } = await import("../apps/studio-web/src/features/workspaces/connection.js");
  const { history } = await readChatHistory(client, "w", "c", () => true);
  assert.deepEqual(cursors, [81, 62, 42, 22], "keeps loading until the pinned message connects to the latest page");
  assert.deepEqual(history.entries.map(entry => entry.type === "message" ? entry.message.id : entry.event.kind), ["root", "reply"]);
  assert.deepEqual(history.messages.map(message => message.id), ["root", "reply"]);
});

test("question answers are not repeated in the conversation timeline", async () => {
  const rows = [
    { position: 1, type: 'system', event: { sequence: 1, kind: 'conversation.question.answer', notice: { actor: 'desktop' } } },
    { position: 2, type: 'message', message: { id: 'm', sequence: 1, text: '正文', status: 'queued' } },
  ];
  const client: any = { getJson: async (url: string) => {
    if (!url.includes('/timeline?')) return { state: 'active' };
    const before = Number(new URL(url, 'http://test').searchParams.get('before') ?? 3), page = rows.filter(row => row.position < before);
    return { entries: page, messages: [], nextBefore: page[0]?.position ?? before, hasMore: false };
  } };
  const { readChatHistory } = await import('../apps/studio-web/src/features/workspaces/connection.js');
  const history = await readChatHistory(client, 'w', 'c', () => true);
  assert.deepEqual(history.history.entries.map(entry => entry.type), ['message']);
});

test("a running call that has been silent for three minutes says so", () => {
  const lastActivity = new Date(Date.now() - 4 * 60_000).toISOString();
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageProgress, { label: "处理中", showLabel: true, since: lastActivity, lastActivity })));
  assert.match(html, /已 4 分钟无输出/);
  const fresh = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageProgress, { label: "处理中", showLabel: true, since: lastActivity, lastActivity: new Date().toISOString() })));
  assert.doesNotMatch(fresh, /无输出/);
});

test("restart impact is shown on the affected message without claiming a queued message ran", () => {
  const transport = { queue: { frozen: true, reason: 'service_restart' }, messages: [] };
  const conversation: any = { participants: [], state: 'active', transport };
  const message = { id: 'm', sequence: 1, text: '正文', status: 'queued', addressedParticipantIds: [] };
  const render = (m: any) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, { conversation, messages: [m], async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {} })));
  assert.match(render(message), /已排队 · 等待重连/);
  assert.match(render({ ...message, status: 'unknown', attempts: [{ code: 'SERVICE_RESTART' }] }), /执行中断，结果待确认/);
  transport.queue.frozen = false;
  assert.doesNotMatch(render(message), /等待重连/);
});
