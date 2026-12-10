import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { RoomUserCommand } from "../../../packages/core/src/rooms.js";
import { RoomStore, type RoomEventDraft } from "../../../packages/runtime/src/member-sessions/store.js";
import { RoomService } from "../../../packages/runtime/src/member-sessions/service.js";

/** Synthetic persisted history, never provider-execution evidence. Batch size is
 * deliberately bounded so paging crosses real immutable transaction ancestors. */
export async function createRoomScaleFixture(workspace: string, roomCount = 10) {
  const store = new RoomStore(workspace), service = new RoomService(store), rooms: Array<{ id: string; goalId: string; taskId: string; memberId: string; messageCount: number }> = [];
  const started = performance.now();
  for (let roomNumber = 1; roomNumber <= roomCount; roomNumber++) {
    const initial = await service.createRoom({ title: `规模样例群 ${roomNumber}`, outputPath: workspace, idempotencyKey: `scale-room-${roomNumber}`, members: Array.from({ length: 8 }, (_, i) => ({ agentId: "scale-fixture", name: i ? `成员 ${i}` : "主持", role: i ? "specialist" as const : "coordinator" as const, responsibility: i ? `负责专题 ${i}` : "分工和汇总（固定样例，无模型调用）" })) });
    const id = initial.room.id;
    let state = initial, commandNumber = 0;
    const send = async (command: RoomUserCommand) => {
      const goal = state.goals.find(g => g.id === state.room.currentGoalId);
      const result = await service.applyRoomCommand(id, { idempotencyKey: `setup-${++commandNumber}`, goalId: goal?.id ?? null, goalGeneration: goal?.generation ?? null, command }, { kind: "user" });
      assert.equal(result.receipt.status, "accepted", result.receipt.reason); state = result.state;
    };
    await send({ type: "goal.create", title: "长会话研究", request: "基于资料完成有依据的研究报告", criteria: ["保留依据和局限"], deliveries: [{ id: "report", title: "研究报告", kind: "document", required: true, reviewRequired: true, state: "draft", acceptedVersionId: null }] });
    const goalId = state.room.currentGoalId!, memberId = state.members[1].id;
    await send({ type: "task.propose", title: "比较资料", ownerId: memberId, dependsOn: [], criteria: ["区分事实和推断"] });
    const taskId = state.tasks[0].id;
    await send({ type: "context.add", goalId, kind: "fact", body: "硬约束：不得把固定样例声称为真实模型证据", hardConstraint: true, sourceRefs: [] });
    await send({ type: "context.add", goalId, kind: "material", body: "可选大资料".repeat(16000), hardConstraint: false, sourceRefs: [] });
    const historicalBody = "固定历史正文，只有规模与读取验证用途。", bodyRef = store.putBlob(id, historicalBody);
    const request = (key: string) => ({ idempotencyKey: key, commandHash: createHash("sha256").update(key).digest("hex") });
    await store.transact(id, request("history-metadata"), s => {
      for (let i = 0; i < 80; i++) {
        const who = s.members[i % 8].id, snapshotId = `historical-snapshot-${i}`;
        s.contextSnapshots.push({ id: snapshotId, memberId: who, goalId, taskId, memberRevision: 0, goalRevision: 0, taskRevision: 0, policyVersion: 1, bodyRef, sourceRefs: [], sourceFingerprints: [], goalGeneration: 1, triggerMessageIds: [], inputFingerprint: null, policyHash: null, createdAt: null, inputRefs: [], redactions: [], omitted: [], provenanceComplete: false, hostContext: "unknown", inputBytes: Buffer.byteLength(historicalBody), tokenUsage: { kind: "unknown", value: null } });
        s.turns.push({ id: `historical-turn-${i}`, memberId: who, goalId, taskId, purpose: "consult", attemptId: `historical-attempt-${i}`, epoch: 1, state: "succeeded", contextSnapshotId: snapshotId, reconciliation: null });
      }
      for (let i = 0; i < 20; i++) {
        const versionId = `historical-version-${i}`;
        s.artifactVersions.push({ id: versionId, artifactId: "historical-report", goalId, taskId, authorId: "user", turnId: null, contextSnapshotId: null, baseVersion: i ? `historical-version-${i - 1}` : null, branch: false, title: `历史文档 v${i + 1}`, format: "md", bodyRef, contentHash: bodyRef, sourceRefs: [], stale: false, executionStatus: "unexecuted" });
        s.reviews.push({ id: `historical-review-${i}`, goalId, taskId, reviewerId: s.members[2].id, artifactVersionId: versionId, criteriaVersion: 1, assignmentRevision: 0, verdict: "revise", findings: ["固定样例，非实际模型复核"], sourceRefs: [] });
      }
      return { events: [], receipt: { status: "accepted", entityId: null, entityRevision: null, reason: "synthetic historical metadata" } };
    });
    let sequence = store.readIndex(id).room.sequence;
    while (sequence < 10000) {
      const count = Math.min(500, 10000 - sequence), first = sequence + 1;
      const result = await store.transact(id, request(`history-${first}`), s => {
        const events: RoomEventDraft[] = [];
        for (let offset = 0; offset < count; offset++) {
          const seq = first + offset, isMessage = seq % 10 === 0, entityId = isMessage ? `message-${seq}` : taskId;
          if (isMessage) s.messages.push({ id: entityId, sequence: seq, goalId, taskId, authorId: "user", to: memberId, body: `群${roomNumber}消息${seq}：` + "固定资料讨论。".repeat(seq % 1000 === 0 ? 1500 : 50), kind: seq % 20 === 0 ? "reply" : "message", inReplyTo: seq % 20 === 0 && seq > 20 ? `message-${seq - 10}` : null, turnId: null, contextSnapshotId: null, deliveryState: "responded", goalGeneration: 1 });
          events.push({ id: `history-event-${seq}`, type: isMessage ? "message.sent" : "task.changed", entityId, actorId: "user", goalId, message: isMessage ? "固定历史消息" : "固定历史进度" });
        }
        return { events, receipt: { status: "accepted", entityId: null, entityRevision: null, reason: "synthetic scale batch" } };
      });
      sequence = result.state.room.sequence;
    }
    rooms.push({ id, goalId, taskId, memberId, messageCount: store.readIndex(id).collections.messages.length });
  }
  return { rooms, seedMs: performance.now() - started };
}
