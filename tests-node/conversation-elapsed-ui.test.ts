import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { formatElapsed } from "../apps/studio-web/src/features/workspaces/elapsed.js";
import { MessageProgress } from "../apps/studio-web/src/features/workspaces/MessageProgress.js";
import { roundDuration } from "../apps/studio-web/src/features/workspaces/ConversationTimeline.js";
import { ConversationReplyRound } from "../apps/studio-web/src/features/workspaces/ConversationReplyRound.js";
import { MessageFooter } from "../apps/studio-web/src/features/workspaces/MessageFooter.js";

test("elapsed time is shown as HH:MM:SS and keeps counting hours", () => {
  assert.equal(formatElapsed(0), "00:00:00");
  assert.equal(formatElapsed(187_400), "00:03:07");
  assert.equal(formatElapsed(3_600_000 + 61_000), "01:01:01");
  assert.equal(formatElapsed(100 * 3_600_000), "100:00:00");
  assert.equal(formatElapsed(-5000), "00:00:00");
});

test("a waiting request shows a running timer from when it was sent, and none without a send time", () => {
  const render = (since?: string) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageProgress, { label: "处理中", showLabel: true, since })));
  const html = render(new Date(Date.now() - 65_000).toISOString());
  assert.match(html, /<time class="timeline-elapsed"[^>]*>00:01:0[5-6]<\/time>/);
  assert.doesNotMatch(render(), /timeline-elapsed/);
});

test("a finished round reports the total time from sending to its last reply or ended attempt", () => {
  const at = (s: number) => new Date(Date.UTC(2026, 10, 29, 8, 0, s)).toISOString();
  const root = { id: "root", createdAt: at(0), attempts: [{ id: "t1", endedAt: at(70) }], deliveries: [] } as any;
  const reply = { id: "reply", senderParticipantId: "a", createdAt: at(65) } as any;
  const step = { id: "step", executionId: "e1", attempts: [{ id: "t2", endedAt: at(125) }] } as any;
  const lookup = new Map([["root", root], ["reply", reply], ["step", step]]);
  assert.equal(roundDuration({ id: "root", root, replies: [reply], executions: [{ id: "e1" } as any] }, lookup), 125_000);
  assert.equal(roundDuration({ id: "root", root, replies: [reply], executions: [] }, lookup), 70_000);
  assert.equal(roundDuration({ id: "root", root, replies: [], executions: [] }, lookup), undefined, "nothing to time yet");
  assert.equal(roundDuration({ id: "root", root: { ...root, createdAt: undefined }, replies: [reply], executions: [] }, lookup), undefined);
  const round = (replies: any[], final?: string) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationReplyRound, {
    round: { id: "root", root, replies, executions: [], ...(final ? { final: { messageId: final, execution: {} as any } } : {}) }, member: () => "A",
    renderMessage: (m: any, _compact: boolean, duration?: number) => React.createElement("p", {}, `${m.id}${duration === undefined ? "" : " timed " + duration}`),
    messages: lookup, folded: true, roles: {}, statuses: null, superseded: false, duration: 125_000 })));
  const earlier = { ...reply, id: "first" };
  const html = round([earlier, reply]);
  assert.match(html, /<p>first<\/p><p>reply timed 125000<\/p>/, "only the reply that finished the round gets the total");
  assert.doesNotMatch(html, /class="round-duration"/, "no separate line when the reply shows it");
  // When the finishing reply is not on screen (another member's tab), the total keeps its own line.
  assert.match(round([earlier], "reply"), /class="round-duration"[^>]*>用时 00:02:05</);
  const footer = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageFooter, { message: reply, body: "x", revision: 1, superseded: false, onCommand: async () => {}, duration: 72_000 })));
  assert.match(footer, /<time[^>]*>[^<]+<\/time><span class="round-duration"[^>]*>用时 00:01:12<\/span>/);
});

test("a working round shows its progress on the same line, after 详细记录", async () => {
  const { RoundActivity } = await import("../apps/studio-web/src/features/workspaces/RoundActivity.js");
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(RoundActivity, { open: false, onToggle() {}, records: () => [], member: id => id },
    React.createElement(MessageProgress, { label: "gpt-6.2-sol协调中", showLabel: true, since: new Date(Date.now() - 16_000).toISOString() }))));
  assert.match(html, /class="round-activity-heading"><button[^>]*class="round-activity-toggle"[\s\S]*?详细记录[\s\S]*?<\/button><div class="timeline-message-progress"[\s\S]*?协调中[\s\S]*?00:00:1[6-7]/);
});
