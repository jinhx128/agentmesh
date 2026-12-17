import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConversationSchema } from "@agentmesh/core";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor, type ConversationTurnResult, type ConversationTurnRunner } from "../packages/runtime/src/conversations/executor.js";
import { prepareBindingRetry } from "../packages/runtime/src/conversations/binding-retry.js";
import { commitConversationIntent } from "../packages/runtime/src/conversations/intent-routing.js";
import { sessionDecisionViews } from "../packages/runtime/src/conversations/session-decisions.js";
import { profileHash } from "../packages/runtime/src/conversations/lifecycle.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { createLegacyConversation } from "./helpers/legacy-conversation.js";

const profile = { toolId: "codex-cli", model: "test", reasoningEffort: "none" };
const success = (text: string, actions: any[] = []): ConversationTurnResult => ({ state: "succeeded", code: null, text,
  unspawned: false, startedAt: null, endedAt: null, ...(actions.length ? { workOutput: { text, disposition: "done" as const, actions } } : {}) });
const safeFailure = (code = "NATIVE_SESSION_UNAVAILABLE"): ConversationTurnResult => ({ state: "failed", code, text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString(), safeToRetry: true });
const legacyFailure = (code = "NATIVE_SESSION_UNAVAILABLE"): ConversationTurnResult => ({ state: "failed", code, text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString() });

interface Setup {
  root: string; api: ReturnType<typeof createConversationApi>; client: ConversationClient; executor: ConversationExecutor;
  workspaceId: string; conversationId: string; ids: string[]; read: () => ReturnType<ReturnType<typeof createConversationApi>["store"]["read"]>;
  drain: (times?: number) => Promise<void>; send: (text: string, recipients?: string[]) => Promise<string>;
  answer: (messageId: string, participantId: string, decision: "replace" | "cancel") => Promise<void>;
  setRun: (run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult>) => void;
}
async function setup(names: string[], body: (f: Setup) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-session-decisions-")));
  mkdirSync(root + "/workspace");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  let run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult> = async () => success("ok");
  const executor = new ConversationExecutor(api, { run: input => run(input) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "decisions", primaryCoordination: false,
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
}
function assertProofsMatchAttempts(value: ReturnType<Setup["read"]>, manual: { turnProofs: Array<{ turnId: string; evidenceHash: string }> }) {
  assert.ok(manual.turnProofs.length > 0);
  for (const proof of manual.turnProofs) {
    const turn = value.turns!.find(item => item.id === proof.turnId)!;
    const message = value.transport!.messages.find(item => item.id === turn.messageId)!;
    const attempt = message.attempts!.find(item => item.id === turn.id)!;
    assert.equal(proof.evidenceHash, createHash("sha256").update(JSON.stringify(attempt)).digest("hex"), "manual close proof matches the persisted attempt");
  }
}

test("a pending session decision persists, blocks only that member's queue, survives a new executor, and refunds its call budget", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const runs: string[] = [];
  f.setRun(async ({ turn }) => {
    runs.push(`${turn.participantId}:${turn.messageId}`);
    if (turn.participantId === a && runs.filter(item => item.endsWith(`:${turn.messageId}`)).length === 1) return safeFailure();
    return success(`ok-${turn.participantId}`);
  });
  const m1 = await f.send("M1", [a]);
  let value = f.read();
  const failure = value.transport!.messages.find(item => item.id === m1)!;
  assert.equal(failure.status, "failed");
  assert.equal(failure.attempts!.at(-1)!.code, "NATIVE_SESSION_UNAVAILABLE");
  const execution = value.executions!.find(item => item.ownerParticipantId === a)!;
  assert.equal(execution.budget.calls, 0, "a pre-send decision failure does not spend the request's call budget");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length, 1);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: m1 }, randomUUID(), value.revision), /SESSION_DECISION_PENDING/);
  const pendingEvidence = await f.client.messageEvidence(f.workspaceId, f.conversationId, m1);
  assert.equal(pendingEvidence.canRetry, false, "a delivery waiting for a session choice is not an ordinary retry");
  assert.equal(pendingEvidence.nextAction, "answer_session_decision");

  // A later message for A stays queued; B's own request still runs.
  const m2 = await f.send("M2", [a]);
  const b1 = await f.send("B1", [b]);
  value = f.read();
  assert.equal(value.transport!.messages.find(item => item.id === m2)!.status, "queued");
  assert.equal(value.transport!.messages.find(item => item.id === b1)!.status, "succeeded");

  // Restarting the executor does not lose the durable choice.
  const { executor: _unused } = { executor: undefined };
  void _unused;
  const restarted = new ConversationExecutor(f.api, { async run() { throw new Error("queued member must not run before the choice"); } });
  try {
    await restarted.tick(); await restarted.idle();
    assert.equal(f.read().transport!.messages.find(item => item.id === m2)!.status, "queued");
    assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length, 1);
  } finally { await restarted.stop(); }

  // Answering replace re-runs M1, not a duplicate; M2 follows once M1 succeeds.
  f.setRun(async ({ turn }) => { runs.push(`${turn.participantId}:${turn.messageId}`); return success(`ok-${turn.participantId}`); });
  await f.answer(m1, a, "replace");
  value = f.read();
  assert.equal(value.transport!.messages.find(item => item.id === m1)!.status, "succeeded");
  assert.equal(value.transport!.messages.find(item => item.id === m2)!.status, "succeeded");
  assert.equal(runs.filter(item => item === `${a}:${m1}`).length, 2, "one failed preflight attempt and one successful execution");
  assert.equal(runs.filter(item => item === `${a}:${m2}`).length, 1);
  assert.equal(value.executions!.find(item => item.ownerParticipantId === a)!.state, "completed");
}));

test("multiple direct recipients keep independent executions and decisions", () => setup(["P", "A", "B"], async f => {
  const [a, b] = [f.ids[1], f.ids[2]];
  const runs: Array<{ participantId: string; messageId: string }> = [];
  let failParticipant = b;
  f.setRun(async ({ turn }) => {
    runs.push({ participantId: turn.participantId, messageId: turn.messageId });
    const firstForTurn = runs.filter(item => item.participantId === turn.participantId && item.messageId === turn.messageId).length === 1;
    if (firstForTurn && (failParticipant === "both" || turn.participantId === failParticipant)) return safeFailure();
    return success(`ok-${turn.participantId}`);
  });
  const messageId = await f.send("BOTH", [a, b]);
  let value = f.read();
  const executions = value.executions!;
  const execA = executions.find(item => item.ownerParticipantId === a)!, execB = executions.find(item => item.ownerParticipantId === b)!;
  assert.equal(execA.state, "completed");
  assert.equal(execB.state, "active");
  assert.equal(value.transport!.messages.find(item => item.id === messageId)!.status, "failed");

  await f.answer(messageId, b, "replace");
  value = f.read();
  assert.equal(value.executions!.find(item => item.id === execA.id)!.state, "completed");
  assert.equal(value.executions!.find(item => item.id === execB.id)!.state, "completed");
  assert.equal(value.transport!.messages.find(item => item.id === messageId)!.status, "succeeded");
  assert.ok(value.transport!.messages.some(item => item.senderParticipantId === a));
  assert.ok(value.transport!.messages.some(item => item.senderParticipantId === b));

  // Cancelling one failed recipient must not cancel the other recipient's execution.
  failParticipant = "both";
  const bothId = await f.send("BOTH_AGAIN", [a, b]);
  value = f.read();
  const secondA = value.executions!.filter(item => item.rootMessageId === bothId).find(item => item.ownerParticipantId === a)!;
  const secondB = value.executions!.filter(item => item.rootMessageId === bothId).find(item => item.ownerParticipantId === b)!;
  await f.answer(bothId, b, "cancel");
  value = f.read();
  assert.equal(value.executions!.find(item => item.id === secondB.id)!.state, "cancelled");
  assert.equal(value.executions!.find(item => item.id === secondA.id)!.state, "active");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length, 1);
  await f.answer(bothId, a, "cancel");
  value = f.read();
  assert.equal(value.executions!.find(item => item.id === secondA.id)!.state, "cancelled");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length, 0);
}));

test("a failed delegated step waits for the choice without failing its execution or triggering coordinator disposition", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let bRuns = 0;
  f.setRun(async ({ turn, conversation }) => {
    if (turn.participantId === a && !turn.delegationId && conversation.turns!.length <= 1) {
      return success("delegate", [{ kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B step", request: "do B", dependsOn: [] }]);
    }
    if (turn.participantId === b) { bRuns++; return bRuns === 1 ? safeFailure() : success("b done"); }
    return success("coordinator done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  const rootId = await f.send("ROOT", [a, b]);
  let value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootId)!;
  const edge = execution.delegations.find(item => item.id === "step-b")!;
  assert.equal(execution.state, "active");
  assert.equal(edge.state, "running", "a pending decision is not settled as a failed delegation");
  assert.equal(value.transport!.messages.some(item => item.text.includes("以下步骤失败")), false, "no disposition is generated while the person decides");
  const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].participantId, b);
  const dispatch = value.transport!.messages.find(item => item.id === decisions[0].messageId)!;
  assert.equal(dispatch.status, "failed");

  await f.answer(dispatch.id, b, "replace");
  value = f.read();
  const done = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(done.state, "completed");
  assert.equal(done.delegations.find(item => item.id === "step-b")!.state, "done");
  assert.ok(value.transport!.messages.some(item => item.senderParticipantId === b && item.text === "b done"));
}));

test("a work coordinator and a work step wait for the choice before task or goal failure settlement", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let coordinatorRuns = 0, bRuns = 0, successful = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a && !turn.taskId) {
      coordinatorRuns++;
      if (coordinatorRuns === 1) return safeFailure();
      if (coordinatorRuns === 2) { successful++; return success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B task", request: "do task", dependsOn: [] }]); }
      successful++; return success("work done");
    }
    if (turn.participantId === b) { bRuns++; if (bRuns === 1) return safeFailure(); successful++; return success("task done"); }
    successful++; return success("done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.drain();
  let value = f.read();
  const work = value.work![0];
  assert.equal(work.goal.state, "active", "a pre-send work coordinator failure does not fail the goal");
  assert.equal(work.goal.budget.chargedCalls, 0, "the pre-send failure refunds the work call budget");
  assert.equal(successful, 0);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length, 1);
  const rootMessage = value.transport!.messages.find(item => item.id === work.authority.originMessageId)!;
  await f.answer(rootMessage.id, a, "replace");
  value = f.read();
  const activeWork = value.work![0];
  assert.equal(activeWork.goal.state, "active");
  assert.equal(activeWork.tasks.length, 2, "the coordinator delegated after the new session was confirmed");

  await f.drain();
  value = f.read();
  const task = value.work![0].tasks.find(item => item.id === "task-b")!;
  assert.equal(task.state, "ready", "a waiting step is not turned into a failed task");
  assert.equal(value.work![0].goal.state, "active");
  const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
  assert.equal(decisions.length, 1);
  const dispatch = value.transport!.messages.find(item => item.id === decisions[0].messageId)!;
  assert.equal(value.work![0].goal.budget.chargedCalls, 1, "the failed step did not consume a work call");
  await f.answer(dispatch.id, b, "replace");
  value = f.read();
  assert.equal(value.work![0].tasks.find(item => item.id === "task-b")!.state, "done");
  assert.equal(value.work![0].goal.state, "completed");
  assert.equal(value.work![0].goal.budget.chargedCalls, 3, "only the three successful calls are charged");
  assert.equal(successful, 3);
}));

