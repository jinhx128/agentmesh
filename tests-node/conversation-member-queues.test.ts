import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConversationSchema, type Conversation, type ConversationIntentProposal, type ConversationTransport } from "@agentmesh/core";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor, type ConversationTurnRunner } from "../packages/runtime/src/conversations/executor.js";
import { ConversationIntentDispatch } from "../packages/runtime/src/conversations/intent-dispatch.js";
import { commitConversationIntent } from "../packages/runtime/src/conversations/intent-routing.js";
import { changeQueuedMessage } from "../packages/runtime/src/conversations/message-queue.js";
import { freezeConversationTurn } from "../packages/runtime/src/conversations/lifecycle.js";

type Message = ConversationTransport["messages"][number];
const message = (id: string, sequence: number, recipients = ["a"]): Message => ({ id, sequence, text: id, addressedParticipantIds: recipients, recipientSource: "explicit", primaryRevision: 0, status: "queued", intentStatus: "classified" });
const proposal = (id: string, kind: ConversationIntentProposal["kind"] = "chat", recipients = ["a"], target: string | null = null): ConversationIntentProposal => ({ messageId: id, kind, participantIds: recipients, targetWorkItemId: target, title: id, request: id, explanation: "explicit", ambiguity: "none", proposedSteps: [] });
const done = (text: string) => ({ state: "succeeded" as const, text, code: null, unspawned: false, startedAt: null, endedAt: null });
const deferred = () => { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; };
async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(check(), "automatic member queue did not advance");
}
async function fixture(run: (api: ReturnType<typeof createConversationApi>, value: Conversation) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-member-queues-")));
  mkdirSync(path.join(root, "workspace"));
  const api = createConversationApi({ root: path.join(root, "client-v1") }); await api.store.initialize();
  const ws = await api.store.openWorkspace(path.join(root, "workspace"));
  const value = ConversationSchema.parse({ schemaVersion: 1, id: "c", workspaceId: ws.id, title: "queues", state: "active", primaryParticipantId: "a", primaryRevision: 0,
    participants: ["a", "b"].map(id => ({ id, profileId: "p", name: id, responsibility: "work", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, configHash: "a".repeat(64), configRevision: 0, toolId: "claude-code-cli", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } })),
    historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0,
    transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "owner" }, messages: [], events: [], receipts: [] } });
  try { await run(api, value); } finally { await api.stop(); rmSync(root, { recursive: true, force: true }); }
}

test("a member automatically receives each queued message after its previous reply, including that reply in context", () => fixture(async (api, value) => {
  value.transport!.messages.push(message("first", 1), message("second", 2), message("third", 3)); await api.store.save(value);
  const held = deferred(), calls: Parameters<ConversationTurnRunner["run"]>[0][] = [];
  const executor = new ConversationExecutor(api, { async run(input) { calls.push(input); if (calls.length === 1) await held.promise; return done(`reply-${input.turn.messageId}`); } });
  try {
    await executor.start(); await until(() => calls.length === 1); await executor.tick();
    assert.equal(calls.length, 1); assert.deepEqual(calls[0].context.messages.map(m => m.id), ["first"]);
    held.release(); await until(() => calls.length === 3); await executor.idle();
    assert.deepEqual(calls.map(c => c.turn.messageId), ["first", "second", "third"]);
    assert.ok(calls[1].context.messages.some(m => m.text === "reply-first"));
    assert.ok(!calls[1].context.messages.some(m => m.id === "third"));
    assert.ok(calls[2].context.messages.some(m => m.text === "reply-second"));
  } finally { held.release(); await executor.stop(); }
}));

