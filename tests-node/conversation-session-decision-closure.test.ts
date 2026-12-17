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
const timedSuccess = (text: string, actions: any[] = []): ConversationTurnResult => ({ ...success(text, actions), startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
const safeFailure = (code = "NATIVE_SESSION_UNAVAILABLE"): ConversationTurnResult => ({ state: "failed", code, text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString(), safeToRetry: true });
const unavailable = (): ConversationTurnResult => ({ state: "failed", code: "WORKSPACE_UNAVAILABLE", text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString() });

interface Setup {
  root: string; api: ReturnType<typeof createConversationApi>; client: ConversationClient; executor: ConversationExecutor;
  workspaceId: string; conversationId: string; ids: string[]; read: () => ReturnType<ReturnType<typeof createConversationApi>["store"]["read"]>;
  drain: (times?: number) => Promise<void>; send: (text: string, recipients?: string[]) => Promise<string>;
  answer: (messageId: string, participantId: string, decision: "replace" | "cancel") => Promise<void>;
  setRun: (run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult>) => void;
}
async function setup(names: string[], body: (f: Setup) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-session-closure-")));
  mkdirSync(root + "/workspace");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  let run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult> = async () => success("ok");
  const executor = new ConversationExecutor(api, { run: input => run(input) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "closure", primaryCoordination: false,
      mode: names.length > 1 ? "team" : "single", primaryParticipantIndex: 0, participants: names.map(name => ({ profileId: "direct", name, profile })) });
    const initial = api.store.read(ws.id, created.conversationId);
    const ids = initial.participants.map(item => item.id);
    const read = () => api.store.read(ws.id, created.conversationId);
    const drain = async (times = 3) => { for (let i = 0; i < times; i++) { await executor.tick(); await executor.idle(); } };
    const send = async (text: string, recipients = [ids[0]]) => { const receipt = await client.send(ws.id, created.conversationId, text, randomUUID(), recipients, { routingVersion: 1, expectedPrimaryRevision: read().primaryRevision, ...(recipients.length > 1 ? { expectedPrimaryCoordination: read().primaryCoordination ?? false } : {}) }); await drain(); return receipt.messageId!; };
    const answer = async (messageId: string, participantId: string, decision: "replace" | "cancel") => {
      const value = read(), message = value.transport!.messages.find(item => item.id === messageId)!;
      const turn = value.turns!.find(item => item.messageId === messageId && item.participantId === participantId && item.state === "failed")!;
      await client.command(ws.id, created.conversationId, { kind: "sessionDecision.answer", participantId, messageId,
        attemptId: turn.id, expectedEpoch: turn.epoch, decision }, randomUUID(), value.revision);
      await drain();
    };
    const context: Setup = { root, api, client, executor, workspaceId: ws.id, conversationId: created.conversationId, ids, read, drain, send, answer, setRun: next => { run = next; } };
    await body(context);
  } finally { await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
}
async function until(f: Setup, predicate: () => boolean | Promise<boolean>, rounds = 20) {
  for (let i = 0; i < rounds; i++) {
    if (await predicate()) return;
    await f.executor.tick(); await f.executor.idle();
  }
  if (await predicate()) return;
  throw new Error("condition was not met before the round limit");
}

test("replacing a closing choice with a pending supplement creates a fresh closing summary", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return safeFailure();
      return success(`a-${aCalls}`);
    }
    return success("b done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.executor.tick(); await f.executor.idle();
  await f.executor.tick(); await f.executor.idle();
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 10);
  let value = f.read();
  let work = value.work![0];
  const closingId = work.closingMessageId!;
  assert.ok(closingId);
  assert.equal(work.tasks.find(task => task.id === "task-b")!.state, "done");
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.equal(decision.messageId, closingId);
  assert.equal(aCalls, 2);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await f.answer(decision.messageId, a, "replace");
  await until(f, () => f.read().work![0].goal.state === "completed", 20);
  value = f.read();
  work = value.work![0];
  assert.equal(work.goal.state, "completed");
  assert.equal(work.supplements![0].state, "consumed");
  const consumed = value.turns!.find(turn => turn.id === work.supplements![0].consumedTurnId)!;
  assert.notEqual(consumed.messageId, closingId, "the old closing did not carry the later supplement");
  assert.ok(consumed.supplementIds?.includes(work.supplements![0].id));
  assert.ok(aCalls >= 4, `expected a fresh closing call, got ${aCalls}`);
  await f.drain(4);
  assert.equal(f.read().work![0].goal.state, "completed");
}));

test("a review rework notice waits for the coordinator's pending choice", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, reviewerParticipantId: c, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return safeFailure();
      return success("coordinator handled");
    }
    if (turn.participantId === b) return success("b result");
    return { state: "succeeded", code: null, text: "changes requested", unspawned: false, startedAt: null, endedAt: null,
      workOutput: { text: "changes requested", disposition: "done" as const, actions: [], review: "changes_requested" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.executor.tick(); await f.executor.idle();
  let value = f.read();
  const work = value.work![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 10);
  await until(f, () => f.read().work![0].tasks.find(task => task.id === "task-b")?.state === "needs_revision", 20);
  await f.drain(3);
  const noticeText = "步骤 task-b 的复核要求修改，请根据复核结果明确安排返工。";
  value = f.read();
  assert.equal(value.transport!.messages.filter(message => message.text === noticeText).length, 0, "rework notice must wait for the pending choice");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 1);
  assert.equal(value.work![0].goal.state, "active");
  assert.equal(aCalls, 2, "no rework notice is dispatched to the pending coordinator");
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.answer(decision.messageId, a, "replace");
  await until(f, () => f.read().transport!.messages.some(message => message.text === noticeText && message.status === "succeeded"), 20);
  value = f.read();
  assert.equal(value.transport!.messages.filter(message => message.text === noticeText).length, 1);
  assert.equal(value.work![0].goal.state, "active");
  assert.equal(value.work![0].tasks.find(task => task.id === "task-b")!.state, "needs_revision");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.equal(aCalls, 4, "replacement turn plus one rework notice");
  await f.drain(5);
  value = f.read();
  assert.equal(value.transport!.messages.filter(message => message.text === noticeText).length, 1, "the notice is not duplicated");
  assert.notEqual(value.work![0].goal.state, "waiting_user");
}));

test("cancelling one supplement choice does not resend that supplement", () => setup(["A"], async f => {
  const [a] = f.ids;
  let aCalls = 0;
  const contexts: string[][] = [];
  const waitResult: ConversationTurnResult = { state: "succeeded", code: null, text: "need info", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
    workOutput: { text: "need info", disposition: "wait", actions: [] } };
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId !== a) return success("ok");
    aCalls++;
    contexts.push(context.messages.map(message => message.text));
    return aCalls === 1 ? waitResult : aCalls === 2 ? safeFailure() : success("handled");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.drain();
  let value = f.read();
  const work = value.work![0];
  const first = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "第一条补充", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 10);
  value = f.read();
  const second = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "第二条补充", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  const firstId = first.messageId!, secondId = second.messageId!;
  assert.equal(decision.messageId, firstId);
  await f.answer(decision.messageId, a, "cancel");
  await until(f, () => f.read().work![0].supplements?.every(item => item.state !== "pending") ?? true, 10);
  value = f.read();
  const supplements = value.work![0].supplements!;
  assert.equal(supplements.length, 2);
  assert.equal(supplements[0].state, "undelivered", "a cancelled supplement choice settles that supplement");
  assert.equal(supplements[1].state, "consumed");
  assert.equal(value.transport!.messages.find(message => message.id === firstId)!.status, "cancelled");
  const consumedTurn = value.turns!.find(turn => turn.id === supplements[1].consumedTurnId)!;
  assert.deepEqual(consumedTurn.supplementIds, [supplements[1].id], "the cancelled supplement is not sent again");
  assert.equal(contexts.at(-1)!.includes("第一条补充"), false, "the cancelled supplement is not in the next prompt context");
  assert.equal(contexts.at(-1)!.includes("第二条补充"), true);
  void secondId;
}));

test("retrying a plain review restores its review stage and clears the old failure", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      return aCalls === 1 ? success("delegate", [{ kind: "task.delegate", id: "step", ownerParticipantId: b, reviewerParticipantId: c, title: "B", request: "do B", dependsOn: [] }]) : success("summary");
    }
    if (turn.participantId === b) return success("b done");
    cCalls++;
    if (cCalls === 1) return unavailable();
    if (cCalls === 2) return safeFailure();
    return { ...success("pass"), workOutput: { text: "pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  const rootId = await f.send("ROOT", [a]);
  await until(f, () => f.read().executions?.some(execution => execution.rootMessageId === rootId && execution.state === "failed") ?? false, 15);
  let value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootId)!;
  const edge = execution.delegations.find(item => item.id === "step")!;
  assert.equal(edge.state, "failed");
  const reviewMessage = value.transport!.messages.find(message => message.delegationId === "step" && message.reviewTask)!;
  assert.equal(reviewMessage.status, "failed");
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, reviewMessage.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: reviewMessage.id }, randomUUID(), value.revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 15);
  value = f.read();
  const retriedEdge = value.executions!.find(item => item.id === execution.id)!.delegations.find(item => item.id === "step")!;
  assert.equal(retriedEdge.state, "reviewing", "retry restores the review phase instead of leaving the edge failed");
  assert.equal(retriedEdge.failureCode, undefined);
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.equal(decision.participantId, c);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: c, messageId: decision.messageId,
    attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "replace" }, randomUUID(), value.revision);
  await f.drain(3);
  await until(f, () => f.read().executions!.find(item => item.id === execution.id)?.state === "completed", 20);
  value = f.read();
  assert.equal(value.executions!.find(item => item.id === execution.id)!.state, "completed");
  assert.equal(value.executions!.find(item => item.id === execution.id)!.delegations.find(item => item.id === "step")!.state, "done");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.equal(cCalls, 3);
}));

test("retrying a child supersedes a coordinated closing choice and runs one summary", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 3) return safeFailure();
      return success(`a-${aCalls}`);
    }
    bCalls++;
    return bCalls === 1 ? unavailable() : success("b done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 20);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  const oldClosingId = decision.messageId;
  assert.equal(decision.participantId, a);
  const edgeBefore = execution.delegations.find(item => item.id === "step-b")!;
  assert.equal(edgeBefore.state, "failed");
  const dispatch = value.transport!.messages.find(message => message.id === edgeBefore.dispatchMessageId)!;
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, dispatch.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: dispatch.id }, randomUUID(), value.revision);
  await until(f, () => f.read().executions!.find(item => item.id === execution.id)?.state === "completed", 25);
  value = f.read();
  const completed = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(completed.state, "completed");
  assert.equal(completed.delegations.find(item => item.id === "step-b")!.state, "done");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.equal(value.transport!.messages.find(message => message.id === oldClosingId)!.status, "cancelled");
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === decision.id && event.payload.state === "superseded"));
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: a, messageId: oldClosingId,
    attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "replace" }, randomUUID(), f.read().revision), /SESSION_DECISION_NOT_PENDING/);
  assert.equal(aCalls, 4, "delegation, disposition, failed closing, new closing");
  assert.equal(bCalls, 2);
  await f.drain(5);
  assert.equal(f.read().executions!.find(item => item.id === execution.id)!.state, "completed");
}));

