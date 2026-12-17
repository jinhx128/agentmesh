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

interface Setup {
  root: string; api: ReturnType<typeof createConversationApi>; client: ConversationClient; executor: ConversationExecutor;
  workspaceId: string; conversationId: string; ids: string[]; read: () => ReturnType<ReturnType<typeof createConversationApi>["store"]["read"]>;
  drain: (times?: number) => Promise<void>;
  answer: (messageId: string, participantId: string, decision: "replace" | "cancel") => Promise<void>;
  setRun: (run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult>) => void;
}
async function setup(names: string[], body: (f: Setup) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-session-closure29-")));
  mkdirSync(root + "/workspace");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  let run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult> = async () => success("ok");
  const executor = new ConversationExecutor(api, { run: input => run(input) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "closure29", primaryCoordination: false,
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


test("a reopened dependency preserves a queued task tool continuation and its receipt", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, cCalls = 0, t2Calls = 0;
  const t2Contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "t2", request: "do t2", dependsOn: ["t1"] },
      ]);
      return timedSuccess("closing");
    }
    if (turn.participantId === b) {
      if (turn.taskId === "t2") {
        t2Calls++;
        if (t2Calls === 1) return timedToolSuccess("t2 tool", [{ ok: true, marker: "TOOL_RECEIPT_EXEC" }]);
        t2Contexts.push(context.messages.map(message => message.text));
        return timedSuccess("t2 final");
      }
      return timedSuccess(`done ${turn.taskId}`);
    }
    cCalls++;
    return reviewPass();
  });
  const originalSnapshot = f.api.snapshot.bind(f.api);
  let injected = false, readResultId = "";
  f.api.snapshot = async () => {
    if (!injected) {
      const value = f.read();
      const work = value.work?.[0];
      const readResult = value.transport?.messages.find(message => message.runtime === "read-result" && message.status === "queued" && message.taskId === "t2" && !message.reviewTask);
      if (work && readResult && work.tasks.find(task => task.id === "t1")?.state === "done") {
        injected = true;
        readResultId = readResult.id;
        const t1 = work.tasks.find(task => task.id === "t1")!;
        await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: work.goal.id, taskId: "t1",
          expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
      }
    }
    return originalSnapshot();
  };
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
    await until(f, () => injected && cCalls === 1 && t2Calls === 2 && f.read().work![0].tasks.find(task => task.id === "t2")?.state === "done", 65);
    await f.drain(4);
  } finally { f.api.snapshot = originalSnapshot; }
  const value = f.read();
  assert.ok(readResultId);
  assert.equal(value.transport!.messages.find(message => message.id === readResultId)!.status, "succeeded");
  assert.ok(t2Contexts.length > 0);
  assert.equal(t2Contexts.some(messages => messages.some(text => text.includes("TOOL_RECEIPT_EXEC"))), true);
  assert.equal(value.work![0].tasks.find(task => task.id === "t1")!.state, "done");
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "done");
  assert.equal(cCalls, 1);
  assert.equal(aCalls, 2);
}));

test("a reopened dependency preserves a queued review tool continuation", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let aCalls = 0, cCalls = 0, dCalls = 0;
  const dContexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "t2", request: "do t2", dependsOn: ["t1"] },
      ]);
      return timedSuccess(`closing ${aCalls}`);
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    if (turn.participantId === c) { cCalls++; return reviewPass(); }
    dCalls++;
    if (turn.taskId === "t2" && turn.reviewTask) {
      if (dCalls === 1) return timedToolSuccess("review tool", [{ ok: true, marker: "TOOL_RECEIPT_REVIEW" }]);
      dContexts.push(context.messages.map(message => message.text));
      return reviewPass();
    }
    return reviewPass();
  });
  const originalSnapshot = f.api.snapshot.bind(f.api);
  let injected = false, readResultId = "";
  f.api.snapshot = async () => {
    if (!injected) {
      const value = f.read();
      const work = value.work?.[0];
      const readResult = value.transport?.messages.find(message => message.runtime === "read-result" && message.status === "queued"
        && message.taskId === "t2" && message.reviewTask);
      if (work && readResult && work.tasks.find(task => task.id === "t1")?.state === "done") {
        injected = true;
        readResultId = readResult.id;
        const t1 = work.tasks.find(task => task.id === "t1")!;
        await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: work.goal.id, taskId: "t1",
          expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
      }
    }
    return originalSnapshot();
  };
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
    await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 4, 45);
    let value = f.read();
    const t2 = value.work![0].tasks.find(task => task.id === "t2")!;
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t2",
      expectedTaskRevision: t2.revision, reviewerParticipantId: d }, randomUUID(), value.revision);
    await until(f, () => injected && dCalls === 2 && cCalls === 1 && f.read().work![0].tasks.find(task => task.id === "t2")?.state === "done", 65);
    await f.drain(4);
  } finally { f.api.snapshot = originalSnapshot; }
  const value = f.read();
  assert.ok(readResultId);
  assert.equal(value.transport!.messages.find(message => message.id === readResultId)!.status, "succeeded");
  assert.ok(dContexts.length > 0);
  assert.equal(dContexts.some(messages => messages.some(text => text.includes("TOOL_RECEIPT_REVIEW"))), true);
  assert.equal(cCalls, 1);
  assert.equal(dCalls, 2);
  assert.equal(aCalls, 3);
  assert.equal(value.work![0].goal.state, "ready_for_user");
}));

