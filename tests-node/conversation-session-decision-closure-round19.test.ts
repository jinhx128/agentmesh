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
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-session-closure19-")));
  mkdirSync(root + "/workspace");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  let run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult> = async () => success("ok");
  const executor = new ConversationExecutor(api, { run: input => run(input) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "closure19", primaryCoordination: false,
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
async function setCoordination(f: Setup, auto = true) {
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), value.revision);
  if (auto) {
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "participation.set", enabled: true }, randomUUID(), value.revision);
  }
  return f.read();
}


async function rawReplace(f: Setup, messageId: string, participantId: string) {
  const shown = await f.client.show(f.workspaceId, f.conversationId);
  const pending = shown.sessionDecisions!.find(item => item.messageId === messageId && item.participantId === participantId)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId, messageId,
    attemptId: pending.attemptId, expectedEpoch: pending.epoch, decision: "replace" }, randomUUID(), f.read().revision);
}

for (const mode of ["cancel", "edit"] as const) test(`withdrawing or editing a supplement removes it from a queued closing (${mode})`, () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedToolSuccess("closing tool", [{ ok: true, marker: "withdrawReceiptXYZ" }]);
      if (aCalls === 3) return safeFailure();
      contexts.push(context.messages.map(message => message.text));
      return timedSuccess("final without withdrawn text");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1 && f.read().work![0].goal.budget.chargedCalls === 7, 55);
  let value = f.read();
  const work = value.work![0];
  const readResult = value.transport!.messages.find(message => message.runtime === "read-result")!;
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "WITHDRAWN_SECRET_XYZ", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await rawReplace(f, readResult.id, a);
  await f.api.update(f.workspaceId, f.conversationId, current => { scheduleConversationTasks(current); }, "test.schedule");
  value = f.read();
  const queuedClosing = value.transport!.messages.find(message => message.workItemId === work.goal.id && message.internal && !message.taskId && message.status === "queued" && message.id !== supplement.messageId)!;
  assert.ok(queuedClosing && queuedClosing.inputMessageIds!.includes(supplement.messageId!), "the queued closing initially references the supplement");
  await f.client.command(f.workspaceId, f.conversationId, mode === "cancel"
    ? { kind: "message.cancel", messageId: supplement.messageId! }
    : { kind: "message.edit", messageId: supplement.messageId!, text: "EDITED_SECRET_XYZ" }, randomUUID(), f.read().revision);
  value = f.read();
  assert.equal(value.transport!.messages.find(message => message.id === queuedClosing.id)!.inputMessageIds!.includes(supplement.messageId!), false, "the queued closing no longer carries the withdrawn/edited supplement");
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 4, 35);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 0);
  if (mode === "cancel") assert.equal(value.work![0].supplements![0].state, "undelivered");
  const last = contexts.at(-1)!;
  assert.ok(last.some(text => text.includes("withdrawReceiptXYZ")), "tool evidence stays in context");
  assert.equal(last.some(text => text.includes("WITHDRAWN_SECRET_XYZ") || text.includes("EDITED_SECRET_XYZ")), false, "withdrawn or edited user text is not sent");
}));

test("two consecutive closing replacements keep the original tool evidence", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedToolSuccess("closing tool", [{ ok: true, marker: "chainReceiptXYZ" }]);
      if (aCalls <= 4) return safeFailure();
      contexts.push(context.messages.map(message => message.text));
      return timedSuccess("final after two replacements");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1 && f.read().work![0].goal.budget.chargedCalls === 7, 55);
  let value = f.read();
  const work = value.work![0];
  const firstClosing = value.transport!.messages.find(message => message.runtime === "read-result")!;
  const suppA = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "SUPP_A", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await rawReplace(f, firstClosing.id, a);
  await until(f, async () => {
    const shown = await f.client.show(f.workspaceId, f.conversationId);
    return (shown.sessionDecisions?.length ?? 0) === 1 && shown.sessionDecisions![0].messageId !== firstClosing.id;
  }, 30);
  value = f.read();
  const secondDecision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.equal(value.work![0].goal.budget.chargedCalls, 7);
  const suppB = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "SUPP_B", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await rawReplace(f, secondDecision.messageId, a);
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 5, 35);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  for (const item of value.work![0].supplements!) assert.equal(item.state, "consumed");
  assert.equal(value.transport!.messages.find(message => message.id === suppA.messageId!)!.status, "succeeded");
  assert.equal(value.transport!.messages.find(message => message.id === suppB.messageId!)!.status, "succeeded");
  const last = contexts.at(-1)!;
  assert.ok(last.some(text => text.includes("chainReceiptXYZ")), "the original tool receipt survives two replacements");
  assert.ok(last.some(text => text.includes("SUPP_A")) && last.some(text => text.includes("SUPP_B")));
}));