test("legacy failed attempts without trusted pre-send evidence do not expose or accept a new-session choice", () => setup(["A"], async f => {
  f.setRun(async () => legacyFailure());
  const messageId = await f.send("OLD", [f.ids[0]]);
  const value = f.read();
  const message = value.transport!.messages.find(item => item.id === messageId)!;
  assert.equal(message.attempts!.at(-1)!.code, "NATIVE_SESSION_UNAVAILABLE");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length, 0);
  await assert.rejects(f.answer(messageId, f.ids[0], "replace"), /SESSION_DECISION_NOT_PENDING/);
  assert.deepEqual(f.read(), value, "rejecting an old record does not change the conversation");
}));

test("session decision and applied-config events stay readable by the strict conversation schema and persist no new participant field", () => setup(["A"], async f => {
  const [a] = f.ids;
  f.setRun(async ({ turn }) => turn.participantId === a && f.read().turns!.length <= 1 ? safeFailure("NATIVE_PROFILE_SWITCH_UNSUPPORTED") : success("ok"));
  const sent = await f.client.command(f.workspaceId, f.conversationId, { kind: "member.config", participantId: a,
    profile: { ...profile, reasoningEffort: "high" } }, randomUUID(), f.read().revision);
  void sent;
  const messageId = await f.send("SWITCH", [a]);
  const value = f.read();
  assert.equal(value.transport!.events.some(event => event.kind === "member.config.applied"), true);
  assert.equal(value.transport!.events.some(event => event.kind === "session.decision.pending"), true);
  const serialized = JSON.parse(JSON.stringify(value));
  const parsed = ConversationSchema.parse(serialized);
  assert.equal((parsed.transport!.messages.find(item => item.id === messageId)!.attempts!.at(-1)!.code), "NATIVE_PROFILE_SWITCH_UNSUPPORTED");
  const allowed = new Set(["id", "profileId", "name", "responsibility", "permissionMode", "commandNetwork", "confirmChanges", "userExtensions",
    "enabled", "joinedSequence", "leftSequence", "sessionEpoch", "configHash", "toolId", "profile", "configRevision", "pendingConfig"]);
  for (const participant of serialized.participants) assert.deepEqual(Object.keys(participant).filter(key => !allowed.has(key)), []);
}));


test("saving a new configuration supersedes a pending decision and settles its execution", () => setup(["A"], async f => {
  const [a] = f.ids;
  f.setRun(async () => safeFailure());
  const messageId = await f.send("SWITCH", [a]);
  let value = f.read();
  const execution = value.executions!.find(item => item.ownerParticipantId === a)!;
  assert.equal(execution.state, "active");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length, 1);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "member.config", participantId: a,
    profile: { ...profile, reasoningEffort: "high" } }, randomUUID(), value.revision);
  value = f.read();
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.state === "superseded"), "the superseded choice is durably resolved");
  assert.equal(value.executions!.find(item => item.id === execution.id)!.state, "cancelled", "the unsettled execution is not stranded active");
  assert.equal(value.transport!.messages.find(item => item.id === messageId)!.status, "cancelled");
  const evidence = await f.client.messageEvidence(f.workspaceId, f.conversationId, messageId);
  assert.equal(evidence.canRetry, false);
  await f.drain();
}));

test("an explicit binding replacement on another message cannot invalidate a pending session decision", () => setup(["A"], async f => {
  const [a] = f.ids;
  let call = 0;
  f.setRun(async () => ++call === 1 ? safeFailure("NATIVE_BINDING_CONFIG_CHANGED") : call === 2 ? safeFailure() : success("ok"));
  const first = await f.send("ROUTE", [a]);
  const second = await f.send("LOST", [a]);
  let value = f.read();
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length, 1);
  assert.equal(value.turns!.find(item => item.messageId === second)!.state, "failed");
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: first,
    replacement: { participantId: a, expectedEpoch: 1 } }, randomUUID(), value.revision), /SESSION_DECISION_PENDING/);
  value = f.read();
  assert.equal(value.participants[0].sessionEpoch, 1);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length, 1);
  await f.drain();
}));

test("a pending choice follows executor control cancellation instead of stranding pendingControl", () => setup(["A"], async f => {
  const [a] = f.ids;
  let release!: () => void; const gate = new Promise<void>(resolve => release = resolve);
  let calls = 0;
  f.setRun(async () => { calls++; if (calls === 1) { await gate; return safeFailure(); } return success("ok"); });
  const receipt = await f.client.send(f.workspaceId, f.conversationId, "STOP", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: f.read().primaryRevision });
  await f.executor.tick();
  let value = f.read();
  for (let i = 0; i < 100 && !value.turns?.some(turn => turn.state === "running"); i++) { await new Promise(resolve => setTimeout(resolve, 10)); value = f.read(); }
  const execution = value.executions!.find(item => item.rootMessageId === receipt.messageId)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "execution.control", executionId: execution.id, action: "cancel", expectedExecutionRevision: execution.revision }, randomUUID(), value.revision);
  assert.equal(f.read().executions!.find(item => item.id === execution.id)!.pendingControl, "cancel");
  release(); await f.executor.idle();
  value = f.read();
  const settled = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(settled.state, "cancelled");
  assert.equal(settled.pendingControl, undefined);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.equal(calls, 1);
}));

test("a pending work choice follows work cancellation instead of stranding pendingControl", () => setup(["A"], async f => {
  const [a] = f.ids;
  let release!: () => void; const gate = new Promise<void>(resolve => release = resolve);
  let calls = 0;
  f.setRun(async () => { calls++; if (calls === 1) { await gate; return safeFailure(); } return success("ok"); });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.executor.tick();
  let value = f.read();
  for (let i = 0; i < 100 && !value.turns?.some(turn => turn.state === "running"); i++) { await new Promise(resolve => setTimeout(resolve, 10)); value = f.read(); }
  const work = value.work![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: work.goal.id, action: "cancel",
    expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  release(); await f.executor.idle();
  value = f.read();
  assert.equal(value.work![0].goal.state, "cancelled");
  assert.equal(value.work![0].pendingControl, undefined);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.equal(calls, 1);
}));

test("a configuration saved while the call is running turns a pre-send failure into ordinary settlement", () => setup(["A"], async f => {
  const [a] = f.ids;
  let release!: () => void; const gate = new Promise<void>(resolve => release = resolve);
  let calls = 0;
  f.setRun(async () => { calls++; if (calls === 1) { await gate; return safeFailure(); } return success("ok"); });
  const receipt = await f.client.send(f.workspaceId, f.conversationId, "SWITCHING", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: f.read().primaryRevision });
  await f.executor.tick();
  let value = f.read();
  for (let i = 0; i < 100 && !value.turns?.some(turn => turn.state === "running"); i++) { await new Promise(resolve => setTimeout(resolve, 10)); value = f.read(); }
  await f.client.command(f.workspaceId, f.conversationId, { kind: "member.config", participantId: a,
    profile: { ...profile, reasoningEffort: "high" } }, randomUUID(), value.revision);
  release(); await f.executor.idle();
  value = f.read();
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.equal(value.transport!.events.some(event => event.kind === "session.decision.pending"), false);
  assert.notEqual(value.executions!.find(item => item.rootMessageId === receipt.messageId)!.state, "active");
  assert.equal(value.transport!.messages.find(item => item.id === receipt.messageId)!.status, "failed");
  assert.ok(value.participants[0].pendingConfig, "the saved configuration remains pending for the next message");
}));

test("a paused execution refuses replace until resumed and resume does not enqueue a duplicate continuation", () => setup(["A"], async f => {
  const [a] = f.ids;
  let calls = 0;
  f.setRun(async () => ++calls === 1 ? safeFailure() : success("ok"));
  const messageId = await f.send("PAUSE", [a]);
  let value = f.read(), execution = value.executions!.find(item => item.ownerParticipantId === a)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "execution.control", executionId: execution.id, action: "pause", expectedExecutionRevision: execution.revision }, randomUUID(), value.revision);
  value = f.read(); execution = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(execution.state, "paused");
  await assert.rejects(f.answer(messageId, a, "replace"), /EXECUTION_NOT_ACTIVE/);
  value = f.read();
  assert.equal(value.participants[0].sessionEpoch, 1);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length, 1);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "execution.control", executionId: execution.id, action: "resume", expectedExecutionRevision: execution.revision }, randomUUID(), value.revision);
  await f.drain();
  value = f.read();
  assert.equal(value.turns!.length, 1, "resuming with a pending choice enqueues no extra turn");
  await f.answer(messageId, a, "replace");
  value = f.read();
  assert.equal(value.transport!.messages.find(item => item.id === messageId)!.status, "succeeded");
  assert.equal(calls, 2, "only the failed preflight and the confirmed execution ran");
  assert.equal(value.executions!.find(item => item.id === execution.id)!.state, "completed");
}));

