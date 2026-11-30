import assert from "node:assert/strict";
import test from "node:test";
import type { MessageExecution } from "@agentmesh/sdk";
import type { TimelineMessage } from "../apps/studio-web/src/features/workspaces/reply-rounds.js";
import { roundActivity } from "../apps/studio-web/src/features/workspaces/round-activity.js";

const at = (sec: number) => `2026-11-27T09:10:${String(sec).padStart(2, "0")}.000Z`;
function message(sequence: number, overrides: Partial<TimelineMessage> = {}): TimelineMessage {
  return { id: `m${sequence}`, sequence, text: "", status: "succeeded", addressedParticipantIds: ["alpha"], primaryRevision: 1, ...overrides };
}
const exec: MessageExecution = { id: "e", rootMessageId: "m1", ownerParticipantId: "alpha", revision: 4, state: "active", budget: { calls: 2, maxCalls: 8, elapsedMs: 100, maxDurationMs: 30000 },
  resultMessageId: null, closingMessageId: null, delegations: [{ id: "d", parentId: null, ownerParticipantId: "beta", reviewerParticipantId: null, request: "核对接口", dependsOn: [], depth: 1, revision: 1, state: "failed", inputMessageIds: [], dispatchMessageId: "m2", resultMessageId: null }] };

test("round history orders receipts by actual time, identifies the assignment and keeps simultaneous requests separate", () => {
  const root = message(1, { createdAt: at(1), deliveries: [{ participantId: "alpha", turnId: "a", state: "succeeded", outputMessageId: "m3" }],
    attempts: [{ id: "a", epoch: 1, state: "succeeded", code: null, unspawned: false, startedAt: at(2), endedAt: at(5) }] });
  const dispatch = message(2, { createdAt: at(3), text: "runtime prompt", internal: true, executionId: "e", delegationId: "d", addressedParticipantIds: ["beta"], deliveries: [{ participantId: "beta", turnId: "b", state: "failed", outputMessageId: null }],
    attempts: [{ id: "b", epoch: 1, state: "failed", code: "timeout", unspawned: false, startedAt: at(4), endedAt: at(7) }] });
  const reply = message(3, { senderParticipantId: "alpha", executionId: "e", createdAt: at(5) });
  const unrelated = message(4, { senderParticipantId: "gamma", executionId: "other", createdAt: at(6) });
  const rows = roundActivity("m1", [exec], new Map([unrelated, dispatch, reply, root].map(m => [m.id, m])));
  assert.deepEqual(rows.map(r => [r.at, r.participantId, r.action]), [[at(1), undefined, "消息已发送"], [at(2), "alpha", "开始处理"], [at(3), "beta", "分工已排队"], [at(4), "beta", "开始处理"], [at(5), "alpha", "已提交回复"], [at(7), "beta", "调用超时，未提交回复"]]);
  assert.equal(rows.find(r => r.action === "分工已排队")?.assignment, "核对接口");
  assert.ok(!JSON.stringify(rows).includes("runtime prompt"));
});

test("partial older pages use the visible reply and untimed delegation status without inventing timestamps", () => {
  const reply = message(3, { senderParticipantId: "alpha", executionId: "e", createdAt: at(5) });
  assert.deepEqual(roundActivity("m1", [exec], new Map([[reply.id, reply]])).map(e => [e.at, e.participantId, e.action]), [[at(5), "alpha", "已提交回复"], [undefined, "beta", "分工未完成"]]);
});

test("retry preserves the previous attempt without attributing it to an unverified recipient", () => {
  const root = message(1, { createdAt: at(1), addressedParticipantIds: ["alpha", "beta"], deliveries: [], attempts: [{ id: "old", epoch: 1, state: "failed", code: "PROVIDER_PREPARE_FAILED", unspawned: true, startedAt: null, endedAt: at(2) }] });
  assert.deepEqual(roundActivity(root.id, [], new Map([[root.id, root]])).at(-1), { id: "old:end", at: at(2), participantId: undefined, action: "处理失败" });
});

test("a requeue is listed in the request's log in time order, without the chat-level message number", () => {
  const root = { id: "root", sequence: 1, text: "hi", addressedParticipantIds: ["a"], status: "running", createdAt: "2026-11-29T00:34:00.000Z", deliveries: [] } as unknown as TimelineMessage;
  const entries = roundActivity("root", [], new Map([["root", root]]), [{ id: "9", at: "2026-11-29T02:01:33.000Z", title: "第 1 条消息已重新排队" }]);
  assert.deepEqual(entries.map(entry => entry.action), ["消息已发送", "消息已重新排队"]);
  assert.equal(entries[1].at, "2026-11-29T02:01:33.000Z");
});