test("manually closing a work blocks retrying its previously failed step", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      return aCalls === 1 ? timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]) : safeFailure();
    }
    bCalls++;
    return unavailable();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.executor.tick(); await f.executor.idle();
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 15);
  let value = f.read();
  const work = value.work![0];
  const bMessage = value.transport!.messages.find(message => message.id === work.taskInputs!["task-b"].dispatchMessageId)!;
  assert.equal(bMessage.status, "failed");
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bMessage.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "request.close", workItemId: work.goal.id,
    expectedRequestRevision: work.goal.revision }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].goal.state, "cancelled");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bMessage.id)).canRetry, false);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bMessage.id }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await f.drain(5);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === bMessage.id)!.status, "failed");
  assert.equal(bCalls, 1);
}));

test("cancelling a work blocks retrying its previously failed step", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      return aCalls === 1 ? timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]) : safeFailure();
    }
    bCalls++;
    return unavailable();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.executor.tick(); await f.executor.idle();
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 15);
  let value = f.read();
  const work = value.work![0];
  const bMessage = value.transport!.messages.find(message => message.id === work.taskInputs!["task-b"].dispatchMessageId)!;
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bMessage.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: work.goal.id, action: "cancel",
    expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].goal.state, "cancelled");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bMessage.id)).canRetry, false);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bMessage.id }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await f.drain(5);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === bMessage.id)!.status, "failed");
  assert.equal(bCalls, 1);
}));

test("manual close of a coordinated execution keeps evidence and retry in agreement", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return timedSuccess("delegate", [
      { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B step", request: "do B", dependsOn: [] },
      { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C step", request: "do C", dependsOn: [] }]);
    if (turn.participantId === b) return safeFailure();
    return unavailable();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b, c], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 20);
  await until(f, () => f.read().executions!.find(item => item.rootMessageId === rootReceipt.messageId)?.delegations.find(item => item.id === "step-c")?.state === "failed", 20);
  let valueAfter = f.read();
  const execution = valueAfter.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const failedEdge = execution.delegations.find(item => item.id === "step-c")!;
  assert.equal(failedEdge.state, "failed");
  const cMessage = valueAfter.transport!.messages.find(message => message.id === failedEdge.dispatchMessageId)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "request.close", executionId: execution.id,
    expectedRequestRevision: execution.revision }, randomUUID(), valueAfter.revision);
  valueAfter = f.read();
  assert.equal(valueAfter.executions!.find(item => item.id === execution.id)!.state, "cancelled");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, cMessage.id)).canRetry, false);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: cMessage.id }, randomUUID(), valueAfter.revision), /RETRY_REQUIRES_UNSPAWNED/);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === cMessage.id)!.status, "failed");
}));

test("a fresh closing summary carries the consumed supplement and updated result", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      contexts.push(context.messages.map(message => message.text));
      if (aCalls === 1) return success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return success("first summary");
      if (aCalls === 3) return success("updated after supplement");
      if (aCalls === 4) return safeFailure();
      return success("final summary");
    }
    bCalls++;
    return success("b done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await f.executor.tick(); await f.executor.idle();
  await until(f, () => f.read().work![0].goal.state === "ready_for_user", 15);
  let value = f.read();
  let work = value.work![0];
  assert.equal(aCalls, 2);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求：加入新章节", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 20);
  value = f.read();
  work = value.work![0];
  assert.equal(aCalls, 4);
  assert.equal(work.supplements![0].state, "consumed");
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  const closingMessageId = decision.messageId;
  assert.ok(contexts[3].includes("补充要求：加入新章节"), "first fresh closing includes the supplement text");
  assert.ok(contexts[3].includes("updated after supplement"), "first fresh closing includes the updated result");
  await f.answer(decision.messageId, a, "replace");
  await until(f, () => f.read().work![0].goal.state === "ready_for_user"
    && (f.read().turns?.some(turn => turn.messageId === closingMessageId && turn.id !== decision.attemptId && turn.state === "succeeded") ?? false), 20);
  value = f.read();
  work = value.work![0];
  assert.equal(work.goal.state, "ready_for_user");
  assert.equal(aCalls, 5);
  assert.ok(contexts[4].includes("补充要求：加入新章节"), "replaced new-session closing includes the supplement text");
  assert.ok(contexts[4].includes("updated after supplement"), "replaced new-session closing includes the updated result");
  assert.equal(bCalls, 1);
}));

test("a second review changes_requested creates a new rework notice", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, reviewerParticipantId: c, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return success("rework", [{ kind: "task.rework", taskId: "task-b", request: "fix issues" }]);
      return success("noted");
    }
    if (turn.participantId === b) { bCalls++; return success(`b result ${bCalls}`); }
    cCalls++;
    return { ...success(`feedback ${cCalls}`), workOutput: { text: `feedback ${cCalls}`, disposition: "done" as const, actions: [], review: "changes_requested" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  const noticeText = "步骤 task-b 的复核要求修改，请根据复核结果明确安排返工。";
  await until(f, () => f.read().transport!.messages.filter(message => message.text === noticeText).length === 2, 30);
  let value = f.read();
  const notices = value.transport!.messages.filter(message => message.text === noticeText);
  assert.equal(notices.length, 2);
  assert.equal(cCalls, 2);
  assert.equal(bCalls, 2);
  const reviewFirst = value.transport!.messages.find(message => message.senderParticipantId === c && message.text === "feedback 1")!;
  const reviewSecond = value.transport!.messages.find(message => message.senderParticipantId === c && message.text === "feedback 2")!;
  assert.deepEqual(notices[0].inputMessageIds, [reviewFirst.id]);
  assert.deepEqual(notices[1].inputMessageIds, [reviewSecond.id]);
  await until(f, () => f.read().transport!.messages.filter(message => message.text === noticeText).every(message => message.status === "succeeded"), 20);
  value = f.read();
  assert.equal(value.work![0].tasks.find(task => task.id === "task-b")!.state, "needs_revision");
  assert.notEqual(value.work![0].goal.state, "waiting_user");
}));

test("delayed rework notices reference each task's own review output", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return success("delegate", [
        { kind: "task.delegate", id: "first", ownerParticipantId: b, reviewerParticipantId: c, title: "First", request: "do first", dependsOn: [] },
        { kind: "task.delegate", id: "second", ownerParticipantId: b, reviewerParticipantId: c, title: "Second", request: "do second", dependsOn: [] }]);
      if (aCalls === 2) return safeFailure();
      return success("handled");
    }
    if (turn.participantId === b) return success(`result ${turn.taskId}`);
    return { ...success(`feedback ${turn.taskId}`), workOutput: { text: `feedback ${turn.taskId}`, disposition: "done" as const, actions: [], review: "changes_requested" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.executor.tick(); await f.executor.idle();
  let value = f.read();
  const work = value.work![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => {
    const current = await f.client.show(f.workspaceId, f.conversationId);
    return (current.sessionDecisions?.length ?? 0) === 1 && f.read().work![0].tasks.filter(task => ["first", "second"].includes(task.id)).every(task => task.state === "needs_revision");
  }, 30);
  await f.drain(2);
  value = f.read();
  const noticeText = (taskId: string) => `步骤 ${taskId} 的复核要求修改，请根据复核结果明确安排返工。`;
  assert.equal(value.transport!.messages.filter(message => message.text === noticeText("first") || message.text === noticeText("second")).length, 0, "both notices wait for the pending choice");
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.answer(decision.messageId, a, "replace");
  await until(f, () => {
    const messages = f.read().transport!.messages;
    return messages.some(message => message.text === noticeText("first")) && messages.some(message => message.text === noticeText("second"));
  }, 20);
  value = f.read();
  const firstReview = value.transport!.messages.find(message => message.senderParticipantId === c && message.text === "feedback first")!;
  const secondReview = value.transport!.messages.find(message => message.senderParticipantId === c && message.text === "feedback second")!;
  const firstNotice = value.transport!.messages.find(message => message.text === noticeText("first"))!;
  const secondNotice = value.transport!.messages.find(message => message.text === noticeText("second"))!;
  assert.deepEqual(firstNotice.inputMessageIds, [firstReview.id]);
  assert.deepEqual(secondNotice.inputMessageIds, [secondReview.id]);
  assert.notEqual(firstNotice.inputMessageIds![0], secondReview.id);
}));

test("retrying a failed work step restores the task and supersedes its failure notice choice", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return safeFailure();
      return timedSuccess("final");
    }
    bCalls++;
    return bCalls === 1 ? unavailable() : timedSuccess("b done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.executor.tick(); await f.executor.idle();
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 20);
  let value = f.read();
  const bMessage = value.transport!.messages.find(message => message.id === value.work![0].taskInputs!["task-b"].dispatchMessageId)!;
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.equal(bMessage.status, "failed");
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bMessage.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bMessage.id }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed", 25);
  value = f.read();
  assert.equal(value.work![0].goal.state, "completed");
  assert.equal(value.work![0].tasks.find(task => task.id === "task-b")!.state, "done");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  const notice = value.transport!.messages.find(message => message.id === decision.messageId)!;
  assert.equal(notice.status, "cancelled");
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === decision.id && event.payload.state === "superseded"));
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: a, messageId: decision.messageId,
    attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "replace" }, randomUUID(), value.revision), /SESSION_DECISION_NOT_PENDING/);
  assert.equal(aCalls, 3);
  assert.equal(bCalls, 2);
}));

test("retrying a child invalidates an old closing failure without a decision", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  const aContextIds: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      aContextIds.push(context.messages.map(message => message.id));
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return success("handled");
      return unavailable();
    }
    bCalls++;
    return bCalls === 1 ? unavailable() : success("b done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === rootReceipt.messageId);
    const closing = execution?.closingMessageId ? f.read().transport!.messages.find(message => message.id === execution.closingMessageId) : undefined;
    return closing?.status === "failed";
  }, 25);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const oldClosingId = execution.closingMessageId!;
  const dispatch = value.transport!.messages.find(message => message.id === execution.delegations.find(edge => edge.id === "step-b")!.dispatchMessageId)!;
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, dispatch.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: dispatch.id }, randomUUID(), value.revision);
  await until(f, () => {
    const current = f.read().executions!.find(item => item.id === execution.id)!;
    const closing = current.closingMessageId ? f.read().transport!.messages.find(message => message.id === current.closingMessageId) : undefined;
    return current.delegations.find(edge => edge.id === "step-b")!.state === "done" && current.closingMessageId !== oldClosingId && closing?.status === "failed";
  }, 25);
  value = f.read();
  const oldClosing = value.transport!.messages.find(message => message.id === oldClosingId)!;
  assert.equal(oldClosing.status, "cancelled", "the stale closing message itself is invalidated");
  assert.equal(aContextIds[3].includes(oldClosingId), false, "the cancelled old closing is not in the new closing prompt context");
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, oldClosingId)).canRetry, false);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: oldClosingId }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  assert.equal(value.executions!.find(item => item.id === execution.id)!.delegations.find(edge => edge.id === "step-b")!.state, "done");
  assert.equal(bCalls, 2);
  assert.equal(aCalls, 4, "delegation, disposition, old closing, new closing");
}));

