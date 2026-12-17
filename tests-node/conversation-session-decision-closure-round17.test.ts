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
const waitResult = (text = "need input"): ConversationTurnResult => ({ ...success(text), workOutput: { text, disposition: "wait" as const, actions: [] } });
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
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-session-closure17-")));
  mkdirSync(root + "/workspace");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  let run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult> = async () => success("ok");
  const executor = new ConversationExecutor(api, { run: input => run(input) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "closure17", primaryCoordination: false,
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
async function until(f: Setup, predicate: () => boolean | Promise<boolean>, rounds = 45) {
  for (let i = 0; i < rounds; i++) {
    if (await predicate()) return;
    await f.executor.tick(); await f.executor.idle();
  }
  if (await predicate()) return;
  throw new Error("condition was not met before the round limit");
}
async function waitFor(f: Setup, predicate: () => boolean | Promise<boolean>, rounds = 60) {
  for (let i = 0; i < rounds; i++) {
    if (await predicate()) return;
    await f.executor.tick();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (await predicate()) return;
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

test("pausing a running closing turn and resuming keeps the closing identity", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, closingStarted = false, oldClosingId = "";
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) { closingStarted = true; await closingGate; return timedSuccess("closing text"); }
      return timedSuccess("final summary");
    }
    return timedSuccess("b done");
  });
  let value = await setCoordination(f);
  const root = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b],
    { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  try {
    await waitFor(f, () => closingStarted);
    value = f.read();
    let execution = value.executions!.find(item => item.rootMessageId === root.messageId)!;
    oldClosingId = execution.closingMessageId!;
    await f.client.command(f.workspaceId, f.conversationId, { kind: "execution.control", executionId: execution.id, action: "pause",
      expectedExecutionRevision: execution.revision }, randomUUID(), value.revision);
    releaseClosing();
    await f.executor.idle();
    await until(f, () => f.read().executions?.find(item => item.id === execution.id)?.state === "paused", 20);
    execution = f.read().executions!.find(item => item.id === execution.id)!;
    await f.client.command(f.workspaceId, f.conversationId, { kind: "execution.control", executionId: execution.id, action: "resume",
      expectedExecutionRevision: execution.revision }, randomUUID(), f.read().revision);
    await until(f, () => f.read().executions?.find(item => item.id === execution.id)?.state === "completed" && aCalls === 3, 30);
    value = f.read();
    execution = value.executions!.find(item => item.id === execution.id)!;
    assert.equal(execution.budget.calls, 4);
    assert.notEqual(execution.closingMessageId, oldClosingId);
    assert.equal(value.transport!.messages.find(message => message.id === execution.closingMessageId)!.status, "succeeded");
  } finally { releaseClosing(); }
}));

test("a disposition tool continuation finishes rework before closing", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["d1", "d2", "d3"];
  const order: string[] = [];
  let aCalls = 0, d3Calls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) { order.push("disposition"); return timedToolSuccess("read failure"); }
      if (aCalls === 3) { order.push("rework"); return timedSuccess("rework", [{ kind: "task.rework", taskId: "d3", request: "redo d3" }]); }
      order.push("closing");
      return timedSuccess("final summary");
    }
    const edgeId = turn.delegationId ?? "";
    order.push(`b-${edgeId}`);
    if (edgeId === "d3") { d3Calls++; return d3Calls === 1 ? unavailable() : timedSuccess("d3 redone"); }
    return timedSuccess(`done ${edgeId}`);
  });
  let value = await setCoordination(f);
  const root = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b],
    { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, () => f.read().executions?.find(item => item.rootMessageId === root.messageId)?.state === "completed", 55);
  const execution = f.read().executions!.find(item => item.rootMessageId === root.messageId)!;
  assert.equal(execution.budget.calls, 8);
  assert.equal(d3Calls, 2);
  assert.ok(order.indexOf("b-d3") >= 0 && order.indexOf("rework") < order.indexOf("closing"), JSON.stringify(order));
  assert.equal(order.filter(item => item === "closing").length, 1);
}));

