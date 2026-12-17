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
const timedToolSuccess = (text = "read"): ConversationTurnResult => ({ ...timedSuccess(text), toolResults: [{ ok: true }] });
const safeFailure = (code = "NATIVE_SESSION_UNAVAILABLE"): ConversationTurnResult => ({ state: "failed", code, text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString(), safeToRetry: true });
const unavailable = (): ConversationTurnResult => ({ state: "failed", code: "WORKSPACE_UNAVAILABLE", text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString() });

interface Setup {
  root: string; api: ReturnType<typeof createConversationApi>; client: ConversationClient; executor: ConversationExecutor;
  workspaceId: string; conversationId: string; ids: string[]; read: () => ReturnType<ReturnType<typeof createConversationApi>["store"]["read"]>;
  drain: (times?: number) => Promise<void>;
  answer: (messageId: string, participantId: string, decision: "replace" | "cancel") => Promise<void>;
  setRun: (run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult>) => void;
}
async function setup(names: string[], body: (f: Setup) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-session-closure16-")));
  mkdirSync(root + "/workspace");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  let run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult> = async () => success("ok");
  const executor = new ConversationExecutor(api, { run: input => run(input) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "closure16", primaryCoordination: false,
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
async function until(f: Setup, predicate: () => boolean | Promise<boolean>, rounds = 40) {
  for (let i = 0; i < rounds; i++) {
    if (await predicate()) return;
    await f.executor.tick(); await f.executor.idle();
  }
  if (await predicate()) return;
  throw new Error("condition was not met before the round limit");
}
async function waitFor(f: Setup, predicate: () => boolean, rounds = 50) {
  for (let i = 0; i < rounds; i++) {
    if (predicate()) return;
    await f.executor.tick();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (predicate()) return;
  throw new Error("condition was not met before the wait limit");
}
async function setCoordination(f: Setup, auto = true) {
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), value.revision);
  if (auto) {
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "participation.set", enabled: true }, randomUUID(), value.revision);
  }
  return f.read();
}

test("a blocked coordinator continuation stays in budget waiting instead of toggling states", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      return aCalls === 1
        ? timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })))
        : timedToolSuccess("read tool");
    }
    bCalls++;
    return bCalls === 5 ? unavailable() : timedSuccess(`done ${turn.taskId}`);
  });
  let value = await setCoordination(f);
  const root = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b],
    { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === root.messageId);
    return execution?.state === "waiting" && execution.waitingReason === "budget" && execution.budget.calls === 7;
  }, 50);
  const waiting = f.read().executions!.find(item => item.rootMessageId === root.messageId)!;
  assert.equal(aCalls, 2);
  assert.equal(waiting.budget.calls, 7);
  const revision = waiting.revision;
  for (let i = 0; i < 6; i++) {
    await f.executor.tick();
    const current = f.read().executions!.find(item => item.id === waiting.id)!;
    assert.equal(current.state, "waiting");
    assert.equal(current.waitingReason, "budget");
    assert.equal(current.budget.calls, 7);
    assert.equal(current.revision, revision);
  }
}));

test("a valid session replacement is accepted after the eighth no-delegation call refunds", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls <= 7) return toolSuccess(`read ${aCalls}`);
      if (aCalls === 8) return safeFailure();
      return success("final answer");
    }
    return success("b done");
  });
  let value = await setCoordination(f);
  const root = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b],
    { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, async () => aCalls === 8 && f.read().executions?.find(item => item.rootMessageId === root.messageId)?.budget.calls === 7
    && ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 50);
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.answer(decision.messageId, a, "replace");
  await until(f, () => f.read().executions?.find(item => item.rootMessageId === root.messageId)?.state === "completed" && aCalls === 9, 25);
  const execution = f.read().executions!.find(item => item.rootMessageId === root.messageId)!;
  assert.equal(execution.budget.calls, 8);
  assert.equal(execution.state, "completed");
}));