test("review tool evidence survives an intermediate supplement turn", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return timedToolSuccess("closing tool", [{ ok: true, marker: "evidencePathXYZ" }]);
      contexts.push(context.messages.map(message => message.text));
      return timedSuccess(aCalls === 3 ? "middle coordinator answer" : "final after review");
    }
    if (turn.participantId === b) { bCalls++; return timedSuccess("b done"); }
    cCalls++;
    return { ...timedSuccess("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().transport!.messages.some(message => message.runtime === "read-result" && message.status === "queued"), 35);
  let value = f.read();
  const work = value.work![0];
  const task = work.tasks.find(item => item.id === "task-b")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: work.goal.id, taskId: "task-b",
    expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "REVIEW_SUPP", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 4 && cCalls === 1 && bCalls === 1, 40);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 6);
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId!)!.status, "succeeded");
  assert.ok(contexts.at(-1)!.some(text => text.includes("evidencePathXYZ")), "the final closing keeps the reviewed tool receipt");
  assert.ok(contexts.at(-1)!.some(text => text.includes("REVIEW_SUPP")));
}));

test("review tool evidence survives a rework coordinator turn", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return timedToolSuccess("closing tool", [{ ok: true, marker: "evidenceReworkXYZ" }]);
      if (aCalls === 3) return timedSuccess("rework", [{ kind: "task.rework", taskId: "task-b", request: "fix issues" }]);
      contexts.push(context.messages.map(message => message.text));
      return timedSuccess("final after rework");
    }
    if (turn.participantId === b) { bCalls++; return timedSuccess(`b result ${bCalls}`); }
    cCalls++;
    const review = cCalls === 1 ? "changes_requested" as const : "pass" as const;
    return { ...timedSuccess(review), workOutput: { text: review, disposition: "done" as const, actions: [], review } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().transport!.messages.some(message => message.runtime === "read-result" && message.status === "queued"), 35);
  let value = f.read();
  const work = value.work![0];
  const task = work.tasks.find(item => item.id === "task-b")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: work.goal.id, taskId: "task-b",
    expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 4 && bCalls === 2 && cCalls === 2, 50);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.ok(contexts.at(-1)!.some(text => text.includes("evidenceReworkXYZ")), "the final closing keeps the reviewed tool receipt after rework");
}));

test("review resolves a pending closing decision and keeps its receipt", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4"];
  let aCalls = 0, cCalls = 0;
  const contexts: string[][] = [];
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return timedToolSuccess("closing tool", [{ ok: true, marker: "decisionEvidenceXYZ" }]);
      if (aCalls === 3) return safeFailure();
      contexts.push(context.messages.map(message => message.text));
      return timedSuccess("final after reviewed decision");
    }
    if (turn.participantId === b) return timedSuccess(`done ${turn.taskId}`);
    cCalls++;
    return { ...timedSuccess("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1 && f.read().work![0].goal.budget.chargedCalls === 6, 50);
  let value = f.read();
  const work = value.work![0];
  const closing = value.transport!.messages.find(message => message.id === work.closingMessageId)!;
  const task = work.tasks.find(item => item.id === "t1")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: work.goal.id, taskId: "t1",
    expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  value = f.read();
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0, "the stale closing choice is settled");
  assert.equal(value.transport!.messages.find(message => message.id === closing.id)!.status, "cancelled");
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 4 && cCalls === 1, 40);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.ok(contexts.at(-1)!.some(text => text.includes("decisionEvidenceXYZ")), "tool evidence is preserved after reviewing the pending choice");
}));

test("withdrawing the only activating supplement restores the waiting state", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return timedSuccess("delegate", [
      { kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] },
      { kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
    if (turn.participantId === c) { cCalls++; return cCalls === 1 ? safeFailure() : timedSuccess("c done"); }
    bCalls++;
    if (turn.taskId === "task-b" && bCalls === 1) return timedToolSuccess("read B", [{ ok: true, saved: "receipt" }]);
    return timedSuccess("b done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await waitFor(f, async () => {
    const shown = await f.client.show(f.workspaceId, f.conversationId);
    return (shown.sessionDecisions?.some(item => item.participantId === c) ?? false)
      && f.read().transport!.messages.some(message => message.runtime === "read-result" && message.status === "queued");
  }, 45);
  let value = f.read();
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === c)!;
  await f.answer(decision.messageId, c, "cancel");
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  const readResult = value.transport!.messages.find(message => message.runtime === "read-result" && message.status === "queued")!;
  assert.ok(readResult);
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: value.work![0].goal.id, action: "supplement",
    text: "TEMP_ACTIVATION", expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "message.cancel", messageId: supplement.messageId! }, randomUUID(), f.read().revision);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user", "cancelling the only activating supplement restores waiting");
  assert.equal(value.work![0].supplements![0].state, "undelivered");
  await f.drain(5);
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user");
  assert.equal(bCalls, 1);
  assert.equal(cCalls, 1);
  assert.equal(value.transport!.messages.find(message => message.id === readResult.id)!.status, "queued");
}));

