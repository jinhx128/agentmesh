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
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-session-closure23-")));
  mkdirSync(root + "/workspace");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  let run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult> = async () => success("ok");
  const executor = new ConversationExecutor(api, { run: input => run(input) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "closure23", primaryCoordination: false,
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

const cancelled = (): ConversationTurnResult => ({ state: "cancelled", code: null, text: "", unspawned: false,
  startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });

test("handoff with a queued step does not create a coordinator continuation before the tail closing", () => setup(["A", "B", "D"], async f => {
  const [a, b, d] = f.ids;
  let aCalls = 0, bCalls = 0, dCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "T2", request: "do t2", dependsOn: [] }]);
      return timedSuccess("summary");
    }
    if (turn.participantId === b) { bCalls++; return timedSuccess(`done ${turn.taskId}`); }
    dCalls++; return timedSuccess("handoff closing");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => bCalls === 1 && f.read().work![0].tasks.find(task => task.id === "t1")?.state === "done"
    && f.read().transport!.messages.some(message => message.taskId === "t2" && message.status === "queued"), 45);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: value.work![0].goal.id, targetParticipantId: d,
    expectedAuthorityRevision: value.work![0].authority.authorityRevision, reason: "handoff" }, randomUUID(), value.revision);
  value = f.read();
  const oldContinuation = value.transport!.messages.find(message => message.workItemId === value.work![0].goal.id && message.internal && !message.taskId && message.status === "queued");
  assert.equal(oldContinuation, undefined);
  await until(f, () => {
    const work = f.read().work![0];
    return bCalls === 2 && work.goal.state === "completed" && ["t1", "t2"].every(id => work.tasks.find(task => task.id === id)?.state === "done");
  }, 50);
  assert.equal(dCalls, 1);
}));

test("resuming a paused conversation with a queued step promotes a valid tail closing", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "T2", request: "do t2", dependsOn: [] }]);
      return timedSuccess("summary");
    }
    bCalls++; return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => bCalls === 1 && f.read().work![0].tasks.find(task => task.id === "t1")?.state === "done"
    && f.read().transport!.messages.some(message => message.taskId === "t2" && message.status === "queued"), 45);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "pause" }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "resume" }, randomUUID(), value.revision);
  await until(f, () => {
    const work = f.read().work![0];
    return bCalls === 2 && work.goal.state === "completed" && ["t1", "t2"].every(id => work.tasks.find(task => task.id === id)?.state === "done");
  }, 50);
  value = f.read();
  assert.equal(bCalls, 2);
  assert.equal(aCalls, 2);
}));

test("supplement source preflight failure after handoff settles delivery and waiting gate", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "T2", request: "do t2", dependsOn: [] }]);
      return timedSuccess("later");
    }
    bCalls++; return turn.taskId === "t1" ? timedSuccess("done t1") : waitResult("need answer");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && bCalls === 2, 40);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "invite", participant: { profileId: "direct", name: "D", profile },
    grant: { boundarySequence: value.transport!.messages.length, selectedMessageIds: [] } }, randomUUID(), value.revision);
  value = f.read();
  const d = value.participants.find(participant => participant.name === "D")!.id;
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "PRE_DISPATCH_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: value.work![0].goal.id, targetParticipantId: d,
    expectedAuthorityRevision: value.work![0].authority.authorityRevision, reason: "handoff" }, randomUUID(), value.revision);
  await f.drain(6);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 3);
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "waiting_user");
  assert.equal(value.work![0].taskInputs!.t2.awaitingSupplement, undefined);
  const source = value.transport!.messages.find(message => message.id === supplement.messageId!)!;
  assert.equal(source.status, "failed");
  assert.equal(source.attempts?.at(-1)?.code, "HISTORY_SCOPE_DENIED");
}));

test("a review that completes while a waiting step remains converges the goal to waiting_user", () => setup(["A", "B", "C"], async f => {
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
  await until(f, () => cCalls === 1 && f.read().work![0].goal.state === "waiting_user", 35);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "waiting_user");
  assert.equal(bCalls, 2);
}));

