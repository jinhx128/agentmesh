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
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-session-closure22-")));
  mkdirSync(root + "/workspace");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  let run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult> = async () => success("ok");
  const executor = new ConversationExecutor(api, { run: input => run(input) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "closure22", primaryCoordination: false,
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

test("handoff continuation preflight failure releases cancelled step dispatch links", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "T2", request: "do t2", dependsOn: [] }]);
      return timedSuccess("continue");
    }
    bCalls++;
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => {
    const work = f.read().work![0];
    return aCalls === 1 && ["t1", "t2"].every(id => work.tasks.find(task => task.id === id)?.state === "ready");
  }, 25);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "invite", participant: { profileId: "direct", name: "D", profile },
    grant: { boundarySequence: value.transport!.messages.length, selectedMessageIds: [] } }, randomUUID(), value.revision);
  value = f.read();
  const d = value.participants.find(participant => participant.name === "D")!.id;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: value.work![0].goal.id, targetParticipantId: d,
    expectedAuthorityRevision: value.work![0].authority.authorityRevision, reason: "handoff" }, randomUUID(), value.revision);
  await f.drain(2);
  value = f.read();
  assert.equal(bCalls, 0);
  assert.equal(value.work![0].goal.state, "waiting_user");
  for (const id of ["t1", "t2"]) {
    const task = value.work![0].tasks.find(item => item.id === id)!;
    assert.equal(task.state, "ready");
    assert.equal(value.work![0].taskInputs![task.id].dispatchMessageId, null);
  }
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: value.work![0].goal.id, targetParticipantId: a,
    expectedAuthorityRevision: value.work![0].authority.authorityRevision, reason: "back" }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => {
    const work = f.read().work![0];
    return bCalls === 2 && work.goal.state === "completed" && ["t1", "t2"].every(id => work.tasks.find(task => task.id === id)?.state === "done");
  }, 45);
  value = f.read();
  assert.equal(bCalls, 2, "each recovered step runs exactly once");
  assert.equal(value.work![0].goal.state, "completed");
  const result = value.transport!.messages.find(message => message.id === value.work![0].resultMessageId);
  assert.equal(result?.status, "succeeded");
  assert.equal(value.work![0].tasks.filter(task => task.id === "t1" || task.id === "t2").every(task => task.state === "done"), true);
}));

test("cancelling a failed supplement decision rolls back the waiting step gate", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "T2", request: "do t2", dependsOn: [] }]);
      return safeFailure();
    }
    if (turn.participantId === b) { bCalls++; return turn.taskId === "t1" ? timedSuccess("done t1") : waitResult("need answer"); }
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].tasks.find(task => task.id === "t1")?.state === "done"
    && f.read().work![0].tasks.find(task => task.id === "t2")?.state === "waiting_user" && bCalls === 2, 40);
  let value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "FAILED_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.messageId === supplement.messageId), 25);
  await f.answer(supplement.messageId!, a, "cancel");
  value = f.read();
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "waiting_user");
  assert.equal(value.work![0].taskInputs!.t2.awaitingSupplement, undefined);
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, () => cCalls === 1 && f.read().work![0].tasks.find(task => task.id === "t1")?.state === "done", 30);
  await f.drain(3);
  assert.equal(bCalls, 2, "the waiting step is not woken by the review");
  assert.equal(f.read().work![0].tasks.find(task => task.id === "t2")!.state, "waiting_user");
}));

test("handoff preflight failure after a failed supplement decision rolls back the waiting step gate", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "T2", request: "do t2", dependsOn: [] }]);
      return safeFailure();
    }
    if (turn.participantId === b) { bCalls++; return turn.taskId === "t1" ? timedSuccess("done t1") : waitResult("need answer"); }
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && bCalls === 2, 40);
  let value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "FAILED_SUPP_HANDOFF", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.messageId === supplement.messageId), 25);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "invite", participant: { profileId: "direct", name: "D", profile },
    grant: { boundarySequence: value.transport!.messages.length, selectedMessageIds: [] } }, randomUUID(), value.revision);
  value = f.read();
  const d = value.participants.find(participant => participant.name === "D")!.id;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: value.work![0].goal.id, targetParticipantId: d,
    expectedAuthorityRevision: value.work![0].authority.authorityRevision, reason: "handoff" }, randomUUID(), value.revision);
  await f.drain(2);
  value = f.read();
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "waiting_user");
  assert.equal(value.work![0].taskInputs!.t2.awaitingSupplement, undefined);
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, () => cCalls === 1 && f.read().work![0].tasks.find(task => task.id === "t1")?.state === "done", 30);
  await f.drain(3);
  assert.equal(bCalls, 2, "the waiting step is not woken by the review");
  assert.equal(f.read().work![0].tasks.find(task => task.id === "t2")!.state, "waiting_user");
}));

