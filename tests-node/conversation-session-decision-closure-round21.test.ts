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
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-session-closure21-")));
  mkdirSync(root + "/workspace");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  let run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult> = async () => success("ok");
  const executor = new ConversationExecutor(api, { run: input => run(input) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "closure21", primaryCoordination: false,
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

test("work cancel settles after a retired closing finishes successfully", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) { await closingGate; return timedSuccess("late closing success"); }
      return timedSuccess("later");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await waitFor(f, () => {
    const work = f.read().work![0];
    return !!work.closingMessageId && (f.read().turns ?? []).some(turn => turn.messageId === work.closingMessageId && ["starting", "running"].includes(turn.state));
  }, 55);
  let value = f.read();
  const task = value.work![0].tasks.find(item => item.id === "t1")!;
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
      expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "cancel",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseClosing(); }
  await until(f, () => f.read().work![0].goal.state === "cancelled" && !f.read().work![0].pendingControl, 35);
  assert.equal(f.read().work![0].goal.state, "cancelled");
}));

test("conversation pause settles after a retired closing safe failure", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) { await closingGate; return safeFailure(); }
      return timedSuccess("later");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await waitFor(f, () => {
    const work = f.read().work![0];
    return !!work.closingMessageId && (f.read().turns ?? []).some(turn => turn.messageId === work.closingMessageId && ["starting", "running"].includes(turn.state));
  }, 55);
  let value = f.read();
  const task = value.work![0].tasks.find(item => item.id === "t1")!;
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
      expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "pause" }, randomUUID(), value.revision);
  } finally { releaseClosing(); }
  await until(f, () => f.read().state === "paused" && !f.read().pendingControl && f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.state, "paused");
  assert.equal(value.work![0].goal.state, "paused");
}));

test("a supplement submitted before a step wait receipt keeps that step held", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0, sawAnswer = false;
  let releaseB!: () => void;
  const bGate = new Promise<void>(resolve => releaseB = resolve);
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] }]);
      if (aCalls === 2) return safeFailure();
      if (aCalls === 3) return timedSuccess("coordinator forwarded the answer");
      return timedSuccess("final closing");
    }
    bCalls++;
    if (bCalls === 1) { await bGate; return waitResult("need answer"); }
    sawAnswer = context.messages.some(message => message.text.includes("EARLY_ANSWER_XYZ"));
    return sawAnswer ? timedSuccess("resolved with answer") : waitResult("still missing");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await waitFor(f, () => (f.read().turns ?? []).some(turn => turn.participantId === b && turn.taskId === "t1" && ["starting", "running"].includes(turn.state)), 40);
  let value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "EARLY_ANSWER_XYZ", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  releaseB();
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1, 30);
  await f.drain(4);
  value = f.read();
  assert.equal(bCalls, 1, "the step does not rerun before the supplement is consumed");
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.equal(decision.messageId, supplement.messageId);
  await f.answer(decision.messageId, a, "replace");
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 4 && bCalls === 2 && sawAnswer, 40);
  value = f.read();
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.equal(value.work![0].goal.budget.chargedCalls, 5);
}));

test("a handoff continuation denied history fails once into a stable waiting state", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, dCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] }]);
      return safeFailure();
    }
    if (turn.participantId === b) return waitResult("need input");
    dCalls++;
    return timedSuccess("invited coordinator");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].tasks.find(task => task.id === "t1")?.state === "waiting_user", 35);
  let value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "DENIED_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1, 25);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "invite", participant: { profileId: "direct", name: "D", profile },
    grant: { boundarySequence: value.transport!.messages.length, selectedMessageIds: [] } }, randomUUID(), value.revision);
  value = f.read();
  const d = value.participants.find(participant => participant.name === "D")!.id;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: value.work![0].goal.id, targetParticipantId: d,
    expectedAuthorityRevision: value.work![0].authority.authorityRevision, reason: "handoff" }, randomUUID(), value.revision);
  await f.drain(2);
  value = f.read();
  const failedInternal = () => f.read().transport!.messages.filter(message => message.workItemId === value.work![0].goal.id
    && message.internal && !message.taskId && message.senderParticipantId === undefined && (message.attempts?.length ?? 0) > 0);
  assert.equal(failedInternal().length, 1, "the denied continuation fails once");
  assert.equal(failedInternal()[0].status, "failed");
  assert.equal(failedInternal()[0].attempts?.at(-1)?.code, "HISTORY_SCOPE_DENIED");
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  assert.equal(value.work![0].goal.state, "waiting_user");
  await f.drain(4);
  assert.equal(failedInternal().length, 1, "later ticks do not create more denied continuations");
  assert.equal(dCalls, 0);
  assert.equal(f.read().work![0].goal.state, "waiting_user");
  assert.equal(f.read().transport!.messages.find(message => message.id === supplement.messageId!)!.status, "cancelled");
}));

