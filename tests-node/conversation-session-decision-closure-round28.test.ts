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
const billedFailure = (code = "PROVIDER_ERROR"): ConversationTurnResult => ({ state: "failed", code, text: "", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
const safeFailure = (code = "NATIVE_SESSION_UNAVAILABLE"): ConversationTurnResult => ({ state: "failed", code, text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString(), safeToRetry: true });
const cancelled = (): ConversationTurnResult => ({ state: "cancelled", code: null, text: "", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });

interface Setup {
  root: string; api: ReturnType<typeof createConversationApi>; client: ConversationClient; executor: ConversationExecutor;
  workspaceId: string; conversationId: string; ids: string[]; read: () => ReturnType<ReturnType<typeof createConversationApi>["store"]["read"]>;
  drain: (times?: number) => Promise<void>;
  answer: (messageId: string, participantId: string, decision: "replace" | "cancel") => Promise<void>;
  setRun: (run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult>) => void;
}
async function setup(names: string[], body: (f: Setup) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-session-closure28-")));
  mkdirSync(root + "/workspace");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  let run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult> = async () => success("ok");
  const executor = new ConversationExecutor(api, { run: input => run(input) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "closure28", primaryCoordination: false,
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
async function until(f: Setup, predicate: () => boolean | undefined | Promise<boolean | undefined>, rounds = 45) {
  for (let i = 0; i < rounds; i++) {
    if (await predicate()) return;
    await f.executor.tick(); await f.executor.idle();
  }
  if (await predicate()) return;
  throw new Error("condition was not met before the round limit");
}
async function waitFor(f: Setup, predicate: () => boolean | undefined | Promise<boolean | undefined>, rounds = 60) {
  for (let i = 0; i < rounds; i++) {
    if (await predicate()) return;
    await f.executor.tick();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (await predicate()) return;
  throw new Error("condition was not met before the wait limit");
}

const reviewPass = (): ConversationTurnResult => ({ ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } });

for (const mode of ["billed", "changes"] as const) {
test(`a review dependency chain through an in-review intermediary lets the coordinator notice run (${mode})`, () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let aCalls = 0, cCalls = 0, dCalls = 0;
  const changesRequested = (): ConversationTurnResult => ({ ...timedSuccess("changes requested"), workOutput: { text: "changes requested", disposition: "done" as const, actions: [], review: "changes_requested" as const } });
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      if (!turn.workItemId) return timedSuccess("independent reply");
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "t2", request: "do t2", dependsOn: ["t1"] },
        { kind: "task.delegate", id: "t3", ownerParticipantId: b, title: "t3", request: "do t3", dependsOn: [] },
        { kind: "task.delegate", id: "t4", ownerParticipantId: b, title: "t4", request: "do t4", dependsOn: ["t2", "t3"] },
      ]);
      if (aCalls === 2) return timedSuccess("first closing");
      return timedSuccess("notice handled");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    if (turn.participantId === c) {
      if (turn.taskId === "t1" && turn.reviewTask) {
        cCalls++;
        if (cCalls === 1) return timedToolSuccess("review tool", [{ ok: true }]);
        return mode === "billed" ? billedFailure() : changesRequested();
      }
      return reviewPass();
    }
    dCalls++;
    return reviewPass();
  });
  const originalSnapshot = f.api.snapshot.bind(f.api);
  let injected = false;
  f.api.snapshot = async () => {
    if (!injected) {
      const value = f.read();
      const work = value.work?.[0];
      if (work && work.goal.budget.chargedCalls === 4 && work.tasks.find(task => task.id === "t1")?.state === "done"
        && work.tasks.find(task => task.id === "t2")?.state === "done" && work.tasks.find(task => task.id === "t3")?.state === "done"
        && work.tasks.find(task => task.id === "t4")?.state !== "done") {
        injected = true;
        const t1 = work.tasks.find(task => task.id === "t1")!;
        await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: work.goal.id, taskId: "t1",
          expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
        const latest = f.read();
        const t2 = latest.work![0].tasks.find(task => task.id === "t2")!;
        await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: latest.work![0].goal.id, taskId: "t2",
          expectedTaskRevision: t2.revision, reviewerParticipantId: d }, randomUUID(), latest.revision);
      }
    }
    return originalSnapshot();
  };
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
    await until(f, () => injected && cCalls === 2, 65);
    await f.drain(6);
  } finally { f.api.snapshot = originalSnapshot; }
  const value = f.read();
  assert.equal(dCalls, 0);
  assert.notEqual(value.work![0].tasks.find(task => task.id === "t2")!.state, "done");
  const notice = value.transport!.messages.find(message => message.workItemId === value.work![0].goal.id && (message.text.includes("需要你处置") || message.text.includes("复核要求修改")));
  assert.ok(notice);
  assert.equal(value.transport!.messages.find(message => message.id === notice!.id)!.status, "succeeded");
  assert.equal(value.work![0].goal.state, "waiting_user");
  const independent = await f.client.send(f.workspaceId, f.conversationId, "independent while review notice settles", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => (f.read().turns ?? []).some(turn => turn.messageId === independent.messageId && turn.state === "succeeded"), 30);
}));
}

