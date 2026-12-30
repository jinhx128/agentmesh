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
import { scheduleConversationTasks } from "../packages/runtime/src/conversations/delegation.js";
import { setupClosure, type Setup, waitForCondition, waitUntil, workPauseSurvivesConversationCycle } from "./helpers/session-decision-closure.js";
import { groupedScenarios } from "./helpers/grouped-tests.js";

const profile = { toolId: "codex-cli", model: "test", reasoningEffort: "none" };
const success = (text: string, actions: any[] = []): ConversationTurnResult => ({ state: "succeeded", code: null, text,
  unspawned: false, startedAt: null, endedAt: null, ...(actions.length ? { workOutput: { text, disposition: "done" as const, actions } } : {}) });
const waitResult = (text = "need input"): ConversationTurnResult => ({ ...success(text), workOutput: { text, disposition: "wait" as const, actions: [] } });
const timedSuccess = (text: string, actions: any[] = []): ConversationTurnResult => ({ ...success(text, actions), startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
const timedToolSuccess = (text = "read", toolResults: unknown[] = [{ ok: true }]): ConversationTurnResult => ({ ...timedSuccess(text), toolResults });
const billedFailure = (code = "PROVIDER_ERROR"): ConversationTurnResult => ({ state: "failed", code, text: "", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
const safeFailure = (code = "NATIVE_SESSION_UNAVAILABLE"): ConversationTurnResult => ({ state: "failed", code, text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString(), safeToRetry: true });

type ClosurePredicate = () => boolean | undefined | Promise<boolean | undefined>;
const setup = (names: string[], body: (f: Setup) => Promise<void>) => setupClosure(25, names, body);
const until = (f: Setup, predicate: ClosurePredicate, rounds = 45) => waitUntil(f, predicate, rounds);
const waitFor = (f: Setup, predicate: ClosurePredicate, rounds = 60) => waitForCondition(f, predicate, rounds);

const reviewPass = (): ConversationTurnResult => ({ ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } });

const cancelled = (): ConversationTurnResult => ({ state: "cancelled", code: null, text: "", unspawned: false,
  startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });

test("conversation session decision closure round25 scenarios", groupedScenarios([
  ["work pause during an already paused conversation stays paused after conversation resume", () => setup(["A", "B"], workPauseSurvivesConversationCycle("conversation-first", { timedSuccess }))],
  ["overlapping work and conversation pause keeps the work paused after conversation resume", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  let releaseB!: () => void;
  const bGate = new Promise<void>(resolve => releaseB = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "T2", request: "do t2", dependsOn: [] }]);
      return timedSuccess("summary");
    }
    bCalls++;
    if (bCalls === 1) { await bGate; return cancelled(); }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await waitFor(f, () => bCalls === 1 && (f.read().turns ?? []).some(turn => turn.participantId === b && ["starting", "running"].includes(turn.state)), 35);
  let value = f.read();
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "pause" }, randomUUID(), value.revision);
  } finally { releaseB(); }
  await until(f, () => f.read().state === "paused" && f.read().work![0].goal.state === "paused", 40);
  value = f.read();
  assert.equal(value.work![0].workSuspendedState, "active");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "resume" }, randomUUID(), value.revision);
  await f.drain(3);
  value = f.read();
  assert.equal(value.work![0].goal.state, "paused");
  assert.equal(bCalls, 1);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && bCalls === 3, 40);
})],
  ["a review added during work pause runs after work resume", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2"];
  let aCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess(`summary ${aCalls}`);
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 4, 40);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].workSuspendedState, "active");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && cCalls === 1, 40);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 6);
  assert.equal(value.work![0].tasks.find(task => task.id === "t1")!.state, "done");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.accept", workItemId: value.work![0].goal.id,
    expectedWorkRevision: value.work![0].goal.revision, expectedResultRevision: value.work![0].resultRevision! }, randomUUID(), value.revision);
  assert.equal(f.read().work![0].goal.state, "completed");
})],
  ["cancelling a review decision during work pause preserves the paused state", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2"];
  let aCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess(`summary ${aCalls}`);
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    cCalls++; return safeFailure();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 4, 40);
  let value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === c), 30);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === c)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: c, messageId: decision.messageId,
    attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "cancel" }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].goal.state, "paused");
  assert.equal(value.work![0].workSuspendedState, "waiting_user");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "SUPP_AFTER_PAUSED_CANCEL", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain(5);
  value = f.read();
  assert.equal(value.work![0].goal.state, "paused");
  assert.equal(cCalls, 1);
  assert.equal(aCalls, 2);
})],
  ["cancelling a review with a pending supplement waits at four-of-eight", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2"];
  let aCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedSuccess("first summary");
      return timedSuccess("later");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    cCalls++; return safeFailure();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 4, 40);
  let value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === c), 30);
  value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "FOUR_OF_EIGHT_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === c)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: c, messageId: decision.messageId,
    attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "cancel" }, randomUUID(), value.revision);
  await f.drain(5);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 4);
  assert.equal(cCalls, 1);
  assert.equal(value.work![0].supplements![0].state, "pending");
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId!)!.status, "queued");
})],
  ["a waiting step with an intermediate result is counted for review admission", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess("summary");
    }
    if (turn.participantId === b) {
      bCalls++;
      if (turn.taskId === "t4") return waitResult("need detail");
      return timedSuccess(`done ${turn.taskId}`);
    }
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => {
    const work = f.read().work![0];
    return work.tasks.find(task => task.id === "t4")?.state === "waiting_user" && work.goal.budget.chargedCalls === 5;
  }, 45);
  let value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "RESTART_T4_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision), /WORK_BUDGET_EXHAUSTED/);
  assert.equal(cCalls, 0);
  assert.equal(supplement.messageId !== undefined, true);
  await f.drain(5);
})],
  ["a parent step waiting on a child counts both executions for review admission", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess("summary");
    }
    if (turn.participantId === b) {
      bCalls++;
      if (turn.taskId === "t4") return { ...timedSuccess("delegate child", [{ kind: "task.delegate", id: "t5", ownerParticipantId: b, title: "T5", request: "do child", dependsOn: [] }]),
        workOutput: { text: "delegate child", disposition: "done" as const, actions: [{ kind: "task.delegate" as const, id: "t5", ownerParticipantId: b, title: "T5", request: "do child", dependsOn: [] }] } };
      return timedSuccess(`done ${turn.taskId}`);
    }
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => {
    const work = f.read().work![0];
    return work.tasks.find(task => task.id === "t4")?.state === "waiting_dependency" && !!work.tasks.find(task => task.id === "t5")
      && work.goal.budget.chargedCalls === 5;
  }, 45);
  let value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision), /WORK_BUDGET_EXHAUSTED/);
  assert.equal(cCalls, 0);
})],
  ["a queued dependent task is not displaced by a resume continuation", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0, aReviews = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, ...(id === "t5" ? { reviewerParticipantId: a } : {}), title: id, request: `do ${id}`, dependsOn: id === "t5" ? ["t4"] : [] })));
      if (turn.reviewTask) { aReviews++; return reviewPass(); }
      return timedSuccess("summary");
    }
    bCalls++; return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => {
    const work = f.read().work![0];
    return work.tasks.find(task => task.id === "t4")?.state === "done" && work.tasks.find(task => task.id === "t5")?.state === "waiting_dependency"
      && work.goal.budget.chargedCalls === 5;
  }, 45);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aReviews === 1 && bCalls === 5, 45);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.work![0].tasks.find(task => task.id === "t5")!.state, "done");
})],
  ["an interrupted step is not displaced by a resume continuation", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0, bCalls = 0;
  let releaseTask!: () => void;
  const taskGate = new Promise<void>(resolve => releaseTask = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess("summary");
    }
    bCalls++;
    if (turn.taskId === "t5" && bCalls === 5) { await taskGate; return cancelled(); }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await waitFor(f, () => bCalls === 5 && (f.read().turns ?? []).some(turn => turn.taskId === "t5" && ["starting", "running"].includes(turn.state)), 45);
  let value = f.read();
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseTask(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t5")!.state, "interrupted");
  assert.equal(value.work![0].goal.budget.chargedCalls, 6);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].tasks.find(task => task.id === "t5")?.state === "done", 45);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(bCalls, 6);
  assert.equal(aCalls, 2);
})],
  ["a cancelled ordinary closing releases its identity and consumes a pending supplement after resume", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) { await closingGate; return cancelled(); }
      return timedSuccess("fresh closing with supplement");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await waitFor(f, () => {
    const work = f.read().work![0];
    return !!work.closingMessageId && (f.read().turns ?? []).some(turn => turn.messageId === work.closingMessageId && ["starting", "running"].includes(turn.state));
  }, 55);
  let value = f.read();
  const oldClosing = value.work![0].closingMessageId!;
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
      text: "ORDINARY_CLOSING_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseClosing(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].closingMessageId, null);
  assert.notEqual(value.work![0].closingMessageId, oldClosing);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && f.read().work![0].supplements![0].state === "consumed", 40);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
})],
  ["an exhausted paused work rejects a supplement and resumes to waiting_user", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  let aCalls = 0;
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      await closingGate; return cancelled();
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await waitFor(f, () => {
    const work = f.read().work![0];
    return !!work.closingMessageId && (f.read().turns ?? []).some(turn => turn.messageId === work.closingMessageId && ["starting", "running"].includes(turn.state)) && work.goal.budget.chargedCalls === 8;
  }, 55);
  let value = f.read();
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseClosing(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.work![0].workSuspendedState, "active");
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "EXHAUSTED_PAUSED_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId!)!.status, "cancelled");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain(2);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
})],
  ["a second work review cannot overtake an earlier work's queued coordinator message", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, cCalls = 0, dCalls = 0, aReviewCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (turn.reviewTask) { aReviewCalls++; return reviewPass(); }
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess("summary");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    if (turn.participantId === c) { cCalls++; return safeFailure(); }
    dCalls++;
    if (dCalls === 1) return timedSuccess("delegate second", [{ kind: "task.delegate", id: "s1", ownerParticipantId: b, reviewerParticipantId: a, title: "S1", request: "do s1", dependsOn: [] }]);
    return timedSuccess("second summary");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "first", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 6, 45);
  let value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === c), 30);
  value = f.read();
  const firstWorkId = value.work![0].goal.id;
  await f.api.update(f.workspaceId, f.conversationId, draft => {
    const work = draft.work!.find(item => item.goal.id === firstWorkId)!;
    assert.equal(work.goal.state, "active");
    assert.equal(work.goal.budget.chargedCalls, 6);
    draft.transport!.messages.push({ id: randomUUID(), sequence: draft.transport!.messages.length + 1, text: "first work continuation",
      addressedParticipantIds: [a], effectiveParticipantIds: [a], primaryRevision: draft.primaryRevision, status: "queued", internal: true,
      workItemId: firstWorkId, createdAt: new Date().toISOString(), inputMessageIds: [] });
  }, "test.inject_continuation");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "second", participantIds: [d], requireAcceptance: true }, randomUUID(), f.read().revision);
  await f.drain(4);
  value = f.read();
  const secondWork = value.work!.find(work => work.goal.id !== firstWorkId)!;
  assert.equal(secondWork.tasks.find(task => task.id === "s1")!.state, "in_review");
  assert.equal(aReviewCalls, 0, "the second work review must stay behind the first work's earlier A message");
  const firstWork = value.work!.find(work => work.goal.id === firstWorkId)!;
  assert.equal(firstWork.goal.state, "active");
  assert.equal(value.transport!.messages.some(message => message.workItemId === firstWorkId && message.internal && !message.taskId && message.status === "queued"), true);
  assert.equal(value.transport!.messages.some(message => message.workItemId === secondWork.goal.id && message.taskId === "s1" && message.reviewTask && message.status === "queued"), true);
})],
  ["a running execution step does not block a review admitted during the run", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0, cCalls = 0, runningStarted = false;
  let releaseRun!: () => void;
  const runGate = new Promise<void>(resolve => releaseRun = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess("summary");
    }
    if (turn.participantId === b) {
      if (turn.taskId === "t5" && !runningStarted) { runningStarted = true; await runGate; }
      return timedSuccess(`done ${turn.taskId}`);
    }
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await waitFor(f, () => runningStarted && f.read().work![0].goal.budget.chargedCalls === 6, 50);
  let value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t5")!.state, "running");
  try {
    const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
      expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  } finally { releaseRun(); }
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 8, 45);
  value = f.read();
  assert.equal(cCalls, 1);
  assert.equal(value.work![0].tasks.find(task => task.id === "t5")!.state, "done");
})],
  ["a waiting work with a cancelled review does not block an independent coordinator message", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (!turn.workItemId) return timedSuccess("independent reply");
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess(`summary ${aCalls}`);
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    cCalls++; return safeFailure();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 6, 45);
  let value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === c), 30);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "WAITING_WORK_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === c)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: c, messageId: decision.messageId,
    attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "cancel" }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  const independent = await f.client.send(f.workspaceId, f.conversationId, "independent during waiting", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => (f.read().turns ?? []).some(turn => turn.messageId === independent.messageId && turn.state === "succeeded"), 30);
  assert.equal(f.read().work![0].goal.state, "waiting_user");
  assert.equal(cCalls, 1);
})],
  ["paused work queued step does not block an independent member message", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2"];
  let aCalls = 0, bCalls = 0, bIndependent = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess("summary");
    }
    if (!turn.workItemId) { bIndependent++; return timedSuccess("independent reply"); }
    bCalls++; return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => bCalls === 1 && f.read().work![0].tasks.find(task => task.id === "t1")?.state === "done"
    && f.read().transport!.messages.some(message => message.taskId === "t2" && message.status === "queued"), 35);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  const independent = await f.client.send(f.workspaceId, f.conversationId, "independent for B", randomUUID(), [b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => (f.read().turns ?? []).some(turn => turn.messageId === independent.messageId && turn.state === "succeeded"), 30);
  value = f.read();
  assert.equal(bIndependent, 1);
  assert.equal(value.work![0].goal.state, "paused");
  assert.equal(value.transport!.messages.some(message => message.taskId === "t2" && message.status === "queued"), true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && bCalls === 2, 35);
})],
]));