test("a pending review choice keeps its dispatch association across an upstream review", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let aCalls = 0, cCalls = 0, dCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      if (!turn.workItemId) return timedSuccess("independent coordinator reply");
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "t2", request: "do t2", dependsOn: ["t1"], reviewerParticipantId: d },
      ]);
      return timedSuccess("closing");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    if (turn.participantId === c) { cCalls++; return reviewPass(); }
    if (!turn.workItemId) return timedSuccess("independent d reply");
    dCalls++;
    if (dCalls === 1) return safeFailure();
    return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === d), 45);
  let value = f.read();
  const originalReviewMessageId = value.work![0].taskInputs?.["t2"]?.dispatchMessageId;
  assert.ok(originalReviewMessageId);
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, () => cCalls === 1, 35);
  value = f.read();
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === d)!;
  await f.answer(decision.messageId, d, "replace");
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && dCalls === 2, 45);
  value = f.read();
  const activeReviewMessages = value.transport!.messages.filter(message => message.workItemId === value.work![0].goal.id
    && message.taskId === "t2" && message.reviewTask && message.status !== "cancelled");
  assert.equal(activeReviewMessages.length, 1);
  assert.equal(activeReviewMessages[0].id, originalReviewMessageId);
  assert.equal(activeReviewMessages[0].status, "succeeded");
  assert.equal(value.work![0].goal.budget.chargedCalls, 6);
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "done");
  assert.equal(cCalls, 1);
  const independent = await f.client.send(f.workspaceId, f.conversationId, "independent d after replace", randomUUID(), [d], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => (f.read().turns ?? []).some(turn => turn.messageId === independent.messageId && turn.state === "succeeded"), 30);
}));

test("a dependency reopened after the second snapshot is retried without recording a preflight failure", () => setup(["A", "B", "C", "D"], async f => {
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
      return timedSuccess("closing");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    if (turn.participantId === c) { cCalls++; return reviewPass(); }
    dCalls++;
    return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 5, 45);
  let value = f.read();
  const t2 = value.work![0].tasks.find(task => task.id === "t2")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t2",
    expectedTaskRevision: t2.revision, reviewerParticipantId: d }, randomUUID(), value.revision);
  const originalSnapshot = f.api.snapshot.bind(f.api);
  const originalUpdate = f.api.update;
  let queuedReviewId = "", injected = false;
  f.api.snapshot = async () => {
    const current = await originalSnapshot();
    if (!queuedReviewId) {
      const conversation = current.find(item => item.workspaceId === f.workspaceId && item.id === f.conversationId);
      queuedReviewId = conversation?.transport?.messages?.find(message => message.taskId === "t2" && message.reviewTask && message.status === "queued")?.id ?? "";
    }
    return current;
  };
  f.api.update = (async (workspaceId: string, conversationId: string, operation: any, kind: string, payload?: Record<string, unknown>) => {
    if (!injected && kind === "turn.prepared" && (payload as { messageId?: string } | undefined)?.messageId === queuedReviewId) {
      injected = true;
      const latest = f.read();
      const t1 = latest.work![0].tasks.find(task => task.id === "t1")!;
      await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: latest.work![0].goal.id, taskId: "t1",
        expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), latest.revision);
    }
    return originalUpdate.call(f.api, workspaceId, conversationId, operation, kind, payload);
  }) as typeof f.api.update;
  try {
    await f.executor.tick();
    await f.executor.idle();
  } finally {
    f.api.snapshot = originalSnapshot;
    f.api.update = originalUpdate;
  }
  await until(f, () => injected && f.read().work![0].goal.state === "ready_for_user" && cCalls === 1 && dCalls === 1, 60);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "done");
  assert.equal(value.work![0].taskInputs?.["t2"]?.failure, undefined);
  const reviewMessages = value.transport!.messages.filter(message => message.workItemId === value.work![0].goal.id && message.taskId === "t2" && message.reviewTask);
  assert.equal(value.transport!.messages.find(message => message.id === queuedReviewId)?.status, "cancelled");
  assert.equal(reviewMessages.some(message => message.status === "failed" || message.status === "queued"), false);
  assert.equal(reviewMessages.some(message => message.attempts?.some(attempt => attempt.code === "preflight") ?? false), false);
  assert.equal(reviewMessages.filter(message => message.status === "succeeded").length, 1);
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.transport!.messages.some(message => message.workItemId === value.work![0].goal.id && message.text.includes("复核失败")), false);
}));

