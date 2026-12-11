import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RoomStore } from "../packages/runtime/src/member-sessions/store.js";
import { RoomService } from "../packages/runtime/src/member-sessions/service.js";
import { RoomContextService, assertRoomContextCurrent, roomContextPolicyHash } from "../packages/runtime/src/member-sessions/context.js";

async function fixture(t: any) {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "team-public-history-")); t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const store = new RoomStore(workspace), service = new RoomService(store);
  const create = (title: string) => service.createRoom({ title, outputPath: workspace, members: ["A", "B", "C"].map((name, index) => ({ agentId: "test", name, responsibility: name, role: index ? "specialist" as const : "coordinator" as const })) });
  const room = await create("ABC");
  const command = async (command: any, goal: any = null) => {
    const result = await service.applyRoomCommand(room.room.id, { idempotencyKey: randomUUID(), goalId: goal?.id ?? null, goalGeneration: goal?.generation ?? null, command }, { kind: "user" });
    assert.equal(result.receipt.status, "accepted", result.receipt.reason);
  };
  const goalCommand = (title: string) => ({ type: "goal.create", title, request: title, criteria: ["讨论"], deliveries: [{ id: "doc", title: "结论", kind: "document", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null }] });
  await command(goalCommand("旧目标")); let state = store.read(room.room.id); await command({ type: "goal.cancel", goalId: state.room.currentGoalId }, state.goals[0]); await command(goalCommand("当前目标"));
  state = store.read(room.room.id);
  const [a, b, c] = state.members, old = state.goals[0], current = state.goals[1];
  const message = (id: string, sequence: number, authorId: string, to: string, goalId: string | null, body: string) => ({ id, sequence, authorId, to, goalId, goalGeneration: goalId === old.id ? 1 : goalId ? current.generation : null, taskId: null, body, kind: "message" as const, inReplyTo: null, turnId: null, contextSnapshotId: null, deliveryState: "delivered" as const });
  state.messages = [message("old", 1, a.id, b.id, old.id, "旧目标公开讨论 actions仅历史"), message("idle", 2, c.id, "user", null, "C此前日常讨论"), message("ab", 3, a.id, b.id, current.id, "A询问B"), message("ba", 4, b.id, a.id, current.id, "B公开答复A"), message("trigger", 5, "user", b.id, current.id, "本轮明确触发")];
  const input = { memberId: b.id, goalId: current.id, taskId: null, triggerMessageIds: ["trigger"] };
  return { store, service, create, state, input, a, b, c };
}
const blocks = (body: string): any[] => body.trim().split("\n").map(line => JSON.parse(line));
test("public history injects all ABC messages across goals and idle without scheduling absent C", async t => {
  const c = await fixture(t), before = structuredClone(c.state);
  const view = new RoomContextService(c.store, { publicRoomHistory: true } as any).assemble(c.state, c.input);
  for (const message of c.state.messages) assert.ok(view.body.includes(message.body), message.id);
  const historical = blocks(view.body).find(block => block.data.body === c.state.messages[0].body);
  assert.deepEqual(historical.sourceRefs, []); assert.equal(historical.data.goalId, c.state.goals[0].id); assert.equal(historical.data.goalTitle, "旧目标"); assert.match(historical.data.notice, /历史|指令/);
  assert.equal(view.snapshot.sourceRefs.some(ref => ref.kind === "message" && ["old", "idle"].includes(ref.messageId)), false);
  assert.equal(view.snapshot.inputRefs.filter(ref => ref.ref === "message:trigger").length, 1);
  const aView = new RoomContextService(c.store, { publicRoomHistory: true }).assemble(c.state, { ...c.input, memberId: c.a.id, triggerMessageIds: ["ba"] });
  assert.ok(aView.body.includes("C此前日常讨论")); assert.ok(aView.body.includes("A询问B")); assert.ok(aView.body.includes("B公开答复A"));
  assert.equal(aView.snapshot.inputRefs.filter(ref => ref.ref === "message:ba").length, 1);
  assert.deepEqual(c.state, before); assert.equal(c.state.turns.length, 0);
});
test("public history remains room scoped and preserves mandatory triggers under budget omission", async t => {
  const c = await fixture(t), context = new RoomContextService(c.store, { publicRoomHistory: true } as any);
  const other = await c.create("OTHER");
  assert.throws(() => context.preview(other.room.id, c.input), /成员|目标/);
  const base = context.assemble({ ...c.state, messages: [c.state.messages.at(-1)!] }, c.input);
  c.state.messages[0].body = "巨大历史正文".repeat(8000);
  const limit = base.snapshot.inputBytes + 500;
  const view = new RoomContextService(c.store, { publicRoomHistory: true, maxBytes: limit } as any).assemble(c.state, c.input);
  assert.ok(view.snapshot.inputBytes <= limit); assert.ok(view.body.includes("本轮明确触发"));
  assert.ok(view.snapshot.inputRefs.find(ref => ref.ref === "message:trigger")?.mandatory);
  assert.ok(view.snapshot.omitted.some(ref => ref.ref === "public-history:old" && ref.reason === "budget"));
});
test("public history policy and newly arrived public discussion invalidate prepared fingerprints", async t => {
  const c = await fixture(t), legacy = new RoomContextService(c.store).assemble(c.state, c.input);
  const options = { publicRoomHistory: true } as any, shared = new RoomContextService(c.store, options).assemble(c.state, c.input);
  assert.notEqual(roomContextPolicyHash(), roomContextPolicyHash(options)); assert.notEqual(legacy.snapshot.inputFingerprint, shared.snapshot.inputFingerprint);
  assert.equal(roomContextPolicyHash(), roomContextPolicyHash({ publicRoomHistory: false }));
  assert.ok(!legacy.body.includes("C此前日常讨论")); assert.ok(!legacy.body.includes("旧目标公开讨论"));
  assert.doesNotThrow(() => assertRoomContextCurrent(c.state, shared.snapshot, options));
  assert.throws(() => assertRoomContextCurrent(c.state, shared.snapshot), /策略|上下文/);
  c.state.messages.push({ ...c.state.messages[1], id: "later", sequence: 6, body: "C后来公开讨论" });
  assert.throws(() => assertRoomContextCurrent(c.state, shared.snapshot, options), /策略|上下文/);
  const protocol = blocks(shared.body).find(block => block.ref === "room-protocol").data;
  assert.match(protocol.instruction, /本轮唯一权威/); assert.match(protocol.instruction, /旧.*actions.*不可重放/);
});