test("resuming a paused conversation after a review keeps waiting steps waiting", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "T2", request: "do t2", dependsOn: [] }]);
      return timedSuccess("summary");
    }
    if (turn.participantId === b) { bCalls++; return turn.taskId === "t1" ? timedSuccess("done t1") : waitResult("need answer"); }
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && bCalls === 2, 40);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "pause" }, randomUUID(), value.revision);
  value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "resume" }, randomUUID(), value.revision);
  await until(f, () => cCalls === 1 && f.read().work![0].tasks.find(task => task.id === "t1")?.state === "done", 30);
  await f.drain(3);
  assert.equal(bCalls, 2, "the waiting step keeps waiting after resume");
  assert.equal(f.read().work![0].tasks.find(task => task.id === "t2")!.state, "waiting_user");
}));

test("resuming a paused supplement plus review keeps the waiting step gated", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "T2", request: "do t2", dependsOn: [] }]);
      if (aCalls === 2) return safeFailure();
      return timedSuccess("summary");
    }
    if (turn.participantId === b) { bCalls++; return turn.taskId === "t1" ? timedSuccess("done t1") : waitResult("need answer"); }
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && bCalls === 2, 40);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "pause" }, randomUUID(), value.revision);
  value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "PAUSED_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "resume" }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.messageId === supplement.messageId), 35);
  await f.drain(3);
  value = f.read();
  assert.equal(bCalls, 2, "the waiting step waits for a consumed supplement answer");
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "ready");
  assert.equal(value.work![0].taskInputs!.t2.awaitingSupplement, true);
  await f.answer(supplement.messageId!, a, "cancel");
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "waiting_user");
  await f.drain(3);
  assert.equal(bCalls, 2);
}));

test("supplement replacement can use the closing reserve after the last review passes", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedSuccess("first summary");
      if (aCalls === 3) return safeFailure();
      return timedSuccess("final with supplement");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 6, 45);
  let value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "RESERVE_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.messageId === supplement.messageId), 25);
  value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, () => cCalls === 1 && f.read().work![0].tasks.every(task => task.state === "done") && f.read().work![0].goal.budget.chargedCalls === 7, 35);
  await f.answer(supplement.messageId!, a, "replace");
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].supplements![0].state === "consumed", 35);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(aCalls, 4);
}));

test("review replacement ignores a queued supplement retry", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedSuccess("first summary");
      if (aCalls === 3) return safeFailure();
      return timedSuccess("final with supplement");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    cCalls++; return cCalls === 1 ? safeFailure() : reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 6, 45);
  let value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "RETRY_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.messageId === supplement.messageId), 25);
  value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await f.answer(supplement.messageId!, a, "replace");
  await until(f, async () => {
    const shown = await f.client.show(f.workspaceId, f.conversationId);
    return shown.sessionDecisions?.some(item => item.participantId === c) ?? false;
  }, 35);
  value = f.read();
  const reviewDecision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === c)!;
  await f.answer(reviewDecision.messageId, c, "replace");
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].supplements![0].state === "consumed", 45);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(cCalls, 2);
}));

test("a review awaiting a safe failure decision counts against further review admission", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, cCalls = 0, dCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess("summary");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    if (turn.participantId === c) { cCalls++; return safeFailure(); }
    dCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 6, 45);
  let value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === c), 30);
  value = f.read();
  const t2 = value.work![0].tasks.find(task => task.id === "t2")!;
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t2",
    expectedTaskRevision: t2.revision, reviewerParticipantId: d }, randomUUID(), value.revision), /WORK_BUDGET_EXHAUSTED/);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t1")!.state, "in_review");
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "done");
  assert.equal(dCalls, 0);
  assert.equal(cCalls, 1);
}));

test("multiple pending reviews reserve every remaining non-closing call before a supplement", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  const taskIds = ["t1", "t2", "t3"];
  let aCalls = 0, cCalls = 0, dCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      contexts.push(context.messages.map(message => message.text));
      return timedSuccess("final with supplement");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    if (turn.participantId === c) { cCalls++; return reviewPass(); }
    dCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 5, 45);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "TWO_REVIEWS_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  value = f.read();
  const t2 = value.work![0].tasks.find(task => task.id === "t2")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t2",
    expectedTaskRevision: t2.revision, reviewerParticipantId: d }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && cCalls === 1 && dCalls === 1 && f.read().work![0].supplements![0].state === "consumed", 45);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(aCalls, 3);
  const supplementId = value.work![0].supplements![0].messageId;
  assert.ok(contexts.at(-1)!.some(text => text.includes("TWO_REVIEWS_SUPP")));
  assert.equal(value.transport!.messages.find(message => message.id === supplementId)!.status, "succeeded");
}));

test("paused seven-of-eight ready work consumes a submitted supplement on resume", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess(`summary ${aCalls}`);
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 7, 50);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "pause" }, randomUUID(), value.revision);
  value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "PAUSED_RESERVE_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].goal.state, "paused");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "resume" }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].supplements![0].state === "consumed", 45);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(aCalls, 3);
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId!)!.status, "succeeded");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.accept", workItemId: value.work![0].goal.id,
    expectedWorkRevision: value.work![0].goal.revision, expectedResultRevision: value.work![0].resultRevision! }, randomUUID(), value.revision);
  assert.equal(f.read().work![0].goal.state, "completed");
}));