test("resuming a closing turn with a reply keeps its closing identity", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, oldClosingId = "";
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return { ...timedSuccess("need input"), workOutput: { text: "need input", disposition: "wait" as const, actions: [] } };
      return timedSuccess("final summary");
    }
    return timedSuccess("b done");
  });
  let value = await setCoordination(f);
  const root = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b],
    { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === root.messageId);
    return execution?.state === "waiting" && execution.waitingReason === "user" && !!execution.closingMessageId && aCalls === 2;
  }, 40);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === root.messageId)!;
  oldClosingId = execution.closingMessageId!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "execution.control", executionId: execution.id, action: "resume",
    expectedExecutionRevision: execution.revision, text: "补充信息" }, randomUUID(), value.revision);
  await until(f, () => f.read().executions?.find(item => item.id === execution.id)?.state === "completed" && aCalls === 3, 30);
  value = f.read();
  const current = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(current.budget.calls, 4);
  assert.notEqual(current.closingMessageId, oldClosingId);
  assert.equal(value.transport!.messages.find(message => message.id === current.closingMessageId)!.text, "补充信息");
}));

test("an explicit work closing tool continuation keeps the closing identity and completes", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return timedToolSuccess("read tool");
      return timedSuccess("final summary");
    }
    return success("b done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 3, 35);
  let value = f.read();
  const work = value.work![0];
  assert.equal(work.goal.budget.chargedCalls, 4);
  const continuation = value.transport!.messages.find(message => message.runtime === "read-result")!;
  assert.equal(continuation.status, "succeeded");
  assert.equal(work.closingMessageId, continuation.id);
  const receipt = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "second work", participantIds: [a] }, randomUUID(), value.revision);
  await until(f, () => f.read().work!.length === 2 && f.read().work![1].goal.state === "completed" && aCalls === 4, 30);
  assert.equal(f.read().turns?.some(turn => turn.messageId === receipt.messageId && turn.state === "succeeded"), true);
}));

test("a five-step work closing tool continuation spends the reserved call instead of exhausting", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedToolSuccess("read tool");
      return timedSuccess("final summary");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 3, 45);
  const value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 0);
  assert.equal(value.transport!.messages.find(message => message.runtime === "read-result")!.status, "succeeded");
}));

for (const mode of ["sufficient", "boundary"] as const) test(`superseding a closing choice via member config settles its supplement (${mode})`, () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = mode === "sufficient" ? ["task-b"] : ["t1", "t2", "t3", "t4", "t5", "t6"];
  let aCalls = 0, supplementId = "";
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return safeFailure();
    }
    if (turn.taskId === taskIds.at(-1)) {
      const value = f.read(), work = value.work![0];
      const receipt = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
        text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
      supplementId = receipt.messageId!;
    }
    return success(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1
    && f.read().work![0].goal.budget.chargedCalls === (mode === "sufficient" ? 2 : 7), 50);
  let value = f.read();
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "member.config", participantId: a,
    profile: { ...profile, reasoningEffort: "high" } }, randomUUID(), value.revision);
  await f.drain(6);
  value = f.read();
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  assert.equal(value.transport!.messages.find(message => message.id === supplementId)!.status, "cancelled");
  assert.equal(value.transport!.messages.filter(message => message.workItemId === value.work![0].goal.id && message.status === "queued").length, 0);
  assert.equal(aCalls, 2, "the invalidated closing and supplement are not automatically replayed");
  const followUp = await f.client.send(f.workspaceId, f.conversationId, "follow up", randomUUID(), [b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => f.read().turns?.some(turn => turn.messageId === followUp.messageId && turn.state === "succeeded") ?? false, 25);
}));

