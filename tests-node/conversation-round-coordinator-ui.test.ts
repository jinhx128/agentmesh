import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import type { ConversationView, MessageExecution } from "../packages/sdk/src/index.js";
import { ConversationTimeline } from "../apps/studio-web/src/features/workspaces/ConversationTimeline.js";
import { ReplyDisplayPreference } from "../apps/studio-web/src/features/workspaces/ReplyDisplayPreference.js";
import type { TimelineMessage } from "../apps/studio-web/src/features/workspaces/reply-rounds.js";

const members = ["a", "b", "c"].map(id => ({ id, name: id.toUpperCase(), enabled: true }));
function display(messages: TimelineMessage[], { executions = [], primaryParticipantId = "b", primaryRevision = 2, history = messages, participants = members }: {
  executions?: MessageExecution[]; primaryParticipantId?: string; primaryRevision?: number; history?: TimelineMessage[]; participants?: typeof members;
} = {}) {
  const timeline = React.createElement(ConversationTimeline, {
    conversation: { state: "active", primaryParticipantId, primaryRevision, participants, executions, transport: { queue: { frozen: false }, messages: history } } as unknown as ConversationView,
    messages, async onCommand() {}, onEvidence() {}, onRecovery() {}, onAttachment() {},
  });
  return renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ReplyDisplayPreference, { conversationKey: "test", children: timeline })));
}
const peerRoot = (source: "first_selected" | "explicit" = "explicit"): TimelineMessage => ({ id: "root", sequence: 1, primaryRevision: 1, text: "work", status: "succeeded",
  addressedParticipantIds: source === "explicit" ? ["c", "b"] : ["b", "c"], effectiveParticipantIds: ["b"],
  routing: { version: 2, mode: "coordinated", primaryRevision: 1, coordinatorSource: source, coordinatorParticipantId: "b" },
});
const answer: TimelineMessage = { id: "result", sequence: 2, primaryRevision: 1, text: "B 的最终结论", status: "succeeded", addressedParticipantIds: ["b"], senderParticipantId: "b", executionId: "e", inputMessageIds: ["close"] };
const execution = { id: "e", rootMessageId: "root", ownerParticipantId: "b", resultMessageId: "result", closingMessageId: "close", state: "failed", delegations: [{ id: "d", ownerParticipantId: "c", state: "failed" }], budget: { calls: 3, maxCalls: 8, elapsedMs: 0 } } as MessageExecution;

for (const source of ["first_selected", "explicit"] as const) test(`the ${source} coordinator stays selected and named after a primary change, including when its root is off page`, () => {
  const root = peerRoot(source);
  for (const page of [[root, answer], [answer]]) {
    const html = display(page, { executions: [execution], history: [root, answer] });
    assert.match(html, /aria-label="B · 本轮协调者"/);
    assert.match(html, /class="reply-tab-coordinator"/);
    assert.doesNotMatch(html, /主 Agent|aria-label="A[^"]*"/);
    assert.match(html, /B 的最终结论/);
    assert.match(html, /本轮由 B 协调。/);
    assert.match(html, /让 B 重试/);
  }
});

test("v1 retains its frozen primary badge and explicit primary retry", () => {
  const root = { ...peerRoot(), routing: { version: 1, mode: "coordinated", primaryRevision: 1, coordinatorParticipantId: "b" } } as TimelineMessage;
  const html = display([root, answer], { executions: [execution], primaryParticipantId: "c" });
  assert.match(html, /aria-label="B · 主 Agent"/);
  assert.match(html, /让主 Agent 重试/);
  assert.doesNotMatch(html, /C · 主 Agent|本轮协调者/);
});

test("an ungrouped historical reply never acquires today's primary role", () => {
  const legacyReply = { ...answer, executionId: undefined };
  assert.doesNotMatch(display([legacyReply]), /主 Agent|本轮协调者/);
  assert.match(display([legacyReply], { primaryRevision: 1 }), /主 Agent/);
});

test("when history omits the root entirely, an execution owner alone does not establish either role", () => {
  const html = display([answer], { executions: [execution] });
  assert.match(html, /B 的最终结论/);
  assert.doesNotMatch(html, /主 Agent|本轮协调者|让 B 重试/);
});

test("a v2 primary-led round identifies both historical roles and retries its original coordinator", () => {
  const root = { ...peerRoot(), routing: { version: 2, mode: "coordinated", primaryRevision: 1, coordinatorParticipantId: "b", coordinatorSource: "primary" } } as TimelineMessage;
  const html = display([root, answer], { executions: [execution], primaryParticipantId: "c" });
  assert.match(html, /aria-label="B · 主 Agent · 本轮协调者"/);
  assert.match(html, /让 B 重试/);
  assert.doesNotMatch(html, /让主 Agent 重试|C · 主 Agent/);
});

test("unfolded replies show the peer's round role in the header, and cannot retry a departed coordinator", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: { getItem: () => "false" } } });
  try {
    const html = display([peerRoot(), answer], { executions: [execution], primaryParticipantId: "c", participants: members.map(p => ({ ...p, enabled: p.id !== "b" })) });
    assert.match(html, /class="timeline-message-role">本轮协调者</);
    assert.match(html, /<button(?=[^>]* disabled="")(?=[^>]*title="本轮协调者已退出)[^>]*>[^]*?让 B 重试/);
    assert.doesNotMatch(html, /主 Agent|role="tab"/);
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
