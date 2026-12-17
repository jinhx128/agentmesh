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
const timedToolSuccess = (text = "read", toolResults: unknown[] = [{ ok: true }]): ConversationTurnResult => ({ ...timedSuccess(text), toolResults });
const safeFailure = (code = "NATIVE_SESSION_UNAVAILABLE"): ConversationTurnResult => ({ state: "failed", code, text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString(), safeToRetry: true });
const unavailable = (): ConversationTurnResult => ({ state: "failed", code: "WORKSPACE_UNAVAILABLE", text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString() });
const reviewResult = (review: "pass" | "changes_requested", text = review): ConversationTurnResult =>
  ({ ...success(text), workOutput: { text, disposition: "done" as const, actions: [], review } });

interface Setup {
  root: string; api: ReturnType<typeof createConversationApi>; client: ConversationClient; executor: ConversationExecutor;
  workspaceId: string; conversationId: string; ids: string[]; read: () => ReturnType<ReturnType<typeof createConversationApi>["store"]["read"]>;
  drain: (times?: number) => Promise<void>;
  answer: (messageId: string, participantId: string, decision: "replace" | "cancel") => Promise<void>;
  setRun: (run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult>) => void;
}
async function setup(names: string[], body: (f: Setup) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-session-closure18-")));
  mkdirSync(root + "/workspace");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  let run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult> = async () => success("ok");
  const executor = new ConversationExecutor(api, { run: input => run(input) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "closure18", primaryCoordination: false,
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

test("pausing a running disposition keeps its continuation chain and still allows rework", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0, dispositionStarted = false;
  let releaseDisposition!: () => void;
  const dispositionGate = new Promise<void>(resolve => releaseDisposition = resolve);
  const order: string[] = [];
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) { dispositionStarted = true; await dispositionGate; return timedSuccess("paused disposition"); }
      if (aCalls === 3) { order.push("resume-tools"); return timedToolSuccess("resume read", [{ ok: true, marker: "pauseReceiptXYZ" }]); }
      if (aCalls === 4) { order.push("rework"); return timedSuccess("rework", [{ kind: "task.rework", taskId: "step-b", request: "redo B" }]); }
      order.push("closing");
      return timedSuccess("final summary");
    }
    bCalls++;
    order.push(`b-${bCalls}`);
    return bCalls === 1 ? unavailable() : timedSuccess("b done");
  });
  let value = await setCoordination(f);
  const root = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b],
    { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  try {
    await waitFor(f, () => dispositionStarted);
    value = f.read();
    const execution = value.executions!.find(item => item.rootMessageId === root.messageId)!;
    await f.client.command(f.workspaceId, f.conversationId, { kind: "execution.control", executionId: execution.id, action: "pause",
      expectedExecutionRevision: execution.revision }, randomUUID(), value.revision);
    releaseDisposition();
    await f.executor.idle();
    await until(f, () => f.read().executions?.find(item => item.id === execution.id)?.state === "paused", 20);
    value = f.read();
    const paused = value.executions!.find(item => item.id === execution.id)!;
    await f.client.command(f.workspaceId, f.conversationId, { kind: "execution.control", executionId: execution.id, action: "resume",
      expectedExecutionRevision: paused.revision }, randomUUID(), value.revision);
    await until(f, () => f.read().executions?.find(item => item.id === execution.id)?.state === "completed" && aCalls === 5, 35);
    value = f.read();
    const done = value.executions!.find(item => item.id === execution.id)!;
    assert.equal(done.budget.calls, 7);
    assert.ok(order.indexOf("resume-tools") < order.indexOf("rework") && order.indexOf("rework") < order.indexOf("closing"), JSON.stringify(order));
    assert.equal(value.transport!.events.filter(event => event.kind === "execution.budget").length, 0);
  } finally { releaseDisposition(); }
}));

test("a work closing tool continuation that delegates a new step closes again", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return timedToolSuccess("closing tool");
      if (aCalls === 3) return timedSuccess("delegate c", [{ kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] }]);
      return timedSuccess("final after c");
    }
    if (turn.participantId === b) { bCalls++; return timedSuccess("b done"); }
    cCalls++;
    return timedSuccess("c done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 4, 50);
  const value = f.read(), work = value.work![0];
  assert.equal(work.goal.budget.chargedCalls, 6);
  assert.equal(bCalls, 1);
  assert.equal(cCalls, 1);
  assert.equal(work.tasks.find(task => task.id === "task-c")!.state, "done");
  assert.equal(value.transport!.messages.find(message => message.id === work.closingMessageId)!.status, "succeeded");
}));

