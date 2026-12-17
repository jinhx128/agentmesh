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
const safeFailure = (code = "NATIVE_SESSION_UNAVAILABLE"): ConversationTurnResult => ({ state: "failed", code, text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString(), safeToRetry: true });

interface Setup {
  root: string; api: ReturnType<typeof createConversationApi>; client: ConversationClient; executor: ConversationExecutor;
  workspaceId: string; conversationId: string; ids: string[]; read: () => ReturnType<ReturnType<typeof createConversationApi>["store"]["read"]>;
  drain: (times?: number) => Promise<void>;
  answer: (messageId: string, participantId: string, decision: "replace" | "cancel") => Promise<void>;
  setRun: (run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult>) => void;
}
async function setup(names: string[], body: (f: Setup) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-session-closure20-")));
  mkdirSync(root + "/workspace");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  let run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult> = async () => success("ok");
  const executor = new ConversationExecutor(api, { run: input => run(input) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "closure20", primaryCoordination: false,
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
test("a supplement safe failure keeps a waiting step held until the replacement consumes it", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0, sawAnswer = false;
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] }]);
      if (aCalls === 2) return safeFailure();
      return timedSuccess("coordinator forwarded the answer");
    }
    bCalls++;
    if (bCalls === 1) return waitResult("need answer");
    sawAnswer = context.messages.some(message => message.text.includes("WAIT_ANSWER_XYZ"));
    return sawAnswer ? timedSuccess("resolved with answer") : waitResult("still missing");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && bCalls === 1 && f.read().work![0].tasks.find(task => task.id === "t1")!.state === "waiting_user", 30);
  let value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "WAIT_ANSWER_XYZ", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1, 20);
  await f.drain(4);
  value = f.read();
  assert.equal(bCalls, 1, "the waiting step does not rerun before the supplement is consumed");
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.equal(decision.messageId, supplement.messageId);
  assert.equal(value.work![0].supplements![0].state, "pending");
  await f.answer(decision.messageId, a, "replace");
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 4 && bCalls === 2, 40);
  value = f.read();
  assert.equal(sawAnswer, true);
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.equal(value.work![0].goal.budget.chargedCalls, 5);
}));

test("a handoff with a cancelled supplement source exhausts once and clears the pending record", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  let aCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, ...(id === "t6" ? { reviewerParticipantId: c } : {}), title: id, request: `do ${id}`, dependsOn: [] })));
      return safeFailure();
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    if (turn.participantId === c) { cCalls++; return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } }; }
    return timedSuccess("handoff coordinator");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  let value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "HANDOFF_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await waitFor(f, () => {
    const work = f.read().work![0];
    return work.goal.state === "active" && work.goal.budget.chargedCalls === 7 && work.supplements![0].state === "pending";
  }, 45);
  value = f.read();
  assert.equal(cCalls, 0);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: value.work![0].goal.id, targetParticipantId: d,
    expectedAuthorityRevision: value.work![0].authority.authorityRevision, reason: "handoff" }, randomUUID(), value.revision);
  await f.drain(2);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId!)!.status, "cancelled");
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 1, "the handoff cleanup records one exhaustion");
  await f.drain(4);
  value = f.read();
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 1, "later ticks do not repeat the exhaustion event");
  assert.equal(value.work![0].goal.state, "waiting_user");
}));

test("a handoff with a held step still dispatches review and consumes the supplement", () => setup(["A", "B", "E", "C", "D"], async f => {
  const [a, b, e, c, d] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0, sawAnswer = false;
  let releaseTask1!: () => void;
  const task2Done = new Promise<void>(resolve => releaseTask1 = resolve);
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "task1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "task2", ownerParticipantId: e, title: "T2", request: "do t2", dependsOn: [] }]);
      return safeFailure();
    }
    if (turn.participantId === b) {
      bCalls++;
      if (bCalls === 1) { await task2Done; return waitResult("need input"); }
      sawAnswer = context.messages.some(message => message.text.includes("HANDOFF_ANSWER_XYZ"));
      return timedSuccess("task1 resolved");
    }
    if (turn.participantId === e) { releaseTask1(); return timedSuccess("task2 done"); }
    if (turn.participantId === c) { cCalls++; return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } }; }
    if (turn.participantId === d) return timedSuccess("handoff coordinator completed");
    return timedSuccess("ok");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await waitFor(f, () => {
    const work = f.read().work![0];
    return work.goal.state === "waiting_user" && work.tasks.find(task => task.id === "task1")?.state === "waiting_user" && work.tasks.find(task => task.id === "task2")?.state === "done";
  }, 60);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "HANDOFF_ANSWER_XYZ", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1, 20);
  value = f.read();
  const task2 = value.work![0].tasks.find(task => task.id === "task2")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "task2",
    expectedTaskRevision: task2.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: value.work![0].goal.id, targetParticipantId: d,
    expectedAuthorityRevision: value.work![0].authority.authorityRevision, reason: "handoff" }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && cCalls === 1 && bCalls === 2 && sawAnswer, 60);
  value = f.read();
  const work = value.work![0];
  assert.equal(work.tasks.every(task => task.state === "done"), true);
  assert.equal(work.supplements![0].state, "consumed");
  assert.equal(work.authority.coordinatorParticipantId, d);
  assert.equal(work.goal.budget.chargedCalls, 7);
}));