test("cancelling a plain delegated step settles its parent execution", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let bRuns = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a && !turn.delegationId) return success("delegate", [{ kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B step", request: "do B", dependsOn: [] }]);
    if (turn.participantId === b) { bRuns++; return safeFailure(); }
    return success("done");
  });
  const rootId = await f.send("ROOT", [a]);
  let value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootId)!;
  const step = execution.delegations.find(item => item.id === "step-b")!;
  assert.equal(step.state, "running");
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === b)!;
  assert.equal(decision.executionId, execution.id);
  await f.answer(decision.messageId, b, "cancel");
  value = f.read();
  const settled = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(settled.state, "failed", "a cancelled step cannot leave the plain parent active forever");
  assert.equal(settled.delegations.find(item => item.id === "step-b")!.state, "cancelled");
  assert.equal(bRuns, 1);
}));

test("work handoff supersedes the old coordinator's pending choice and protects the new coordinator", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  f.setRun(async () => safeFailure());
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.drain();
  let value = f.read();
  const work = value.work![0];
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.equal(decision.participantId, a);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: work.goal.id, targetParticipantId: b,
    expectedAuthorityRevision: work.authority.authorityRevision, reason: "handoff" }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].authority.coordinatorParticipantId, b);
  assert.equal(value.work![0].goal.state, "active", "the old choice cannot move the new coordinator's goal to waiting_user");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === decision.id));
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: decision.participantId,
    messageId: decision.messageId, attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "cancel" }, randomUUID(), value.revision), /SESSION_DECISION_NOT_FOUND|SESSION_DECISION_NOT_PENDING/);
  await f.drain();
}));

test("a persisted decision and its answer survive real service restarts without duplicate execution or replay", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-session-restart-")));
  mkdirSync(root + "/workspace");
  const options = { root: root + "/client-v1", validateProfile: async (p: any) => p };
  let api = createConversationApi(options);
  let service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  const startService = async () => {
    api = createConversationApi(options);
    service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
    return new ConversationClient(service.endpoint);
  };
  let executor: ConversationExecutor | undefined;
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: "restart", mode: "single", primaryParticipantIndex: 0,
      participants: [{ profileId: "direct", name: "A", profile }] });
    const [a] = api.store.read(ws.id, created.conversationId).participants.map(item => item.id);
    const seen: string[] = [];
    executor = new ConversationExecutor(api, { async run({ turn }) {
      seen.push(turn.messageId);
      const count = seen.filter(id => id === turn.messageId).length;
      return turn.messageId === firstId && count === 1 ? safeFailure() : success("ok");
    } });
    const read = () => api.store.read(ws.id, created.conversationId);
    const drain = async () => { await executor!.tick(); await executor!.idle(); };
    let firstId = "";
    firstId = (await client.send(ws.id, created.conversationId, "M1", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: read().primaryRevision })).messageId!;
    await drain();
    const secondId = (await client.send(ws.id, created.conversationId, "M2", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: read().primaryRevision })).messageId!;
    await drain();
    assert.equal(read().transport!.messages.find(item => item.id === secondId)!.status, "queued");
    assert.equal((await client.show(ws.id, created.conversationId)).sessionDecisions?.length, 1);
    await executor.stop(); executor = undefined;
    await service.close();

    // A real new API/service instance recovers the queue as frozen and preserves the choice.
    const client2 = await startService();
    let value = read();
    assert.equal(value.transport!.queue.frozen, true);
    assert.equal(value.transport!.queue.reason, "service_restart");
    assert.equal((await client2.show(ws.id, created.conversationId)).sessionDecisions?.length, 1);
    await client2.command(ws.id, created.conversationId, { kind: "resume" }, randomUUID(), value.revision);
    value = read();
    assert.equal(value.transport!.queue.frozen, false);
    const idle = new ConversationExecutor(api, { async run() { throw new Error("must not run before the choice is answered"); } });
    try { await idle.tick(); await idle.idle(); } finally { await idle.stop(); }
    assert.equal(read().transport!.messages.find(item => item.id === secondId)!.status, "queued");

    const message = value.transport!.messages.find(item => item.id === firstId)!;
    const attempt = message.attempts!.at(-1)!;
    const answer = { kind: "sessionDecision.answer" as const, participantId: a, messageId: message.id, attemptId: attempt.id, expectedEpoch: attempt.epoch, decision: "replace" as const };
    const answerRevision = value.revision;
    const receipt = await client2.command(ws.id, created.conversationId, answer, "answer-restart", answerRevision);
    value = read();
    assert.equal((await client2.show(ws.id, created.conversationId)).sessionDecisions?.length ?? 0, 0);
    assert.equal(value.transport!.messages.find(item => item.id === firstId)!.status, "queued");
    await service.close();

    // Restart again before any executor claims the answered turn; replay the same request receipt.
    const client3 = await startService();
    value = read();
    assert.equal(value.transport!.queue.frozen, true);
    const revisionBeforeReplay = value.revision;
    const replay = await client3.command(ws.id, created.conversationId, answer, "answer-restart", answerRevision);
    assert.deepEqual(replay, receipt);
    assert.equal(read().revision, revisionBeforeReplay, "a replayed answer does not append or advance state");
    await client3.command(ws.id, created.conversationId, { kind: "resume" }, randomUUID(), value.revision);
    const resumed: string[] = [];
    const final = new ConversationExecutor(api, { async run({ turn }) { resumed.push(turn.messageId); return success("ok"); } });
    try { for (let i = 0; i < 3; i++) { await final.tick(); await final.idle(); } } finally { await final.stop(); }
    value = read();
    assert.equal(value.transport!.messages.find(item => item.id === firstId)!.status, "succeeded");
    assert.equal(value.transport!.messages.find(item => item.id === secondId)!.status, "succeeded");
    assert.deepEqual(resumed, [firstId, secondId], "each answered message executes exactly once after recovery");
  } finally {
    if (executor) await executor.stop();
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a same-member pending choice blocks another message's retry evidence", () => setup(["A"], async f => {
  const [a] = f.ids;
  let call = 0;
  f.setRun(async () => {
    call++;
    if (call === 1) return { state: "failed", code: "NATIVE_BINDING_CONFIG_CHANGED", text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString() };
    return safeFailure();
  });
  const first = await f.send("ROUTE", [a]);
  let value = f.read();
  assert.equal(value.transport!.messages.find(item => item.id === first)!.attempts!.at(-1)!.code, "NATIVE_BINDING_CONFIG_CHANGED");
  const second = await f.send("LOST", [a]);
  value = f.read();
  assert.equal(value.transport!.messages.find(item => item.id === second)!.attempts!.at(-1)!.code, "NATIVE_SESSION_UNAVAILABLE");
  const evidence = await f.client.messageEvidence(f.workspaceId, f.conversationId, first);
  assert.equal(evidence.canRetry, false, "retry would be refused because this member already has a pending session choice");
  assert.equal(evidence.nextAction, "answer_session_decision");
}));

test("two pending decisions for one member are both settled when one is replaced", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let releaseA!: () => void; const gateA = new Promise<void>(resolve => releaseA = resolve);
  const seen = new Map<string, number>();
  f.setRun(async ({ turn }) => {
    const count = (seen.get(turn.messageId) ?? 0) + 1; seen.set(turn.messageId, count);
    if (turn.participantId === a && turn.messageId === rootId) { await gateA; return success("delegate", [{ kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B step", request: "do B", dependsOn: [] }]); }
    if (turn.participantId === b) return count === 1 ? safeFailure() : success("b done");
    return success("ok");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  const rootId = rootReceipt.messageId!;
  await f.executor.tick();
  for (let i = 0; i < 100 && !f.read().turns?.some(turn => turn.messageId === rootId && turn.state === "running"); i++) await new Promise(resolve => setTimeout(resolve, 10));
  const directReceipt = await f.client.send(f.workspaceId, f.conversationId, "M2", randomUUID(), [b], { routingVersion: 1, expectedPrimaryRevision: f.read().primaryRevision });
  const directId = directReceipt.messageId!;
  await f.executor.tick();
  for (let i = 0; i < 100 && !(f.read().transport!.messages.find(item => item.id === directId)?.status === "failed"); i++) await new Promise(resolve => setTimeout(resolve, 10));
  releaseA();
  await f.executor.idle();
  await f.drain(5);
  value = f.read();
  let decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
  const directDecision = decisions.find(item => item.messageId === directId);
  const stepMessage = value.transport!.messages.find(item => item.workItemId === undefined && item.taskId === undefined && item.text === "do B");
  const stepDecision = decisions.find(item => item.messageId === stepMessage?.id);
  assert.equal(decisions.length, 2, JSON.stringify(decisions));
  await f.answer(stepDecision!.messageId, b, "replace");
  value = f.read();
  decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
  assert.equal(decisions.length, 0, "answering one choice leaves no hidden second choice");
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === directDecision!.id && event.payload.state === "superseded"));
  const direct = value.transport!.messages.find(item => item.id === directId)!;
  assert.equal(direct.status, "cancelled");
  const edge = value.executions!.flatMap(item => item.delegations).find(item => item.id === "step-b")!;
  assert.equal(edge.state, "done");
}));

test("cancelling a plain delegated step stops an in-flight sibling before settling", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let cAborted = false;
  f.setRun(async ({ turn, signal }) => {
    if (turn.participantId === a) return success("delegate", [
      { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B step", request: "do B", dependsOn: [] },
      { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C step", request: "do C", dependsOn: [] }]);
    if (turn.participantId === b) return safeFailure();
    return new Promise<ConversationTurnResult>(resolve => {
      const finish = () => { cAborted = cAborted || signal.aborted; resolve({ state: "cancelled", code: "cancelled", text: "", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() }); };
      if (signal.aborted) finish(); else signal.addEventListener("abort", finish, { once: true });
    });
  });
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: f.read().primaryRevision });
  const rootId = rootReceipt.messageId!;
  await f.executor.tick(); await f.executor.idle();
  await f.executor.tick();
  await f.executor.tick();
  let value = f.read();
  for (let i = 0; i < 200 && !(value.turns?.some(turn => turn.participantId === c && turn.state === "running")
    && (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.some(item => item.participantId === b)); i++) {
    await new Promise(resolve => setTimeout(resolve, 10)); value = f.read();
  }
  const execution = value.executions!.find(item => item.rootMessageId === rootId)!;
  assert.equal(execution.delegations.find(item => item.id === "step-b")!.state, "running");
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.find(item => item.participantId === b)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: b, messageId: decision.messageId,
    attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "cancel" }, randomUUID(), value.revision);
  await f.executor.tick(); await f.executor.idle();
  value = f.read();
  const settled = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(settled.state, "failed");
  assert.equal(settled.pendingControl, undefined);
  assert.equal(cAborted, true, "the live sibling call was aborted");
  assert.ok(settled.delegations.every(item => item.state === "cancelled" || item.state === "failed"), JSON.stringify(settled.delegations.map(item => item.state)));
}));

test("work handoff after a pending coordinator choice gives the new coordinator claimable work", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  const runs: string[] = [];
  f.setRun(async ({ turn }) => { runs.push(turn.participantId); return turn.participantId === a ? safeFailure() : success("b completed"); });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.drain();
  let value = f.read();
  const work = value.work![0];
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.length, 1);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: work.goal.id, targetParticipantId: b,
    expectedAuthorityRevision: work.authority.authorityRevision, reason: "handoff" }, randomUUID(), value.revision);
  await f.drain(6);
  value = f.read();
  assert.equal(value.work![0].authority.coordinatorParticipantId, b);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.equal(runs.filter(item => item === b).length, 1, "the new coordinator receives a continuation");
  assert.equal(value.work![0].goal.state, "completed");
}));