test("a coordinated closing tool continuation that delegates a new step closes again", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return timedToolSuccess("closing tool");
      if (aCalls === 3) return timedSuccess("delegate c", [{ kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] }]);
      return timedSuccess("final after c");
    }
    if (turn.participantId === b) { bCalls++; return timedSuccess("b done"); }
    cCalls++;
    return timedSuccess("c done");
  });
  let value = await setCoordination(f);
  const root = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b, c],
    { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, () => f.read().executions?.find(item => item.rootMessageId === root.messageId)?.state === "completed" && aCalls === 4, 50);
  const execution = f.read().executions!.find(item => item.rootMessageId === root.messageId)!;
  assert.equal(execution.budget.calls, 6);
  assert.equal(cCalls, 1);
  assert.equal(execution.delegations.find(edge => edge.id === "step-c")!.state, "done");
  assert.equal(f.read().transport!.messages.find(message => message.id === execution.closingMessageId)!.status, "succeeded");
}));

test("work.review invalidates a queued closing tool continuation and preserves its receipt", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  const aContexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return timedToolSuccess("closing tool", [{ ok: true, marker: "reviewReceiptXYZ" }]);
      aContexts.push(context.messages.map(message => message.text));
      return timedSuccess("final after review");
    }
    if (turn.participantId === b) { bCalls++; return timedSuccess("b done"); }
    cCalls++;
    return { ...timedSuccess("review ok"), workOutput: { text: "review ok", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().transport!.messages.some(message => message.runtime === "read-result" && message.status === "queued"), 45);
  let value = f.read();
  const work = value.work![0];
  const oldClosing = value.transport!.messages.find(message => message.runtime === "read-result")!;
  assert.equal(work.closingMessageId, oldClosing.id);
  assert.equal(aCalls, 2);
  const task = work.tasks.find(item => item.id === "task-b")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: work.goal.id, taskId: "task-b",
    expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 3 && cCalls === 1, 45);
  value = f.read();
  const finished = value.work![0];
  assert.equal(finished.goal.budget.chargedCalls, 5);
  assert.equal(value.transport!.messages.find(message => message.id === oldClosing.id)!.status, "cancelled");
  assert.equal(bCalls, 1);
  assert.notEqual(finished.closingMessageId, oldClosing.id);
  assert.ok(aContexts.at(-1)!.some(text => text.includes("reviewReceiptXYZ")), "the new closing keeps the prior tool receipt");
}));

test("replacing a failed closing tool continuation keeps tool evidence and the supplement", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  const aContexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedToolSuccess("closing tool", [{ ok: true, marker: "replaceReceiptXYZ" }]);
      if (aCalls === 3) return safeFailure();
      aContexts.push(context.messages.map(message => message.text));
      return timedSuccess("final with receipt and supplement");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => {
    const shown = await f.client.show(f.workspaceId, f.conversationId);
    const work = f.read().work![0];
    return (shown.sessionDecisions?.length ?? 0) === 1 && work.goal.budget.chargedCalls === 7;
  }, 55);
  let value = f.read();
  const work = value.work![0];
  const readResult = value.transport!.messages.find(message => message.runtime === "read-result")!;
  assert.equal(work.closingMessageId, readResult.id);
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await f.answer(readResult.id, a, "replace");
  value = f.read();
  const freshClosing = value.transport!.messages.find(message => message.workItemId === work.goal.id && message.internal && !message.taskId
    && message.id !== readResult.id && message.inputMessageIds?.includes(readResult.id))!;
  assert.ok(freshClosing, "a fresh closing was created");
  assert.notEqual(freshClosing.id, readResult.id);
  assert.equal(value.transport!.messages.find(message => message.id === readResult.id)!.status, "cancelled");
  assert.ok(freshClosing.inputMessageIds!.includes(supplement.messageId!));
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 4, 35);
  value = f.read();
  const finished = value.work![0];
  assert.equal(finished.goal.budget.chargedCalls, 8);
  assert.equal(finished.supplements![0].state, "consumed");
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId)!.status, "succeeded");
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 0);
  assert.ok(aContexts.at(-1)!.some(text => text.includes("replaceReceiptXYZ")), "the replay keeps the saved tool result");
  assert.ok(aContexts.at(-1)!.some(text => text.includes("补充要求")), "the replay also carries the new supplement");
}));
test("a supplement reactivates a waiting delegated step", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let bCalls = 0, cCalls = 0, aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: c, title: "T2", request: "do t2", dependsOn: [] }]);
      return timedSuccess("final after supplement");
    }
    if (turn.participantId === b) { bCalls++; return turn.taskId === "t1" && bCalls === 1 ? waitResult("need info") : timedSuccess("t1 resumed"); }
    cCalls++;
    return timedSuccess("t2 done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].tasks.find(task => task.id === "t1")!.state === "waiting_user", 35);
  let value = f.read();
  const work = value.work![0];
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充答复", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && bCalls === 2 && cCalls === 1 && aCalls === 3, 45);
  value = f.read();
  const finished = value.work![0];
  assert.equal(finished.tasks.find(task => task.id === "t1")!.state, "done");
  assert.equal(finished.tasks.find(task => task.id === "t2")!.state, "done");
  assert.equal(finished.supplements![0].state, "consumed");
  assert.equal(finished.goal.budget.chargedCalls, 6);
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId)!.status, "succeeded");
}));