test("a delegated step returning wait at the budget boundary uses unified exhaustion cleanup", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return timedSuccess("delegate", [
      { kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] },
      ...["d1", "d2", "d3", "d4", "d5"].map(id => ({ kind: "task.delegate", id, ownerParticipantId: d, title: id, request: `do ${id}`, dependsOn: [] })),
      { kind: "task.delegate", id: "t6", ownerParticipantId: b, title: "T6", request: "do t6", dependsOn: [] },
      { kind: "task.delegate", id: "t7", ownerParticipantId: b, title: "T7", request: "do t7", dependsOn: [] }]);
    if (turn.participantId === c) { cCalls++; return cCalls === 1 ? safeFailure() : success("c follow up"); }
    if (turn.participantId === d) return success(`done ${turn.taskId}`);
    if (turn.taskId === "t6") return { ...success("need input"), workOutput: { text: "need input", disposition: "wait" as const, actions: [] } };
    return success(`done ${turn.taskId ?? "follow up"}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 7, 45);
  let value = f.read();
  const work = value.work![0];
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  const resolved = value.transport!.events.filter(event => event.kind === "session.decision.resolved" && event.payload.state === "cancelled");
  assert.equal(resolved.length, 1);
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 1);
  const t7Id = work.taskInputs!.t7.dispatchMessageId!;
  assert.equal(value.transport!.messages.find(message => message.id === t7Id)!.status, "cancelled");
  assert.equal(work.tasks.find(task => task.id === "t6")!.state, "waiting_user");
  for (const recipient of [b, c]) {
    const followUp = await f.client.send(f.workspaceId, f.conversationId, "follow up", randomUUID(), [recipient], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
    await until(f, () => f.read().turns?.some(turn => turn.messageId === followUp.messageId && turn.state === "succeeded") ?? false, 25);
  }
}));

test("deferred exhaustion does not block an independent message to another member", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6", "t7"];
  let t6Started = false, cCalls = 0;
  let releaseT6!: () => void;
  const t6Gate = new Promise<void>(resolve => releaseT6 = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
    if (turn.participantId === c) { cCalls++; return success("c independent"); }
    if (turn.taskId === "t6") { t6Started = true; await t6Gate; return toolSuccess("read"); }
    return success(`done ${turn.taskId ?? "follow up"}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  try {
    await waitFor(f, () => t6Started);
    const value = f.read();
    const independent = await f.client.send(f.workspaceId, f.conversationId, "independent", randomUUID(), [c],
      { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
    for (let i = 0; i < 8 && cCalls === 0; i++) {
      await f.executor.tick();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(cCalls, 1, "C runs even while B's work exhaustion is deferred");
    assert.equal(f.read().turns?.some(turn => turn.messageId === independent.messageId && turn.state === "succeeded"), true);
  } finally { releaseT6(); }
}));

test("a no-delegation work tool continuation can use the eighth call", () => setup(["A", "B"], async f => {
  const [a] = f.ids;
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId !== a) return success("b ok");
    aCalls++;
    return aCalls <= 7 ? toolSuccess(`read ${aCalls}`) : success("final answer");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 8, 45);
  const value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.transport!.messages.filter(message => message.runtime === "read-result" && message.status === "cancelled").length, 0);
}));

test("cancelling one delegated step releases the other queued step for the member queue", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let bCalls = 0, firstFailed = false;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return timedSuccess("delegate", [
      { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
      { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "T2", request: "do t2", dependsOn: [] }]);
    bCalls++;
    if (turn.taskId === "t1" && !firstFailed) { firstFailed = true; return safeFailure(); }
    return success(`done ${turn.taskId ?? "follow up"}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === b) ?? false), 30);
  let value = f.read();
  const work = value.work![0];
  const t2MessageId = work.taskInputs!.t2.dispatchMessageId!;
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === b)!;
  await f.answer(decision.messageId, b, "cancel");
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.transport!.messages.find(message => message.id === t2MessageId)!.status, "cancelled");
  assert.equal(value.work![0].taskInputs!.t2.dispatchMessageId, null);
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "ready");
  assert.equal(bCalls, 1);
  const followUp = await f.client.send(f.workspaceId, f.conversationId, "follow up", randomUUID(), [b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => f.read().turns?.some(turn => turn.messageId === followUp.messageId && turn.state === "succeeded") ?? false, 25);
  assert.equal(bCalls, 2);
}));