test("a supplement submitted during a waiting closing choice keeps the choice replaceable", () => setup(["A", "B"], async f => {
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
      return timedSuccess("final with supplement");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1 && f.read().work![0].goal.budget.chargedCalls === 7, 55);
  let value = f.read();
  const closingId = value.work![0].closingMessageId!;
  await f.api.update(f.workspaceId, f.conversationId, current => { current.work![0].goal.state = "waiting_user"; current.work![0].goal.revision++; }, "test.waiting_user");
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "KEEP_CHOICE_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), f.read().revision);
  value = f.read();
  assert.equal(value.work![0].closingMessageId, closingId, "the waiting closing keeps its identity while its decision is pending");
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.answer(decision.messageId, a, "replace");
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 3, 35);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId!)!.status, "succeeded");
  assert.ok(contexts.at(-1)!.some(text => text.includes("KEEP_CHOICE_SUPP")));
}));

test("a review during a running closing ignores its late safe failure", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0, cCalls = 0;
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) { await closingGate; return safeFailure(); }
      return timedSuccess("final after review");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    cCalls++;
    return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await waitFor(f, () => f.read().turns?.some(turn => turn.participantId === a && ["starting", "running"].includes(turn.state)) ?? false, 55);
  let value = f.read();
  const work = value.work![0];
  const closingId = work.closingMessageId!;
  assert.ok(closingId);
  const task1 = work.tasks.find(task => task.id === "t1")!;
  let afterReviewId: string | null | undefined;
  let retired: boolean | undefined;
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: work.goal.id, taskId: "t1",
      expectedTaskRevision: task1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
    value = f.read();
    afterReviewId = value.work![0].closingMessageId;
    retired = value.work![0].retiredClosingMessageIds?.includes(closingId);
  } finally { releaseClosing(); }
  assert.equal(afterReviewId, null);
  assert.equal(retired, true);
  await waitFor(f, () => (f.read().turns ?? []).every(turn => turn.state !== "starting" && turn.state !== "running"), 40);
  value = f.read();
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0, "the retired closing does not create a late decision");
  await until(f, () => f.read().work![0].goal.state === "completed" && cCalls === 1 && aCalls === 3, 45);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.work![0].tasks.every(task => task.state === "done"), true);
}));

test("review is rejected when only one reserve call remains in ready_for_user", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess("first summary");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    cCalls++;
    return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 7, 55);
  let value = f.read();
  const work = value.work![0];
  const task = work.tasks.find(item => item.id === "t1")!;
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: work.goal.id, taskId: "t1",
    expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision), /WORK_BUDGET_EXHAUSTED/);
  value = f.read();
  assert.equal(value.work![0].goal.state, "ready_for_user");
  assert.equal(value.work![0].tasks.find(item => item.id === "t1")!.state, "done");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.accept", workItemId: work.goal.id,
    expectedWorkRevision: value.work![0].goal.revision, expectedResultRevision: value.work![0].resultRevision! }, randomUUID(), value.revision);
  assert.equal(f.read().work![0].goal.state, "completed");
  assert.equal(cCalls, 0);
}));