test("a supplement recovers interrupted tasks and keeps a queued tool continuation", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let bStarted = false, releaseB!: () => void;
  const bGate = new Promise<void>(resolve => releaseB = resolve);
  let bCalls = 0, cCalls = 0;
  const bContexts: Array<{ messageId: string; taskId?: string; texts: string[] }> = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      const work = f.read().work?.[0];
      if (!work?.taskInputs) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] },
        { kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      return timedSuccess("final after activation");
    }
    if (turn.participantId === c) { cCalls++; return cCalls === 1 ? safeFailure() : timedSuccess("c done"); }
    bCalls++;
    bContexts.push({ messageId: turn.messageId, ...(turn.taskId ? { taskId: turn.taskId } : {}), texts: context.messages.map(message => message.text) });
    if (turn.taskId === "task-b" && bCalls === 1) { bStarted = true; await bGate; return timedToolSuccess("tool receipt", [{ ok: true, marker: "suppContinuationXYZ" }]); }
    return timedSuccess("b finished");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  try {
    await waitFor(f, () => bStarted);
    await waitFor(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === c) ?? false), 35);
    let value = f.read();
    const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === c)!;
    await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: c,
      messageId: decision.messageId, attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "cancel" }, randomUUID(), value.revision);
    releaseB();
    await f.executor.idle();
    await until(f, () => f.read().transport!.messages.some(message => message.runtime === "read-result" && message.status === "queued"), 25);
    value = f.read();
    const readResult = value.transport!.messages.find(message => message.runtime === "read-result" && message.status === "queued")!;
    const work = value.work![0];
    assert.equal(work.tasks.find(task => task.id === "task-c")!.state, "interrupted");
    assert.equal(work.tasks.find(task => task.id === "task-b")!.state, "waiting_user");
    assert.equal(work.taskInputs!["task-b"].dispatchMessageId, readResult.id);
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
      text: "补充继续", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
    const independent = await f.client.send(f.workspaceId, f.conversationId, "independent after supplement", randomUUID(), [b],
      { routingVersion: 1, expectedPrimaryRevision: f.read().primaryRevision });
    const latest = f.read();
    assert.equal(latest.work![0].goal.state, "waiting_user");
    assert.equal(latest.work![0].supplements![0].state, "pending");
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: latest.work![0].goal.id, action: "resume",
      expectedWorkRevision: latest.work![0].goal.revision, expectedAuthorityRevision: latest.work![0].authority.authorityRevision }, randomUUID(), latest.revision);
    await until(f, () => f.read().work![0].goal.state === "completed" && bCalls >= 3 && cCalls === 2, 50);
    value = f.read();
    const finished = value.work![0];
    assert.equal(finished.tasks.find(task => task.id === "task-c")!.state, "done");
    assert.equal(finished.tasks.find(task => task.id === "task-b")!.state, "done");
    assert.equal(value.transport!.messages.find(message => message.id === readResult.id)!.status, "succeeded");
    assert.ok(bContexts.find(item => item.messageId === readResult.id)!.texts.some(text => text.includes("suppContinuationXYZ")));
    await until(f, () => f.read().turns?.some(turn => turn.messageId === independent.messageId && turn.state === "succeeded") ?? false, 30);
  } finally { releaseB(); }
}));

