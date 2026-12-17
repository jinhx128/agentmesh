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
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-session-closure26-")));
  mkdirSync(root + "/workspace");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  let run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult> = async () => success("ok");
  const executor = new ConversationExecutor(api, { run: input => run(input) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "closure26", primaryCoordination: false,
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


test("handoff to an executor waiting on a dependency lets the necessary step overtake the continuation", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (turn.reviewTask) return reviewPass();
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: id === "t5" ? ["t4"] : [], ...(id === "t5" ? { reviewerParticipantId: a } : {}) })));
      return timedSuccess("summary");
    }
    bCalls++; return timedSuccess(`done ${turn.taskId ?? "closing"}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => {
    const work = f.read().work![0];
    return work.tasks.find(task => task.id === "t4")?.state === "done" && work.tasks.find(task => task.id === "t5")?.state === "waiting_dependency"
      && work.goal.budget.chargedCalls === 5;
  }, 45);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: value.work![0].goal.id, targetParticipantId: b,
    expectedAuthorityRevision: value.work![0].authority.authorityRevision, reason: "handoff" }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 8, 45);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t5")!.state, "done");
  assert.equal(aCalls, 2);
}));

test("a failed dependency notice is not blocked by the dependent task budget reserve", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (!turn.workItemId) return timedSuccess("independent reply");
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: id === "t5" ? ["t4"] : [], ...(id === "t5" ? { reviewerParticipantId: a } : {}) })));
      return timedSuccess("failure handled");
    }
    if (turn.taskId === "t4") return billedFailure();
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 6, 45);
  let value = f.read();
  const notice = value.work![0].tasks.find(task => task.id === "t4")!;
  assert.equal(notice.state, "failed");
  assert.equal(value.work![0].tasks.find(task => task.id === "t5")!.state, "waiting_dependency");
  const independent = await f.client.send(f.workspaceId, f.conversationId, "independent after failure", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => (f.read().turns ?? []).some(turn => turn.messageId === independent.messageId && turn.state === "succeeded"), 30);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(aCalls, 3);
}));

test("resuming after a waiting step leaves the dependent step unstarted until handled", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: id === "t6" ? ["t5"] : [], ...(id === "t5" ? { reviewerParticipantId: a } : {}) })));
      return timedSuccess("resumed summary");
    }
    if (turn.taskId === "t5") return waitResult("need answer");
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 6, 45);
  let value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t5")!.state, "waiting_user");
  assert.equal(value.work![0].tasks.find(task => task.id === "t6")!.state, "waiting_dependency");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => aCalls === 2 && f.read().work![0].goal.state === "waiting_user", 35);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t6")!.state, "waiting_dependency");
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
}));

test("a supplement submitted during pause counts the waiting step rerun for review admission", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (turn.reviewTask) return reviewPass();
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess(`summary ${aCalls}`);
    }
    if (turn.participantId === b) return turn.taskId === "t4" ? waitResult("need answer") : timedSuccess(`done ${turn.taskId}`);
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 5, 45);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "PAUSED_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision), /WORK_BUDGET_EXHAUSTED/);
  assert.equal(cCalls, 0);
}));

test("two separately queued supplements are counted for review admission", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3"];
  let aCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (turn.reviewTask) return reviewPass();
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess(`summary ${aCalls}`);
    }
    if (turn.participantId === b) return turn.taskId === "t3" ? waitResult("need answer") : timedSuccess(`done ${turn.taskId}`);
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 4, 45);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "FIRST_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "SECOND_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision), /WORK_BUDGET_EXHAUSTED/);
  assert.equal(cCalls, 0);
}));

test("a supplement source yields to necessary execution and future review budget", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (turn.reviewTask) return reviewPass();
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: id === "t5" ? ["t4"] : [], ...(id === "t5" ? { reviewerParticipantId: a } : {}) })));
      return timedSuccess("summary with supplement");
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
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "YIELD_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 8, 45);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t5")!.state, "done");
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.equal(bCalls, 5);
}));

test("a successful closing with a pause pending and a later supplement is replaced after resume", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) { await closingGate; return timedSuccess("succeeded stale closing"); }
      return timedSuccess("fresh closing with supplement");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await waitFor(f, () => {
    const work = f.read().work![0];
    return !!work.closingMessageId && (f.read().turns ?? []).some(turn => turn.messageId === work.closingMessageId && ["starting", "running"].includes(turn.state));
  }, 55);
  let value = f.read();
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
      text: "PAUSED_CLOSING_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseClosing(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].closingMessageId, null);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].supplements![0].state === "consumed", 45);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(aCalls, 3);
}));

test("a racing non-closing admission does not exhaust work that can still create its closing", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  let releaseClosing!: () => void;
  const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  let closingStarted = false;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) { closingStarted = true; await closingGate; return timedSuccess("closing succeeded"); }
      return timedSuccess("new closing");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await waitFor(f, () => closingStarted && (f.read().turns ?? []).some(turn => turn.participantId === a && ["starting", "running"].includes(turn.state)), 55);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "RACE_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  const originalSnapshot = f.api.snapshot.bind(f.api);
  let snapshots = 0;
  f.api.snapshot = async () => {
    snapshots++;
    if (snapshots === 2) {
      releaseClosing();
      for (let i = 0; i < 200; i++) {
        await new Promise(resolve => setImmediate(resolve));
        const work = f.read().work![0];
        if (work.goal.budget.chargedCalls === 7 && !work.closingMessageId) break;
      }
      const current = await originalSnapshot();
      const conversation = current.find(value => value.workspaceId === f.workspaceId && value.id === f.conversationId)!;
      const work = conversation.work![0];
      assert.equal(work.goal.state, "active");
      assert.equal(work.goal.budget.chargedCalls, 7);
      assert.equal(work.supplements![0].state, "pending");
      assert.equal(work.closingMessageId, null);
      return current;
    }
    return originalSnapshot();
  };
  try {
    await f.executor.tick();
    await f.executor.idle();
  } finally { f.api.snapshot = originalSnapshot; }
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 8, 45);
  value = f.read();
  assert.equal(value.work![0].supplements![0].state, "consumed");
}));

test("a running supplement turn is not double-counted by review admission", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3"];
  let aCalls = 0, cCalls = 0, t3Calls = 0;
  let releaseSupp!: () => void;
  const suppGate = new Promise<void>(resolve => releaseSupp = resolve);
  let supplementStarted = false;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (turn.reviewTask) return reviewPass();
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) { supplementStarted = true; await suppGate; return timedSuccess("supplement handled"); }
      return timedSuccess("closing");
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
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "RUNNING_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await waitFor(f, () => supplementStarted && (f.read().turns ?? []).some(turn => turn.participantId === a && ["starting", "running"].includes(turn.state)), 40);
  try {
    value = f.read();
    const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
      expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  } finally { releaseSupp(); }
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 8, 45);
  value = f.read();
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.equal(cCalls, 1);
  assert.equal(t3Calls, 2);
}));

test("a normal pending review does not block a pending supplement from resuming waiting work", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2"];
  let aCalls = 0, bCalls = 0, cCalls = 0;
  let releaseT2!: () => void;
  const t2Gate = new Promise<void>(resolve => releaseT2 = resolve);
  let t2Running = false;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [], ...(id === "t1" ? { reviewerParticipantId: c } : {}) })));
      return timedSuccess(`summary ${aCalls}`);
    }
    if (turn.participantId === b) {
      bCalls++;
      if (turn.taskId === "t2" && bCalls === 2) { t2Running = true; await t2Gate; return waitResult("need answer"); }
      return timedSuccess(`done ${turn.taskId}`);
    }
    cCalls++; return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await waitFor(f, () => t2Running && (f.read().turns ?? []).some(turn => turn.participantId === b && turn.taskId === "t2" && ["starting", "running"].includes(turn.state)), 45);
  let value = f.read();
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
      text: "NORMAL_REVIEW_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseT2(); }
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 7, 45);
  value = f.read();
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.equal(cCalls, 1);
}));

test("cancelling a review decision while pause is pending preserves the waiting suspended state", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2"];
  let aCalls = 0, cCalls = 0;
  let releaseB!: () => void;
  const bGate = new Promise<void>(resolve => releaseB = resolve);
  let bRunning = false;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [], ...(id === "t1" ? { reviewerParticipantId: c } : {}) })));
      return timedSuccess(`summary ${aCalls}`);
    }
    if (turn.participantId === b) {
      if (turn.taskId === "t2") { bRunning = true; await bGate; return cancelled(); }
      return timedSuccess(`done ${turn.taskId}`);
    }
    cCalls++; return safeFailure();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await waitFor(f, () => bRunning && (f.read().turns ?? []).some(turn => turn.participantId === b && turn.taskId === "t2" && ["starting", "running"].includes(turn.state)), 45);
  for (let i = 0; i < 30; i++) {
    if ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === c)) break;
    await f.executor.tick();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === c), true);
  let value = f.read();
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
    value = f.read();
    const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === c)!;
    await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: c, messageId: decision.messageId,
      attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "cancel" }, randomUUID(), value.revision);
  } finally { releaseB(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].workSuspendedState, "waiting_user");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain(5);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(cCalls, 1);
  assert.equal(aCalls, 1);
}));