test("handoff during an in-flight work task leaves no stale decision and config saves cannot move the new goal", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let release!: () => void; const gate = new Promise<void>(resolve => release = resolve);
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B task", request: "do B", dependsOn: [] }]);
    if (turn.participantId === b) { await gate; return safeFailure(); }
    return success("ok");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.executor.tick(); await f.executor.idle();
  await f.executor.tick();
  for (let i = 0; i < 100 && !f.read().turns?.some(turn => turn.participantId === b && turn.state === "running"); i++) await new Promise(resolve => setTimeout(resolve, 10));
  let value = f.read();
  const work = value.work![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: work.goal.id, targetParticipantId: c,
    expectedAuthorityRevision: work.authority.authorityRevision, reason: "handoff" }, randomUUID(), value.revision);
  release();
  await f.executor.idle();
  value = f.read();
  assert.equal(value.transport!.events.some(event => event.kind === "session.decision.pending"), false);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.notEqual(value.work![0].goal.state, "waiting_user");
  const before = value.work![0].goal.state;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "member.config", participantId: b,
    profile: { ...profile, reasoningEffort: "high" } }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].goal.state, before, "a stale member configuration save does not own the new coordinator goal");
  assert.equal(value.work![0].authority.coordinatorParticipantId, c);
}));

test("intent-routing work.handoff also closes pending choices and queues a continuation", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  f.setRun(async () => safeFailure());
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.drain();
  const value = f.read(), work = value.work![0];
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  const messageId = randomUUID();
  value.transport!.messages.push({ id: messageId, sequence: value.transport!.messages.length + 1, text: "交给 B", addressedParticipantIds: [b],
    primaryRevision: value.primaryRevision, status: "queued", intentStatus: "pending", createdAt: new Date().toISOString() });
  commitConversationIntent(value, { messageId, kind: "control", action: "work.handoff", targetParticipantId: b, participantIds: [a],
    targetWorkItemId: work.goal.id, title: "handoff", request: "交给 B", explanation: "explicit", ambiguity: "none", proposedSteps: [] });
  assert.equal(value.work![0].authority.coordinatorParticipantId, b);
  assert.equal(value.work![0].goal.state, "active");
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === decision.id && event.payload.state === "superseded"));
  assert.equal(sessionDecisionViews(value).length, 0);
  assert.ok(value.transport!.messages.some(message => message.workItemId === work.goal.id && !message.taskId && !message.senderParticipantId
    && message.status === "queued" && message.addressedParticipantIds.includes(b)), "the new coordinator has claimable work");
}));

test("cancelling a reviewer choice preserves the submitted result and resumes only the review", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const calls: string[] = [];
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a && !turn.taskId) {
      calls.push(calls.includes("A-delegate") ? "A-closing" : "A-delegate");
      return calls.includes("A-closing") ? success("work done") : success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, reviewerParticipantId: c, title: "B task", request: "do B", dependsOn: [] }]);
    }
    if (turn.participantId === b) { calls.push("B-task"); return success("b result"); }
    if (turn.participantId === c) {
      calls.push(turn.reviewTask ? "C-review" : "C-other");
      if (calls.filter(item => item === "C-review").length === 1) return safeFailure();
      return { state: "succeeded", code: null, text: "pass", unspawned: false, startedAt: null, endedAt: null,
        workOutput: { text: "pass", disposition: "done" as const, actions: [], review: "pass" as const } };
    }
    return success("x");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.drain(6);
  let value = f.read();
  const work = value.work![0];
  assert.equal(work.tasks.find(item => item.id === "task-b")!.state, "in_review");
  const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].participantId, c);
  await f.answer(decisions[0].messageId, c, "cancel");
  value = f.read();
  const task = value.work![0].tasks.find(item => item.id === "task-b")!;
  assert.equal(task.state, "in_review", "submitted work stays in the review stage");
  assert.ok(value.work![0].taskInputs![task.id].resultMessageId, "the submitted result is retained");
  assert.equal(value.work![0].goal.state, "waiting_user");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain(8);
  value = f.read();
  assert.equal(calls.filter(item => item === "B-task").length, 1, "the completed execution step is never repeated");
  assert.equal(calls.filter(item => item === "C-review").length, 2, "only the review runs again");
  assert.equal(calls.filter(item => item === "A-delegate").length, 1, "resume does not enqueue a coordinator continuation");
  assert.equal(value.work![0].tasks.find(item => item.id === "task-b")!.state, "done");
  assert.equal(value.work![0].goal.state, "completed");
}));

test("a paused work refuses replace and resuming it queues no duplicate coordinator call", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aRuns = 0, bRuns = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aRuns++;
      if (aRuns === 1) return safeFailure();
      if (aRuns === 2) return success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B task", request: "do B", dependsOn: [] }]);
      return success("work done");
    }
    bRuns++;
    return success("b done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.drain();
  let value = f.read();
  const work = value.work![0];
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: work.goal.id, action: "pause",
    expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].goal.state, "paused");
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: a,
    messageId: decision.messageId, attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "replace" }, randomUUID(), value.revision), /WORK_NOT_ACTIVE/);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
    expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
  await f.drain();
  assert.equal(aRuns, 1, "resuming with a pending choice does not enqueue a coordinator continuation");
  value = f.read();
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions!.length, 1);
  await f.answer(decision.messageId, a, "replace");
  await f.drain(8);
  value = f.read();
  assert.equal(aRuns, 3, "only the replacement coordinator turn and closing turn run");
  assert.equal(bRuns, 1);
  assert.equal(value.work![0].goal.budget.chargedCalls, 3);
  assert.equal(value.work![0].goal.state, "completed");
}));

test("legacy OpenCode provider history handles repeated hashes, cycles and cancelled reusable turns", async () => {
  const p1 = { toolId: "opencode-cli", model: "p1/test", reasoningEffort: "none" };
  const p2 = { toolId: "opencode-cli", model: "p2/other", reasoningEffort: "none" };
  const h1 = profileHash(p1), h2 = profileHash(p2);
  const applied = (profile: any, hash: string, revision: number, previous?: any) => ({ kind: "member.config.applied",
    payload: { schemaVersion: 1, participantId: "a", profile, hash, revision, ...(previous ? { previous } : {}) } });
  const base = (turnProfile: any, turnHash: string, revision: number, events: any[], turns: any[] = [], profile?: any) => ({
    workspaceId: "w",
    participants: [{ id: "a", enabled: true, sessionEpoch: 1, configRevision: revision, profileHash: turnHash, configHash: turnHash, profile: profile ?? turnProfile }],
    providerSessionBindings: [{ participantId: "a", channel: "control", epoch: 1, profileHash: turnHash }],
    turns: [{ id: "t2", messageId: "m2", participantId: "a", channel: "control", epoch: 1, profileHash: turnHash, configRevision: revision, state: "failed", profile: profile ?? turnProfile }, ...turns],
    transport: { messages: [{ id: "m2", effectiveParticipantIds: ["a"], attempts: [{ id: "t2", code: "NATIVE_BINDING_CONFIG_CHANGED" }] }], events },
  });
  const repeated: any = base(p2, h2, 4, [
    applied(p1, h1, 1),
    applied(p2, h2, 2, { profile: p1, hash: h1, revision: 1 }),
    applied(p1, h1, 3, { profile: p2, hash: h2, revision: 2 }),
    applied(p2, h2, 4, { profile: p1, hash: h1, revision: 3 }),
  ]);
  await assert.rejects(prepareBindingRetry({} as any, repeated, repeated.transport.messages[0], undefined, {}), /NATIVE_PROFILE_SWITCH_UNSUPPORTED/);
  const cyclic: any = base(p2, h2, 1, [
    applied(p2, h2, 1, { profile: p1, hash: h1, revision: 2 }),
    applied(p1, h1, 2, { profile: p2, hash: h2, revision: 1 }),
  ]);
  await assert.rejects(prepareBindingRetry({} as any, cyclic, cyclic.transport.messages[0], undefined, {}), /NATIVE_PROFILE_SWITCH_UNSUPPORTED/);
  // A cancelled turn carrying CANCELLED_SESSION_REUSABLE is an accepted provider receipt.
  const reusable: any = base(p1, h1, 1, [], [
    { id: "t1", messageId: "m2", participantId: "a", channel: "control", epoch: 1, profileHash: h1, configRevision: 1, state: "cancelled", profile: p1 },
  ]);
  reusable.transport.messages[0].attempts.unshift({ id: "t1", code: "CANCELLED_SESSION_REUSABLE" });
  await assert.rejects(prepareBindingRetry({ listClientWorkspaces: () => [] } as any, reusable, reusable.transport.messages[0], undefined, {}), /WORKSPACE_UNAVAILABLE/);
});