test("retrying a child supersedes the pending disposition choice", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  const aContextIds: string[][] = [], aContextTexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      aContextIds.push(context.messages.map(message => message.id));
      aContextTexts.push(context.messages.map(message => message.text));
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return safeFailure();
      return timedSuccess("final closing");
    }
    bCalls++;
    return bCalls === 1 ? unavailable() : success("b done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 25);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.equal(decision.messageId, execution.dispositionMessageId);
  assert.equal(decision.participantId, a);
  const dispatch = value.transport!.messages.find(message => message.id === execution.delegations.find(edge => edge.id === "step-b")!.dispatchMessageId)!;
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, dispatch.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: dispatch.id }, randomUUID(), value.revision);
  await until(f, () => f.read().executions!.find(item => item.id === execution.id)?.state === "completed", 25);
  value = f.read();
  const completed = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(completed.state, "completed");
  assert.equal(completed.delegations.find(edge => edge.id === "step-b")!.state, "done");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  const disposition = value.transport!.messages.find(message => message.id === decision.messageId)!;
  assert.equal(disposition.status, "cancelled");
  assert.equal(aContextIds[2].includes(decision.messageId), false, "the cancelled disposition instruction is not in the new closing context");
  assert.equal(aContextTexts[2].some(text => text.includes("以下步骤失败，需要你处置")), false);
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === decision.id && event.payload.state === "superseded"));
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: a, messageId: decision.messageId,
    attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "replace" }, randomUUID(), value.revision), /SESSION_DECISION_NOT_PENDING/);
  assert.equal(aCalls, 3, "delegation, failed disposition, new closing");
  assert.equal(bCalls, 2);
}));

test("a running coordinated closing blocks retrying its failed child", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0;
  let releaseClosing!: () => void; const closingGate = new Promise<void>(resolve => releaseClosing = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return success("handled");
      await closingGate;
      return success("summary");
    }
    return unavailable();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  try {
    await f.executor.tick(); await f.executor.idle();
    await f.executor.tick(); await f.executor.idle();
    await f.executor.tick(); await f.executor.idle();
    assert.equal(aCalls, 2);
    let closingRunning = false;
    for (let i = 0; i < 6 && !closingRunning; i++) {
      await f.executor.tick();
      const execution = f.read().executions?.find(item => item.rootMessageId === rootReceipt.messageId);
      const closing = execution?.closingMessageId ? f.read().transport!.messages.find(message => message.id === execution.closingMessageId) : undefined;
      closingRunning = closing?.status === "running";
      if (!closingRunning) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(closingRunning, true, "the coordinated closing call is running");
    value = f.read();
    const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
    const dispatch = value.transport!.messages.find(message => message.id === execution.delegations.find(edge => edge.id === "step-b")!.dispatchMessageId)!;
    assert.equal(dispatch.status, "failed");
    assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, dispatch.id)).canRetry, false);
    await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: dispatch.id }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
    value = f.read();
    assert.equal(value.executions!.find(item => item.id === execution.id)!.delegations.find(edge => edge.id === "step-b")!.state, "failed");
  } finally { releaseClosing(); await f.executor.idle(); }
}));

test("a delegated action validation failure reports failed in the settlement event", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  f.setRun(async () => success("bad", [
    { kind: "task.delegate", id: "dup", ownerParticipantId: b, title: "B1", request: "first", dependsOn: [] },
    { kind: "task.delegate", id: "dup", ownerParticipantId: b, title: "B2", request: "second", dependsOn: [] },
  ]));
  const receipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: f.read().primaryRevision });
  await until(f, () => f.read().turns?.some(turn => turn.messageId === receipt.messageId && turn.state === "failed") ?? false, 15);
  const value = f.read();
  const turn = value.turns!.find(item => item.messageId === receipt.messageId)!;
  assert.equal(turn.state, "failed");
  const attempt = value.transport!.messages.find(message => message.id === receipt.messageId)!.attempts!.at(-1)!;
  assert.equal(attempt.state, "failed");
  const event = value.transport!.events.find(item => item.kind === "turn.settled" && item.payload.turnId === turn.id)!;
  assert.equal(event.payload.state, "failed", "the settlement event matches the persisted failed turn");
}));

test("a reworked work step cannot retry the old dispatch message", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return success("rework", [{ kind: "task.rework", taskId: "task-b", request: "do C task", ownerParticipantId: c }]);
      return safeFailure();
    }
    if (turn.participantId === b) { bCalls++; return unavailable(); }
    cCalls++;
    return unavailable();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => {
    const work = f.read().work![0];
    const task = work.tasks.find(item => item.id === "task-b")!;
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return decisions.length === 1 && task.ownerId === c && task.state === "failed" && cCalls === 1 && bCalls === 1;
  }, 30);
  const value = f.read();
  const dispatches = value.transport!.messages.filter(message => message.taskId === "task-b" && !message.senderParticipantId);
  assert.equal(dispatches.length, 2);
  const oldMessage = dispatches.find(message => message.text === "do B")!;
  const currentMessage = dispatches.find(message => message.text === "do C task")!;
  assert.ok(oldMessage && currentMessage);
  assert.equal(currentMessage.id, value.work![0].taskInputs!["task-b"].dispatchMessageId);
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, oldMessage.id)).canRetry, false, "an old dispatch cannot be retried after rework");
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, currentMessage.id)).canRetry, true);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: oldMessage.id }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await f.drain(4);
  assert.equal(bCalls, 1);
  assert.equal(cCalls, 1);
  assert.equal(f.read().work![0].tasks.find(task => task.id === "task-b")!.state, "failed");
  assert.equal(f.read().transport!.messages.find(message => message.id === currentMessage.id)!.status, "failed");
}));

test("a coordinated rework cannot retry the historical dispatch message", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return success("rework", [{ kind: "task.rework", taskId: "step-b", request: "do new B" }]);
      return unavailable();
    }
    bCalls++;
    return unavailable();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === rootReceipt.messageId);
    const closing = execution?.closingMessageId ? f.read().transport!.messages.find(message => message.id === execution.closingMessageId) : undefined;
    return bCalls === 2 && closing?.status === "failed";
  }, 30);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const dispatches = value.transport!.messages.filter(message => message.delegationId === "step-b" && !message.senderParticipantId);
  assert.equal(dispatches.length, 2);
  const oldMessage = dispatches.find(message => message.text === "do B")!;
  const currentMessage = dispatches.find(message => message.text === "do new B")!;
  assert.ok(oldMessage && currentMessage);
  assert.equal(currentMessage.id, execution.delegations.find(edge => edge.id === "step-b")!.dispatchMessageId);
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, oldMessage.id)).canRetry, false, "a historical dispatch is not the current edge dispatch");
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, currentMessage.id)).canRetry, true);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: oldMessage.id }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await f.drain(4);
  assert.equal(bCalls, 2);
  const edge = f.read().executions!.find(item => item.id === execution.id)!.delegations.find(item => item.id === "step-b")!;
  assert.equal(edge.state, "failed");
  assert.equal(f.read().transport!.messages.find(message => message.id === currentMessage.id)!.status, "failed");
}));

test("retrying one work failure restores the shared notice for other failed steps", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0, bStarted = 0, cStarted = 0;
  let release!: () => void; const gate = new Promise<void>(resolve => release = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return success("delegate", [
        { kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] },
        { kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] }]);
      return safeFailure();
    }
    if (turn.participantId === b) {
      bCalls++;
      if (bCalls === 1) { bStarted++; await gate; return unavailable(); }
      return success("b done");
    }
    cCalls++;
    if (cCalls === 1) { cStarted++; await gate; return unavailable(); }
    return unavailable();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  for (let i = 0; i < 25 && !(bStarted && cStarted); i++) {
    await f.executor.tick();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(bStarted, 1);
  assert.equal(cStarted, 1);
  release();
  await f.executor.idle();
  await until(f, async () => {
    const work = f.read().work![0];
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return decisions.length === 1 && ["task-b", "task-c"].every(id => work.tasks.find(task => task.id === id)?.state === "failed") && bCalls === 1 && cCalls === 1;
  }, 30);
  let value = f.read();
  const firstDecision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  const firstNoticeId = firstDecision.messageId;
  assert.equal(value.work![0].taskInputs!["task-b"].failure!.noticeMessageId, firstNoticeId, "task-b shares the first failure notice");
  assert.equal(value.work![0].taskInputs!["task-c"].failure!.noticeMessageId, firstNoticeId, "task-c shares the first failure notice");
  const firstNotice = value.transport!.messages.find(message => message.id === firstNoticeId)!;
  assert.ok(firstNotice.text.includes("task-b") && firstNotice.text.includes("task-c"), "the shared notice lists both failed steps");
  const bDispatch = value.transport!.messages.find(message => message.id === value.work![0].taskInputs!["task-b"].dispatchMessageId)!;
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bDispatch.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bDispatch.id }, randomUUID(), value.revision);
  await until(f, async () => {
    const work = f.read().work![0];
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return work.tasks.find(task => task.id === "task-b")!.state === "done" && decisions.length === 1 && decisions[0].id !== firstDecision.id;
  }, 30);
  value = f.read();
  const work = value.work![0];
  assert.equal(work.tasks.find(task => task.id === "task-b")!.state, "done");
  assert.equal(work.tasks.find(task => task.id === "task-c")!.state, "failed");
  assert.equal(work.goal.state, "active", "the remaining failed step keeps the work active instead of pausing it");
  const secondDecision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.notEqual(secondDecision.messageId, firstNoticeId);
  assert.equal(work.taskInputs!["task-c"].failure!.noticeMessageId, secondDecision.messageId);
  assert.equal(value.transport!.messages.find(message => message.id === firstNoticeId)!.status, "cancelled");
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === firstDecision.id && event.payload.state === "superseded"));
  assert.equal(bCalls, 2);
  assert.equal(cCalls, 1);
}));