test("an accepted supplement replacement and a pending review share the last non-closing call", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, cCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedSuccess("first summary");
      if (aCalls === 3) return safeFailure();
      contexts.push(context.messages.map(message => message.text));
      return timedSuccess("final with supplement");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    cCalls++;
    return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 6, 50);
  let value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "M4_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1, 25);
  value = f.read();
  const task = value.work![0].tasks.find(item => item.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.answer(decision.messageId, a, "replace");
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 4 && cCalls === 1, 45);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId!)!.status, "succeeded");
  assert.ok(contexts.at(-1)!.some(text => text.includes("M4_SUPP")));
}));

test("a handoff continuation is promoted to closing instead of spending another call", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, cCalls = 0, dCalls = 0;
  const dContexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedSuccess("first summary");
      return safeFailure();
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    if (turn.participantId === c) { cCalls++; return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } }; }
    dCalls++;
    dContexts.push(context.messages.map(message => message.text));
    return timedSuccess("handoff closing");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 6, 50);
  let value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "HANDOFF_ONCE_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1, 25);
  value = f.read();
  const task = value.work![0].tasks.find(item => item.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: value.work![0].goal.id, targetParticipantId: d,
    expectedAuthorityRevision: value.work![0].authority.authorityRevision, reason: "handoff" }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && cCalls === 1 && dCalls === 1, 55);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.ok(value.transport!.messages.find(message => message.id === supplement.messageId!)!.status !== "queued");
  assert.ok(dContexts[0]!.some(text => text.includes("HANDOFF_ONCE_SUPP")));
}));

test("cancelling a supplement after a review rolls back the waiting step it activated", () => setup(["A", "B", "E", "C"], async f => {
  const [a, b, e, c] = f.ids;
  let aCalls = 0, bCalls = 0, eCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "task1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "task2", ownerParticipantId: e, title: "T2", request: "do t2", dependsOn: [] }]);
      return timedSuccess("later coordinator");
    }
    if (turn.participantId === b) { bCalls++; return timedSuccess("task1 done"); }
    if (turn.participantId === e) { eCalls++; return waitResult("need answer"); }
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
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "REVERT_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "task2")!.state, "ready");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "message.cancel", messageId: supplement.messageId! }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "task2")!.state, "waiting_user");
  assert.equal(value.work![0].taskInputs!["task2"].awaitingSupplement, undefined);
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  await f.drain(5);
  value = f.read();
  assert.equal(eCalls, 1, "the waiting step does not execute without its answer");
  assert.equal(value.work![0].goal.budget.chargedCalls, 4);
  assert.equal(bCalls, 1);
  assert.equal(cCalls, 1);
}));

test("a supplement submitted after a queued closing replaces that closing", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  let aCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      contexts.push(context.messages.map(message => message.text));
      return timedSuccess("final with late supplement");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].tasks.every(task => task.state === "done") && f.read().work![0].goal.budget.chargedCalls === 7 && aCalls === 1, 45);
  let value = f.read();
  assert.equal(value.work![0].closingMessageId, undefined);
  await f.api.update(f.workspaceId, f.conversationId, current => { scheduleConversationTasks(current); }, "test.schedule");
  value = f.read();
  const oldClosingId = value.work![0].closingMessageId!;
  assert.ok(oldClosingId);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "LATE_SUPP_XYZ", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === oldClosingId)!.status, "cancelled");
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 2, 30);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.ok(contexts.at(-1)!.some(text => text.includes("LATE_SUPP_XYZ")));
}));

test("two supplements submitted before the last closing starts both enter it", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedSuccess("first summary");
      contexts.push(context.messages.map(message => message.text));
      return timedSuccess("closing with both supplements");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 7, 55);
  let value = f.read();
  const first = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "FIRST_LATE_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.api.update(f.workspaceId, f.conversationId, current => { scheduleConversationTasks(current); }, "test.schedule");
  value = f.read();
  const queuedClosingId = value.work![0].closingMessageId!;
  assert.ok(queuedClosingId && value.transport!.messages.find(message => message.id === queuedClosingId)!.status === "queued");
  const second = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "SECOND_LATE_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === queuedClosingId)!.status, "cancelled");
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 3 && f.read().work![0].supplements!.every(item => item.state === "consumed"), 35);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.transport!.messages.find(message => message.id === first.messageId!)!.status, "succeeded");
  assert.equal(value.transport!.messages.find(message => message.id === second.messageId!)!.status, "succeeded");
  assert.ok(contexts.at(-1)!.some(text => text.includes("FIRST_LATE_SUPP")) && contexts.at(-1)!.some(text => text.includes("SECOND_LATE_SUPP")));
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.accept", workItemId: value.work![0].goal.id,
    expectedWorkRevision: value.work![0].goal.revision, expectedResultRevision: value.work![0].resultRevision! }, randomUUID(), value.revision);
  assert.equal(f.read().work![0].goal.state, "completed");
}));