test("a work closing tool continuation rework clears the old closing and closes again", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return timedToolSuccess("read closing");
      if (aCalls === 3) return timedSuccess("rework", [{ kind: "task.rework", taskId: "task-b", request: "redo B" }]);
      return timedSuccess("new final summary");
    }
    bCalls++;
    return timedSuccess(`b done ${bCalls}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 4, 45);
  const value = f.read();
  const work = value.work![0];
  assert.equal(work.goal.budget.chargedCalls, 6);
  assert.equal(bCalls, 2);
  assert.notEqual(work.closingMessageId, value.transport!.messages.find(message => message.runtime === "read-result")?.id, "a fresh closing replaced the old tool continuation");
  assert.equal(value.transport!.messages.find(message => message.id === work.closingMessageId)!.status, "succeeded");
}));

test("wait at the budget boundary with another live step settles after that step finishes", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let d5Started = false, cCalls = 0, releaseD5!: () => void;
  const d5Gate = new Promise<void>(resolve => releaseD5 = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return timedSuccess("delegate", [
      { kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] },
      ...["d1", "d2", "d3", "d4", "d5"].map(id => ({ kind: "task.delegate", id, ownerParticipantId: d, title: id, request: `do ${id}`, dependsOn: [] })),
      { kind: "task.delegate", id: "t6", ownerParticipantId: b, title: "T6", request: "do t6", dependsOn: [] },
      { kind: "task.delegate", id: "t7", ownerParticipantId: b, title: "T7", request: "do t7", dependsOn: [] }]);
    if (turn.participantId === c) { cCalls++; return cCalls === 1 ? safeFailure() : timedSuccess("c follow up"); }
    if (turn.participantId === d) {
      if (turn.taskId === "d5") { d5Started = true; await d5Gate; }
      return timedSuccess(`done ${turn.taskId}`);
    }
    if (turn.taskId === "t6") return waitResult("need input");
    return timedSuccess(`done ${turn.taskId ?? "follow up"}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  try {
    await waitFor(f, () => d5Started);
    for (let i = 0; i < 40; i++) {
      const shown = await f.client.show(f.workspaceId, f.conversationId);
      const work = f.read().work![0];
      if (shown.sessionDecisions?.some(item => item.participantId === c) && work.tasks.find(task => task.id === "t6")!.state === "waiting_user") break;
      await f.executor.tick();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    let value = f.read();
    assert.equal(value.work![0].goal.state, "active", "deferred cleanup leaves the goal active while D is live");
    assert.ok((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === c));
    assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 0);
    releaseD5();
    await f.executor.idle();
    await until(f, () => f.read().work![0].goal.state === "waiting_user", 25);
    value = f.read();
    const work = value.work![0];
    assert.equal(work.goal.budget.chargedCalls, 7);
    assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
    assert.equal(value.transport!.messages.find(message => message.id === work.taskInputs!.t7.dispatchMessageId!)?.status ?? "cancelled", "cancelled");
    assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 1);
    for (const recipient of [b, c]) {
      const followUp = await f.client.send(f.workspaceId, f.conversationId, "follow up", randomUUID(), [recipient], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
      await until(f, () => f.read().turns?.some(turn => turn.messageId === followUp.messageId && turn.state === "succeeded") ?? false, 25);
    }
  } finally { releaseD5(); }
}));