test("retrying one coordinated failure restores disposition for other failed steps", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] },
        { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] }]);
      return safeFailure();
    }
    if (turn.participantId === b) { bCalls++; return bCalls === 1 ? unavailable() : success("b done"); }
    cCalls++;
    return unavailable();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b, c], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, async () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === rootReceipt.messageId);
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return decisions.length === 1 && !!execution && execution.delegations.every(edge => edge.state === "failed");
  }, 30);
  value = f.read();
  const firstDecision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const firstNoticeId = firstDecision.messageId;
  assert.equal(firstNoticeId, execution.dispositionMessageId);
  const bDispatch = value.transport!.messages.find(message => message.id === execution.delegations.find(edge => edge.id === "step-b")!.dispatchMessageId)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bDispatch.id }, randomUUID(), value.revision);
  await until(f, async () => {
    const current = f.read().executions!.find(item => item.id === execution.id)!;
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return current.delegations.find(edge => edge.id === "step-b")!.state === "done" && decisions.length === 1 && decisions[0].id !== firstDecision.id;
  }, 30);
  value = f.read();
  const current = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(current.state, "active");
  assert.equal(current.delegations.find(edge => edge.id === "step-b")!.state, "done");
  assert.equal(current.delegations.find(edge => edge.id === "step-c")!.state, "failed");
  assert.equal(current.delegations.find(edge => edge.id === "step-c")!.dispositioned, true);
  const secondDecision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.notEqual(secondDecision.messageId, firstNoticeId);
  const secondNotice = value.transport!.messages.find(message => message.id === secondDecision.messageId)!;
  assert.ok(secondNotice.text.includes("step-c"));
  assert.equal(secondNotice.text.includes("step-b"), false, "the new disposition only covers the remaining failed step");
  assert.equal(value.transport!.messages.find(message => message.id === firstNoticeId)!.status, "cancelled");
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === firstDecision.id && event.payload.state === "superseded"));
  assert.equal(bCalls, 2);
  assert.equal(cCalls, 1);
}));

test("resuming after cancelling a closing choice keeps the supplement context", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      contexts.push(context.messages.map(message => message.text));
      if (aCalls === 1) return success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return success("first summary");
      if (aCalls === 3) return success("updated after supplement");
      if (aCalls <= 5) return safeFailure();
      return success("resumed final");
    }
    return success("b done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user", 15);
  let value = f.read();
  const work = value.work![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求：保留原文", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 20);
  const firstDecision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.answer(firstDecision.messageId, a, "cancel");
  value = f.read();
  let currentWork = value.work![0];
  assert.equal(currentWork.goal.state, "waiting_user");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: currentWork.goal.id, action: "resume",
    expectedWorkRevision: currentWork.goal.revision, expectedAuthorityRevision: currentWork.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1 && aCalls === 5, 20);
  const secondDecision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.ok(contexts[4].includes("补充要求：保留原文"), "resumed closing includes the supplement text");
  assert.ok(contexts[4].includes("updated after supplement"), "resumed closing includes the updated result");
  await f.answer(secondDecision.messageId, a, "replace");
  await until(f, () => f.read().work![0].goal.state === "ready_for_user"
    && (f.read().turns?.some(turn => turn.messageId === secondDecision.messageId && turn.id !== secondDecision.attemptId && turn.state === "succeeded") ?? false), 20);
  assert.equal(aCalls, 6);
  assert.ok(contexts[5].includes("补充要求：保留原文"), "replaced new-session closing after resume includes the supplement text");
  assert.ok(contexts[5].includes("updated after supplement"), "replaced new-session closing after resume includes the updated result");
  currentWork = f.read().work![0];
  assert.equal(currentWork.goal.state, "ready_for_user");
}));

test("work step retry respects the reserved closing call budget", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return success("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return safeFailure();
    }
    bCalls++;
    return bCalls <= 3 ? success(`done ${bCalls}`) : unavailable();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => {
    const work = f.read().work![0];
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return work.tasks.filter(task => task.state === "done").length === 4 && work.tasks.some(task => task.state === "failed") && decisions.length === 1;
  }, 30);
  let value = f.read();
  const work = value.work![0];
  const failedTask = work.tasks.find(task => task.state === "failed")!;
  const failedDispatch = value.transport!.messages.find(message => message.id === work.taskInputs![failedTask.id].dispatchMessageId)!;
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, failedDispatch.id)).canRetry, true);
  await f.api.update(f.workspaceId, f.conversationId, current => {
    const target = current.work!.find(item => item.goal.id === work.goal.id)!;
    target.goal.budget.chargedCalls = target.goal.budget.maxCalls - target.goal.budget.reservedClosingCalls;
  }, "test.consume_budget");
  value = f.read();
  const budget = value.work![0].goal.budget;
  assert.equal(budget.chargedCalls, 7);
  assert.equal(budget.maxCalls, 8);
  assert.equal(budget.reservedClosingCalls, 1);
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, failedDispatch.id)).canRetry, false);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: failedDispatch.id }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await f.drain(5);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
  assert.equal(value.work![0].tasks.find(task => task.id === failedTask.id)!.state, "failed");
  assert.equal(bCalls, 4);
  assert.equal(value.transport!.messages.find(message => message.id === failedDispatch.id)!.status, "failed");
}));

test("a coordinated retry restores dependency-cancelled branches", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] },
        { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: ["step-b"] }]);
      if (aCalls === 2) return safeFailure();
      return timedSuccess("final summary");
    }
    if (turn.participantId === b) { bCalls++; return bCalls === 1 ? unavailable() : success("b done"); }
    cCalls++;
    return success("c done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b, c], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, async () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === rootReceipt.messageId);
    const dependent = execution?.delegations.find(edge => edge.id === "step-c");
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return decisions.length === 1 && dependent?.state === "cancelled" && dependent.failureCode === "DELEGATION_DEPENDENCY_FAILED";
  }, 30);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const bDispatch = value.transport!.messages.find(message => message.id === execution.delegations.find(edge => edge.id === "step-b")!.dispatchMessageId)!;
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bDispatch.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bDispatch.id }, randomUUID(), value.revision);
  await until(f, () => f.read().executions!.find(item => item.id === execution.id)?.state === "completed", 35);
  value = f.read();
  const completed = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(completed.state, "completed");
  assert.equal(completed.delegations.find(edge => edge.id === "step-b")!.state, "done");
  assert.equal(completed.delegations.find(edge => edge.id === "step-c")!.state, "done");
  assert.equal(bCalls, 2);
  assert.equal(cCalls, 1, "the dependency-cancelled branch is dispatched after its dependency recovers");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
}));

test("execution budget exhaustion blocks evidence and retry consistently", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return success("handled");
      return unavailable();
    }
    bCalls++;
    return unavailable();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === rootReceipt.messageId);
    const closing = execution?.closingMessageId ? f.read().transport!.messages.find(message => message.id === execution.closingMessageId) : undefined;
    return closing?.status === "failed";
  }, 25);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const dispatch = value.transport!.messages.find(message => message.id === execution.delegations.find(edge => edge.id === "step-b")!.dispatchMessageId)!;
  const closingId = execution.closingMessageId!;
  await f.api.update(f.workspaceId, f.conversationId, current => {
    const target = current.executions!.find(item => item.id === execution.id)!;
    target.budget.calls = target.budget.maxCalls;
  }, "test.budget_exhausted");
  value = f.read();
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, dispatch.id)).canRetry, false);
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, closingId)).canRetry, false);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: dispatch.id }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: closingId }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await f.drain(3);
  assert.equal(bCalls, 1);
  assert.equal(aCalls, 3);
}));