test("binding retry uses the accepted OpenCode provider rather than the last failed turn", async () => {
  const profile = { toolId: "opencode-cli", model: "p2/other", reasoningEffort: "none" };
  const conversation: any = {
    workspaceId: "w",
    participants: [{ id: "a", enabled: true, sessionEpoch: 1, configRevision: 1, profileHash: "h".repeat(64), configHash: "h".repeat(64), profile }],
    turns: [{ id: "t2", messageId: "m2", participantId: "a", channel: "control", epoch: 1, profileHash: "h".repeat(64), configRevision: 1, state: "failed", profile }],
    transport: { messages: [{ id: "m2", effectiveParticipantIds: ["a"], attempts: [{ id: "t2", code: "NATIVE_BINDING_CONFIG_CHANGED" }] }],
      events: [{ kind: "session.provider", payload: { schemaVersion: 1, participantId: "a", channel: "control", epoch: 1, toolId: "opencode-cli", provider: "p1" } }] },
  };
  await assert.rejects(prepareBindingRetry({} as any, conversation, conversation.transport.messages[0], undefined, {}), /NATIVE_PROFILE_SWITCH_UNSUPPORTED/);
  // A fallback to the last successfully accepted turn gives the same answer even without the extension event.
  const legacy = structuredClone(conversation);
  legacy.transport.events = [];
  legacy.turns = [{ id: "t1", messageId: "m1", participantId: "a", channel: "control", epoch: 1, profileHash: "g".repeat(64), configRevision: 0, state: "succeeded", profile: { ...profile, model: "p1/test" } }, ...legacy.turns];
  await assert.rejects(prepareBindingRetry({} as any, legacy, legacy.transport.messages[0], undefined, {}), /NATIVE_PROFILE_SWITCH_UNSUPPORTED/);
  // A legacy failed validation turn proves the provider that accepted the native session, and
  // an applied configuration chain can recover it from the binding even without such a success.
  const invalidReply: any = structuredClone(conversation);
  invalidReply.transport.events = [];
  invalidReply.transport.messages[0].attempts.unshift({ id: "t0", code: "PROVIDER_RESPONSE_INVALID" });
  invalidReply.turns.push({ id: "t0", messageId: "m2", participantId: "a", channel: "control", epoch: 1, profileHash: "g".repeat(64),
    configRevision: 0, state: "failed", profile: { ...profile, model: "p1/test" } });
  await assert.rejects(prepareBindingRetry({} as any, invalidReply, invalidReply.transport.messages[0], undefined, {}), /NATIVE_PROFILE_SWITCH_UNSUPPORTED/);
  const configured: any = structuredClone(conversation);
  configured.transport.events = [{ kind: "member.config.applied", payload: { schemaVersion: 1, participantId: "a", profile,
    hash: "h".repeat(64), revision: 1, previous: { profile: { ...profile, model: "p1/test" }, hash: "a".repeat(64), revision: 0 } } }];
  configured.providerSessionBindings = [{ participantId: "a", channel: "control", epoch: 1, profileHash: "h".repeat(64) }];
  configured.turns = configured.turns.filter((turn: any) => turn.id !== "t1");
  await assert.rejects(prepareBindingRetry({} as any, configured, configured.transport.messages[0], undefined, {}), /NATIVE_PROFILE_SWITCH_UNSUPPORTED/);
  // Legacy state with no recoverable provider identity refuses the uncertain continuation.
  const unknown: any = structuredClone(configured);
  unknown.transport.events = [];
  await assert.rejects(prepareBindingRetry({} as any, unknown, unknown.transport.messages[0], undefined, {}), /NATIVE_PROFILE_SWITCH_UNSUPPORTED/);
  // Once p2 itself is the accepted provider, the same check proceeds to the workspace check instead of rejecting the provider.
  const accepted: any = structuredClone(conversation);
  accepted.transport.events = [{ kind: "session.provider", payload: { schemaVersion: 1, participantId: "a", channel: "control", epoch: 1, toolId: "opencode-cli", provider: "p2" } }];
  await assert.rejects(prepareBindingRetry({ listClientWorkspaces: () => [] } as any, accepted, accepted.transport.messages[0], undefined, {}), /WORKSPACE_UNAVAILABLE/);
});

test("cancelling a choice and rolling back its configuration settles the same member's other choice", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let releaseA!: () => void; const gateA = new Promise<void>(resolve => releaseA = resolve);
  const seen = new Map<string, number>();
  f.setRun(async ({ turn }) => {
    const count = (seen.get(turn.messageId) ?? 0) + 1; seen.set(turn.messageId, count);
    if (turn.participantId === a && turn.messageId === rootId) { await gateA; return success("delegate", [{ kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B step", request: "do B", dependsOn: [] }]); }
    if (turn.participantId === b) return count === 1 ? safeFailure() : success("b done");
    return success("ok");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "coordination.set", enabled: true }, randomUUID(), f.read().revision);
  let value = f.read();
  const rootReceipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a, b], { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, expectedPrimaryCoordination: true });
  const rootId = rootReceipt.messageId!;
  await f.executor.tick();
  for (let i = 0; i < 100 && !f.read().turns?.some(turn => turn.messageId === rootId && turn.participantId === a && turn.state === "running"); i++) await new Promise(resolve => setTimeout(resolve, 10));
  await f.client.command(f.workspaceId, f.conversationId, { kind: "member.config", participantId: b,
    profile: { ...profile, reasoningEffort: "high" } }, randomUUID(), f.read().revision);
  const directReceipt = await f.client.send(f.workspaceId, f.conversationId, "M2", randomUUID(), [b], { routingVersion: 1, expectedPrimaryRevision: f.read().primaryRevision });
  const directId = directReceipt.messageId!;
  await f.executor.tick();
  for (let i = 0; i < 100 && f.read().transport!.messages.find(item => item.id === directId)?.status !== "failed"; i++) await new Promise(resolve => setTimeout(resolve, 10));
  releaseA();
  await f.executor.idle();
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 2, 15);
  value = f.read();
  const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
  assert.equal(decisions.length, 2, JSON.stringify(decisions));
  assert.ok(decisions.every(item => item.previousConfig), "both choices carry the previous configuration");
  const directDecision = decisions.find(item => item.messageId === directId)!;
  const stepDecision = decisions.find(item => item.participantId === b && item.messageId !== directId)!;
  await f.answer(directDecision.messageId, b, "cancel");
  await f.drain(5);
  value = f.read();
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  const resolved = new Map(value.transport!.events.filter(event => event.kind === "session.decision.resolved").map(event => [event.payload.decisionId, event.payload.state]));
  assert.equal(resolved.get(stepDecision.id), "superseded");
  assert.equal(resolved.get(directDecision.id), "answered");
  const execution = value.executions!.find(item => item.id === stepDecision.executionId)!;
  assert.equal(execution.delegations.find(edge => edge.id === "step-b")?.state, "cancelled");
  assert.notEqual(execution.state, "active");
}));

test("attachment permission revocation with session replacement settles the old epoch's choice", () => setup(["A"], async f => {
  const [a] = f.ids;
  f.setRun(async () => safeFailure());
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "attachment.add", attachment: { id: "att-1", name: "note.txt", mimeType: "text/plain", size: 4,
    contentHash: "a".repeat(64), source: { kind: "upload", attachmentId: "att-1", contentHash: "a".repeat(64) }, permissions: [{ participantId: a, access: "read" }] } }, randomUUID(), value.revision);
  value = f.read();
  const receipt = await f.client.send(f.workspaceId, f.conversationId, "WITH FILE", randomUUID(), [a],
    { routingVersion: 1, expectedPrimaryRevision: value.primaryRevision });
  await f.drain();
  value = f.read();
  const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
  assert.equal(decisions.length, 1);
  const execution = value.executions!.find(item => item.rootMessageId === receipt.messageId)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "attachment.permissions", attachmentId: "att-1", expectedPermissionRevision: 0,
    permissions: [], replaceSessions: [{ participantId: a, expectedEpoch: value.participants[0].sessionEpoch }] }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.participants[0].sessionEpoch, 2);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === decisions[0].id));
  const settled = value.executions!.find(item => item.id === execution.id)!;
  assert.notEqual(settled.state, "active");
  assert.equal(value.transport!.messages.find(item => item.id === receipt.messageId)!.status, "cancelled");
  await f.drain(5);
  assert.notEqual(f.read().executions!.find(item => item.id === execution.id)!.state, "active");
}));

