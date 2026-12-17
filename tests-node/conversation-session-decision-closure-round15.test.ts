import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor, type ConversationTurnResult, type ConversationTurnRunner } from "../packages/runtime/src/conversations/executor.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { createLegacyConversation } from "./helpers/legacy-conversation.js";

const profile = { toolId: "codex-cli", model: "test", reasoningEffort: "none" };
const success = (text: string, actions: any[] = []): ConversationTurnResult => ({ state: "succeeded", code: null, text,
  unspawned: false, startedAt: null, endedAt: null, ...(actions.length ? { workOutput: { text, disposition: "done" as const, actions } } : {}) });
const timedSuccess = (text: string, actions: any[] = []): ConversationTurnResult => ({ ...success(text, actions), startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
const toolSuccess = (text = "read"): ConversationTurnResult => ({ ...success(text), toolResults: [{ ok: true }] });
const safeFailure = (code = "NATIVE_SESSION_UNAVAILABLE"): ConversationTurnResult => ({ state: "failed", code, text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString(), safeToRetry: true });

interface Setup {
  root: string; api: ReturnType<typeof createConversationApi>; client: ConversationClient; executor: ConversationExecutor;
  workspaceId: string; conversationId: string; ids: string[]; read: () => ReturnType<ReturnType<typeof createConversationApi>["store"]["read"]>;
  drain: (times?: number) => Promise<void>;
  answer: (messageId: string, participantId: string, decision: "replace" | "cancel") => Promise<void>;
  setRun: (run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult>) => void;
}
async function setup(names: string[], body: (f: Setup) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-session-closure15-")));
  mkdirSync(root + "/workspace");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  let run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult> = async () => success("ok");
  const executor = new ConversationExecutor(api, { run: input => run(input) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "closure15", primaryCoordination: false,
      mode: names.length > 1 ? "team" : "single", primaryParticipantIndex: 0, participants: names.map(name => ({ profileId: "direct", name, profile })) });
    const initial = api.store.read(ws.id, created.conversationId);
    const ids = initial.participants.map(item => item.id);
    const read = () => api.store.read(ws.id, created.conversationId);
    const drain = async (times = 3) => { for (let i = 0; i < times; i++) { await executor.tick(); await executor.idle(); } };
    const answer = async (messageId: string, participantId: string, decision: "replace" | "cancel") => {
      const shown = await client.show(ws.id, created.conversationId);
      const pending = shown.sessionDecisions?.find(item => item.messageId === messageId && item.participantId === participantId);
      if (!pending) throw new Error("SESSION_DECISION_NOT_FOUND");
      const value = read();
      await client.command(ws.id, created.conversationId, { kind: "sessionDecision.answer", participantId, messageId,
        attemptId: pending.attemptId, expectedEpoch: pending.epoch, decision }, randomUUID(), value.revision);
      await drain();
    };
    const context: Setup = { root, api, client, executor, workspaceId: ws.id, conversationId: created.conversationId, ids, read, drain, answer, setRun: next => { run = next; } };
    await body(context);
  } finally { await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
}
async function until(f: Setup, predicate: () => boolean | Promise<boolean>, rounds = 30) {
  for (let i = 0; i < rounds; i++) {
    if (await predicate()) return;
    await f.executor.tick(); await f.executor.idle();
  }
  if (await predicate()) return;
  throw new Error("condition was not met before the round limit");
}
async function waitFor(f: Setup, predicate: () => boolean, rounds = 40) {
  for (let i = 0; i < rounds; i++) {
    if (predicate()) return;
    await f.executor.tick();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (predicate()) return;
  throw new Error("condition was not met before the wait limit");
}

test("a coordinator tool continuation can spend the last call when no delegation reserves closing", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      return aCalls <= 7 ? toolSuccess(`read ${aCalls}`) : success("final answer");
    }
    return success("b done");
  });
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "participation.set", enabled: true }, randomUUID(), value.revision);
  value = f.read();
  const root = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b],
    { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, () => f.read().executions?.find(execution => execution.rootMessageId === root.messageId)?.state === "completed", 40);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === root.messageId)!;
  assert.equal(execution.budget.calls, 8);
  assert.equal(aCalls, 8);
  const followUp = await f.client.send(f.workspaceId, f.conversationId, "follow up", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => f.read().turns?.some(turn => turn.messageId === followUp.messageId && turn.state === "succeeded") ?? false, 25);
  assert.equal(aCalls, 9);
}));