test("consecutive work retries keep the reserved closing call", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0, dCalls = 0, bStarted = 0, cStarted = 0;
  let release!: () => void; const gate = new Promise<void>(resolve => release = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return success("delegate", [
        { kind: "task.delegate", id: "t1", ownerParticipantId: d, title: "T1", request: "do t1", dependsOn: [] },
        { kind: "task.delegate", id: "t2", ownerParticipantId: d, title: "T2", request: "do t2", dependsOn: [] },
        { kind: "task.delegate", id: "t3", ownerParticipantId: d, title: "T3", request: "do t3", dependsOn: [] },
        { kind: "task.delegate", id: "t4", ownerParticipantId: b, title: "T4", request: "do t4", dependsOn: [] },
        { kind: "task.delegate", id: "t5", ownerParticipantId: c, title: "T5", request: "do t5", dependsOn: [] }]);
      return safeFailure();
    }
    if (turn.participantId === b) {
      bCalls++;
      if (bCalls === 1) { bStarted++; await gate; return unavailable(); }
      return success("b done");
    }
    if (turn.participantId === c) {
      cCalls++;
      if (cCalls === 1) { cStarted++; await gate; return unavailable(); }
      return unavailable();
    }
    dCalls++;
    return success(`done ${dCalls}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  for (let i = 0; i < 35 && !(bStarted && cStarted && dCalls === 3); i++) {
    await f.executor.tick();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(bStarted, 1);
  assert.equal(cStarted, 1);
  assert.equal(dCalls, 3);
  release();
  await f.executor.idle();
  await until(f, async () => {
    const work = f.read().work![0];
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return decisions.length === 1 && ["t4", "t5"].every(id => work.tasks.find(task => task.id === id)?.state === "failed");
  }, 25);
  let value = f.read();
  const firstDecision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.equal(value.work![0].goal.budget.chargedCalls, 6);
  assert.equal(value.work![0].taskInputs!["t4"].failure!.noticeMessageId, firstDecision.messageId);
  assert.equal(value.work![0].taskInputs!["t5"].failure!.noticeMessageId, firstDecision.messageId);
  const bDispatch = value.transport!.messages.find(message => message.id === value.work![0].taskInputs!["t4"].dispatchMessageId)!;
  const cDispatch = value.transport!.messages.find(message => message.id === value.work![0].taskInputs!["t5"].dispatchMessageId)!;
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bDispatch.id)).canRetry, true);
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, cDispatch.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bDispatch.id }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(bDispatch.id, value.work![0].taskInputs!["t4"].dispatchMessageId);
  assert.equal(value.transport!.messages.find(message => message.id === bDispatch.id)!.status, "queued");
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, cDispatch.id)).canRetry, false, "an accepted queued retry reserves the closing call");
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: cDispatch.id }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await until(f, () => f.read().work![0].tasks.find(task => task.id === "t4")?.state === "done" && bCalls === 2, 25);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
  assert.equal(value.work![0].goal.budget.maxCalls, 8);
  assert.equal(value.work![0].tasks.find(task => task.id === "t5")!.state, "failed");
  assert.equal(cCalls, 1);
  await f.drain(3);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user", "an exhausted non-closing notice settles the goal instead of looping");
  const pendingNoticeId = value.work![0].taskInputs!["t5"].failure!.noticeMessageId;
  if (pendingNoticeId) assert.notEqual(value.transport!.messages.find(message => message.id === pendingNoticeId)!.status, "queued");
  const exhaustedEvents = value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length;
  await f.drain(10);
  const after = f.read();
  assert.equal(after.work![0].goal.state, "waiting_user");
  assert.equal(after.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, exhaustedEvents, "continued scheduling does not repeat exhausted events");
}));

test("a coordinated child retry is blocked when only the closing call budget remains", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["s1", "s2", "s3", "s4", "s5", "s6"];
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return safeFailure();
    }
    bCalls++;
    return bCalls <= 5 ? timedSuccess(`done ${bCalls}`) : unavailable();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, async () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === rootReceipt.messageId);
    const closing = execution?.closingMessageId ? f.read().transport!.messages.find(message => message.id === execution.closingMessageId) : undefined;
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return !!execution && execution.budget.calls === 7 && closing?.status === "failed" && decisions.length === 1;
  }, 45);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const edge = execution.delegations.find(item => item.id === "s6")!;
  const dispatch = value.transport!.messages.find(message => message.id === edge.dispatchMessageId)!;
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  const closingId = execution.closingMessageId!;
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, dispatch.id)).canRetry, false, "retrying would consume the closing reserve");
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: dispatch.id }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  value = f.read();
  const current = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(current.budget.calls, 7);
  assert.equal(current.closingMessageId, closingId);
  assert.equal(value.transport!.messages.find(message => message.id === closingId)!.status, "failed");
  assert.equal(current.delegations.find(item => item.id === "s6")!.state, "failed");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0].id, decision.id, "the closing choice remains answerable");
  assert.equal(bCalls, 6);
}));

test("a coordinated child retry keeps time for the closing call", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      return safeFailure();
    }
    bCalls++;
    return unavailable();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, async () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === rootReceipt.messageId);
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return !!execution?.dispositionMessageId && decisions.length === 1;
  }, 25);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const dispatchId = execution.delegations.find(edge => edge.id === "step-b")!.dispatchMessageId!;
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, dispatchId)).canRetry, true);
  await f.api.update(f.workspaceId, f.conversationId, current => {
    const target = current.executions!.find(item => item.id === execution.id)!;
    target.budget.maxDurationMs = target.budget.elapsedMs + 40000;
  }, "test.short_duration");
  value = f.read();
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, dispatchId)).canRetry, false, "retrying would leave no time for the closing call");
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: dispatchId }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  value = f.read();
  const current = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(current.dispositionMessageId, execution.dispositionMessageId);
  assert.equal(current.delegations.find(edge => edge.id === "step-b")!.state, "failed");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 1);
  await f.drain(3);
  assert.equal(bCalls, 1);
}));

test("retrying after a successful disposition does not re-disposition other failed steps", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] },
        { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] }]);
      if (aCalls === 2) return success("joint disposition");
      if (aCalls === 3) return safeFailure();
      return timedSuccess("final summary");
    }
    if (turn.participantId === b) { bCalls++; return bCalls === 1 ? unavailable() : success("b done"); }
    cCalls++;
    return unavailable();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b, c], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, async () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === rootReceipt.messageId);
    const closing = execution?.closingMessageId ? f.read().transport!.messages.find(message => message.id === execution.closingMessageId) : undefined;
    const disposition = execution?.dispositionMessageId ? f.read().transport!.messages.find(message => message.id === execution.dispositionMessageId) : undefined;
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return disposition?.status === "succeeded" && closing?.status === "failed" && decisions.length === 1;
  }, 35);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const oldDecision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  const oldClosingId = execution.closingMessageId!;
  const oldDispositionId = execution.dispositionMessageId!;
  const bDispatch = value.transport!.messages.find(message => message.id === execution.delegations.find(edge => edge.id === "step-b")!.dispatchMessageId)!;
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bDispatch.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bDispatch.id }, randomUUID(), value.revision);
  await until(f, () => {
    const current = f.read().executions!.find(item => item.id === execution.id);
    const closing = current?.closingMessageId ? f.read().transport!.messages.find(message => message.id === current.closingMessageId) : undefined;
    return !!current?.closingMessageId && current.closingMessageId !== oldClosingId && closing?.status === "succeeded";
  }, 30);
  value = f.read();
  const current = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(current.delegations.find(edge => edge.id === "step-b")!.state, "done");
  assert.equal(current.delegations.find(edge => edge.id === "step-c")!.state, "failed");
  assert.equal(current.delegations.find(edge => edge.id === "step-c")!.dispositioned, true);
  const dispositions = value.transport!.messages.filter(message => message.workItemId === undefined && message.text.startsWith("以下步骤失败，需要你处置"));
  assert.equal(dispositions.length, 1, "the completed disposition is not dispatched again");
  assert.equal(dispositions[0].id, oldDispositionId);
  assert.equal(value.transport!.messages.filter(message => message.id === oldDispositionId).length, 1);
  assert.equal(value.transport!.messages.find(message => message.id === oldClosingId)!.status, "cancelled");
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === oldDecision.id && event.payload.state === "superseded"));
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.equal(aCalls, 4);
  assert.equal(bCalls, 2);
  assert.equal(cCalls, 1);
}));

test("consecutive coordinated child retries keep the non-closing call reserve", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["s1", "s2", "s3", "s4", "s5"];
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return safeFailure();
      return timedSuccess("final summary");
    }
    bCalls++;
    if (bCalls <= 3) return timedSuccess(`done ${bCalls}`);
    if (bCalls <= 5) return unavailable();
    return timedSuccess("retry done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, async () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === rootReceipt.messageId);
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return !!execution && execution.budget.calls === 6 && decisions.length === 1
      && ["s4", "s5"].every(id => execution.delegations.find(edge => edge.id === id)?.state === "failed");
  }, 40);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  const s4Dispatch = value.transport!.messages.find(message => message.id === execution.delegations.find(edge => edge.id === "s4")!.dispatchMessageId)!;
  const s5Dispatch = value.transport!.messages.find(message => message.id === execution.delegations.find(edge => edge.id === "s5")!.dispatchMessageId)!;
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, s4Dispatch.id)).canRetry, true);
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, s5Dispatch.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: s4Dispatch.id }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === s4Dispatch.id)!.status, "queued");
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, s5Dispatch.id)).canRetry, false, "an accepted queued retry already holds the last non-closing call");
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: s5Dispatch.id }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await until(f, () => {
    const current = f.read().executions!.find(item => item.id === execution.id);
    const closing = current?.closingMessageId ? f.read().transport!.messages.find(message => message.id === current.closingMessageId) : undefined;
    return current?.delegations.find(edge => edge.id === "s4")?.state === "done" && closing?.status === "succeeded";
  }, 35);
  value = f.read();
  const current = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(current.state, "failed");
  assert.equal(current.budget.calls, 8);
  assert.equal(current.delegations.find(edge => edge.id === "s4")!.state, "done");
  assert.equal(current.delegations.find(edge => edge.id === "s5")!.state, "failed");
  assert.equal(aCalls, 3);
  assert.equal(bCalls, 6);
  assert.notEqual(current.closingMessageId, null);
  assert.equal(value.transport!.messages.find(message => message.id === current.closingMessageId)!.status, "succeeded");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === decision.id && event.payload.state === "superseded"));
}));

test("discarding a newer disposition preserves earlier dispositioned steps", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] },
        { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] }]);
      if (aCalls === 2) return success("joint disposition");
      if (aCalls === 3) return safeFailure();
      if (aCalls === 4) return safeFailure();
      return timedSuccess("final summary");
    }
    if (turn.participantId === b) { bCalls++; return bCalls <= 2 ? unavailable() : success("b done"); }
    cCalls++;
    return unavailable();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b, c], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, async () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === rootReceipt.messageId);
    const disposition = execution?.dispositionMessageId ? f.read().transport!.messages.find(message => message.id === execution.dispositionMessageId) : undefined;
    const closing = execution?.closingMessageId ? f.read().transport!.messages.find(message => message.id === execution.closingMessageId) : undefined;
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return disposition?.status === "succeeded" && closing?.status === "failed" && decisions.length === 1 && aCalls === 3;
  }, 30);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const firstDispositionId = execution.dispositionMessageId!;
  const firstClosingId = execution.closingMessageId!;
  const bDispatch = value.transport!.messages.find(message => message.id === execution.delegations.find(edge => edge.id === "step-b")!.dispatchMessageId)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bDispatch.id }, randomUUID(), value.revision);
  await until(f, async () => {
    const current = f.read().executions!.find(item => item.id === execution.id);
    const disposition = current?.dispositionMessageId ? f.read().transport!.messages.find(message => message.id === current.dispositionMessageId) : undefined;
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return !!disposition && disposition.id !== firstDispositionId && decisions.length === 1 && decisions[0].messageId === disposition.id
      && current!.delegations.find(edge => edge.id === "step-b")!.state === "failed" && aCalls === 4;
  }, 30);
  value = f.read();
  const secondDispositionId = value.executions!.find(item => item.id === execution.id)!.dispositionMessageId!;
  const secondDecision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bDispatch.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bDispatch.id }, randomUUID(), value.revision);
  await until(f, () => {
    const current = f.read().executions!.find(item => item.id === execution.id);
    const closing = current?.closingMessageId ? f.read().transport!.messages.find(message => message.id === current.closingMessageId) : undefined;
    return !!current?.closingMessageId && current.closingMessageId !== firstClosingId && closing?.status === "succeeded" && aCalls === 5;
  }, 30);
  value = f.read();
  const current = value.executions!.find(item => item.id === execution.id)!;
  const dispositions = value.transport!.messages.filter(message => message.text.startsWith("以下步骤失败，需要你处置"));
  assert.equal(dispositions.length, 2, "the earlier joint disposition and the discarded step-b disposition are the only notices");
  const firstDisposition = dispositions.find(message => message.id === firstDispositionId)!;
  const secondDisposition = dispositions.find(message => message.id === secondDispositionId)!;
  assert.equal(firstDisposition.status, "succeeded");
  assert.ok(firstDisposition.text.includes("step-b") && firstDisposition.text.includes("step-c"));
  assert.equal(secondDisposition.status, "cancelled");
  assert.ok(secondDisposition.text.includes("step-b"));
  assert.equal(secondDisposition.text.includes("step-c"), false);
  assert.equal(dispositions.filter(message => message.text.includes("step-c")).length, 1, "step-c is not dispatched for disposition again");
  assert.equal(current.delegations.find(edge => edge.id === "step-b")!.state, "done");
  assert.equal(current.delegations.find(edge => edge.id === "step-c")!.state, "failed");
  assert.equal(current.delegations.find(edge => edge.id === "step-c")!.dispositioned, true);
  assert.equal(value.transport!.messages.find(message => message.id === current.closingMessageId)!.status, "succeeded");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === secondDecision.id && event.payload.state === "superseded"));
  assert.equal(aCalls, 5);
  assert.equal(bCalls, 3);
  assert.equal(cCalls, 1);
}));

test("a coordinated retry rejects a session replacement that would spend the closing reserve", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0, dCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      return timedSuccess("delegate", [
        { kind: "task.delegate", id: "d1", ownerParticipantId: d, title: "D1", request: "do d1", dependsOn: [] },
        { kind: "task.delegate", id: "d2", ownerParticipantId: d, title: "D2", request: "do d2", dependsOn: [] },
        { kind: "task.delegate", id: "d3", ownerParticipantId: d, title: "D3", request: "do d3", dependsOn: [] },
        { kind: "task.delegate", id: "d4", ownerParticipantId: d, title: "D4", request: "do d4", dependsOn: [] },
        { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] },
        { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] }]);
    }
    if (turn.participantId === b) { bCalls++; return bCalls === 1 ? unavailable() : success("b done"); }
    if (turn.participantId === c) { cCalls++; return cCalls === 1 ? safeFailure() : success("c done"); }
    dCalls++;
    return timedSuccess(`done ${dCalls}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b, c, d], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, async () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === rootReceipt.messageId);
    const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.find(item => item.participantId === c);
    return !!execution && !!decision && execution.budget.calls === 6
      && ["d1", "d2", "d3", "d4"].every(id => execution.delegations.find(edge => edge.id === id)?.state === "done")
      && execution.delegations.find(edge => edge.id === "step-b")?.state === "failed"
      && !execution.dispositionMessageId;
  }, 40);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const bDispatch = value.transport!.messages.find(message => message.id === execution.delegations.find(edge => edge.id === "step-b")!.dispatchMessageId)!;
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bDispatch.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bDispatch.id }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === bDispatch.id)!.status, "queued");
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === c)!;
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: c,
    messageId: decision.messageId, attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "replace" }, randomUUID(), value.revision), /EXECUTION_BUDGET_EXHAUSTED/);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === decision.messageId)!.status, "failed");
  assert.ok((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.id === decision.id), "the pending choice remains answerable");
  await until(f, () => f.read().executions!.find(item => item.id === execution.id)?.delegations.find(edge => edge.id === "step-b")?.state === "done", 25);
  value = f.read();
  const current = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(current.budget.calls, 7);
  assert.equal(bCalls, 2);
  assert.equal(cCalls, 1);
}));

