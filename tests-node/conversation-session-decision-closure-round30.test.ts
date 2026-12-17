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
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-session-closure30-")));
  mkdirSync(root + "/workspace");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  let run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult> = async () => success("ok");
  const executor = new ConversationExecutor(api, { run: input => run(input) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "closure30", primaryCoordination: false,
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


test("same-member upstream review overtakes a dependency-blocked tool continuation", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, t2Calls = 0;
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
    if (turn.participantId === c) return reviewPass();
    bCalls++;
    if (turn.taskId === "t2" && !turn.reviewTask) {
      t2Calls++;
      if (t2Calls === 1) return timedToolSuccess("t2 tool", [{ ok: true, marker: "SAME_MEMBER_TOOL" }]);
      t2Contexts.push(context.messages.map(message => message.text));
      return timedSuccess("t2 final");
    }
    if (turn.taskId === "t1" && turn.reviewTask) return reviewPass();
    return timedSuccess(`done ${turn.taskId}`);
  });
  const originalSnapshot = f.api.snapshot.bind(f.api);
  let injected = false;
  f.api.snapshot = async () => {
    if (!injected) {
      const value = f.read(), work = value.work?.[0];
      const readResult = value.transport?.messages.find(message => message.runtime === "read-result" && message.status === "queued" && message.taskId === "t2");
      if (work && readResult && work.tasks.find(task => task.id === "t1")?.state === "done") {
        injected = true;
        const t1 = work.tasks.find(task => task.id === "t1")!;
        await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: work.goal.id, taskId: "t1",
          expectedTaskRevision: t1.revision, reviewerParticipantId: b }, randomUUID(), value.revision);
      }
    }
    return originalSnapshot();
  };
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
    await until(f, () => injected && t2Calls === 2 && f.read().work![0].tasks.find(task => task.id === "t2")?.state === "done"
      && f.read().work![0].tasks.find(task => task.id === "t1")?.state === "done", 65);
    await f.drain(4);
  } finally { f.api.snapshot = originalSnapshot; }
  const value = f.read();
  assert.equal(value.work![0].goal.state, "ready_for_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 6);
  assert.ok(t2Contexts.some(messages => messages.some(text => text.includes("SAME_MEMBER_TOOL"))));
}));

test("a second supplement arriving during the first paused wait is preserved for the waiting step", () => setup(["A", "B"], async f => {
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
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
      text: "SECOND_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseSupp(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "waiting_user");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && t2Calls === 2, 45);
  assert.ok(t2Contexts.some(messages => messages.some(text => text.includes("SECOND_SUPP")) && messages.some(text => text.includes("ANSWER_TWO"))));
}));

test("a normal supplement wait keeps delegated steps waiting when another review runs", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, t2Calls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "t2", request: "do t2", dependsOn: [] },
      ]);
      if (aCalls === 2) return waitResult("still need X");
      return timedSuccess(`closing ${aCalls}`);
    }
    if (turn.participantId === c) { cCalls++; return reviewPass(); }
    if (turn.taskId === "t2") { t2Calls++; return t2Calls === 1 ? waitResult("need X") : timedSuccess("done t2"); }
    return timedSuccess("done t1");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 3, 45);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "FIRST_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 4, 45);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "waiting_user");
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, () => cCalls === 1 && f.read().work![0].tasks.find(task => task.id === "t1")?.state === "done", 45);
  await f.drain(3);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "waiting_user");
  assert.equal(t2Calls, 1);
  assert.equal(aCalls, 2);
}));

test("a preserved task tool continuation waits for the coordinator supplement and receives new inputs", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, t2Calls = 0;
  const t2Contexts: string[][] = [];
  let releaseTool!: () => void;
  const toolGate = new Promise<void>(resolve => releaseTool = resolve);
  let toolStarted = false;
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "t2", request: "do t2", dependsOn: [] },
      ]);
      if (aCalls === 2) return timedSuccess("ANSWER_SUPP");
      return timedSuccess("closing done");
    }
    if (turn.taskId === "t2") {
      t2Calls++;
      if (t2Calls === 1) { toolStarted = true; await toolGate; return timedToolSuccess("t2 tool", [{ ok: true, marker: "PAUSED_TOOL_MARK" }]); }
      t2Contexts.push(context.messages.map(message => message.text));
      return timedSuccess("done t2");
    }
    return timedSuccess("done t1");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await waitFor(f, () => toolStarted && (f.read().turns ?? []).some(turn => turn.taskId === "t2" && ["starting", "running"].includes(turn.state)), 45);
  let value = f.read();
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseTool(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "PAUSED_SUPP", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && t2Calls === 2, 45);
  value = f.read();
  assert.equal(t2Contexts.length, 1);
  assert.ok(t2Contexts[0].some(text => text.includes("PAUSED_TOOL_MARK")));
  assert.ok(t2Contexts[0].some(text => text.includes("PAUSED_SUPP")));
  assert.ok(t2Contexts[0].some(text => text.includes("ANSWER_SUPP")));
  assert.equal(value.work![0].goal.budget.chargedCalls, 6);
}));