test("review is rejected while a 7/8 waiting closing choice keeps the reserve", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return safeFailure();
      return timedSuccess("final after replacement");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1 && f.read().work![0].goal.budget.chargedCalls === 7, 55);
  let value = f.read();
  const work = value.work![0];
  const closingId = work.closingMessageId!;
  await f.api.update(f.workspaceId, f.conversationId, current => { current.work![0].goal.state = "waiting_user"; current.work![0].goal.revision++; }, "test.waiting_user");
  value = f.read();
  const task = value.work![0].tasks.find(item => item.id === "t1")!;
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: work.goal.id, taskId: "t1",
    expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision), /WORK_BUDGET_EXHAUSTED/);
  value = f.read();
  assert.equal(value.work![0].closingMessageId, closingId);
  assert.equal(value.work![0].tasks.find(item => item.id === "t1")!.state, "done");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length, 1);
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.answer(decision.messageId, a, "replace");
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 3, 35);
  assert.equal(f.read().work![0].goal.budget.chargedCalls, 8);
}));

test("a review while another step waits still lets a later supplement recover that step", () => setup(["A", "B", "E", "C"], async f => {
  const [a, b, e, c] = f.ids;
  let aCalls = 0, bCalls = 0, eCalls = 0, cCalls = 0, sawAnswer = false;
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "task1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "task2", ownerParticipantId: e, title: "T2", request: "do t2", dependsOn: [] }]);
      if (aCalls === 2) return timedSuccess("coordinator consumed answer");
      return timedSuccess("final closing");
    }
    if (turn.participantId === b) { bCalls++; return timedSuccess("task1 done"); }
    if (turn.participantId === e) {
      eCalls++;
      if (eCalls === 1) return waitResult("need answer");
      sawAnswer = context.messages.some(message => message.text.includes("RECOVER_ANSWER_XYZ"));
      return sawAnswer ? timedSuccess("task2 resolved") : waitResult("still missing");
    }
    cCalls++;
    return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => {
    const work = f.read().work![0];
    return work.goal.state === "waiting_user" && work.tasks.find(task => task.id === "task1")?.state === "done" && work.tasks.find(task => task.id === "task2")?.state === "waiting_user";
  }, 40);
  let value = f.read();
  const task1 = value.work![0].tasks.find(task => task.id === "task1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "task1",
    expectedTaskRevision: task1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, () => cCalls === 1 && f.read().work![0].tasks.find(task => task.id === "task1")!.state === "done", 30);
  value = f.read();
  assert.equal(value.work![0].goal.state, "active");
  assert.equal(value.work![0].tasks.find(task => task.id === "task2")!.state, "waiting_user");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "RECOVER_ANSWER_XYZ", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && eCalls === 2 && aCalls === 3 && sawAnswer, 45);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.equal(bCalls, 1);
  assert.equal(cCalls, 1);
}));

for (const mode of ["waiting", "ready"] as const) test(`withdrawing the supplement cancels its generated queued closing (${mode})`, () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = mode === "ready" ? ["t1", "t2", "t3", "t4", "t5"] : ["t1"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (mode === "waiting") return waitResult("need input");
      return timedSuccess("first summary");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: mode === "ready" }, randomUUID(), f.read().revision);
  await until(f, () => mode === "waiting"
    ? f.read().work![0].goal.state === "waiting_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 3
    : f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 7, 55);
  let value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "CANCEL_QUEUED_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.api.update(f.workspaceId, f.conversationId, current => { scheduleConversationTasks(current); }, "test.schedule");
  value = f.read();
  const closingId = value.work![0].closingMessageId!;
  const queuedClosing = value.transport!.messages.find(message => message.id === closingId)!;
  assert.ok(queuedClosing && queuedClosing.status === "queued" && queuedClosing.inputMessageIds!.includes(supplement.messageId!));
  await f.client.command(f.workspaceId, f.conversationId, { kind: "message.cancel", messageId: supplement.messageId! }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === closingId)!.status, "cancelled");
  assert.equal(value.work![0].closingMessageId, null);
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  assert.equal(value.work![0].goal.state, mode === "waiting" ? "waiting_user" : "ready_for_user");
  await f.drain(3);
  value = f.read();
  assert.equal(aCalls, 2, "the cancelled closing does not spend another call");
  if (mode === "waiting") assert.equal(value.work![0].goal.state, "waiting_user");
  else {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.accept", workItemId: value.work![0].goal.id,
      expectedWorkRevision: value.work![0].goal.revision, expectedResultRevision: value.work![0].resultRevision! }, randomUUID(), value.revision);
    assert.equal(f.read().work![0].goal.state, "completed");
  }
}));