test("a session replacement keeps the last non-closing call from a following retry", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0, dCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "d1", ownerParticipantId: d, title: "D1", request: "do d1", dependsOn: [] },
        { kind: "task.delegate", id: "d2", ownerParticipantId: d, title: "D2", request: "do d2", dependsOn: [] },
        { kind: "task.delegate", id: "d3", ownerParticipantId: d, title: "D3", request: "do d3", dependsOn: [] },
        { kind: "task.delegate", id: "d4", ownerParticipantId: d, title: "D4", request: "do d4", dependsOn: [] },
        { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] },
        { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] }]);
      return timedSuccess("final summary");
    }
    if (turn.participantId === b) { bCalls++; return unavailable(); }
    if (turn.participantId === c) { cCalls++; return cCalls === 1 ? safeFailure() : timedSuccess("c done"); }
    dCalls++;
    return timedSuccess(`done ${dCalls}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b, c, d], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, async () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === rootReceipt.messageId);
    const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.find(item => item.participantId === c);
    return !!execution && !!decision && execution.budget.calls === 6
      && ["d1", "d2", "d3", "d4"].every(id => execution.delegations.find(edge => edge.id === id)?.state === "done")
      && execution.delegations.find(edge => edge.id === "step-b")?.state === "failed"
      && !execution.dispositionMessageId;
  }, 40);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const bDispatch = value.transport!.messages.find(message => message.id === execution.delegations.find(edge => edge.id === "step-b")!.dispatchMessageId)!;
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === c)!;
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bDispatch.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: c,
    messageId: decision.messageId, attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "replace" }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === decision.messageId)!.status, "queued");
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bDispatch.id)).canRetry, false, "the replaced choice already holds the last non-closing call");
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bDispatch.id }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await until(f, () => {
    const current = f.read().executions!.find(item => item.id === execution.id);
    const closing = current?.closingMessageId ? f.read().transport!.messages.find(message => message.id === current.closingMessageId) : undefined;
    return closing?.status === "succeeded";
  }, 35);
  value = f.read();
  const current = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(current.budget.calls, 8);
  assert.notEqual(current.closingMessageId, null);
  assert.equal(current.delegations.find(edge => edge.id === "step-c")!.state, "done");
  assert.equal(current.delegations.find(edge => edge.id === "step-b")!.state, "failed");
  assert.equal(bCalls, 1);
  assert.equal(cCalls, 2);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
}));

test("a work retry rejects a session replacement that would spend the closing reserve", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let bCalls = 0, cCalls = 0, dCalls = 0, bStarted = 0, cStarted = 0;
  let releaseB!: () => void, releaseC!: () => void;
  const gateB = new Promise<void>(resolve => releaseB = resolve), gateC = new Promise<void>(resolve => releaseC = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return success("delegate", [
      { kind: "task.delegate", id: "d1", ownerParticipantId: d, title: "D1", request: "do d1", dependsOn: [] },
      { kind: "task.delegate", id: "d2", ownerParticipantId: d, title: "D2", request: "do d2", dependsOn: [] },
      { kind: "task.delegate", id: "d3", ownerParticipantId: d, title: "D3", request: "do d3", dependsOn: [] },
      { kind: "task.delegate", id: "d4", ownerParticipantId: d, title: "D4", request: "do d4", dependsOn: [] },
      { kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] },
      { kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] }]);
    if (turn.participantId === b) { bCalls++; if (bCalls === 1) { bStarted++; await gateB; return unavailable(); } return success("b done"); }
    if (turn.participantId === c) { cCalls++; if (cCalls === 1) { cStarted++; await gateC; return safeFailure(); } return success("c done"); }
    dCalls++;
    return success(`done ${dCalls}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  for (let i = 0; i < 45 && !(bStarted && cStarted && dCalls === 4); i++) {
    await f.executor.tick();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(bStarted, 1);
  assert.equal(cStarted, 1);
  assert.equal(dCalls, 4);
  releaseC();
  for (let i = 0; i < 25; i++) {
    if ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === c)) break;
    await f.executor.tick();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  releaseB();
  await f.executor.idle();
  await until(f, async () => {
    const work = f.read().work![0];
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return decisions.length === 1 && decisions[0].participantId === c && work.goal.budget.chargedCalls === 6
      && work.tasks.find(task => task.id === "task-b")?.state === "failed"
      && work.tasks.find(task => task.id === "task-c")?.state === "ready";
  }, 30);
  let value = f.read();
  const work = value.work![0];
  const bDispatch = value.transport!.messages.find(message => message.id === work.taskInputs!["task-b"].dispatchMessageId)!;
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bDispatch.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bDispatch.id }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === bDispatch.id)!.status, "queued");
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: c,
    messageId: decision.messageId, attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "replace" }, randomUUID(), value.revision), /WORK_BUDGET_EXHAUSTED/);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === decision.messageId)!.status, "failed");
  assert.ok((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.id === decision.id));
  await until(f, () => f.read().work![0].tasks.find(task => task.id === "task-b")?.state === "done" && bCalls === 2, 25);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
  assert.equal(cCalls, 1);
}));

test("a work session replacement keeps the last non-closing call from a following retry", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let bCalls = 0, cCalls = 0, dCalls = 0, bStarted = 0, cStarted = 0;
  let releaseB!: () => void, releaseC!: () => void;
  const gateB = new Promise<void>(resolve => releaseB = resolve), gateC = new Promise<void>(resolve => releaseC = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return success("delegate", [
      { kind: "task.delegate", id: "d1", ownerParticipantId: d, title: "D1", request: "do d1", dependsOn: [] },
      { kind: "task.delegate", id: "d2", ownerParticipantId: d, title: "D2", request: "do d2", dependsOn: [] },
      { kind: "task.delegate", id: "d3", ownerParticipantId: d, title: "D3", request: "do d3", dependsOn: [] },
      { kind: "task.delegate", id: "d4", ownerParticipantId: d, title: "D4", request: "do d4", dependsOn: [] },
      { kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] },
      { kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] }]);
    if (turn.participantId === b) { bCalls++; if (bCalls === 1) { bStarted++; await gateB; return unavailable(); } return success("b done"); }
    if (turn.participantId === c) { cCalls++; if (cCalls === 1) { cStarted++; await gateC; return safeFailure(); } return success("c done"); }
    dCalls++;
    return success(`done ${dCalls}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  for (let i = 0; i < 45 && !(bStarted && cStarted && dCalls === 4); i++) {
    await f.executor.tick();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(bStarted, 1);
  assert.equal(cStarted, 1);
  assert.equal(dCalls, 4);
  releaseC();
  for (let i = 0; i < 25; i++) {
    if ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === c)) break;
    await f.executor.tick();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  releaseB();
  await f.executor.idle();
  await until(f, async () => {
    const work = f.read().work![0];
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return decisions.length === 1 && decisions[0].participantId === c && work.goal.budget.chargedCalls === 6
      && work.tasks.find(task => task.id === "task-b")?.state === "failed"
      && work.tasks.find(task => task.id === "task-c")?.state === "ready";
  }, 30);
  let value = f.read();
  const work = value.work![0];
  const bDispatch = value.transport!.messages.find(message => message.id === work.taskInputs!["task-b"].dispatchMessageId)!;
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bDispatch.id)).canRetry, true);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: c,
    messageId: decision.messageId, attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "replace" }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === decision.messageId)!.status, "queued");
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bDispatch.id)).canRetry, false, "the replaced choice already holds the last non-closing call");
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bDispatch.id }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await until(f, () => f.read().work![0].tasks.find(task => task.id === "task-c")?.state === "done" && cCalls === 2, 30);
  await f.drain(3);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
  assert.equal(value.work![0].tasks.find(task => task.id === "task-b")!.state, "failed");
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(bCalls, 1);
}));

test("replacing a coordinator supplement keeps the last non-closing call from a follow-up retry", () => setup(["A", "B", "D"], async f => {
  const [a, b, d] = f.ids;
  let aCalls = 0, bCalls = 0, dCalls = 0, bStarted = 0;
  let releaseB!: () => void; const gateB = new Promise<void>(resolve => releaseB = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return success("delegate", [
        { kind: "task.delegate", id: "d1", ownerParticipantId: d, title: "D1", request: "do d1", dependsOn: [] },
        { kind: "task.delegate", id: "d2", ownerParticipantId: d, title: "D2", request: "do d2", dependsOn: [] },
        { kind: "task.delegate", id: "d3", ownerParticipantId: d, title: "D3", request: "do d3", dependsOn: [] },
        { kind: "task.delegate", id: "d4", ownerParticipantId: d, title: "D4", request: "do d4", dependsOn: [] },
        { kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return safeFailure();
      return success("supplement handled");
    }
    if (turn.participantId === b) { bCalls++; if (bCalls === 1) { bStarted++; await gateB; return unavailable(); } return success("b done"); }
    dCalls++;
    return success(`done ${dCalls}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  for (let i = 0; i < 45 && !(bStarted && dCalls === 4); i++) {
    await f.executor.tick();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(bStarted, 1);
  assert.equal(dCalls, 4);
  let value = f.read();
  const work = value.work![0];
  const supplementReceipt = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  for (let i = 0; i < 25; i++) {
    if ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === a)) break;
    await f.executor.tick();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  releaseB();
  await f.executor.idle();
  await until(f, async () => {
    const current = f.read().work![0];
    const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    return decisions.length === 1 && decisions[0].participantId === a && decisions[0].messageId === supplementReceipt.messageId
      && current.tasks.find(task => task.id === "task-b")?.state === "failed" && current.goal.budget.chargedCalls === 6;
  }, 30);
  value = f.read();
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: a,
    messageId: decision.messageId, attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "replace" }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === decision.messageId)!.status, "queued");
  const bDispatch = value.transport!.messages.find(message => message.id === value.work![0].taskInputs!["task-b"].dispatchMessageId)!;
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bDispatch.id)).canRetry, false, "the replaced coordinator supplement holds the last non-closing call");
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bDispatch.id }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await until(f, () => f.read().work![0].goal.budget.chargedCalls === 7 && aCalls === 3, 25);
  value = f.read();
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.equal(bCalls, 1);
}));