test("a waiting work with a valid closing choice is not exhausted by the waiting sweep", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return safeFailure();
      return timedSuccess("final summary");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length === 1 && f.read().work![0].goal.budget.chargedCalls === 7, 55);
  let value = f.read();
  const closingId = value.work![0].closingMessageId!;
  await f.api.update(f.workspaceId, f.conversationId, current => { current.work![0].goal.state = "waiting_user"; current.work![0].goal.revision++; }, "test.waiting_user");
  await f.drain(2);
  value = f.read();
  assert.equal(value.work![0].closingMessageId, closingId);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 1, "the closing choice remains answerable");
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 0);
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.answer(decision.messageId, a, "replace");
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 3, 30);
  assert.equal(f.read().work![0].goal.budget.chargedCalls, 8);
}));

test("a legacy waiting state with a pending supplement is repaired instead of exhausted", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5"];
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
      if (aCalls === 2) return waitResult("need input");
      return timedSuccess("final after legacy pending supplement");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].goal.budget.chargedCalls === 7, 45);
  let value = f.read();
  const oldClosing = value.transport!.messages.find(message => message.workItemId === value.work![0].goal.id && !message.taskId && message.internal)!;
  await f.api.update(f.workspaceId, f.conversationId, current => {
    const work = current.work![0];
    work.closingMessageId = oldClosing.id;
    const implicit = work.tasks.find(task => !work.taskInputs![task.id])!;
    implicit.state = "waiting_user"; implicit.revision++;
  }, "test.legacy");
  value = f.read();
  const work = value.work![0];
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "LEGACY_PENDING_SUPP", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await f.api.update(f.workspaceId, f.conversationId, current => {
    const target = current.work![0];
    target.closingMessageId = oldClosing.id;
    const implicit = target.tasks.find(task => !target.taskInputs![task.id])!;
    implicit.state = "waiting_user"; implicit.revision++;
    target.goal.state = "waiting_user"; target.goal.revision++;
  }, "test.legacy.waiting");
  value = f.read();
  assert.equal(value.work![0].goal.state, "waiting_user", "saved goal is waiting_user before scheduling");
  assert.equal(value.work![0].closingMessageId, oldClosing.id, "saved closing identity is restored before scheduling");
  assert.equal(value.work![0].tasks.find(task => !value.work![0].taskInputs![task.id])!.state, "waiting_user", "saved implicit task is waiting_user before scheduling");
  assert.equal(value.work![0].supplements![0].state, "pending", "saved supplement is pending before scheduling");
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 3, 40);
  value = f.read();
  const finished = value.work![0];
  assert.equal(finished.goal.budget.chargedCalls, 8);
  assert.equal(finished.supplements![0].state, "consumed");
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId!)!.status, "succeeded");
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 0);
}));

test("a closing delegate filtered by the auto-participation cap still completes the execution", () => setup(["A", "B", "C", "D", "E", "F"], async f => {
  const [a, b, c, d, e, g] = f.ids;
  let aCalls = 0, fCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [b, c, d, e].map((id, index) => ({ kind: "task.delegate", id: `step-${index}`, ownerParticipantId: id, title: id, request: "work", dependsOn: [] })));
      return timedSuccess("closing delegate", [{ kind: "task.delegate", id: "step-f", ownerParticipantId: g, title: "F", request: "do F", dependsOn: [] }]);
    }
    if (turn.participantId === g) { fCalls++; return timedSuccess("f done"); }
    return timedSuccess("member done");
  });
  let value = await setCoordination(f);
  const root = await f.client.command(f.workspaceId, f.conversationId, { kind: "send", text: "ROOT", participantIds: [b, c, d, e, g],
    routingVersion: 2, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true, expectedCoordinatorAutoParticipation: true }, randomUUID(), value.revision);
  await until(f, () => f.read().executions?.find(item => item.rootMessageId === root.messageId)?.state === "completed" && aCalls === 2, 45);
  value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === root.messageId)!;
  assert.equal(execution.budget.calls, 6);
  assert.equal(fCalls, 0);
  assert.equal(execution.delegations.length, 4);
  assert.ok(execution.participationOmitted?.includes(g), JSON.stringify({ omitted: execution.participationOmitted, nonParticipation: execution.nonParticipation, delegations: execution.delegations.map(d => d.ownerParticipantId) }));
  assert.ok(execution.nonParticipation?.some(entry => entry.participantId === g && /上限/.test(entry.reason)));
}));