test("a cancelled review decision followed by a supplement keeps waiting instead of sticking active", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2"];
  let aCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      if (!turn.workItemId) return timedSuccess("independent reply");
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess(`summary ${aCalls}`);
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    cCalls++; return safeFailure();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 4, 45);
  let value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === c), 30);
  value = f.read();
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === c)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: c, messageId: decision.messageId,
    attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "cancel" }, randomUUID(), value.revision);
  await f.drain(3);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "SUPP_AFTER_CANCELLED_REVIEW", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain(4);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].supplements![0].state, "pending");
  assert.equal(value.work![0].tasks.find(task => task.id === "t1")!.state, "in_review");
  assert.equal(cCalls, 1);
  assert.equal(aCalls, 2);
  const independent = await f.client.send(f.workspaceId, f.conversationId, "independent after supplement while waiting", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => (f.read().turns ?? []).some(turn => turn.messageId === independent.messageId && turn.state === "succeeded"), 30);
}));

test("a retired closing released while pause settles does not commit or consume its supplement", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0;
  const freshClosingContexts: string[][] = [];
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  let closingStarted = false;
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] }]);
      if (aCalls === 2) { closingStarted = true; await closingGate; return timedSuccess("STALE_CLOSING"); }
      freshClosingContexts.push(context.messages.map(message => message.text));
      return timedSuccess("fresh closing with supplement");
    }
    if (turn.participantId === b) return timedSuccess("done t1");
    return reviewPass();
  });
  const originalSnapshot = f.api.snapshot.bind(f.api);
  let injected = false;
  f.api.snapshot = async () => {
    if (!injected) {
      const value = f.read();
      const work = value.work?.[0];
      if (work && work.goal.budget.chargedCalls === 2 && work.tasks.find(task => task.id === "t1")?.state === "done"
        && !work.closingMessageId && !(work.supplements ?? []).length) {
        injected = true;
        await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
          text: "SUPP_IN_BODY", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
      }
    }
    return originalSnapshot();
  };
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
    await waitFor(f, () => closingStarted && (f.read().turns ?? []).some(turn => turn.participantId === a && ["starting", "running"].includes(turn.state)), 45);
  } finally { f.api.snapshot = originalSnapshot; }
  let value = f.read();
  const beforeReviewRevision = value.work![0].resultRevision;
  const beforeResult = value.work![0].resultMessageId;
  const oldClosingId = value.work![0].closingMessageId;
  assert.ok(oldClosingId);
  assert.equal(value.transport!.messages.find(message => message.id === oldClosingId)!.inputMessageIds?.includes(value.work![0].supplements![0].messageId!), true);
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
      expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
    value = f.read();
    assert.equal(value.work![0].goal.state, "active");
    assert.equal(value.work![0].retiredClosingMessageIds?.includes(oldClosingId!), true);
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseClosing(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].supplements![0].state, "pending");
  assert.equal(value.work![0].resultRevision, beforeReviewRevision);
  assert.equal(value.work![0].resultMessageId, beforeResult);
  const stale = value.transport!.messages.find(message => message.senderParticipantId === a && message.text === "STALE_CLOSING");
  assert.ok(stale);
  assert.equal(stale!.status, "succeeded");
  assert.notEqual(value.work![0].resultMessageId, stale!.id);
  assert.equal(value.work![0].closingMessageId, null);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls >= 3, 45);
  value = f.read();
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.ok(freshClosingContexts.length > 0);
  assert.equal(freshClosingContexts.every(messages => messages.some(text => text.includes("SUPP_IN_BODY"))), true);
  assert.equal(freshClosingContexts.some(messages => messages.some(text => text.includes("STALE_CLOSING"))), false);
}));