test("review is rejected while an eighth-call closing is running", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  let aCalls = 0, cCalls = 0;
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) { await closingGate; return timedSuccess("closing success"); }
      return timedSuccess("later");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    cCalls++;
    return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await waitFor(f, () => {
    const work = f.read().work![0];
    return !!work.closingMessageId && (f.read().turns ?? []).some(turn => turn.messageId === work.closingMessageId && ["starting", "running"].includes(turn.state));
  }, 55);
  let value = f.read();
  const closingId = value.work![0].closingMessageId!;
  const task = value.work![0].tasks.find(item => item.id === "t1")!;
  try {
    await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
      expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision), /WORK_BUDGET_EXHAUSTED/);
    value = f.read();
    assert.equal(value.work![0].closingMessageId, closingId);
    assert.equal(value.work![0].tasks.find(item => item.id === "t1")!.state, "done");
  } finally { releaseClosing(); }
  await until(f, () => f.read().work![0].goal.state === "completed", 30);
  assert.equal(f.read().work![0].goal.budget.chargedCalls, 8);
  assert.equal(cCalls, 0);
}));

test("a late closing success rolls back a review that relied on its refund", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0, cCalls = 0;
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) { await closingGate; return timedSuccess("late closing success"); }
      return timedSuccess("later");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    cCalls++;
    return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await waitFor(f, () => {
    const work = f.read().work![0];
    return !!work.closingMessageId && (f.read().turns ?? []).some(turn => turn.messageId === work.closingMessageId && ["starting", "running"].includes(turn.state));
  }, 55);
  let value = f.read();
  const task = value.work![0].tasks.find(item => item.id === "t1")!;
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
      expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
    value = f.read();
    assert.ok((value.work![0].reviewSnapshots?.length ?? 0) >= 1);
  } finally { releaseClosing(); }
  await until(f, () => f.read().work![0].goal.state === "completed", 35);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
  assert.equal(value.work![0].tasks.find(item => item.id === "t1")!.state, "done");
  assert.equal(cCalls, 0, "the review is rolled back when the expected refund does not arrive");
}));

test("consecutive reviews count accepted pending reviews against the budget", () => setup(["A", "B", "C", "E"], async f => {
  const [a, b, c, e] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, cCalls = 0, eCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedSuccess("first summary");
      return timedSuccess("closing after review");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    if (turn.participantId === c) { cCalls++; return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } }; }
    eCalls++;
    return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 6, 55);
  let value = f.read();
  const first = value.work![0].tasks.find(item => item.id === "t1")!;
  const second = value.work![0].tasks.find(item => item.id === "t2")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: first.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  value = f.read();
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t2",
    expectedTaskRevision: second.revision, reviewerParticipantId: e }, randomUUID(), value.revision), /WORK_BUDGET_EXHAUSTED/);
  value = f.read();
  assert.equal(value.work![0].tasks.find(item => item.id === "t2")!.state, "done");
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && cCalls === 1 && aCalls === 3, 40);
  value = f.read();
  assert.equal(eCalls, 0);
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.work![0].tasks.find(item => item.id === "t1")!.state, "done");
}));

test("a review during a paused conversation resumes as active", () => setup(["A", "B", "C"], async f => {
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
  await f.client.command(f.workspaceId, f.conversationId, { kind: "pause" }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.state, "paused");
  const task = value.work![0].tasks.find(item => item.id === "task-b")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "task-b",
    expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].conversationSuspendedState, "active");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "resume" }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && cCalls === 1 && aCalls === 3, 40);
  value = f.read();
  assert.equal(value.work![0].goal.state, "ready_for_user");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.accept", workItemId: value.work![0].goal.id,
    expectedWorkRevision: value.work![0].goal.revision, expectedResultRevision: value.work![0].resultRevision! }, randomUUID(), value.revision);
  assert.equal(f.read().work![0].goal.state, "completed");
}));