test("cancelling one plain delegated choice settles its pending sibling and blocks its retry", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const calls = new Map<string, number>();
  f.setRun(async ({ turn }) => {
    calls.set(turn.participantId, (calls.get(turn.participantId) ?? 0) + 1);
    if (turn.participantId === a) return success("delegate", [
      { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B step", request: "do B", dependsOn: [] },
      { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C step", request: "do C", dependsOn: [] }]);
    return safeFailure();
  });
  await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: f.read().primaryRevision });
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 2, 25);
  let value = f.read();
  const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
  assert.equal(decisions.length, 2, JSON.stringify(decisions));
  const bDecision = decisions.find(item => item.participantId === b)!;
  const cDecision = decisions.find(item => item.participantId === c)!;
  await f.answer(bDecision.messageId, b, "cancel");
  await f.drain(3);
  value = f.read();
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  const execution = value.executions!.find(item => item.id === bDecision.executionId)!;
  assert.equal(execution.state, "failed");
  assert.ok(execution.delegations.every(edge => edge.state === "cancelled"), JSON.stringify(execution.delegations.map(edge => edge.state)));
  const resolved = new Map(value.transport!.events.filter(event => event.kind === "session.decision.resolved").map(event => [event.payload.decisionId, event.payload.state]));
  assert.equal(resolved.has(bDecision.id), true);
  assert.equal(resolved.has(cDecision.id), true);
  const cMessage = value.transport!.messages.find(item => item.id === cDecision.messageId)!;
  assert.equal(cMessage.status, "cancelled");
  assert.equal(cMessage.deliveries!.find(delivery => delivery.participantId === c)!.state, "cancelled");
  const evidence = await f.client.messageEvidence(f.workspaceId, f.conversationId, cDecision.messageId);
  assert.equal(evidence.canRetry, false);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: cDecision.messageId }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await f.drain(5);
  assert.equal(calls.get(c), 1);
  const after = f.read().executions!.find(item => item.id === execution.id)!;
  assert.notEqual(after.state, "active");
}));

test("resuming work with one pending choice still restores another interrupted task without duplicate coordination", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      return aCalls === 1 ? success("delegate", [
        { kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] },
        { kind: "task.delegate", id: "task-c", ownerParticipantId: c, title: "C", request: "do C", dependsOn: [] }]) : success("done");
    }
    if (turn.participantId === b) { bCalls++; return bCalls === 1 ? safeFailure() : success("b done"); }
    if (turn.participantId === c) { cCalls++; return cCalls === 1 ? safeFailure() : success("c done"); }
    return success("ok");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 2, 25);
  const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
  assert.equal(decisions.length, 2, JSON.stringify(decisions));
  const bDecision = decisions.find(item => item.participantId === b)!;
  const cDecision = decisions.find(item => item.participantId === c)!;
  await f.answer(bDecision.messageId, b, "cancel");
  let value = f.read();
  let work = value.work![0];
  assert.equal(work.goal.state, "waiting_user");
  assert.equal(work.tasks.find(task => task.id === "task-b")!.state, "interrupted");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: work.goal.id, action: "resume",
    expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  work = value.work![0];
  assert.equal(work.goal.state, "active");
  assert.equal(work.tasks.find(task => task.id === "task-b")!.state, "ready", "resume restores an interrupted task while another choice waits");
  assert.equal(value.transport!.messages.filter(message => message.workItemId === work.goal.id && !message.taskId && !message.senderParticipantId && message.status === "queued").length, 0,
    "no duplicate coordinator continuation is queued while a choice is pending");
  await f.answer(cDecision.messageId, c, "replace");
  await until(f, () => f.read().work![0].goal.state === "completed", 20);
  value = f.read();
  work = value.work![0];
  assert.equal(work.goal.state, "completed");
  assert.ok(work.tasks.every(task => task.state === "done"), JSON.stringify(work.tasks.map(task => task.state)));
  assert.equal(aCalls, 2, "initial delegation and closing summary only");
  assert.equal(bCalls, 2);
  assert.equal(cCalls, 2);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
}));

test("a coordinator failure notice waiting for a choice stays active and answerable", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return safeFailure();
      return success("handled");
    }
    if (turn.participantId === b) return { state: "failed", code: "PROVIDER_FAILED", text: "", unspawned: false,
      startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
    return success("ok");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 25);
  let value = f.read();
  assert.equal(value.work![0].goal.state, "active");
  assert.equal(aCalls, 2);
  await f.drain(4);
  value = f.read();
  assert.equal(value.work![0].goal.state, "active", "the failure notice keeps its answer opportunity");
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: a, messageId: decision.messageId,
    attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "replace" }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.work![0].goal.state, "active");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  await f.drain(6);
  assert.equal(aCalls, 3, "the failure notice is dispatched again after replace");
}));

test("handing off while a supplement request waits for a choice transfers and consumes the supplement", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0;
  const waitResult: ConversationTurnResult = { state: "succeeded", code: null, text: "need info", unspawned: false, startedAt: null, endedAt: null,
    workOutput: { text: "need info", disposition: "wait", actions: [] } };
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) { aCalls++; return aCalls === 1 ? waitResult : safeFailure(); }
    return success("b completed");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.drain();
  let value = f.read();
  let work = value.work![0];
  assert.equal(work.goal.state, "waiting_user");
  const requestReceipt = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求：把结论写完整", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  const supplementMessageId = requestReceipt.messageId!;
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 15);
  value = f.read();
  work = value.work![0];
  const supplement = work.supplements![0];
  assert.equal(supplement.messageId, supplementMessageId);
  assert.equal(supplement.state, "pending");
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.equal(decision.messageId, supplementMessageId);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: work.goal.id, targetParticipantId: b,
    expectedAuthorityRevision: work.authority.authorityRevision, reason: "handoff" }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed", 15);
  value = f.read();
  work = value.work![0];
  assert.equal(work.goal.state, "completed");
  assert.equal(work.authority.coordinatorParticipantId, b);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  const consumed = work.supplements![0];
  assert.equal(consumed.state, "consumed");
  assert.equal(consumed.authorityRevision, work.authority.authorityRevision);
  const bTurn = value.turns!.find(turn => turn.id === consumed.consumedTurnId)!;
  assert.equal(bTurn.participantId, b);
  assert.deepEqual(bTurn.supplementIds, [consumed.id]);
}));

test("cancelling a rollback choice settles a sibling choice in the same plain execution", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const calls = new Map<string, number>();
  f.setRun(async ({ turn }) => {
    calls.set(turn.participantId, (calls.get(turn.participantId) ?? 0) + 1);
    if (turn.participantId === a) return success("delegate", [
      { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B step", request: "do B", dependsOn: [] },
      { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C step", request: "do C", dependsOn: [] }]);
    return safeFailure();
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "member.config", participantId: b,
    profile: { ...profile, reasoningEffort: "high" } }, randomUUID(), f.read().revision);
  await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: f.read().primaryRevision });
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 2, 25);
  let value = f.read();
  const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
  assert.equal(decisions.length, 2, JSON.stringify(decisions));
  const bDecision = decisions.find(item => item.participantId === b)!;
  const cDecision = decisions.find(item => item.participantId === c)!;
  assert.ok(bDecision.previousConfig, "B's choice carries the previous configuration");
  await f.answer(bDecision.messageId, b, "cancel");
  await f.drain(3);
  value = f.read();
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  const resolved = new Map(value.transport!.events.filter(event => event.kind === "session.decision.resolved").map(event => [event.payload.decisionId, event.payload.state]));
  assert.equal(resolved.has(bDecision.id), true);
  assert.equal(resolved.has(cDecision.id), true);
  const execution = value.executions!.find(item => item.id === bDecision.executionId)!;
  assert.equal(execution.state, "failed");
  assert.ok(execution.delegations.every(edge => edge.state === "cancelled"), JSON.stringify(execution.delegations.map(edge => edge.state)));
  const cMessage = value.transport!.messages.find(item => item.id === cDecision.messageId)!;
  assert.equal(cMessage.status, "cancelled");
  assert.equal(cMessage.deliveries!.find(delivery => delivery.participantId === c)!.state, "cancelled");
  const evidence = await f.client.messageEvidence(f.workspaceId, f.conversationId, cDecision.messageId);
  assert.equal(evidence.canRetry, false);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: cDecision.messageId }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await f.drain(5);
  assert.equal(calls.get(c), 1);
  assert.notEqual(f.read().executions!.find(item => item.id === execution.id)!.state, "active");
}));

test("cancelling a decision after a rollback never restores the rejected configuration", () => setup(["A"], async f => {
  const [a] = f.ids;
  let calls = 0;
  f.setRun(async () => ++calls === 1 ? success("ok") : safeFailure());
  await f.send("FIRST", [a]);
  assert.equal(f.read().participants[0].profile!.model, "test");
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "member.config", participantId: a,
    profile: { ...profile, model: "bad" } }, randomUUID(), value.revision);
  await f.send("SECOND", [a]);
  value = f.read();
  let decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].previousConfig?.profile.model, "test");
  await f.answer(decisions[0].messageId, a, "cancel");
  value = f.read();
  assert.equal(value.participants[0].profile!.model, "test");
  await f.send("THIRD", [a]);
  value = f.read();
  decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].previousConfig, undefined, "a rollback history link is not offered as a restorable configuration");
  await f.answer(decisions[0].messageId, a, "cancel");
  value = f.read();
  assert.equal(value.participants[0].profile!.model, "test");
}));

test("handoff with a submitted review pending still delivers and consumes a supplement", () => setup(["A", "B", "C", "D"], async f => {
  const [a, b, c, d] = f.ids;
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      return aCalls === 1 ? success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, reviewerParticipantId: c, title: "B task", request: "do B", dependsOn: [] }]) : safeFailure();
    }
    if (turn.participantId === b) return success("b result");
    if (turn.participantId === c) return { state: "succeeded", code: null, text: "pass", unspawned: false, startedAt: null, endedAt: null,
      workOutput: { text: "pass", disposition: "done" as const, actions: [], review: "pass" as const } };
    if (turn.participantId === d) return success("d done");
    return success("ok");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.executor.tick(); await f.executor.idle();
  let value = f.read();
  let work = value.work![0];
  assert.ok(work.tasks.some(task => task.id === "task-b" && task.state === "ready"));
  const requestReceipt = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求：保留结论", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  const supplementMessageId = requestReceipt.messageId!;
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 10);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0].messageId, supplementMessageId);
  await f.executor.tick(); await f.executor.idle();
  value = f.read();
  work = value.work![0];
  assert.equal(work.tasks.find(task => task.id === "task-b")!.state, "in_review");
  assert.equal(value.transport!.messages.some(message => message.taskId === "task-b" && message.reviewTask), false, "review has not been dispatched yet");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: work.goal.id, targetParticipantId: d,
    expectedAuthorityRevision: work.authority.authorityRevision, reason: "handoff" }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed", 20);
  value = f.read();
  work = value.work![0];
  assert.equal(work.goal.state, "completed");
  assert.equal(work.authority.coordinatorParticipantId, d);
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  const consumed = work.supplements![0];
  assert.equal(consumed.state, "consumed");
  const dTurn = value.turns!.find(turn => turn.id === consumed.consumedTurnId)!;
  assert.equal(dTurn.participantId, d);
  assert.deepEqual(dTurn.supplementIds, [consumed.id]);
}));