test("a closing tool continuation keeps the reserved call and completes the round", () => setup(["A", "B", "C", "D"], async f => {
  const [a, c, d] = [f.ids[0], f.ids[2], f.ids[3]];
  const taskIds = ["d1", "d2", "d3", "d4", "d5"];
  let aCalls = 0, dCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: d, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return { ...timedSuccess("read tool"), toolResults: [{ ok: true }] };
      return timedSuccess("final summary");
    }
    if (turn.participantId === c) return success("c");
    if (turn.participantId === d) { dCalls++; return timedSuccess(`done ${dCalls}`); }
    return success("ok");
  });
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "participation.set", enabled: true }, randomUUID(), value.revision);
  value = f.read();
  const root = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), f.ids,
    { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, () => f.read().executions?.find(execution => execution.rootMessageId === root.messageId)?.state === "completed", 45);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === root.messageId)!;
  assert.equal(execution.budget.calls, 8);
  assert.equal(aCalls, 3);
  const followUp = await f.client.send(f.workspaceId, f.conversationId, "follow up", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => f.read().turns?.some(turn => turn.messageId === followUp.messageId && turn.state === "succeeded") ?? false, 25);
  assert.equal(aCalls, 4);
}));

test("a supplement added while the final closing runs settles as undelivered after exhaustion", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  let aCalls = 0, closingStarted = false;
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      closingStarted = true;
      await closingGate;
      return timedSuccess("final summary");
    }
    return success(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  try {
    await waitFor(f, () => closingStarted);
    let value = f.read();
    const work = value.work![0];
    assert.equal(work.goal.budget.chargedCalls, 8);
    const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
      text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
    releaseClosing();
    await f.executor.idle();
    await until(f, () => {
      const current = f.read().work![0];
      return current.goal.state === "waiting_user" && current.supplements?.[0]?.state === "undelivered";
    }, 20);
    value = f.read();
    assert.equal(value.work![0].goal.budget.chargedCalls, 8);
    assert.equal(value.work![0].supplements![0].state, "undelivered");
    assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId)!.status, "cancelled");
    assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 1);
    const followUp = await f.client.send(f.workspaceId, f.conversationId, "follow up", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
    await until(f, () => f.read().turns?.some(turn => turn.messageId === followUp.messageId && turn.state === "succeeded") ?? false, 25);
    assert.equal(aCalls, 3);
  } finally { releaseClosing(); }
}));

test("a supplement submitted after replacing a closing enters the fresh closing", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  let aCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return safeFailure();
      contexts.push(context.messages.map(message => message.text));
      return timedSuccess("final summary");
    }
    return success(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1
    && f.read().work![0].goal.budget.chargedCalls === 7, 40);
  let value = f.read();
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: a,
    messageId: decision.messageId, attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "replace" }, randomUUID(), value.revision);
  value = f.read();
  const closingId = value.work![0].closingMessageId!;
  assert.equal(value.transport!.messages.find(message => message.id === closingId)!.status, "queued");
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "补充要求", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain(4);
  await until(f, () => f.read().work![0].goal.state === "completed" && f.read().work![0].supplements?.[0]?.state === "consumed", 20);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.transport!.messages.find(message => message.id === closingId)!.status, "cancelled");
  assert.notEqual(value.work![0].closingMessageId, closingId);
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId)!.status, "succeeded");
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 0);
  assert.ok(contexts.at(-1)!.some(text => text.includes("补充要求")), "the fresh closing carries the new supplement");
  const followUp = await f.client.send(f.workspaceId, f.conversationId, "follow up", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => f.read().turns?.some(turn => turn.messageId === followUp.messageId && turn.state === "succeeded") ?? false, 25);
  assert.equal(aCalls, 4);
}));