test("a retired closing failed turn cannot be retried manually", () => setup(["A", "B", "C"], async f => {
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
  await waitFor(f, () => {
    const work = f.read().work![0];
    return !!work.closingMessageId && (f.read().turns ?? []).some(turn => turn.messageId === work.closingMessageId && ["starting", "running"].includes(turn.state));
  }, 55);
  let value = f.read();
  const closingId = value.work![0].closingMessageId!;
  const task = value.work![0].tasks.find(item => item.id === "t1")!;
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
      expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  } finally { releaseClosing(); }
  await waitFor(f, () => f.read().transport!.messages.find(message => message.id === closingId)?.status === "failed", 35);
  value = f.read();
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: closingId }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await until(f, () => f.read().work![0].goal.state === "completed" && cCalls === 1 && aCalls === 3, 45);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
}));

test("a handoff closing is not repeated when starting from a 3/8 ready_for_user result", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let aCalls = 0, cCalls = 0, dCalls = 0;
  const dContexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return timedSuccess("first summary");
      return safeFailure();
    }
    if (turn.participantId === b) return timedSuccess("b done");
    if (turn.participantId === c) { cCalls++; return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } }; }
    dCalls++;
    dContexts.push(context.messages.map(message => message.text));
    return timedSuccess("handoff closing");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 3, 35);
  let value = f.read();
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "HANDOFF_SMALL_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1, 25);
  value = f.read();
  const task = value.work![0].tasks.find(item => item.id === "task-b")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "task-b",
    expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: value.work![0].goal.id, targetParticipantId: d,
    expectedAuthorityRevision: value.work![0].authority.authorityRevision, reason: "handoff" }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && cCalls === 1 && dCalls === 1, 55);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 5);
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.ok(value.transport!.messages.find(message => message.id === supplement.messageId!)!.status !== "queued");
  assert.ok(dContexts[0]!.some(text => text.includes("HANDOFF_SMALL_SUPP")));
}));

for (const mode of ["waiting", "ready"] as const) test(`editing the only activating supplement cancels its queued closing (${mode})`, () => setup(["A", "B"], async f => {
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
    text: "EDIT_ME_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.api.update(f.workspaceId, f.conversationId, current => { scheduleConversationTasks(current); }, "test.schedule");
  value = f.read();
  const closingId = value.work![0].closingMessageId!;
  assert.ok(closingId && value.transport!.messages.find(message => message.id === closingId)!.status === "queued");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "message.edit", messageId: supplement.messageId!, text: "EDITED_AFTER_QUEUE" }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === closingId)!.status, "cancelled");
  assert.equal(value.work![0].closingMessageId, null);
  assert.equal(value.work![0].supplements?.length ?? 0, 0);
  assert.equal(value.work![0].goal.state, mode === "waiting" ? "waiting_user" : "ready_for_user");
  await f.drain(3);
  value = f.read();
  assert.equal(aCalls, 2, "the edited supplement does not let the old closing spend another call");
  assert.equal(value.work![0].goal.state, mode === "waiting" ? "waiting_user" : "ready_for_user");
  if (mode === "ready") {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.accept", workItemId: value.work![0].goal.id,
      expectedWorkRevision: value.work![0].goal.revision, expectedResultRevision: value.work![0].resultRevision! }, randomUUID(), value.revision);
    assert.equal(f.read().work![0].goal.state, "completed");
  }
}));

test("a retired closing success keeps its tool receipt for the reviewed closing", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, cCalls = 0;
  const contexts: string[][] = [];
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) { await closingGate; return timedToolSuccess("original closing", [{ ok: true, marker: "RECEIPT_XYZ" }]); }
      if (aCalls === 3) { contexts.push(context.messages.map(message => message.text)); return safeFailure(); }
      contexts.push(context.messages.map(message => message.text));
      return timedSuccess("final after review");
    }
    if (turn.participantId === b) return timedSuccess("b done");
    cCalls++;
    return { ...success("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await waitFor(f, () => {
    const work = f.read().work![0];
    return !!work.closingMessageId && (f.read().turns ?? []).some(turn => turn.messageId === work.closingMessageId && ["starting", "running"].includes(turn.state));
  }, 40);
  let value = f.read();
  const task = value.work![0].tasks.find(item => item.id === "task-b")!;
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "task-b",
      expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  } finally { releaseClosing(); }
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1 && cCalls === 1, 45);
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.answer(decision.messageId, a, "replace");
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 4, 45);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 5);
  const persisted = value.transport!.messages.filter(message => message.runtime === "read-result" && message.status === "succeeded");
  assert.ok(persisted.length >= 1, "the retired closing tool receipt is stored as evidence");
  assert.ok(contexts.at(-1)!.some(text => text.includes("RECEIPT_XYZ")), "the replayed closing context carries the retired receipt");
}));