test("a plain round failure settles pending choice siblings and blocks retry", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const calls = new Map<string, number>();
  f.setRun(async ({ turn }) => {
    calls.set(turn.participantId, (calls.get(turn.participantId) ?? 0) + 1);
    if (turn.participantId === a) return success("delegate", [
      { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B step", request: "do B", dependsOn: [] },
      { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C step", request: "do C", dependsOn: [] }]);
    if (turn.participantId === b) return safeFailure();
    return { state: "failed", code: "PROVIDER_FAILED", text: "", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
  });
  const receipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: f.read().primaryRevision });
  const rootId = receipt.messageId!;
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 15);
  let value = f.read();
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.equal(decision.participantId, b);
  await until(f, () => f.read().executions?.some(execution => execution.rootMessageId === rootId && execution.state === "failed") ?? false, 20);
  await f.drain(3);
  value = f.read();
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  const execution = value.executions!.find(item => item.rootMessageId === rootId)!;
  assert.equal(execution.state, "failed");
  assert.ok(execution.delegations.every(edge => ["failed", "cancelled"].includes(edge.state)), JSON.stringify(execution.delegations.map(edge => edge.state)));
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === decision.id));
  const bMessage = value.transport!.messages.find(item => item.id === decision.messageId)!;
  assert.equal(bMessage.status, "cancelled");
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, decision.messageId)).canRetry, false);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: decision.messageId }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await f.drain(6);
  assert.equal(calls.get(b), 1);
  assert.equal(calls.get(c), 1);
  assert.notEqual(f.read().executions!.find(item => item.id === execution.id)!.state, "active");
}));

test("rework settles the old task decision and a stale member configuration save does not pause the new owner", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let aCalls = 0, bCalls = 0, cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B task", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return success("rework", [{ kind: "task.rework", taskId: "task-b", request: "do by C", ownerParticipantId: c }]);
      return success("done");
    }
    if (turn.participantId === b) { bCalls++; return safeFailure(); }
    if (turn.participantId === c) { cCalls++; return success("c done"); }
    return success("ok");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 20);
  let value = f.read();
  const work = value.work![0];
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  assert.equal(decision.participantId, b);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "改派给 C", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 0, 10);
  value = f.read();
  let current = value.work![0];
  assert.equal(aCalls, 2);
  assert.equal(current.goal.state, "active");
  assert.equal(current.tasks.find(task => task.id === "task-b")!.ownerId, c);
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === decision.id));
  await f.client.command(f.workspaceId, f.conversationId, { kind: "member.config", participantId: b,
    profile: { ...profile, reasoningEffort: "high" } }, randomUUID(), value.revision);
  value = f.read();
  current = value.work![0];
  assert.equal(current.goal.state, "active", "a stale task choice must not pause the reworked goal");
  await until(f, () => f.read().work![0].goal.state === "completed", 20);
  value = f.read();
  current = value.work![0];
  assert.equal(current.goal.state, "completed");
  assert.equal(cCalls, 1);
  assert.equal(bCalls, 1);
}));

test("cancelling a work with a pending supplement choice resolves it and blocks retry", () => setup(["A"], async f => {
  const [a] = f.ids;
  let aCalls = 0;
  const waitResult: ConversationTurnResult = { state: "succeeded", code: null, text: "need info", unspawned: false, startedAt: null, endedAt: null,
    workOutput: { text: "need info", disposition: "wait", actions: [] } };
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) { aCalls++; return aCalls === 1 ? waitResult : safeFailure(); }
    return success("ok");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.drain();
  let value = f.read();
  let work = value.work![0];
  const requestReceipt = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 10);
  value = f.read();
  work = value.work![0];
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: work.goal.id, action: "cancel",
    expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  value = f.read();
  work = value.work![0];
  assert.equal(work.goal.state, "cancelled");
  assert.equal(work.supplements![0].state, "undelivered");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === decision.id));
  const message = value.transport!.messages.find(item => item.id === decision.messageId)!;
  assert.equal(message.status, "cancelled");
  const evidence = await f.client.messageEvidence(f.workspaceId, f.conversationId, decision.messageId);
  assert.equal(evidence.canRetry, false);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: decision.messageId }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await f.drain(6);
  assert.equal(f.read().work![0].goal.state, "cancelled");
  assert.notEqual(f.read().transport!.messages.find(item => item.id === requestReceipt.messageId)!.status, "queued");
}));

test("cancelling an execution settles its pending choices so evidence matches retry", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return success("delegate", [
      { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B step", request: "do B", dependsOn: [] },
      { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C step", request: "do C", dependsOn: [] }]);
    return safeFailure();
  });
  const receipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: f.read().primaryRevision });
  const rootId = receipt.messageId!;
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 2, 25);
  let value = f.read();
  const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
  assert.equal(decisions.length, 2);
  const execution = value.executions!.find(item => item.rootMessageId === rootId)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "execution.control", executionId: execution.id, action: "cancel",
    expectedExecutionRevision: execution.revision }, randomUUID(), value.revision);
  value = f.read();
  const settled = value.executions!.find(item => item.id === execution.id)!;
  assert.equal(settled.state, "cancelled");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  const resolved = new Map(value.transport!.events.filter(event => event.kind === "session.decision.resolved").map(event => [event.payload.decisionId, event.payload.state]));
  for (const decision of decisions) {
    assert.equal(resolved.has(decision.id), true);
    assert.equal(value.transport!.messages.find(item => item.id === decision.messageId)!.status, "cancelled");
    const evidence = await f.client.messageEvidence(f.workspaceId, f.conversationId, decision.messageId);
    assert.equal(evidence.canRetry, false);
    await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: decision.messageId }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  }
}));

test("automatic closing waits for the coordinator's pending choice", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      if (aCalls === 1) return success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
      if (aCalls === 2) return safeFailure();
      return success("ok");
    }
    return success("b done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.executor.tick(); await f.executor.idle();
  let value = f.read();
  const work = value.work![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 10);
  await until(f, () => f.read().work![0].tasks.find(task => task.id === "task-b")?.state === "done", 10);
  value = f.read();
  assert.equal(aCalls, 2);
  await f.drain(5);
  value = f.read();
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 1);
  assert.equal(value.work![0].goal.state, "active");
  assert.equal(aCalls, 2, "no automatic closing call bypasses the pending choice");
  assert.equal(value.transport!.messages.some(message => message.workItemId === work.goal.id && !message.taskId && message.text.startsWith("根据本工作已提交")), false);
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.answer(decision.messageId, a, "replace");
  await until(f, () => f.read().work![0].goal.state === "completed", 20);
  value = f.read();
  assert.equal(value.work![0].goal.state, "completed");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.equal(aCalls, 3, "delegation, failed supplement turn, then the replacement completes the work");
}));

test("closing consumption clears the queued supplement so primary change is not blocked", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      return aCalls === 1 ? success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]) : success("final");
    }
    return success("b done");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.executor.tick(); await f.executor.idle();
  await f.executor.tick(); await f.executor.idle();
  let value = f.read();
  const work = value.work![0];
  assert.equal(work.tasks.find(task => task.id === "task-b")!.state, "done");
  assert.ok(!work.closingMessageId, "closing message has not been created yet");
  const requestReceipt = await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, () => f.read().work![0].goal.state === "completed", 10);
  value = f.read();
  assert.equal(aCalls, 2);
  const consumed = value.work![0].supplements![0];
  assert.equal(consumed.state, "consumed");
  const source = value.transport!.messages.find(message => message.id === requestReceipt.messageId)!;
  assert.equal(source.status, "succeeded", "the queued supplement message is settled when the closing turn consumes it");
  const turn = value.turns!.find(item => item.id === consumed.consumedTurnId)!;
  assert.deepEqual(turn.supplementIds, [consumed.id]);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "primary.set", targetParticipantId: b,
    expectedPrimaryRevision: value.primaryRevision }, randomUUID(), value.revision);
  assert.equal(f.read().primaryParticipantId, b);
}));

test("handoff after a pending closing choice supersedes the closing message", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let aCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) {
      aCalls++;
      return aCalls === 1 ? success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]) : safeFailure();
    }
    return success("b ok");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.executor.tick(); await f.executor.idle();
  await f.executor.tick(); await f.executor.idle();
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 10);
  let value = f.read();
  let work = value.work![0];
  assert.equal(aCalls, 2);
  const closingId = work.closingMessageId!;
  assert.ok(closingId);
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.handoff", workItemId: work.goal.id, targetParticipantId: b,
    expectedAuthorityRevision: work.authority.authorityRevision, reason: "handoff" }, randomUUID(), f.read().revision);
  value = f.read();
  work = value.work![0];
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === decision.id));
  assert.notEqual(work.closingMessageId, closingId);
  await until(f, () => f.read().work![0].goal.state === "completed", 20);
  value = f.read();
  work = value.work![0];
  assert.equal(work.goal.state, "completed");
  assert.equal(work.supplements![0].state, "consumed");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
}));