test("a closing message carrying a pending supplement runs within the reserved call", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  let aCalls = 0, bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return success("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      return timedSuccess("final summary with supplement");
    }
    bCalls++;
    return success(`done ${taskIds[bCalls - 1]}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  for (let i = 0; i < 40; i++) {
    const work = f.read().work![0];
    if (work.tasks.filter(task => work.taskInputs?.[task.id]).every(task => task.state === "done") && work.goal.budget.chargedCalls === 7) break;
    await f.executor.tick(); await f.executor.idle();
  }
  let value = f.read();
  let work = value.work![0];
  assert.equal(work.tasks.filter(task => work.taskInputs?.[task.id]).every(task => task.state === "done"), true);
  assert.equal(work.goal.budget.chargedCalls, 7);
  const supplementReceipt = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => {
    const current = f.read().work![0];
    return current.goal.state === "completed" && current.supplements?.[0]?.state === "consumed";
  }, 25);
  value = f.read();
  work = value.work![0];
  assert.equal(work.goal.state, "completed");
  assert.equal(aCalls, 2, "the closing turn carries the supplement without an extra coordinator call");
  assert.equal(work.goal.budget.chargedCalls, 8);
  assert.ok(work.closingMessageId);
  const consumed = value.turns!.find(turn => turn.id === work.supplements![0].consumedTurnId)!;
  assert.equal(consumed.messageId, work.closingMessageId);
  assert.ok(consumed.supplementIds?.includes(work.supplements![0].id));
  assert.equal(value.transport!.messages.find(message => message.id === supplementReceipt.messageId)!.status, "succeeded");
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 0);
}));

test("budget exhaustion releases queued task dispatches for the member queue", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6", "t7"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      return success("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
    }
    return turn.taskId ? success(`done ${turn.taskId}`) : success("follow up handled");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => {
    const work = f.read().work![0];
    return work.goal.state === "waiting_user" && work.tasks.find(task => task.id === "t7")?.state === "waiting_user"
      && work.goal.budget.chargedCalls === 7;
  }, 40);
  let value = f.read();
  let work = value.work![0];
  const task7MessageId = work.taskInputs!["t7"].dispatchMessageId!;
  assert.equal(value.transport!.messages.find(message => message.id === task7MessageId)!.status, "cancelled", "the queued task dispatch is released");
  const exhaustedEvents = value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length;
  await f.drain(10);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.transport!.messages.find(message => message.id === task7MessageId)!.status, "cancelled");
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, exhaustedEvents);
  const revision = value.revision, revisionWork = value.work![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: revisionWork.goal.id, action: "resume",
    expectedWorkRevision: revisionWork.goal.revision, expectedAuthorityRevision: revisionWork.authority.authorityRevision }, randomUUID(), revision);
  await f.drain(3);
  value = f.read();
  work = value.work![0];
  assert.notEqual(work.tasks.find(task => task.id === "t7")!.state, "cancelled", "the paused step stays resumable");
  assert.equal(value.transport!.messages.find(message => message.id === task7MessageId)!.status, "cancelled");
  const receipt = await f.client.send(f.workspaceId, f.conversationId, "follow up", randomUUID(), [b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => f.read().turns?.some(turn => turn.messageId === receipt.messageId && turn.state === "succeeded") ?? false, 25);
  value = f.read();
  assert.equal(value.turns!.find(turn => turn.messageId === receipt.messageId)!.state, "succeeded");
}));

test("cancelling the last blocking choice lets a waiting coordinated round close", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0, dCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "d1", ownerParticipantId: d, title: "D1", request: "do d1", dependsOn: [] },
        { kind: "task.delegate", id: "d2", ownerParticipantId: d, title: "D2", request: "do d2", dependsOn: [] },
        { kind: "task.delegate", id: "d3", ownerParticipantId: d, title: "D3", request: "do d3", dependsOn: [] },
        { kind: "task.delegate", id: "d4", ownerParticipantId: d, title: "D4", request: "do d4", dependsOn: [] },
        { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] },
        { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] }]);
      return timedSuccess("final summary");
    }
    if (turn.participantId === b) { bCalls++; return bCalls === 1 ? unavailable() : success("b done"); }
    if (turn.participantId === c) { cCalls++; return cCalls === 1 ? safeFailure() : success("c done"); }
    dCalls++;
    return timedSuccess(`done ${dCalls}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b, c, d], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, async () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === rootReceipt.messageId);
    const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.find(item => item.participantId === c);
    return !!execution && !!decision && execution.budget.calls === 6 && execution.delegations.find(edge => edge.id === "step-b")?.state === "failed"
      && !execution.dispositionMessageId;
  }, 40);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const bDispatch = value.transport!.messages.find(message => message.id === execution.delegations.find(edge => edge.id === "step-b")!.dispatchMessageId)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bDispatch.id }, randomUUID(), value.revision);
  await until(f, async () => {
    const current = f.read().executions?.find(item => item.id === execution.id);
    const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.find(item => item.participantId === c);
    return !!current && !!decision && current.budget.calls === 7 && current.state === "waiting" && current.waitingReason === "budget"
      && current.closingMessageId === null && current.delegations.find(edge => edge.id === "step-b")?.state === "done";
  }, 25);
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === c)!;
  await f.answer(decision.messageId, c, "cancel");
  await until(f, () => {
    const current = f.read().executions?.find(item => item.id === execution.id);
    const closing = current?.closingMessageId ? f.read().transport!.messages.find(message => message.id === current.closingMessageId) : undefined;
    return !!current?.closingMessageId && closing?.status === "succeeded";
  }, 30);
  value = f.read();
  const current = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(current.budget.calls, 8);
  assert.notEqual(current.closingMessageId, null);
  assert.equal(current.delegations.find(edge => edge.id === "step-c")!.state, "cancelled");
  assert.equal(current.delegations.find(edge => edge.id === "step-c")!.failureCode, "SESSION_DECISION_CANCELLED");
  assert.equal(aCalls, 2);
  assert.equal(bCalls, 2);
  assert.equal(cCalls, 1);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
}));

test("a scheduler budget stop releases dependent dispatches and the member queue", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6", "t7"];
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return success("delegate", [
      ...taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })),
      { kind: "task.delegate", id: "t8", ownerParticipantId: b, title: "t8", request: "do t8", dependsOn: ["t6"] }]);
    return turn.taskId ? success(`done ${turn.taskId}`) : success("follow up handled");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 7, 35);
  let value = f.read();
  const work = value.work![0];
  const t7MessageId = work.taskInputs!["t7"].dispatchMessageId;
  if (t7MessageId) assert.equal(value.transport!.messages.find(message => message.id === t7MessageId)!.status, "cancelled");
  assert.notEqual(work.tasks.find(task => task.id === "t8")!.state, "done");
  const receipt = await f.client.send(f.workspaceId, f.conversationId, "follow up", randomUUID(), [b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => f.read().turns?.some(turn => turn.messageId === receipt.messageId && turn.state === "succeeded") ?? false, 25);
  value = f.read();
  assert.equal(value.turns!.find(turn => turn.messageId === receipt.messageId)!.state, "succeeded");
}));

test("resuming an exhausted work releases the coordinator continuation", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6", "t7"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      return aCalls === 1 ? success("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] }))) : success("a follow up");
    }
    return success(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 7, 35);
  let value = f.read();
  const work = value.work![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: work.goal.id, action: "resume",
    expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain(3);
  value = f.read();
  const queuedContinuation = value.transport!.messages.some(message => message.workItemId === work.goal.id && !message.taskId && !message.senderParticipantId && message.status === "queued");
  assert.equal(queuedContinuation, false, "the coordinator continuation does not stay at the queue head");
  assert.equal(value.work![0].goal.state, "waiting_user");
  const receipt = await f.client.send(f.workspaceId, f.conversationId, "a follow up", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => f.read().turns?.some(turn => turn.messageId === receipt.messageId && turn.state === "succeeded") ?? false, 25);
  assert.equal(aCalls, 2);
}));

test("a late supplement after budget exhaustion leaves the coordinator queue free", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6", "t7"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      return aCalls === 1 ? success("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] }))) : success("a follow up");
    }
    return success(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 7, 35);
  let value = f.read();
  const work = value.work![0];
  const supplementReceipt = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain(3);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  assert.equal(value.transport!.messages.find(message => message.id === supplementReceipt.messageId)!.status, "cancelled");
  const receipt = await f.client.send(f.workspaceId, f.conversationId, "a follow up", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => f.read().turns?.some(turn => turn.messageId === receipt.messageId && turn.state === "succeeded") ?? false, 25);
  assert.equal(aCalls, 2);
}));

test("replacing a closing choice with a supplement folds into a fresh closing within budget", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return success("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return safeFailure();
      return timedSuccess("final folded summary");
    }
    return success(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1
    && !!f.read().work![0].closingMessageId && f.read().work![0].goal.budget.chargedCalls === 7, 35);
  let value = f.read();
  const oldClosingId = value.work![0].closingMessageId!;
  const work = value.work![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain(3);
  value = f.read();
  assert.equal(value.work![0].goal.state, "active", "waiting for the closing choice does not exhaust the goal");
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.equal(decision.messageId, oldClosingId);
  await f.answer(oldClosingId, a, "replace");
  await until(f, () => {
    const current = f.read().work![0];
    return current.goal.state === "completed" && current.supplements?.[0]?.state === "consumed";
  }, 25);
  value = f.read();
  assert.equal(value.work![0].goal.state, "completed");
  assert.equal(aCalls, 3, "the stale closing is not replayed before the fresh closing");
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.transport!.messages.find(message => message.id === oldClosingId)!.status, "cancelled");
  const consumed = value.turns!.find(turn => turn.id === value.work![0].supplements![0].consumedTurnId)!;
  assert.notEqual(consumed.messageId, oldClosingId);
  assert.equal(consumed.messageId, value.work![0].closingMessageId);
  assert.ok(consumed.supplementIds?.includes(value.work![0].supplements![0].id));
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 0);
}));