test("all five members can run concurrently while a second request to the same member waits", () => fixture(async (api, value) => {
  const template = value.participants[0];
  value.participants = ["a", "b", "c", "d", "e"].map(id => ({ ...template, id, name: id }));
  value.transport!.messages.push(...value.participants.map((p, i) => message(`first-${p.id}`, i + 1, [p.id])), message("second-a", 6));
  await api.store.save(value);
  const held = deferred(), calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) { calls.push(turn.messageId); await held.promise; return done("reply"); } });
  try {
    for (let i = 0; i < 8; i++) await executor.tick();
    assert.deepEqual(calls, ["first-a", "first-b", "first-c", "first-d", "first-e"]);
    assert.equal(executor.activeCount(), 5);
    held.release(); await executor.idle(); await executor.tick(); await executor.idle();
    assert.deepEqual(calls, ["first-a", "first-b", "first-c", "first-d", "first-e", "second-a"]);
  } finally { held.release(); await executor.stop(); }
}));

test("members in different conversations do not contend for a fixed global pair of slots", () => fixture(async (api, value) => {
  for (const id of ["c", "other", "third"]) {
    const copy = structuredClone(value); copy.id = id;
    copy.transport!.messages.push(message(`request-${id}`, 1)); await api.store.save(copy);
  }
  const held = deferred(), calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ conversation }) { calls.push(conversation.id); await held.promise; return done("reply"); } });
  try {
    for (let i = 0; i < 4; i++) await executor.tick();
    assert.equal(new Set(calls).size, 3);
    assert.equal(executor.activeCount(), 3);
  } finally { held.release(); await executor.stop(); }
}));

for (const status of ["pending", "classifying", "needs_user_choice", "failed"] as const) {
  test(`member A ${status} does not block member B and preserves A ordering`, () => fixture(async (api, value) => {
    const first = message("a-first", 1); first.intentStatus = status; first.status = status === "failed" ? "failed" : status === "needs_user_choice" ? status : "queued";
    value.transport!.messages.push(first, message("a-next", 2), message("b-first", 3, ["b"])); await api.store.save(value);
    const calls: string[] = [], executor = new ConversationExecutor(api, { async run({ turn }) { calls.push(turn.messageId); return done("answer"); } });
    try {
      await executor.tick(); await executor.idle(); await executor.tick(); await executor.idle();
      assert.ok(calls.includes("b-first")); assert.equal(calls.includes("a-next"), status === "failed");
      assert.ok(!calls.includes("a-first"));
    } finally { await executor.stop(); }
  }));
}

test("classification skips another member's user choice but never overtakes the same member", () => fixture(async (api, value) => {
  const first = message("choice", 1); first.intentStatus = "needs_user_choice"; first.status = "needs_user_choice";
  const second = message("a-next", 2), third = message("b-next", 3, ["b"]); second.intentStatus = third.intentStatus = "pending";
  value.transport!.messages.push(first, second, third); await api.store.save(value);
  const calls: string[] = [], scheduler = new ConversationIntentDispatch(api, { async classify(v, id) { calls.push(id); return proposal(id, "chat", ["b"]); } });
  try { await scheduler.tick(await api.snapshot()); await scheduler.idle(); assert.deepEqual(calls, ["b-next"]); }
  finally { await scheduler.stop(); }
}));

test("a definite classification failure retains its receipt and lets later messages classify without retrying it", () => fixture(async (api, value) => {
  const first = message("failed", 1); first.intentStatus = "failed"; first.status = "failed"; first.intentFailureCode = "INTENT_CLASSIFIER_TIMEOUT";
  const second = message("next", 2); second.intentStatus = "pending"; value.transport!.messages.push(first, second); await api.store.save(value);
  const calls: string[] = [], scheduler = new ConversationIntentDispatch(api, { async classify(v, id) { calls.push(id); return proposal(id); } });
  try {
    await scheduler.tick(await api.snapshot()); await scheduler.idle(); assert.deepEqual(calls, ["next"]);
    assert.equal(api.store.read(value.workspaceId, value.id).transport!.messages[0].intentFailureCode, "INTENT_CLASSIFIER_TIMEOUT");
  } finally { await scheduler.stop(); }
}));