test("a waiting work still runs exhaustion cleanup when a concurrent turn crosses elapsed budget", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let d1Started = false, releaseD1!: () => void;
  const d1Gate = new Promise<void>(resolve => releaseD1 = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return timedSuccess("delegate", [
      { kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] },
      { kind: "task.delegate", id: "d1", ownerParticipantId: d, title: "D1", request: "do d1", dependsOn: [] },
      { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] }]);
    if (turn.participantId === c) return safeFailure();
    if (turn.participantId === d) {
      d1Started = true;
      await d1Gate;
      const now = Date.now();
      return { ...timedSuccess("d done"), startedAt: new Date(now - 2000).toISOString(), endedAt: new Date(now).toISOString() };
    }
    if (turn.taskId === "t1") {
      const now = new Date().toISOString();
      await f.api.update(f.workspaceId, f.conversationId, current => {
        const budget = current.work![0].goal.budget;
        budget.activeElapsedMs = budget.activeDurationMs - 1000;
      }, "test.elapsed");
      return { ...success("need input"), workOutput: { text: "need input", disposition: "wait" as const, actions: [] }, startedAt: now, endedAt: now };
    }
    return timedSuccess(`done ${turn.taskId ?? "follow up"}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  try {
    await waitFor(f, () => d1Started);
    await waitFor(f, () => {
      const work = f.read().work![0];
      return work.goal.state === "waiting_user" && work.tasks.find(task => task.id === "t1")!.state === "waiting_user";
    }, 40);
    let value = f.read();
    assert.equal(value.work![0].goal.budget.activeElapsedMs, 299000);
    assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 1);
    assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 0);
    releaseD1();
    await f.executor.idle();
    await until(f, () => f.read().transport!.events.filter(event => event.kind === "work.budget_exhausted").length === 1, 25);
    value = f.read();
    const work = value.work![0];
    assert.ok(work.goal.budget.activeElapsedMs >= work.goal.budget.activeDurationMs);
    assert.equal(work.goal.state, "waiting_user");
    assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
    assert.equal(work.tasks.find(task => task.id === "t1")!.nextStep, "工作预算已用尽，需要用户处理");
    await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: work.goal.id, action: "resume",
      expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision), /WORK_BUDGET_EXHAUSTED/);
  } finally { releaseD1(); }
}));

test("a legacy waiting closing is repaired when a supplement activates the work", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return waitResult("need input");
      return timedSuccess("final after legacy repair");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 7, 45);
  let value = f.read();
  const oldClosing = value.transport!.messages.find(message => message.workItemId === value.work![0].goal.id && !message.taskId && message.internal)!;
  await f.api.update(f.workspaceId, f.conversationId, current => {
    const work = current.work![0];
    work.closingMessageId = oldClosing.id;
    const implicit = work.tasks.find(task => !work.taskInputs![task.id])!;
    implicit.state = "waiting_user"; implicit.revision++;
  }, "test.legacy");
  value = f.read();
  const work = value.work![0];
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 3, 35);
  value = f.read();
  const finished = value.work![0];
  assert.equal(finished.goal.budget.chargedCalls, 8);
  assert.equal(finished.supplements![0].state, "consumed");
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId)!.status, "succeeded");
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 0);
  assert.notEqual(finished.closingMessageId, oldClosing.id);
}));

test("a late review change waits until the goal is active before notifying the coordinator", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let bStarted = false, reviewStarted = false, releaseB!: () => void, releaseReview!: () => void;
  const bGate = new Promise<void>(resolve => releaseB = resolve);
  const reviewGate = new Promise<void>(resolve => releaseReview = resolve);
  let aCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] },
        { kind: "task.delegate", id: "task-d", ownerParticipantId: d, title: "D", request: "do D", dependsOn: [], reviewerParticipantId: c }]);
      return timedSuccess("a follow up");
    }
    if (turn.participantId === b) { bStarted = true; await bGate; return waitResult("need info"); }
    if (turn.participantId === d) return timedSuccess("d done");
    cCalls++;
    reviewStarted = true;
    await reviewGate;
    return { ...timedSuccess("needs revision"), workOutput: { text: "needs revision", disposition: "done" as const, actions: [], review: "changes_requested" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  try {
    await waitFor(f, () => bStarted && reviewStarted);
    releaseB();
    await waitFor(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].tasks.find(task => task.id === "task-b")!.state === "waiting_user", 30);
    let value = f.read();
    assert.equal(value.work![0].tasks.find(task => task.id === "task-d")!.state, "in_review");
    releaseReview();
    await f.executor.idle();
    await until(f, () => f.read().work![0].tasks.find(task => task.id === "task-d")!.state === "needs_revision", 25);
    value = f.read();
    const work = value.work![0];
    assert.equal(work.goal.state, "waiting_user");
    assert.equal(value.transport!.messages.filter(message => message.workItemId === work.goal.id && !message.taskId && message.internal && message.status === "queued").length, 0, "no review notice is queued while the work waits");
    assert.equal(aCalls, 1);
    const independent = await f.client.send(f.workspaceId, f.conversationId, "independent a", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
    await until(f, () => f.read().turns?.some(turn => turn.messageId === independent.messageId && turn.state === "succeeded") ?? false, 25);
    assert.equal(aCalls, 2);
  } finally { releaseB(); releaseReview(); }
}));