test("a resumed continuation with only waiting steps converges the goal to waiting_user", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "T2", request: "do t2", dependsOn: [] }]);
      return timedSuccess("resumed");
    }
    bCalls++; return turn.taskId === "t1" ? timedSuccess("done t1") : waitResult("need answer");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && bCalls === 2, 40);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => aCalls === 2 && f.read().work![0].goal.state === "waiting_user", 35);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "waiting_user");
  assert.equal(bCalls, 2);
}));

test("a preassigned review is counted before its dispatch message exists", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0, cCalls = 0, dCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, ...(id === "t5" ? { reviewerParticipantId: d } : {}), title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess("summary");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    if (turn.participantId === c) { cCalls++; return reviewPass(); }
    dCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => {
    const work = f.read().work![0];
    return work.tasks.find(task => task.id === "t5")?.state === "in_review" && work.goal.budget.chargedCalls === 6;
  }, 50);
  let value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision), /WORK_BUDGET_EXHAUSTED/);
  assert.equal(cCalls, 0);
  await until(f, () => dCalls === 1 && f.read().work![0].goal.state === "ready_for_user", 40);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.work![0].tasks.find(task => task.id === "t5")!.state, "done");
}));

test("a queued review after pause and resume does not get displaced by a continuation", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  const taskIds = ["t1", "t2", "t3"];
  let aCalls = 0, cCalls = 0, dCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess("summary");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    if (turn.participantId === c) { cCalls++; return reviewPass(); }
    dCalls++; return dCalls === 1 ? safeFailure() : reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 5, 45);
  let value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  value = f.read();
  const t2 = value.work![0].tasks.find(task => task.id === "t2")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t2",
    expectedTaskRevision: t2.revision, reviewerParticipantId: d }, randomUUID(), value.revision);
  await waitFor(f, () => {
    const work = f.read().work![0];
    return cCalls === 1 && work.tasks.find(task => task.id === "t1")?.state === "done" && work.goal.budget.chargedCalls === 6;
  }, 50);
  value = f.read();
  const dMessage = value.work![0].taskInputs!.t2.dispatchMessageId!;
  assert.equal(value.transport!.messages.find(message => message.id === dMessage)!.status, "queued");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "pause" }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "resume" }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.messageId === dMessage), 35);
  await f.drain(2);
  value = f.read();
  assert.equal(aCalls, 2, "no extra coordinator continuation runs");
  assert.equal(value.work![0].goal.state, "active");
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "in_review");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length, 1);
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.answer(dMessage, d, "replace");
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && dCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 8, 40);
  assert.equal(f.read().work![0].tasks.find(task => task.id === "t2")!.state, "done");
}));

test("a second supplement waits for the pending supplement decision instead of exhausting budget", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedSuccess("first summary");
      if (aCalls === 3) return safeFailure();
      return timedSuccess("final with both supplements");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 6, 45);
  let value = f.read();
  const first = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "FIRST_PENDING_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.messageId === first.messageId), 25);
  value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, () => cCalls === 1 && f.read().work![0].tasks.every(task => task.state === "done") && f.read().work![0].goal.budget.chargedCalls === 7, 35);
  value = f.read();
  const second = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "SECOND_PENDING_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain(3);
  value = f.read();
  assert.equal(value.work![0].goal.state, "active");
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length, 1);
  assert.ok(value.work![0].supplements!.every(item => item.state === "pending"));
  await f.answer(first.messageId!, a, "replace");
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].supplements!.every(item => item.state === "consumed"), 40);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.transport!.messages.find(message => message.id === first.messageId!)!.status, "succeeded");
  assert.notEqual(value.transport!.messages.find(message => message.id === second.messageId!)!.status, "queued");
}));