test("a wait that crosses the elapsed budget on this turn runs exhaustion cleanup", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return timedSuccess("delegate", [
      { kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] },
      { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
      { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "T2", request: "do t2", dependsOn: [] }]);
    if (turn.participantId === c) { cCalls++; return cCalls === 1 ? safeFailure() : timedSuccess("c follow up"); }
    if (turn.taskId === "t1") {
      const started = new Date(Date.now() - 2000).toISOString(), ended = new Date().toISOString();
      await f.api.update(f.workspaceId, f.conversationId, current => {
        const budget = current.work![0].goal.budget;
        budget.activeElapsedMs = budget.activeDurationMs - 1000;
      }, "test.elapsed");
      return { ...success("need input"), workOutput: { text: "need input", disposition: "wait" as const, actions: [] }, startedAt: started, endedAt: ended };
    }
    return timedSuccess(`done ${turn.taskId ?? "follow up"}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user", 40);
  let value = f.read();
  const work = value.work![0];
  assert.ok(work.goal.budget.activeElapsedMs >= work.goal.budget.activeDurationMs);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 1);
  const t2Id = work.taskInputs!.t2.dispatchMessageId!;
  assert.equal(value.transport!.messages.find(message => message.id === t2Id)!.status, "cancelled");
  const followUp = await f.client.send(f.workspaceId, f.conversationId, "follow up", randomUUID(), [b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => f.read().turns?.some(turn => turn.messageId === followUp.messageId && turn.state === "succeeded") ?? false, 25);
}));

test("cancelling a step decision keeps another member's queued tool result for resume", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let readResultId = "", originalDispatchId = "";
  const bContexts: Array<{ messageId: string; taskId?: string; texts: string[] }> = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) return timedSuccess("delegate", [
      { kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] },
      { kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
    if (turn.participantId === c) return safeFailure();
    bContexts.push({ messageId: turn.messageId, ...(turn.taskId ? { taskId: turn.taskId } : {}), texts: context.messages.map(message => message.text) });
    if (turn.taskId === "task-b") {
      originalDispatchId ||= turn.messageId;
      return { ...timedSuccess("tool receipt"), toolResults: [{ ok: true, marker: "receiptXYZ" }] };
    }
    return timedSuccess("finished");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === c) ?? false)
    && f.read().transport!.messages.some(message => message.runtime === "read-result" && message.status === "queued"), 40);
  let value = f.read();
  const readResult = value.transport!.messages.find(message => message.runtime === "read-result")!;
  readResultId = readResult.id;
  assert.notEqual(originalDispatchId, readResultId);
  assert.equal(value.work![0].taskInputs!["task-b"].dispatchMessageId, readResultId);
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === c)!;
  await f.answer(decision.messageId, c, "cancel");
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.transport!.messages.find(message => message.id === readResultId)!.status, "queued", "the tool continuation stays queued for resume");
  assert.equal(value.work![0].taskInputs!["task-b"].dispatchMessageId, readResultId);
  const independent = await f.client.send(f.workspaceId, f.conversationId, "independent", randomUUID(), [b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => f.read().turns?.some(turn => turn.messageId === independent.messageId && turn.state === "succeeded") ?? false, 25);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => bContexts.some(item => item.messageId === readResultId), 35);
  const resumed = bContexts.find(item => item.messageId === readResultId)!;
  assert.ok(resumed.texts.some(text => text.includes("receiptXYZ")), "the resumed continuation carries the saved tool receipt");
  assert.equal(bContexts.filter(item => item.messageId !== readResultId && item.taskId === "task-b").length, 1, "the original task executes once and is not replayed");
}));

test("a closing wait accepts a supplement using the reserved call", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      contexts.push(context.messages.map(message => message.text));
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return { ...timedSuccess("need input"), workOutput: { text: "need input", disposition: "wait" as const, actions: [] } };
      return timedSuccess("final with supplement");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 7, 45);
  let value = f.read();
  const work = value.work![0];
  assert.equal(work.closingMessageId, null, "the waiting closing released its identity for a fresh closing");
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 3, 30);
  value = f.read();
  const current = value.work![0];
  assert.equal(current.goal.budget.chargedCalls, 8);
  assert.equal(current.supplements![0].state, "consumed");
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId)!.status, "succeeded");
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 0);
  assert.ok(contexts.at(-1)!.some(text => text.includes("补充要求")));
}));

test("a running closing that receives a supplement and returns tools keeps both", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0, closingStarted = false;
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      contexts.push(context.messages.map(message => message.text));
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) { closingStarted = true; await closingGate; return { ...timedSuccess("read closing"), toolResults: [{ ok: true, saved: "receipt" }] }; }
      return timedSuccess("final with supplement");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  try {
    await waitFor(f, () => closingStarted);
    let value = f.read();
    const work = value.work![0];
    assert.equal(work.goal.budget.chargedCalls, 7);
    const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
      text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
    releaseClosing();
    await f.executor.idle();
    await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 3, 25);
    value = f.read();
    const current = value.work![0];
    assert.equal(current.goal.budget.chargedCalls, 8);
    assert.equal(current.supplements![0].state, "consumed");
    assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId)!.status, "succeeded");
    const readResult = value.transport!.messages.find(message => message.runtime === "read-result")!;
    assert.equal(readResult.status, "succeeded");
    assert.equal(current.closingMessageId, readResult.id);
    assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 0);
    assert.ok(contexts.at(-1)!.some(text => text.includes("补充要求")));
  } finally { releaseClosing(); }
}));

test("a tool result returning after a decision cancellation does not hold the member queue", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let bStarted = false, releaseB!: () => void;
  const bGate = new Promise<void>(resolve => releaseB = resolve);
  const bContexts: Array<{ messageId: string; texts: string[] }> = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) return timedSuccess("delegate", [
      { kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] },
      { kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
    if (turn.participantId === c) return safeFailure();
    bContexts.push({ messageId: turn.messageId, texts: context.messages.map(message => message.text) });
    if (turn.taskId === "task-b") {
      bStarted = true;
      await bGate;
      return { ...timedSuccess("late tool receipt"), toolResults: [{ ok: true, marker: "receiptXYZ" }] };
    }
    return timedSuccess("finished");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  try {
    await waitFor(f, () => bStarted);
    await waitFor(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === c) ?? false), 30);
    let value = f.read();
    const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === c)!;
    await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: c,
      messageId: decision.messageId, attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "cancel" }, randomUUID(), value.revision);
    releaseB();
    await f.executor.idle();
    await until(f, () => f.read().transport!.messages.some(message => message.runtime === "read-result"), 20);
    value = f.read();
    const readResult = value.transport!.messages.find(message => message.runtime === "read-result")!;
    assert.equal(readResult.status, "queued");
    const independent = await f.client.send(f.workspaceId, f.conversationId, "independent", randomUUID(), [b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
    await until(f, () => f.read().turns?.some(turn => turn.messageId === independent.messageId && turn.state === "succeeded") ?? false, 25);
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
    await until(f, () => bContexts.some(item => item.messageId === readResult.id), 30);
    assert.ok(bContexts.find(item => item.messageId === readResult.id)!.texts.some(text => text.includes("receiptXYZ")));
  } finally { releaseB(); }
}));

test("an ordinary step waiting for input releases the same member's other queued step", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return timedSuccess("delegate", [
      { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
      { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "T2", request: "do t2", dependsOn: [] }]);
    bCalls++;
    if (turn.taskId === "t1") return waitResult("need info");
    return timedSuccess(`done ${turn.taskId ?? "follow up"}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user", 30);
  let value = f.read();
  const work = value.work![0];
  assert.equal(work.goal.budget.chargedCalls, 2);
  const t2Message = value.transport!.messages.find(message => message.workItemId === work.goal.id && message.taskId === "t2")!;
  assert.equal(t2Message.status, "cancelled");
  assert.equal(work.taskInputs!.t2.dispatchMessageId, null);
  assert.equal(work.tasks.find(task => task.id === "t2")!.state, "ready");
  assert.equal(work.tasks.find(task => task.id === "t1")!.state, "waiting_user");
  const followUp = await f.client.send(f.workspaceId, f.conversationId, "follow up", randomUUID(), [b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => f.read().turns?.some(turn => turn.messageId === followUp.messageId && turn.state === "succeeded") ?? false, 25);
  assert.equal(bCalls, 2);
}));