test("work.review on a ready_for_user result reactivates review and accepts the refreshed result", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      return timedSuccess(`summary ${aCalls}`);
    }
    if (turn.participantId === b) { bCalls++; return timedSuccess("b done"); }
    cCalls++;
    return { ...timedSuccess("review pass"), workOutput: { text: "review pass", disposition: "done" as const, actions: [], review: "pass" as const } };
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2, 30);
  let value = f.read();
  const work = value.work![0];
  const task = work.tasks.find(item => item.id === "task-b")!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: work.goal.id, taskId: "task-b",
    expectedTaskRevision: task.revision, reviewerParticipantId: c }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].goal.state, "active", "reviewing a ready_for_user result makes the work schedulable again");
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 3 && cCalls === 1, 40);
  value = f.read();
  const finished = value.work![0];
  assert.equal(finished.goal.budget.chargedCalls, 5);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.accept", workItemId: finished.goal.id,
    expectedWorkRevision: finished.goal.revision, expectedResultRevision: finished.resultRevision! }, randomUUID(), value.revision);
  assert.equal(f.read().work![0].goal.state, "completed");
  assert.equal(bCalls, 1);
}));

test("tool result exhaustion records one event and keeps the specialized task note", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const taskIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, title: id, request: `do ${id}`, dependsOn: [] })));
    if (turn.taskId === "t6") return timedToolSuccess("read t6", [{ ok: true, saved: "receipt" }]);
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => {
    const work = f.read().work![0];
    return work.goal.state === "waiting_user" && work.goal.budget.chargedCalls === 7 && work.tasks.find(task => task.id === "t6")?.state === "waiting_user";
  }, 45);
  let value = f.read();
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 1);
  const note = value.work![0].tasks.find(task => task.id === "t6")!.nextStep;
  assert.ok(note);
  assert.match(note, /文件工具结果已保存/);
  await f.drain(5);
  value = f.read();
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 1);
  assert.equal(value.work![0].tasks.find(task => task.id === "t6")!.nextStep, note);
}));

test("a ready_for_user supplement with only the reserve call schedules a fresh closing", () => setup(["A", "B"], async f => {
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
      return timedSuccess("second summary with supplement");
    }
    return timedSuccess(`done ${turn.taskId}`);
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 2 && f.read().work![0].goal.budget.chargedCalls === 7, 45);
  let value = f.read();
  const work = value.work![0];
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "SUPP_RESERVED", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "ready_for_user" && aCalls === 3 && f.read().work![0].supplements![0].state === "consumed", 35);
  value = f.read();
  assert.equal(value.work![0].goal.budget.chargedCalls, 8);
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId!)!.status, "succeeded");
  assert.equal(value.transport!.events.filter(event => event.kind === "work.budget_exhausted").length, 0);
  assert.ok(contexts.at(-1)!.some(text => text.includes("SUPP_RESERVED")));
}));

test("a waiting step receives the supplement answer on redispatch", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0, bCalls = 0, sawAnswer = false;
  f.setRun(async ({ turn, context }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return timedSuccess("delegate", [{ kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] }]);
      if (aCalls === 2) return timedSuccess("coordinator answered supplement");
      return timedSuccess("final after answer");
    }
    bCalls++;
    if (bCalls === 1) return waitResult("need info");
    sawAnswer = context.messages.some(message => message.text.includes("ANSWER_MARKER_123"));
    return sawAnswer ? timedSuccess("resolved with answer") : waitResult("still missing");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, () => f.read().work![0].goal.state === "waiting_user" && f.read().work![0].tasks.find(task => task.id === "t1")!.state === "waiting_user", 30);
  let value = f.read();
  const work = value.work![0];
  const supplement = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "ANSWER_MARKER_123", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed" && aCalls === 3 && bCalls === 2, 40);
  value = f.read();
  assert.equal(sawAnswer, true);
  assert.equal(value.work![0].goal.budget.chargedCalls, 5);
  assert.equal(value.work![0].supplements![0].state, "consumed");
  assert.equal(value.transport!.messages.find(message => message.id === supplement.messageId!)!.status, "succeeded");
}));