test("a queued supplement tool continuation blocks review admission before resume", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3"];
  let aCalls = 0, cCalls = 0, t3Calls = 0;
  let releaseTool!: () => void;
  const toolGate = new Promise<void>(resolve => releaseTool = resolve);
  let supplementRunning = false;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) { supplementRunning = true; await toolGate; return timedToolSuccess("tool receipt", [{ ok: true, marker: "PAUSED_TOOL_XYZ" }]); }
      if (aCalls === 3) return timedSuccess("final closing output");
      return timedSuccess("later");
    }
    if (turn.participantId === b) {
      if (turn.taskId === "t3") { t3Calls++; return t3Calls === 1 ? waitResult("need answer") : timedSuccess("done t3"); }
      return timedSuccess(`done ${turn.taskId}`);
    }
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 4, 45);
  let value = f.read();
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
      text: "TOOL_PAUSE_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
    await waitFor(f, () => supplementRunning && (f.read().turns ?? []).some(turn => turn.participantId === a && ["starting", "running"].includes(turn.state)), 40);
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseTool(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 5);
  assert.equal(value.work![0].supplements![0].state, "consumed");
  const toolContinuation = value.transport!.messages.find(message => message.runtime === "read-result" && message.status === "queued")!;
  assert.ok(toolContinuation);
  assert.equal(toolContinuation.taskId, undefined);
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await assert.rejects(async () => {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
      expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  }, /WORK_BUDGET_EXHAUSTED/);
  assert.equal(cCalls, 0);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 8, 45);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t3")!.state, "done");
  assert.equal(t3Calls, 2);
  assert.equal(value.transport!.messages.find(message => message.id === toolContinuation.id)!.status, "succeeded");
  assert.equal((value.turns ?? []).some(turn => turn.messageId === toolContinuation.id && turn.state === "succeeded"), true);
}));

test("a paused interrupted step with a pending supplement counts supplement handling before review admission", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, bCalls = 0, cCalls = 0, t4Calls = 0;
  let releaseTask!: () => void;
  const taskGate = new Promise<void>(resolve => releaseTask = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedSuccess("supplement handled");
      return timedSuccess("summary");
    }
    if (turn.participantId === c) { cCalls++; return reviewPass(); }
    bCalls++;
    if (turn.taskId === "t4") { t4Calls++; if (t4Calls === 1) { await taskGate; return cancelled(); } return timedSuccess("done t4"); }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await waitFor(f, () => bCalls === 4 && (f.read().turns ?? []).some(turn => turn.taskId === "t4" && ["starting", "running"].includes(turn.state)), 45);
  let value = f.read();
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseTask(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 5);
  assert.equal(value.work![0].tasks.find(task => task.id === "t4")!.state, "interrupted");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "PAUSED_INTERRUPTED_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await assert.rejects(async () => {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
      expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  }, /WORK_BUDGET_EXHAUSTED/);
  assert.equal(cCalls, 0);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 8, 45);
  value = f.read();
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.equal(value.work![0].tasks.find(task => task.id === "t4")!.state, "done");
}));

test("a closing wait receipt paused while running restores waiting_user on resume", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0;
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  let closingStarted = false;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] }]);
      if (aCalls === 2) { closingStarted = true; await closingGate; return waitResult("need X"); }
      return timedSuccess("unexpected rerun");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await waitFor(f, () => closingStarted && (f.read().turns ?? []).some(turn => turn.participantId === a && ["starting", "running"].includes(turn.state)), 55);
  let value = f.read();
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseClosing(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].workSuspendedState, "waiting_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 3);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain(4);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 3);
  assert.equal(aCalls, 2);
}));