test("a broadcast is delivered once per recipient while only its blocked recipient waits", () => fixture(async (api, value) => {
  const first = message("choice", 1); first.intentStatus = "needs_user_choice"; first.status = "needs_user_choice";
  value.transport!.messages.push(first, message("both", 2, ["a", "b"])); await api.store.save(value);
  const calls: string[] = [], executor = new ConversationExecutor(api, { async run({ turn }) { calls.push(turn.participantId); return done("answer"); } });
  try {
    await executor.tick(); await executor.idle(); await executor.tick(); assert.deepEqual(calls, ["b"]);
    await api.update(value.workspaceId, value.id, v => { v.transport!.messages[0].status = "cancelled"; }, "fixture");
    await executor.tick(); await executor.idle(); await executor.tick(); assert.deepEqual(calls, ["b", "a"]);
    assert.equal(api.store.read(value.workspaceId, value.id).transport!.messages[1].status, "succeeded");
  } finally { await executor.stop(); }
}));

test("supplements arriving during a turn advance after a wait reply and are consumed one message at a time", () => fixture(async (api, value) => {
  const first = message("work", 1); first.intentStatus = "pending"; value.transport!.messages.push(first); commitConversationIntent(value, proposal("work", "work.create")); await api.store.save(value);
  const held = deferred(), calls: Parameters<ConversationTurnRunner["run"]>[0][] = [];
  const executor = new ConversationExecutor(api, { async run(input) { calls.push(input); if (calls.length === 1) await held.promise; return { ...done(`reply-${input.turn.messageId}`), workOutput: { text: "need more", disposition: "wait", actions: [] } }; } });
  try {
    await executor.tick();
    await api.update(value.workspaceId, value.id, v => {
      for (const id of ["update1", "update2"]) { const m = message(id, v.transport!.messages.length + 1, ["b"]); m.intentStatus = "pending"; v.transport!.messages.push(m); commitConversationIntent(v, proposal(id, "work.update", ["b"], v.work![0].goal.id)); }
    }, "fixture");
    held.release(); await executor.idle(); await executor.tick(); await executor.idle(); await executor.tick(); await executor.idle();
    assert.deepEqual(calls.map(c => c.turn.messageId), ["work", "update1", "update2"]);
    assert.deepEqual(calls[1].context.messages.filter(m => m.id.startsWith("update")).map(m => m.id), ["update1"]);
    assert.ok(calls.every(c => c.turn.participantId === "a"));
    const work = api.store.read(value.workspaceId, value.id).work![0];
    assert.deepEqual(work.supplements!.map(s => s.state), ["consumed", "consumed"]);
    assert.notEqual(work.supplements![0].consumedTurnId, work.supplements![1].consumedTurnId);
    assert.equal(work.goal.state, "waiting_user");
  } finally { held.release(); await executor.stop(); }
}));

test("independent work for B can run while A waits for user input", () => fixture(async (api, value) => {
  const first = message("a-work", 1); first.intentStatus = "pending"; value.transport!.messages.push(first); commitConversationIntent(value, proposal(first.id, "work.create"));
  first.status = "succeeded"; value.work![0].goal.state = "waiting_user";
  const next = message("b-work", 2, ["b"]); next.intentStatus = "pending"; value.transport!.messages.push(next); commitConversationIntent(value, proposal(next.id, "work.create", ["b"])); await api.store.save(value);
  const calls: string[] = [], executor = new ConversationExecutor(api, { async run({ turn }) { calls.push(turn.participantId); return done("B done"); } });
  try { await executor.tick(); await executor.idle(); assert.deepEqual(calls, ["b"]); }
  finally { await executor.stop(); }
}));

test("a failed classification remains editable after a later message is delivered", () => fixture(async (api, value) => {
  const first = message("failed", 1); first.status = "failed"; first.intentStatus = "failed";
  value.transport!.messages.push(first, message("next", 2)); await api.store.save(value);
  const inputs: string[][] = [], executor = new ConversationExecutor(api, { async run({ context }) {
    inputs.push(context.messages.map(m => m.id)); return done("answer");
  } });
  try {
    await executor.tick(); await executor.idle();
    assert.deepEqual(inputs, [["next"]]);
    await api.update(value.workspaceId, value.id, v => changeQueuedMessage(v, { kind: "message.edit", messageId: first.id, text: "corrected" }), "fixture");
    assert.equal(api.store.read(value.workspaceId, value.id).transport!.messages[0].text, "corrected");
  } finally { await executor.stop(); }
}));