test("an independent message may explicitly reference a retired closing output", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, cCalls = 0;
  const independentContexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      if (!turn.workItemId) { independentContexts.push(context.messages.map(message => message.text)); return timedSuccess("independent reply"); }
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] }]);
      return timedSuccess(`closing ${aCalls}`);
    }
    if (turn.participantId === c) { cCalls++; return reviewPass(); }
    return timedSuccess("done t1");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2, 45);
  let value = f.read();
  const oldOutput = value.work![0].resultMessageId!;
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  value = f.read();
  const independent = await f.client.send(f.workspaceId, f.conversationId, "quote retired output", randomUUID(), [a],
    { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, inputMessageIds: [oldOutput] });
  await until(f, () => (f.read().turns ?? []).some(turn => turn.messageId === independent.messageId && turn.state === "succeeded"), 45);
  assert.ok(independentContexts.some(messages => messages.some(text => text.includes("closing 2"))));
}));

test("legacy stale resultMessageId does not break a replacement closing", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] }]);
      return timedSuccess(`closing ${aCalls}`);
    }
    if (turn.participantId === c) { cCalls++; return reviewPass(); }
    return timedSuccess("done t1");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2, 45);
  let value = f.read();
  const oldOutput = value.work![0].resultMessageId!;
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await f.api.update(f.workspaceId, f.conversationId, current => { current.work![0].resultMessageId = oldOutput; }, "test.legacy_result");
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && cCalls === 1 && aCalls === 3, 45);
  value = f.read();
  assert.notEqual(value.work![0].resultMessageId, oldOutput);
  assert.equal(value.work![0].goal.state, "ready_for_user");
}));

test("a paused review tool continuation is not double counted for review admission", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let aCalls = 0, cCalls = 0, dCalls = 0;
  const cContexts: string[][] = [];
  let releaseReview!: () => void;
  const reviewGate = new Promise<void>(resolve => releaseReview = resolve);
  let reviewStarted = false;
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
    if (turn.participantId === d) { dCalls++; return reviewPass(); }
    if (turn.participantId === c) {
      cCalls++;
      if (cCalls === 1) { reviewStarted = true; await reviewGate; return timedToolSuccess("review tool", [{ ok: true, marker: "PAUSED_REVIEW_TOOL" }]); }
      cContexts.push(context.messages.map(message => message.text));
      return reviewPass();
    }
    return reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && f.read().work![0].goal.budget.chargedCalls === 4, 45);
  let value = f.read();
  const t2 = value.work![0].tasks.find(task => task.id === "t2")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t2",
    expectedTaskRevision: t2.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await waitFor(f, () => reviewStarted && (f.read().turns ?? []).some(turn => turn.participantId === c && ["starting", "running"].includes(turn.state)), 45);
  value = f.read();
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  } finally { releaseReview(); }
  await until(f, () => f.read().work![0].goal.state === "paused", 35);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "t2")!.state, "interrupted");
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
    expectedTaskRevision: t1.revision, reviewerParticipantId: d }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && cCalls === 2 && dCalls === 1, 45);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.ok(cContexts.some(messages => messages.some(text => text.includes("PAUSED_REVIEW_TOOL"))));
}));

test("an early replace keeps the original pending review dispatch association", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let aCalls = 0, cCalls = 0, dCalls = 0;
  let releaseC!: () => void;
  const cGate = new Promise<void>(resolve => releaseC = resolve);
  let cStarted = false;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "t1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "t2", request: "do t2", dependsOn: ["t1"], reviewerParticipantId: d },
      ]);
      return timedSuccess("closing");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    if (turn.participantId === c) { cStarted = true; await cGate; cCalls++; return reviewPass(); }
    dCalls++;
    return dCalls === 1 ? safeFailure() : reviewPass();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === d), 45);
  let value = f.read();
  const originalReviewId = value.work![0].taskInputs?.["t2"]?.dispatchMessageId;
  assert.ok(originalReviewId);
  const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === d)!;
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
      expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
    await waitFor(f, () => cStarted, 45);
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: d, messageId: decision.messageId,
      attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "replace" }, randomUUID(), value.revision);
  } finally { releaseC(); }
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && dCalls === 2 && cCalls === 1, 45);
  value = f.read();
  const activeReviewMessages = value.transport!.messages.filter(message => message.workItemId === value.work![0].goal.id
    && message.taskId === "t2" && message.reviewTask && message.status !== "cancelled");
  assert.equal(activeReviewMessages.length, 1);
  assert.equal(activeReviewMessages[0].id, originalReviewId);
  assert.equal(activeReviewMessages[0].status, "succeeded");
  assert.equal(value.work![0].goal.budget.chargedCalls, 6);
  assert.equal(aCalls, 2);
}));