test("a supplement handler wait receipt paused while running restores waiting_user without rerunning the step", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  let releaseSupp!: () => void;
  const suppGate = new Promise<void>(resolve => releaseSupp = resolve);
  let suppStarted = false;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] }]);
      if (aCalls === 2) { suppStarted = true; await suppGate; return waitResult("still need X"); }
      return timedSuccess("unexpected rerun");
    }
    bCalls++;
    return waitResult("need X");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 2, 45);
  let value = f.read();
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
      text: "WAIT_SUPP_PAUSE", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
    await waitFor(f, () => suppStarted && (f.read().turns ?? []).some(turn => turn.participantId === a && ["starting", "running"].includes(turn.state)), 40);
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseSupp(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].workSuspendedState, "waiting_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 3);
  assert.equal(value.work![0].supplements![0].state, "consumed");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain(4);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 3);
  assert.equal(aCalls, 2);
  assert.equal(bCalls, 1);
}));

test("a queued downstream review is withdrawn when an upstream dependency reopens", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let aCalls = 0, cCalls = 0, dCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "t2", request: "do t2", dependsOn: ["t1"] },
        { kind: "task.delegate", id: "t3", ownerParticipantId: b, title: "t3", request: "do t3", dependsOn: [] },
      ]);
      if (aCalls === 2) return timedSuccess("first closing");
      return timedSuccess("notice handled");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    if (turn.participantId === c) { cCalls++; return billedFailure(); }
    dCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 5, 45);
  let value = f.read();
  const t2 = value.work![0].tasks.find(task => task.id === "t2")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t2",
    expectedTaskRevision: t2.revision, reviewerParticipantId: d }, randomUUID(), value.revision);
  const originalSnapshot = f.api.snapshot.bind(f.api);
  let snapshots = 0, queuedReviewId = "";
  f.api.snapshot = async () => {
    snapshots++;
    if (snapshots === 2) {
      const current = await originalSnapshot();
      const conversation = current.find(item => item.workspaceId === f.workspaceId && item.id === f.conversationId)!;
      const work = conversation.work![0];
      queuedReviewId = conversation.transport?.messages?.find(message => message.taskId === "t2" && message.reviewTask)?.id ?? "";
      assert.ok(queuedReviewId);
      const t1 = work.tasks.find(task => task.id === "t1")!;
      const latest = f.read();
      await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: latest.work![0].goal.id, taskId: "t1",
        expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), latest.revision);
      return originalSnapshot();
    }
    return originalSnapshot();
  };
  try {
    await f.executor.tick();
    await f.executor.idle();
    await f.drain(2);
  } finally { f.api.snapshot = originalSnapshot; }
  await until(f, () => cCalls === 1 && aCalls === 3 && f.read().work![0].goal.state === "waiting_user", 45);
  value = f.read();
  assert.equal(dCalls, 0);
  assert.notEqual(value.work![0].tasks.find(task => task.id === "t2")!.state, "done");
  const reviewMessage = value.transport!.messages.find(message => message.id === queuedReviewId);
  assert.ok(reviewMessage);
  assert.equal(reviewMessage!.status, "cancelled");
  const t2Input = value.work![0].taskInputs?.["t2"];
  assert.equal(t2Input?.dispatchMessageId, null);
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
}));

test("cancelling a supplement after admitting an immediate review keeps the review running", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2"];
  let aCalls = 0, cCalls = 0;
  let releaseT2!: () => void;
  const t2Gate = new Promise<void>(resolve => releaseT2 = resolve);
  let t2Running = false;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess(`summary ${aCalls}`);
    }
    if (turn.participantId === b) {
      if (turn.taskId === "t2") { t2Running = true; await t2Gate; return waitResult("need answer"); }
      return timedSuccess(`done ${turn.taskId}`);
    }
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await waitFor(f, () => t2Running && (f.read().turns ?? []).some(turn => turn.participantId === b && turn.taskId === "t2" && ["starting", "running"].includes(turn.state)), 45);
  let value = f.read();
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
      text: "IMMEDIATE_REVIEW_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseT2(); }
  await f.executor.idle();
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 3);
  const supplementId = value.work![0].supplements![0].messageId;
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "message.cancel", messageId: supplementId! }, randomUUID(), value.revision);
  await until(f, () => cCalls === 1 && f.read().work![0].tasks.find(task => task.id === "t1")?.state === "done", 45);
  await f.drain(3);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 4);
  assert.equal(value.work![0].tasks.find(task => task.id === "t1")!.state, "done");
  assert.equal(cCalls, 1);
  assert.equal(value.transport!.messages.find(message => message.id === supplementId)!.status, "cancelled");
  assert.equal(value.work![0].supplements![0].state, "undelivered");
}));