test("a cancelled execution decision and supplement require supplement handling before review admission", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0, cCalls = 0, t5Calls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedSuccess("supplement handled");
      return timedSuccess("summary");
    }
    if (turn.participantId === c) { cCalls++; return reviewPass(); }
    if (turn.taskId === "t5") {
      t5Calls++;
      if (t5Calls === 1) return safeFailure();
      return timedSuccess("done t5");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === b), 45);
  let value = f.read();
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === b)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: b, messageId: decision.messageId,
    attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "cancel" }, randomUUID(), value.revision);
  await f.drain(3);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 5);
  assert.equal(value.work![0].tasks.find(task => task.id === "t5")!.state, "interrupted");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "FIVE_STEP_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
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
  assert.equal(value.work![0].tasks.find(task => task.id === "t5")!.state, "done");
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.equal(t5Calls, 2);
  assert.equal(cCalls, 0);
  assert.equal(aCalls, 3);
}));

test("a paused supplement wait keeps delegated steps waiting when another review runs", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0, t2Calls = 0;
  let releaseSupp!: () => void;
  const suppGate = new Promise<void>(resolve => releaseSupp = resolve);
  let suppStarted = false;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "t2", request: "do t2", dependsOn: [] },
      ]);
      if (aCalls === 2) { suppStarted = true; await suppGate; return waitResult("still need X"); }
      return timedSuccess(`closing ${aCalls}`);
    }
    if (turn.participantId === c) { cCalls++; return reviewPass(); }
    bCalls++;
    if (turn.taskId === "t2") { t2Calls++; return t2Calls === 1 ? waitResult("need X") : timedSuccess("done t2"); }
    return timedSuccess("done t1");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 3, 45);
  let value = f.read();
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
      text: "FIRST_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
    await waitFor(f, () => suppStarted && (f.read().turns ?? []).some(turn => turn.participantId === a && ["starting", "running"].includes(turn.state)), 40);
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseSupp(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].workSuspendedState, "waiting_user");
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "waiting_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 4);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain(2);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, () => cCalls === 1 && f.read().work![0].tasks.find(task => task.id === "t1")?.state === "done", 45);
  await f.drain(3);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "waiting_user");
  assert.equal(t2Calls, 1);
  assert.equal(bCalls, 2);
  assert.equal(cCalls, 1);
  assert.equal(aCalls, 2);
}));

test("a second supplement after a paused wait forwards the new supplement and reply to the waiting step", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, t2Calls = 0;
  const t2Contexts: string[][] = [];
  let releaseSupp!: () => void;
  const suppGate = new Promise<void>(resolve => releaseSupp = resolve);
  let suppStarted = false;
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "t2", request: "do t2", dependsOn: [] },
      ]);
      if (aCalls === 2) { suppStarted = true; await suppGate; return waitResult("still need X"); }
      if (aCalls === 3) return timedSuccess("ANSWER_TWO");
      return timedSuccess("closing done");
    }
    if (turn.taskId === "t2") {
      t2Calls++;
      if (t2Calls === 1) return waitResult("need X");
      t2Contexts.push(context.messages.map(message => message.text));
      return timedSuccess("done t2");
    }
    return timedSuccess("done t1");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 3, 45);
  let value = f.read();
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
      text: "FIRST_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
    await waitFor(f, () => suppStarted && (f.read().turns ?? []).some(turn => turn.participantId === a && ["starting", "running"].includes(turn.state)), 40);
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseSupp(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "waiting_user");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain(2);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "SECOND_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && t2Calls === 2, 45);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t1")!.state, "done");
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "done");
  assert.equal(value.work![0].supplements!.every(item => item.state === "consumed"), true);
  assert.ok(t2Contexts.length > 0);
  const lastContext = t2Contexts[t2Contexts.length - 1];
  assert.equal(lastContext.some(text => text.includes("SECOND_SUPP")), true);
  assert.equal(lastContext.some(text => text.includes("ANSWER_TWO")), true);
  assert.equal(aCalls, 4);
}));