test("paused fully exhausted ready work rejects a supplement and stays acceptable", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess(`summary ${aCalls}`);
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 8, 55);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "pause" }, randomUUID(), value.revision);
  value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "PAUSED_EXHAUSTED_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].goal.state, "paused");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "resume" }, randomUUID(), value.revision);
  await f.drain(5);
  value = f.read();
  assert.equal(value.work![0].goal.state, "ready_for_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId!)!.status, "cancelled");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.accept", workItemId: value.work![0].goal.id,
    expectedWorkRevision: value.work![0].goal.revision, expectedResultRevision: value.work![0].resultRevision! }, randomUUID(), value.revision);
  assert.equal(f.read().work![0].goal.state, "completed");
}));

test("replacing a queued tool closing preserves its confirmed evidence", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedToolSuccess("first closing", [{ ok: true, marker: "MARKER_EVIDENCE_XYZ" }]);
      contexts.push(context.messages.map(message => message.text));
      return timedSuccess("final with evidence");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => {
    const messages = f.read().transport!.messages;
    const read = messages.find(message => message.runtime === "read-result");
    return !!read && read.status === "queued" && f.read().work![0].goal.budget.chargedCalls === 6;
  }, 45);
  let value = f.read();
  const oldEvidence = value.transport!.messages.find(message => message.runtime === "read-result")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "EVIDENCE_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === oldEvidence.id)!.status, "cancelled");
  assert.ok(value.work![0].closingEvidenceIds?.includes(oldEvidence.id));
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].supplements![0].state === "consumed", 40);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
  assert.ok(value.work![0].closingEvidenceIds?.includes(oldEvidence.id));
  assert.ok(contexts.at(-1)!.some(text => text.includes("MARKER_EVIDENCE_XYZ")));
}));

test("handoff of ready-for-user work does not queue an unexecutable closing", () => setup(["A", "B", "D"], async f => {
  const [a, b, d] = f.ids;
  let bCalls = 0, dCalls = 0;
  const dMessages: string[][] = [];
  let aCalls = 0;
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] }]);
      return timedSuccess("summary");
    }
    if (turn.participantId === b) { bCalls++; return timedSuccess("done t1"); }
    dCalls++; dMessages.push(context.messages.map(message => message.text));
    return timedSuccess("independent reply");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 3, 35);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: value.work![0].goal.id, targetParticipantId: d,
    expectedAuthorityRevision: value.work![0].authority.authorityRevision, reason: "handoff" }, randomUUID(), value.revision);
  value = f.read();
  const queuedClosing = value.transport!.messages.some(message => message.workItemId === value.work![0].goal.id && message.internal && message.status === "queued");
  assert.equal(queuedClosing, false);
  const independent = await f.client.send(f.workspaceId, f.conversationId, "independent hello", randomUUID(), [d], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => (f.read().turns ?? []).some(turn => turn.messageId === independent.messageId && turn.state === "succeeded"), 30);
  value = f.read();
  assert.equal(value.work![0].goal.state, "ready_for_user");
  assert.equal(dCalls, 1);
  assert.ok(dMessages[0]!.some(text => text.includes("independent hello")));
}));

test("a billed failure of a retired closing restores its review snapshot and settles failure", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0, cCalls = 0;
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) { await closingGate; return billedFailure(); }
      return timedSuccess("later");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await waitFor(f, () => {
    const work = f.read().work![0];
    return !!work.closingMessageId && (f.read().turns ?? []).some(turn => turn.messageId === work.closingMessageId && ["starting", "running"].includes(turn.state));
  }, 55);
  let value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
      expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
    assert.equal(f.read().work![0].reviewSnapshots?.length, 1);
  } finally { releaseClosing(); }
  await until(f, () => f.read().work![0].goal.state === "failed", 35);
  await f.drain(5);
  value = f.read();
  assert.equal(value.work![0].goal.state, "failed");
  assert.equal(value.work![0].tasks.find(task => task.id === "t1")!.state, "done");
  assert.equal(value.work![0].reviewSnapshots?.length ?? 0, 0);
  assert.equal(cCalls, 0);
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
}));

test("cancelling a supplement while paused restores the pre-supplement ready state", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess(`summary ${aCalls}`);
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 7, 50);
  let value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "CANCEL_PAUSED_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.api.update(f.workspaceId, f.conversationId, current => { scheduleConversationTasks(current); }, "test.schedule");
  value = f.read();
  const closingId = value.work![0].closingMessageId!;
  assert.ok(closingId && value.transport!.messages.find(message => message.id === closingId)!.status === "queued");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "pause" }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "message.cancel", messageId: supplement.messageId! }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === closingId)!.status, "cancelled");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "resume" }, randomUUID(), value.revision);
  await f.drain(5);
  value = f.read();
  assert.equal(value.work![0].goal.state, "ready_for_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
  assert.equal(aCalls, 2);
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.accept", workItemId: value.work![0].goal.id,
    expectedWorkRevision: value.work![0].goal.revision, expectedResultRevision: value.work![0].resultRevision! }, randomUUID(), value.revision);
  assert.equal(f.read().work![0].goal.state, "completed");
}));