test("a cancelled retired closing restores its snapshot before pausing", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0, cCalls = 0;
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) { await closingGate; return cancelled(); }
      return timedSuccess("fresh closing");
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
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "pause" }, randomUUID(), value.revision);
  } finally { releaseClosing(); }
  await until(f, () => f.read().state === "paused" && f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t1")!.state, "done");
  assert.equal(value.work![0].reviewSnapshots?.length ?? 0, 0);
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "resume" }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed", 40);
  assert.equal(f.read().work![0].goal.budget.chargedCalls, 8);
  assert.equal(cCalls, 0);
}));

test("a cancelled retired closing after work pause restores its snapshot", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0, cCalls = 0;
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) { await closingGate; return cancelled(); }
      return timedSuccess("fresh closing");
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
  const t1Dispatch = value.work![0].taskInputs!.t1.dispatchMessageId;
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
      expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseClosing(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t1")!.state, "done");
  assert.equal(value.work![0].reviewSnapshots?.length ?? 0, 0);
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
  assert.equal(value.work![0].taskInputs!.t1.dispatchMessageId, t1Dispatch);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed", 40);
  assert.equal(f.read().work![0].goal.budget.chargedCalls, 8);
  assert.equal(cCalls, 0);
}));

test("work-level pause preserves an exhausted ready result across supplements", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId !== a) return timedSuccess(`done ${turn.taskId}`);
    if (!turn.workItemId) return timedSuccess("independent reply");
    aCalls++;
    if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
    return timedSuccess(`summary ${aCalls}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 8, 55);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "WORK_PAUSED_EXHAUSTED", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId!)!.status, "cancelled");
  const independent = await f.client.send(f.workspaceId, f.conversationId, "independent after pause", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => (f.read().turns ?? []).some(turn => turn.messageId === independent.messageId && turn.state === "succeeded"), 30);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain(3);
  value = f.read();
  assert.equal(value.work![0].goal.state, "ready_for_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(aCalls, 2);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.accept", workItemId: value.work![0].goal.id,
    expectedWorkRevision: value.work![0].goal.revision, expectedResultRevision: value.work![0].resultRevision! }, randomUUID(), value.revision);
  assert.equal(f.read().work![0].goal.state, "completed");
}));

test("work-level pause and withdrawal restores a seven-of-eight ready result without another call", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId !== a) return timedSuccess(`done ${turn.taskId}`);
    aCalls++;
    if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
    return timedSuccess(`summary ${aCalls}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 7, 50);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "WORK_PAUSED_WITHDRAW", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "message.cancel", messageId: supplement.messageId! }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain(4);
  value = f.read();
  assert.equal(value.work![0].goal.state, "ready_for_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
  assert.equal(aCalls, 2);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.accept", workItemId: value.work![0].goal.id,
    expectedWorkRevision: value.work![0].goal.revision, expectedResultRevision: value.work![0].resultRevision! }, randomUUID(), value.revision);
  assert.equal(f.read().work![0].goal.state, "completed");
}));

test("answering a queued review replacement then supplement replacement stays within budget", () => setup(["A", "B", "C"], async f => {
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
    text: "REVERSE_ORDER_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.messageId === supplement.messageId), 25);
  value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === c), 30);
  value = f.read();
  const shown = await f.client.show(f.workspaceId, f.conversationId);
  const reviewDecision = shown.sessionDecisions!.find(item => item.participantId === c)!;
  const supplementDecision = shown.sessionDecisions!.find(item => item.messageId === supplement.messageId)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: c, messageId: reviewDecision.messageId,
    attemptId: reviewDecision.attemptId, expectedEpoch: reviewDecision.epoch, decision: "replace" }, randomUUID(), f.read().revision);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === reviewDecision.messageId)!.status, "queued");
  assert.equal(value.work![0].goal.budget.chargedCalls, 6);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: a, messageId: supplementDecision.messageId,
    attemptId: supplementDecision.attemptId, expectedEpoch: supplementDecision.epoch, decision: "replace" }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].supplements![0].state === "consumed", 45);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(cCalls, 2);
  assert.equal(value.work![0].tasks.find(task => task.id === "t1")!.state, "done");
}));