test("a review after submitting a supplement invalidates the supplement rollback state", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      return timedSuccess(`summary ${aCalls}`);
    }
    if (turn.participantId === b) return timedSuccess("b done");
    cCalls++;
    return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 3, 35);
  let value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "ROLLBACK_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  const task = value.work![0].tasks.find(item => item.id === "task-b")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "task-b",
    expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "message.cancel", messageId: supplement.messageId! }, randomUUID(), f.read().revision);
  value = f.read();
  assert.equal(value.work![0].goal.state, "active");
  assert.equal(value.work![0].tasks.find(item => item.id === "task-b")!.state, "in_review");
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && cCalls === 1 && aCalls === 3, 40);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.accept", workItemId: value.work![0].goal.id,
    expectedWorkRevision: value.work![0].goal.revision, expectedResultRevision: value.work![0].resultRevision! }, randomUUID(), value.revision);
  assert.equal(f.read().work![0].goal.state, "completed");
}));

test("review evidence and a second tool receipt both survive a later replacement", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, cCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return timedToolSuccess("closing one", [{ ok: true, marker: "receiptOneXYZ" }]);
      if (aCalls === 3) return timedToolSuccess("closing two", [{ ok: true, marker: "receiptTwoXYZ" }]);
      if (aCalls === 4) return safeFailure();
      contexts.push(context.messages.map(message => message.text));
      return timedSuccess("replayed closing");
    }
    if (turn.participantId === b) return timedSuccess("b done");
    cCalls++;
    return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().transport!.messages.some(message => message.runtime === "read-result" && message.status === "queued"), 30);
  let value = f.read();
  const task = value.work![0].tasks.find(item => item.id === "task-b")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "task-b",
    expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, () => {
    const readResults = f.read().transport!.messages.filter(message => message.runtime === "read-result");
    return readResults.length >= 2 && readResults.at(-1)!.status === "queued";
  }, 35);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1, 20);
  value = f.read();
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.answer(decision.messageId, a, "replace");
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 5, 35);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 6);
  const last = contexts.at(-1)!;
  assert.ok(last.some(text => text.includes("receiptOneXYZ")), "review evidence survives the later tool replacement");
  assert.ok(last.some(text => text.includes("receiptTwoXYZ")), "the second tool receipt survives replacement");
  assert.equal(cCalls, 1);
}));

test("a fully exhausted ready_for_user result stays acceptable after a supplement", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess("final summary at eight");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 8, 55);
  let value = f.read();
  const resultRevision = value.work![0].resultRevision!;
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "TOO_LATE_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].goal.state, "ready_for_user");
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  assert.equal(value.work![0].resultRevision, resultRevision);
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId!)!.status, "cancelled");
  await f.drain(2);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.accept", workItemId: value.work![0].goal.id,
    expectedWorkRevision: value.work![0].goal.revision, expectedResultRevision: value.work![0].resultRevision! }, randomUUID(), value.revision);
  assert.equal(f.read().work![0].goal.state, "completed");
}));

test("a review and a supplement within the last non-closing call run review before closing", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, cCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedToolSuccess("closing tool", [{ ok: true, marker: "orderReceiptXYZ" }]);
      if (aCalls === 3) return safeFailure();
      contexts.push(context.messages.map(message => message.text));
      return timedSuccess("final with supplement");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    cCalls++;
    return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1 && f.read().work![0].goal.budget.chargedCalls === 6, 45);
  let value = f.read();
  const task = value.work![0].tasks.find(item => item.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "ORDER_SUPP_XYZ", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 4 && cCalls === 1, 45);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.work![0].supplements![0].state, "consumed");
  const last = contexts.at(-1)!;
  assert.ok(last.some(text => text.includes("ORDER_SUPP_XYZ")));
  assert.ok(last.some(text => text.includes("orderReceiptXYZ")));
}));

test("explicit resume keeps a cancelled closing decision's tool receipt", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return timedToolSuccess("closing tool", [{ ok: true, marker: "resumeReceiptXYZ" }]);
      if (aCalls === 3) return safeFailure();
      contexts.push(context.messages.map(message => message.text));
      return timedSuccess("resumed closing");
    }
    return timedSuccess("b done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1, 35);
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.answer(decision.messageId, a, "cancel");
  let value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 4, 35);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 4);
  assert.ok(contexts.at(-1)!.some(text => text.includes("resumeReceiptXYZ")), "the resumed closing carries the confirmed tool receipt");
}));