test("tool result continuation is stored but not left queued after exhaustion", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return success("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
    if (!turn.taskId) return success("follow up handled");
    return turn.taskId === "t6" ? { ...success("read tool"), toolResults: [{ ok: true, saved: "receipt" }] } : success(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => {
    const work = f.read().work![0];
    return work.goal.state === "waiting_user" && work.goal.budget.chargedCalls === 7;
  }, 35);
  let value = f.read();
  const work = value.work![0];
  const continuation = value.transport!.messages.find(message => message.runtime === "read-result");
  assert.ok(continuation, "tool results are still persisted as a message");
  assert.equal(continuation!.status, "cancelled");
  assert.ok(continuation!.text.includes("receipt"));
  assert.equal(work.tasks.find(task => task.id === "t6")!.state, "waiting_user");
  assert.equal(work.taskInputs!["t6"].dispatchMessageId, null);
  const receipt = await f.client.send(f.workspaceId, f.conversationId, "follow up", randomUUID(), [b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await until(f, () => f.read().turns?.some(turn => turn.messageId === receipt.messageId && turn.state === "succeeded") ?? false, 25);
  assert.equal(value.transport!.messages.filter(message => message.runtime === "read-result" && message.status === "queued").length, 0);
}));

test("cancelling a blocking choice cancels downstream dependencies before closing", () => setup(["A", "B", "C", "D", "E"], async f => {
  const [a, b, c, d, e] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0, dCalls = 0, eCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [
        { kind: "task.delegate", id: "d1", ownerParticipantId: d, title: "D1", request: "do d1", dependsOn: [] },
        { kind: "task.delegate", id: "d2", ownerParticipantId: d, title: "D2", request: "do d2", dependsOn: [] },
        { kind: "task.delegate", id: "d3", ownerParticipantId: d, title: "D3", request: "do d3", dependsOn: [] },
        { kind: "task.delegate", id: "d4", ownerParticipantId: d, title: "D4", request: "do d4", dependsOn: [] },
        { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] },
        { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] },
        { kind: "task.delegate", id: "step-d", ownerParticipantId: e, title: "E", request: "do E", dependsOn: ["step-c"] }]);
      return timedSuccess("final summary");
    }
    if (turn.participantId === b) { bCalls++; return bCalls === 1 ? unavailable() : success("b done"); }
    if (turn.participantId === c) { cCalls++; return cCalls === 1 ? safeFailure() : success("c done"); }
    if (turn.participantId === d) { dCalls++; return timedSuccess(`done ${dCalls}`); }
    eCalls++;
    return success("e done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b, c, d, e], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, async () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === rootReceipt.messageId);
    const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.find(item => item.participantId === c);
    return !!execution && !!decision && execution.budget.calls === 6 && execution.delegations.find(edge => edge.id === "step-b")?.state === "failed";
  }, 45);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const bDispatch = value.transport!.messages.find(message => message.id === execution.delegations.find(edge => edge.id === "step-b")!.dispatchMessageId)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bDispatch.id }, randomUUID(), value.revision);
  await until(f, async () => {
    const current = f.read().executions?.find(item => item.id === execution.id);
    const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.find(item => item.participantId === c);
    return !!current && !!decision && current.budget.calls === 7 && current.state === "waiting" && current.waitingReason === "budget"
      && current.delegations.find(edge => edge.id === "step-b")?.state === "done";
  }, 25);
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === c)!;
  await f.answer(decision.messageId, c, "cancel");
  await until(f, () => {
    const current = f.read().executions?.find(item => item.id === execution.id);
    const closing = current?.closingMessageId ? f.read().transport!.messages.find(message => message.id === current.closingMessageId) : undefined;
    return !!current?.closingMessageId && closing?.status === "succeeded";
  }, 30);
  value = f.read();
  const current = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(current.budget.calls, 8);
  assert.equal(current.delegations.find(edge => edge.id === "step-c")!.state, "cancelled");
  assert.equal(current.delegations.find(edge => edge.id === "step-d")!.state, "cancelled");
  assert.equal(current.delegations.find(edge => edge.id === "step-d")!.failureCode, "DELEGATION_DEPENDENCY_FAILED");
  assert.equal(aCalls, 2);
  assert.equal(eCalls, 0);
}));

test("budget exhaustion settles a pending work decision and its delivery", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return success("delegate", [
      { kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] },
      { kind: "task.delegate", id: "d1", ownerParticipantId: d, title: "D1", request: "do d1", dependsOn: [] },
      { kind: "task.delegate", id: "d2", ownerParticipantId: d, title: "D2", request: "do d2", dependsOn: [] },
      { kind: "task.delegate", id: "d3", ownerParticipantId: d, title: "D3", request: "do d3", dependsOn: [] },
      { kind: "task.delegate", id: "d4", ownerParticipantId: d, title: "D4", request: "do d4", dependsOn: [] },
      { kind: "task.delegate", id: "d5", ownerParticipantId: d, title: "D5", request: "do d5", dependsOn: [] },
      { kind: "task.delegate", id: "d6", ownerParticipantId: d, title: "D6", request: "do d6", dependsOn: [] },
      { kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: ["d6"] }]);
    if (turn.participantId === c) return safeFailure();
    if (turn.participantId === d) return success(`done ${turn.taskId}`);
    return success("b done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => {
    const work = f.read().work![0];
    const visible = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
    if (visible.length === 1 && work.tasks.find(task => task.id === "task-c")?.state === "ready") return false;
    return work.goal.state === "waiting_user" && work.goal.budget.chargedCalls === 7 && visible.length === 0;
  }, 40);
  const value = f.read();
  const work = value.work![0];
  assert.equal(work.tasks.find(task => task.id === "task-c")!.state, "waiting_user");
  assert.equal(work.tasks.find(task => task.id === "task-b")!.state, "waiting_user");
  const cMessageId = work.taskInputs!["task-c"].dispatchMessageId!;
  assert.equal(value.transport!.messages.find(message => message.id === cMessageId)!.status, "cancelled");
  const resolved = value.transport!.events.filter(event => event.kind === "session.decision.resolved");
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].payload.state, "cancelled");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
}));

test("one budget exhaustion writes one event for queued steps", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8"];
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return success("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
    return success(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 7, 40);
  let value = f.read();
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 1);
  await f.drain(10);
  value = f.read();
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 1);
  assert.equal(value.work![0].goal.state, "waiting_user");
}));

test("a fresh coordinated dispatch defers to an accepted session replacement", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let bCalls = 0, cCalls = 0, dCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return timedSuccess("delegate", [
      { kind: "task.delegate", id: "d1", ownerParticipantId: d, title: "D1", request: "do d1", dependsOn: [] },
      { kind: "task.delegate", id: "d2", ownerParticipantId: d, title: "D2", request: "do d2", dependsOn: [] },
      { kind: "task.delegate", id: "d3", ownerParticipantId: d, title: "D3", request: "do d3", dependsOn: [] },
      { kind: "task.delegate", id: "d4", ownerParticipantId: d, title: "D4", request: "do d4", dependsOn: [] },
      { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] },
      { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] }]);
    if (turn.participantId === b) { bCalls++; return bCalls === 1 ? unavailable() : success("b done"); }
    if (turn.participantId === c) { cCalls++; return cCalls === 1 ? safeFailure() : success("c done"); }
    dCalls++;
    return timedSuccess(`done ${dCalls}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b, c, d], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  await until(f, async () => {
    const execution = f.read().executions?.find(item => item.rootMessageId === rootReceipt.messageId);
    const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.find(item => item.participantId === c);
    return !!execution && !!decision && execution.budget.calls === 6
      && ["d1", "d2", "d3", "d4"].every(id => execution.delegations.find(edge => edge.id === id)?.state === "done")
      && execution.delegations.find(edge => edge.id === "step-b")?.state === "failed";
  }, 40);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootReceipt.messageId)!;
  const bEdge = execution.delegations.find(edge => edge.id === "step-b")!;
  await f.api.update(f.workspaceId, f.conversationId, current => {
    const target = current.executions!.find(item => item.id === execution.id)!;
    const edge = target.delegations.find(item => item.id === "step-b")!;
    edge.state = "queued"; edge.revision++; delete edge.failureCode; delete edge.dispositioned;
    const message = current.transport!.messages.find(item => item.id === edge.dispatchMessageId)!;
    message.status = "queued"; message.deliveries = []; message.attempts = [];
  }, "test.fresh_dispatch");
  value = f.read();
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === c)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: c,
    messageId: decision.messageId, attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "replace" }, randomUUID(), value.revision);
  await f.drain(3);
  value = f.read();
  assert.equal(cCalls, 2, "the accepted replacement runs before the fresh dispatch");
  assert.equal(bCalls, 1, "the fresh dispatch does not consume the reserved call");
  assert.equal(value.transport!.messages.find(message => message.id === decision.messageId)!.status, "succeeded");
  const current = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(current.delegations.find(edge => edge.id === "step-c")!.state, "done");
  assert.equal(current.delegations.find(edge => edge.id === "step-b")!.state, "queued");
  assert.equal(current.state, "waiting");
  assert.equal(current.waitingReason, "budget");
  assert.ok(bEdge.dispatchMessageId);
}));

test("a fresh work dispatch defers to an accepted session replacement", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let bCalls = 0, cCalls = 0, dCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return success("delegate", [
      { kind: "task.delegate", id: "d1", ownerParticipantId: d, title: "D1", request: "do d1", dependsOn: [] },
      { kind: "task.delegate", id: "d2", ownerParticipantId: d, title: "D2", request: "do d2", dependsOn: [] },
      { kind: "task.delegate", id: "d3", ownerParticipantId: d, title: "D3", request: "do d3", dependsOn: [] },
      { kind: "task.delegate", id: "d4", ownerParticipantId: d, title: "D4", request: "do d4", dependsOn: [] },
      { kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] },
      { kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] }]);
    if (turn.participantId === b) { bCalls++; return bCalls === 1 ? unavailable() : success("b done"); }
    if (turn.participantId === c) { cCalls++; return cCalls === 1 ? safeFailure() : success("c done"); }
    dCalls++;
    return success(`done ${dCalls}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => {
    const work = f.read().work![0];
    const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.find(item => item.participantId === c);
    return !!decision && work.goal.budget.chargedCalls === 6
      && ["d1", "d2", "d3", "d4"].every(id => work.tasks.find(task => task.id === id)?.state === "done")
      && work.tasks.find(task => task.id === "task-b")?.state === "failed";
  }, 40);
  let value = f.read();
  await f.api.update(f.workspaceId, f.conversationId, current => {
    const work = current.work![0];
    const task = work.tasks.find(item => item.id === "task-b")!;
    task.state = "ready"; task.revision++; task.acceptance = null; task.nextStep = null;
    delete work.taskInputs!["task-b"].failure;
    const message = current.transport!.messages.find(item => item.id === work.taskInputs!["task-b"].dispatchMessageId)!;
    message.status = "queued"; message.deliveries = []; message.attempts = [];
  }, "test.fresh_dispatch");
  value = f.read();
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === c)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: c,
    messageId: decision.messageId, attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "replace" }, randomUUID(), value.revision);
  await f.drain(3);
  value = f.read();
  assert.equal(cCalls, 2, "the accepted replacement runs before the fresh work dispatch");
  assert.equal(bCalls, 1, "the fresh work dispatch does not consume the reserved call");
  assert.equal(value.transport!.messages.find(message => message.id === decision.messageId)!.status, "succeeded");
  assert.equal(value.work![0].tasks.find(task => task.id === "task-c")!.state, "done");
  assert.equal(value.work![0].tasks.find(task => task.id === "task-b")!.state, "waiting_user");
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
}));