test("retry is refused when a plain round sibling was cancelled", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  const calls = new Map<string, number>();
  f.setRun(async ({ turn }) => {
    calls.set(turn.participantId, (calls.get(turn.participantId) ?? 0) + 1);
    if (turn.participantId === a) return success("delegate", [
      { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B step", request: "do B", dependsOn: [] },
      { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C step", request: "do C", dependsOn: [] }]);
    if (turn.participantId === b) return safeFailure();
    return { state: "failed", code: "WORKSPACE_UNAVAILABLE", text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString() };
  });
  const receipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: f.read().primaryRevision });
  const rootId = receipt.messageId!;
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 15);
  await until(f, () => f.read().executions?.some(execution => execution.rootMessageId === rootId && execution.state === "failed") ?? false, 20);
  await f.drain(3);
  let value = f.read();
  const execution = value.executions!.find(item => item.rootMessageId === rootId)!;
  assert.equal(execution.state, "failed");
  assert.equal(execution.delegations.find(edge => edge.id === "step-b")!.state, "cancelled");
  const cMessage = value.transport!.messages.find(message => message.delegationId === "step-c" && !message.senderParticipantId)!;
  assert.equal(cMessage.status, "failed");
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, cMessage.id)).canRetry, false);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: cMessage.id }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await f.drain(6);
  value = f.read();
  assert.equal(calls.get(c), 1);
  assert.equal(value.executions!.find(item => item.id === execution.id)!.state, "failed");
}));

test("cancelled execution rejects a late pre-send failure receipt instead of retrying", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  let releaseC!: () => void; const gateC = new Promise<void>(resolve => releaseC = resolve);
  let cCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return success("delegate", [
      { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B step", request: "do B", dependsOn: [] },
      { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C step", request: "do C", dependsOn: [] }]);
    if (turn.participantId === b) return safeFailure();
    cCalls++;
    await gateC;
    return safeFailure("NATIVE_BINDING_MISSING");
  });
  const receipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: f.read().primaryRevision });
  const rootId = receipt.messageId!;
  await f.executor.tick(); await f.executor.idle();
  await f.executor.tick(); await f.executor.tick();
  let value = f.read();
  try {
    const decision = await (async () => {
      for (let i = 0; i < 200; i++) {
        const current = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
        const found = current.find(item => item.participantId === b);
        if (found && f.read().turns?.some(turn => turn.participantId === c && ["starting", "running"].includes(turn.state))) return found;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error(`missing pending sibling state turns=${JSON.stringify(f.read().turns?.map(turn => [turn.participantId, turn.state]))} messages=${JSON.stringify(f.read().transport!.messages.map(message => [message.delegationId, message.status]))}`);
    })();
    value = f.read();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "sessionDecision.answer", participantId: b, messageId: decision.messageId,
      attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "cancel" }, randomUUID(), value.revision);
    assert.equal(f.read().executions!.find(execution => execution.rootMessageId === rootId)!.pendingControl, "cancel");
  } finally { releaseC(); }
  await f.executor.idle();
  await f.executor.tick(); await f.executor.idle();
  value = f.read();
  const cMessage = value.transport!.messages.find(message => message.delegationId === "step-c" && !message.senderParticipantId)!;
  assert.equal(cMessage.status, "cancelled");
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, cMessage.id)).canRetry, false);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: cMessage.id }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await f.drain(5);
  assert.equal(cCalls, 1);
}));

test("cancelled work rejects a late pre-send failure receipt instead of retrying", () => setup(["A", "B"], async f => {
  const [a, b] = f.ids;
  let releaseB!: () => void; const gateB = new Promise<void>(resolve => releaseB = resolve);
  let bCalls = 0;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return success("delegate", [{ kind: "task.delegate", id: "task-b", ownerParticipantId: b, title: "B", request: "do B", dependsOn: [] }]);
    if (turn.participantId === b) { bCalls++; await gateB; return safeFailure("NATIVE_BINDING_MISSING"); }
    return success("ok");
  });
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.executor.tick(); await f.executor.idle();
  await f.executor.tick();
  for (let i = 0; i < 100 && !f.read().turns?.some(turn => turn.participantId === b && turn.state === "running"); i++) await new Promise(resolve => setTimeout(resolve, 10));
  let value = f.read();
  const work = value.work![0];
  try {
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: work.goal.id, action: "cancel",
      expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
    assert.equal(f.read().work![0].pendingControl?.kind, "cancel");
  } finally { releaseB(); }
  await f.executor.idle();
  await f.executor.tick(); await f.executor.idle();
  value = f.read();
  assert.equal(value.work![0].goal.state, "cancelled");
  const bMessage = value.transport!.messages.find(message => message.taskId === "task-b" && !message.senderParticipantId)!;
  assert.equal(bMessage.status, "cancelled");
  const bTurnId = bMessage.attempts!.at(-1)!.id;
  const settledEvent = value.transport!.events.find(event => event.kind === "turn.settled" && event.payload.turnId === bTurnId);
  assert.equal(settledEvent?.payload.state, "cancelled", "the settlement event reflects the converted cancel state");
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, bMessage.id)).canRetry, false);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: bMessage.id }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  await f.drain(5);
  assert.equal(bCalls, 1);
  assert.equal(f.read().work![0].goal.state, "cancelled");
}));

test("manually closing a work settles its pending supplement choice", () => setup(["A"], async f => {
  const [a] = f.ids;
  let aCalls = 0;
  const waitResult: ConversationTurnResult = { state: "succeeded", code: null, text: "need info", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
    workOutput: { text: "need info", disposition: "wait", actions: [] } };
  f.setRun(async ({ turn }) => turn.participantId === a ? (++aCalls === 1 ? waitResult : safeFailure()) : success("ok"));
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
  await f.drain();
  let value = f.read();
  let work = value.work![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "work.request", workItemId: work.goal.id, action: "supplement",
    text: "补充要求", expectedAuthorityRevision: work.authority.authorityRevision }, randomUUID(), value.revision);
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 1, 10);
  value = f.read();
  work = value.work![0];
  const decision = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions![0];
  await f.client.command(f.workspaceId, f.conversationId, { kind: "request.close", workItemId: work.goal.id,
    expectedRequestRevision: work.goal.revision }, randomUUID(), value.revision);
  value = f.read();
  work = value.work![0];
  assert.equal(work.goal.state, "cancelled");
  assert.equal(work.supplements![0].state, "undelivered");
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assert.ok(value.transport!.events.some(event => event.kind === "session.decision.resolved" && event.payload.decisionId === decision.id));
  const message = value.transport!.messages.find(item => item.id === decision.messageId)!;
  assert.equal(message.status, "cancelled");
  assertProofsMatchAttempts(value, work.manualClose!);
  assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, decision.messageId)).canRetry, false);
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: decision.messageId }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
}));

test("manually closing an execution settles its pending choices", () => setup(["A", "B", "C"], async f => {
  const [a, b, c] = f.ids;
  f.setRun(async ({ turn }) => {
    if (turn.participantId === a) return { ...success("delegate", [
      { kind: "task.delegate", id: "step-b", ownerParticipantId: b, title: "B step", request: "do B", dependsOn: [] },
      { kind: "task.delegate", id: "step-c", ownerParticipantId: c, title: "C step", request: "do C", dependsOn: [] }]), startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
    return safeFailure();
  });
  const receipt = await f.client.send(f.workspaceId, f.conversationId, "ROOT", randomUUID(), [a], { routingVersion: 1, expectedPrimaryRevision: f.read().primaryRevision });
  const rootId = receipt.messageId!;
  await until(f, async () => ((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0) === 2, 25);
  let value = f.read();
  const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
  const execution = value.executions!.find(item => item.rootMessageId === rootId)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "request.close", executionId: execution.id,
    expectedRequestRevision: execution.revision }, randomUUID(), value.revision);
  value = f.read();
  assert.equal((await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions?.length ?? 0, 0);
  assertProofsMatchAttempts(value, value.executions!.find(item => item.id === execution.id)!.manualClose!);
  const resolved = new Map(value.transport!.events.filter(event => event.kind === "session.decision.resolved").map(event => [event.payload.decisionId, event.payload.state]));
  for (const decision of decisions) {
    assert.equal(resolved.has(decision.id), true);
    assert.equal(value.transport!.messages.find(item => item.id === decision.messageId)!.status, "cancelled");
    assert.equal((await f.client.messageEvidence(f.workspaceId, f.conversationId, decision.messageId)).canRetry, false);
    await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "retry", messageId: decision.messageId }, randomUUID(), value.revision), /RETRY_REQUIRES_UNSPAWNED/);
  }
}));

test("a configuration proven in an older epoch does not offer rollback after session replacement", () => setup(["A"], async f => {
  const [a] = f.ids;
  let calls = 0;
  f.setRun(async () => { calls++; return calls <= 2 ? success("ok") : safeFailure(); });
  await f.send("FIRST", [a]);
  let value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "member.config", participantId: a,
    profile: { ...profile, model: "new" } }, randomUUID(), value.revision);
  await f.send("SECOND", [a]);
  value = f.read();
  assert.equal(value.participants[0].profile!.model, "new");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "attachment.add", attachment: { id: "att-1", name: "note.txt", mimeType: "text/plain", size: 4,
    contentHash: "a".repeat(64), source: { kind: "upload", attachmentId: "att-1", contentHash: "a".repeat(64) }, permissions: [{ participantId: a, access: "read" }] } }, randomUUID(), value.revision);
  value = f.read();
  await f.client.command(f.workspaceId, f.conversationId, { kind: "attachment.permissions", attachmentId: "att-1", expectedPermissionRevision: 0,
    permissions: [], replaceSessions: [{ participantId: a, expectedEpoch: value.participants[0].sessionEpoch }] }, randomUUID(), value.revision);
  value = f.read();
  assert.equal(value.participants[0].sessionEpoch, 2);
  await f.send("THIRD", [a]);
  value = f.read();
  const decisions = (await f.client.show(f.workspaceId, f.conversationId)).sessionDecisions ?? [];
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].previousConfig, undefined, "a configuration already proven with this revision stays proven across epochs");
  await f.answer(decisions[0].messageId, a, "cancel");
  assert.equal(f.read().participants[0].profile!.model, "new");
}));