test("cancelling a closing choice settles a carried supplement without auto-resuming", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, supplementId = "";
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      return safeFailure();
    }
    const value = f.read(), work = value.work![0];
    const receipt = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
      text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
    supplementId = receipt.messageId!;
    return success("b done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 30);
  let value = f.read();
  const work = value.work![0];
  assert.equal(work.supplements![0].state, "pending");
  assert.ok(value.transport!.messages.find(message => message.id === work.closingMessageId)!.inputMessageIds!.includes(supplementId));
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.answer(decision.messageId, a, "cancel");
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  assert.equal(value.transport!.messages.find(message => message.id === supplementId)!.status, "cancelled");
  await f.drain(5);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  assert.equal(aCalls, 2, "the cancelled closing is not replayed and the supplement is not auto-consumed");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
}));

test("cancelling a budget-stalled closing choice releases its carried supplement from the queue", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  let aCalls = 0, supplementId = "";
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return safeFailure();
      return success("follow up handled");
    }
    if (turn.taskId === "t6") {
      const value = f.read(), work = value.work![0];
      const receipt = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
        text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
      supplementId = receipt.messageId!;
    }
    return success(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1
    && !!supplementId && f.read().work![0].goal.budget.chargedCalls === 7, 45);
  let value = f.read();
  assert.ok(value.transport!.messages.find(message => message.id === value.work![0].closingMessageId)!.inputMessageIds!.includes(supplementId));
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.answer(decision.messageId, a, "cancel");
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  assert.equal(value.transport!.messages.find(message => message.id === supplementId)!.status, "cancelled");
  assert.equal(value.transport!.messages.filter(message => message.workItemId === value.work![0].goal.id && message.status === "queued").length, 0);
  const followUp = await f.client.send(f.workspaceId, f.conversationId, "follow up", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => f.read().turns?.some(turn => turn.messageId === followUp.messageId && turn.state === "succeeded") ?? false, 25);
}));