test("a retired closing billed failure during pause keeps its retirement and allows a fresh closing", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, cCalls = 0;
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  let closingStarted = false;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] }]);
      if (aCalls === 2) { closingStarted = true; await closingGate; return billedFailure(); }
      return timedSuccess("fresh closing");
    }
    if (turn.participantId === b) return timedSuccess("done t1");
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await waitFor(f, () => closingStarted && (f.read().turns ?? []).some(turn => turn.participantId === a && ["starting", "running"].includes(turn.state)), 55);
  let value = f.read();
  const oldClosingId = value.work![0].closingMessageId!;
  assert.ok(oldClosingId);
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
      expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
    value = f.read();
    assert.equal(value.work![0].retiredClosingMessageIds?.includes(oldClosingId), true);
    assert.equal((value.work![0].reviewSnapshots ?? []).length, 0);
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseClosing(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 3);
  assert.equal(value.work![0].retiredClosingMessageIds?.includes(oldClosingId), true);
  assert.notEqual(value.work![0].closingMessageId, oldClosingId);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && cCalls === 1 && aCalls === 3, 45);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t1")!.state, "done");
  assert.notEqual(value.work![0].closingMessageId, oldClosingId);
  assert.ok(value.work![0].closingMessageId);
  assert.equal(cCalls, 1);
  assert.equal(aCalls, 3);
}));

test("a queued task tool continuation is counted once for review admission", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, cCalls = 0, t4Calls = 0;
  const t4Contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess("closing");
    }
    if (turn.participantId === c) { cCalls++; return reviewPass(); }
    if (turn.taskId === "t4") {
      t4Calls++;
      if (t4Calls === 1) return timedToolSuccess("t4 tool", [{ ok: true, marker: "S1_TASK_TOOL" }]);
      t4Contexts.push(context.messages.map(message => message.text));
      return timedSuccess("t4 finished");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  const originalSnapshot = f.api.snapshot.bind(f.api);
  let injected = false;
  f.api.snapshot = async () => {
    if (!injected) {
      const value = f.read();
      const work = value.work?.[0];
      const readResult = value.transport?.messages.find(message => message.runtime === "read-result" && message.status === "queued" && message.taskId === "t4");
      if (work && readResult && t4Calls === 1) {
        injected = true;
        const t1 = work.tasks.find(task => task.id === "t1")!;
        await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: work.goal.id, taskId: "t1",
          expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
      }
    }
    return originalSnapshot();
  };
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
    await until(f, () => injected && cCalls === 1 && t4Calls === 2 && f.read().work![0].goal.state === "ready_for_user", 65);
    await f.drain(3);
  } finally { f.api.snapshot = originalSnapshot; }
  const value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.work![0].tasks.find(task => task.id === "t4")!.state, "done");
  assert.equal(cCalls, 1);
  assert.equal(t4Calls, 2);
  assert.ok(t4Contexts.some(messages => messages.some(text => text.includes("S1_TASK_TOOL"))));
}));

test("a queued review tool continuation is not double counted with its review", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let aCalls = 0, cCalls = 0, dCalls = 0;
  const cContexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "t2", request: "do t2", dependsOn: [] },
      ]);
      return timedSuccess(`closing ${aCalls}`);
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    if (turn.participantId === c) {
      cCalls++;
      if (cCalls === 1) return timedToolSuccess("review tool", [{ ok: true, marker: "S1_REVIEW_TOOL" }]);
      cContexts.push(context.messages.map(message => message.text));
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
      const readResult = value.transport?.messages.find(message => message.runtime === "read-result" && message.status === "queued"
        && message.taskId === "t2" && message.reviewTask);
      if (work && readResult && cCalls === 1) {
        injected = true;
        const t1 = work.tasks.find(task => task.id === "t1")!;
        await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: work.goal.id, taskId: "t1",
          expectedTaskRevision: t1.revision, reviewerParticipantId: d }, randomUUID(), value.revision);
      }
    }
    return originalSnapshot();
  };
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
    await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 4, 45);
    let value = f.read();
    const t2 = value.work![0].tasks.find(task => task.id === "t2")!;
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t2",
      expectedTaskRevision: t2.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
    await until(f, () => injected && cCalls === 2 && dCalls === 1
      && f.read().work![0].tasks.find(task => task.id === "t1")?.state === "done"
      && f.read().work![0].tasks.find(task => task.id === "t2")?.state === "done", 65);
    await f.drain(3);
  } finally { f.api.snapshot = originalSnapshot; }
  const value = f.read();
  assert.equal(value.work![0].goal.state, "ready_for_user");
  assert.equal(cCalls, 2);
  assert.equal(dCalls, 1);
  assert.ok(cContexts.some(messages => messages.some(text => text.includes("S1_REVIEW_TOOL"))));
  assert.equal(aCalls, 3);
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
}));