test("the transactional turn claim rechecks the current member head after a routing change", () => fixture(async (api, value) => {
  const first = message("earlier", 1, ["b"]), next = message("next", 2); value.transport!.messages.push(first, next);
  first.effectiveParticipantIds = ["a"];
  assert.throws(() => freezeConversationTurn(value, next.id, "a"), /MEMBER_QUEUE_WAITING/);
  assert.equal(value.turns?.length ?? 0, 0); assert.equal(next.deliveries?.length ?? 0, 0);
}));

test("same-member work waits for the active reply and can start after that work waits for input", () => fixture(async (api, value) => {
  for (const [index, id] of ["first", "second"].entries()) {
    const m = message(id, index + 1); m.intentStatus = "pending"; value.transport!.messages.push(m); commitConversationIntent(value, proposal(id, "work.create"));
  }
  assert.deepEqual(value.work!.map(w => w.goal.state), ["active", "queued"]); await api.store.save(value);
  const held = deferred(), calls: string[] = [], executor = new ConversationExecutor(api, { async run({ turn }) {
    calls.push(turn.messageId); if (calls.length === 1) await held.promise;
    return { ...done("more info?"), workOutput: { text: "more info?", disposition: "wait", actions: [] } };
  } });
  try {
    await executor.tick(); await executor.tick(); assert.deepEqual(calls, ["first"]);
    held.release(); await executor.idle(); await executor.tick(); await executor.idle(); assert.deepEqual(calls, ["first", "second"]);
  } finally { held.release(); await executor.stop(); }
}));

test("an earlier work's file continuation finishes before a later independent work without deadlocking the member queue", () => fixture(async (api, value) => {
  for (const [index, id] of ["first", "second"].entries()) {
    const m = message(id, index + 1); m.intentStatus = "pending"; value.transport!.messages.push(m); commitConversationIntent(value, proposal(id, "work.create"));
  }
  await api.store.save(value);
  const calls: Parameters<ConversationTurnRunner["run"]>[0][] = [], executor = new ConversationExecutor(api, { async run(input) {
    calls.push(input);
    return calls.length === 1 ? { ...done("file read"), toolResults: [{ path: "file.txt", text: "contents" }] } : done("finished");
  } });
  try {
    for (let i = 0; i < 4; i++) { await executor.tick(); await executor.idle(); }
    assert.equal(calls.length, 3);
    assert.equal(calls[0].turn.workItemId, calls[1].turn.workItemId);
    assert.equal(calls[1].conversation.transport!.messages.find(m => m.id === calls[1].turn.messageId)!.internal, true);
    assert.ok(!calls[1].context.messages.some(m => m.id === "second"));
    assert.equal(calls[2].turn.messageId, "second");
  } finally { await executor.stop(); }
}));

test("a persisted supplement stranded in waiting_user is delivered without replaying the original work", () => fixture(async (api, value) => {
  const first = message("first", 1); first.intentStatus = "pending"; value.transport!.messages.push(first); commitConversationIntent(value, proposal(first.id, "work.create")); first.status = "succeeded";
  const next = message("supplement", 2); next.intentStatus = "pending"; value.transport!.messages.push(next); commitConversationIntent(value, proposal(next.id, "work.update", ["a"], value.work![0].goal.id));
  value.work![0].goal.state = "waiting_user"; await api.store.save(value);
  const calls: string[] = [], executor = new ConversationExecutor(api, { async run({ turn }) { calls.push(turn.messageId); return done("answer"); } });
  try { await executor.tick(); await executor.idle(); assert.deepEqual(calls, ["supplement"]); }
  finally { await executor.stop(); }
}));