test("tool results returned after exhaustion deferral are persisted but not queued", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6", "t7"];
  let t6Started = false;
  let releaseT6!: () => void;
  const t6Gate = new Promise<void>(resolve => releaseT6 = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
    if (turn.taskId === "t6") {
      t6Started = true;
      await t6Gate;
      return { ...success("read tool"), toolResults: [{ ok: true, saved: "receipt" }] };
    }
    return success(`done ${turn.taskId ?? "follow up"}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  try {
    await waitFor(f, () => t6Started);
    await f.executor.tick();
    let value = f.read();
    assert.equal(value.work![0].goal.state, "active", "exhaustion waits while the running call may still settle normally");
    assert.equal(value.work![0].goal.budget.chargedCalls, 7);
    releaseT6();
    await f.executor.idle();
    await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().transport!.messages.some(message => message.runtime === "read-result" && message.status === "cancelled"), 20);
    value = f.read();
    const work = value.work![0];
    const continuation = value.transport!.messages.find(message => message.runtime === "read-result")!;
    assert.equal(continuation.status, "cancelled");
    assert.ok(continuation.text.includes("receipt"));
    assert.equal(work.goal.budget.chargedCalls, 7);
    assert.equal(work.tasks.find(task => task.id === "t6")!.state, "waiting_user");
    assert.equal(work.tasks.find(task => task.id === "t7")!.state, "waiting_user");
    assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 1);
    const followUp = await f.client.send(f.workspaceId, f.conversationId, "follow up", randomUUID(), [b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
    await until(f, () => f.read().turns?.some(turn => turn.messageId === followUp.messageId && turn.state === "succeeded") ?? false, 25);
  } finally { releaseT6(); }
}));

test("a refundable running call defers exhaustion so a pending choice and replacement stay usable", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let t6Started = false, cCalls = 0;
  let releaseT6!: () => void;
  const t6Gate = new Promise<void>(resolve => releaseT6 = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return timedSuccess("delegate", [
      { kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] },
      ...["d1", "d2", "d3", "d4", "d5"].map(id => ({ kind: "task.delegate", id, ownerParticipantId: d, title: id, request: `do ${id}`, dependsOn: [] })),
      { kind: "task.delegate", id: "t6", ownerParticipantId: b, title: "T6", request: "do t6", dependsOn: [] },
      { kind: "task.delegate", id: "t7", ownerParticipantId: b, title: "T7", request: "do t7", dependsOn: [] }]);
    if (turn.participantId === c) { cCalls++; return safeFailure(); }
    if (turn.participantId === d) return success(`done ${turn.taskId}`);
    if (turn.taskId === "t6") {
      t6Started = true;
      await t6Gate;
      return safeFailure();
    }
    return success(`done ${turn.taskId ?? "follow up"}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  try {
    for (let i = 0; i < 45; i++) {
      const shown = await f.client.show(f.workspaceId, f.conversationId);
      if (t6Started && f.read().work![0].goal.budget.chargedCalls === 7 && shown.sessionDecisions?.some(item => item.participantId === c)) break;
      await f.executor.tick();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await f.executor.tick();
    let value = f.read();
    assert.equal(value.work![0].goal.state, "active");
    assert.ok((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === c), "the pending choice is not cancelled while a refund is possible");
    releaseT6();
    await f.executor.idle();
    await until(f, async () => f.read().work![0].goal.budget.chargedCalls === 6
      && ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === b) ?? false), 30);
    value = f.read();
    assert.equal(value.work![0].goal.state, "active");
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!;
    assert.ok(decisions.some(item => item.participantId === c), "the earlier choice remains recoverable after the refund");
    const bDecision = decisions.find(item => item.participantId === b)!;
    await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: b,
      messageId: bDecision.messageId, attemptId: bDecision.attemptId, expectedEpoch: bDecision.epoch, decision: "replace" }, randomUUID(), f.read().revision);
    assert.equal(cCalls, 1);
  } finally { releaseT6(); }
}));

test("exhaustion with only pending-decision steps settles the work and releases the queue", () => setup(["A", "B", "C", "D"], async f => {
  const [a, c, d] = [f.ids[0], f.ids[2], f.ids[3]];
  let cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return timedSuccess("delegate", [
      { kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] },
      ...["d1", "d2", "d3", "d4", "d5", "d6"].map(id => ({ kind: "task.delegate", id, ownerParticipantId: d, title: id, request: `do ${id}`, dependsOn: [] }))]);
    if (turn.participantId === c) { cCalls++; return cCalls === 1 ? safeFailure() : success("c follow up"); }
    if (turn.participantId === d) return timedSuccess(`done ${turn.taskId}`);
    return success("ok");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 7, 45);
  let value = f.read();
  const work = value.work![0];
  assert.equal(work.tasks.find(task => task.id === "task-c")!.state, "waiting_user");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  const resolved = value.transport!.events.filter(event => event.kind === "session.decision.resolved" && event.payload.state === "cancelled");
  assert.equal(resolved.length, 1);
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 1);
  const followUp = await f.client.send(f.workspaceId, f.conversationId, "follow up", randomUUID(), [c], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => f.read().turns?.some(turn => turn.messageId === followUp.messageId && turn.state === "succeeded") ?? false, 25);
  assert.equal(cCalls, 2);
}));

test("replacing a waiting-user closing choice reactivates the work even without an unread supplement", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return safeFailure();
      return timedSuccess("final summary");
    }
    return success("b done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 30);
  let value = f.read();
  await f.api.update(f.workspaceId, f.conversationId, current => { current.work![0].goal.state = "waiting_user"; current.work![0].goal.revision++; }, "test.waiting_user");
  value = f.read();
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.answer(decision.messageId, a, "replace");
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 3, 25);
  value = f.read();
  assert.equal(value.work![0].goal.state, "completed");
  assert.equal(aCalls, 3);
}));
