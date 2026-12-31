import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { controlMessageExecution } from "../packages/runtime/src/conversations/message-executions.js";
import { requestConversationControl } from "../packages/runtime/src/conversations/lifecycle.js";
import { canDispatchMessage } from "../packages/runtime/src/conversations/dispatch-grants.js";
import { resolveResumePlan } from "../packages/runtime/src/conversations/resume-scope.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { conversationFixture, coordinationFixture } from "./fixtures/coordination.js";
import { testExecutionBudget } from "./helpers/execution-budget.js";

const at = (minutes = 0) => new Date(Date.now() - minutes * 60_000).toISOString();
const workItem = (conversationId: string, id: string, originMessageId: string, state: "active" | "paused" = "active") => ({
  goal: { id, revision: 1, title: "W", request: "do work", state, generation: 1, criteriaVersion: 1, criteria: ["done"],
    deliveries: [{ id: "d1", kind: "custom" as const, title: "result", required: true, reviewRequired: false, state: "draft" as const, acceptedVersionId: null }],
    budget: { maxCalls: 5, reservedClosingCalls: 0, activeDurationMs: 60000, maxConcurrency: 1, chargedCalls: 1, startedCalls: 0, activeElapsedMs: 0 }, completion: null },
  authority: { id, conversationId, originMessageId, presentation: "lightweight" as const, ownerParticipantId: "a", coordinatorParticipantId: "a", authorityRevision: 0, budgetRevision: 0 },
  tasks: [], ...(state === "paused" ? { conversationSuspendedState: "active" as const } : {}) });

async function recoveryFixture(run: (api: ReturnType<typeof createConversationApi>, value: ReturnType<typeof conversationFixture>) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-recovery-review4-")));
  mkdirSync(path.join(root, "workspace"));
  const api = createConversationApi({ root: path.join(root, "client-v1") });
  await api.store.initialize();
  try {
    const workspace = await api.store.openWorkspace(path.join(root, "workspace"));
    await run(api, conversationFixture({ workspaceId: workspace.id, instanceId: "old" }));
  } finally { await api.stop(); rmSync(root, { recursive: true, force: true }); }
}

test("a settled RESULT_UNCONFIRMED blocks conversation resume, grant resume and work resume", () => coordinationFixture(async ({ api, value, client }) => {
  await api.update(value.workspaceId, value.id, current => {
    current.state = "active";
    current.transport!.queue = { frozen: true, reason: "service_restart", ownerInstanceId: current.transport!.queue.ownerInstanceId };
    current.transport!.messages.push({ id: "root", sequence: 1, text: "bad", addressedParticipantIds: ["a"], effectiveParticipantIds: ["a"], primaryRevision: 0,
      status: "failed", createdAt: at(),
      attempts: [{ id: "t", epoch: 1, state: "failed", code: "RESULT_UNCONFIRMED", unspawned: false, startedAt: at(), endedAt: at() }],
      deliveries: [{ participantId: "a", turnId: "t", state: "failed", outputMessageId: null }] });
    current.executions = [{ id: "e", rootMessageId: "root", ownerParticipantId: "a", revision: 0, state: "failed", budget: testExecutionBudget(1, 8, 1000),
      delegations: [], resultMessageId: null, closingMessageId: null }];
    current.work = [workItem(current.id, "w", "root", "paused") as any];
  }, "test");
  let current = api.store.read(value.workspaceId, value.id);
  await assert.rejects(client.command(value.workspaceId, value.id, { kind: "resume", target: { kind: "queue" } }, "resume-unknown", current.revision), /WAITING_RECONCILE/);
  assert.equal(api.store.read(value.workspaceId, value.id).transport!.queue.frozen, true);
  await api.update(value.workspaceId, value.id, next => {
    next.state = "paused";
    next.transport!.queue = { frozen: true, reason: "user", ownerInstanceId: next.transport!.queue.ownerInstanceId };
    next.dispatchGrants = [{ id: "g", rootMessageId: "root", state: "active", createdAt: at() }];
    next.executions![0].state = "paused"; next.executions![0].suspendedState = "waiting";
  }, "test");
  current = api.store.read(value.workspaceId, value.id);
  await assert.rejects(client.command(value.workspaceId, value.id, { kind: "execution.control", executionId: "e", action: "resume", expectedExecutionRevision: 1 },
    "execution-resume-unknown", current.revision), /WAITING_RECONCILE/);
  current = api.store.read(value.workspaceId, value.id);
  await assert.rejects(client.command(value.workspaceId, value.id, { kind: "work.control", workItemId: "w", action: "resume",
    expectedWorkRevision: 1, expectedAuthorityRevision: 0 }, "work-resume-unknown", current.revision), /WAITING_RECONCILE/);
}));

test("shared-root recovery projects only the unconfirmed member and closing it leaves the other member open", () => coordinationFixture(async ({ api, value, client }) => {
  await api.update(value.workspaceId, value.id, current => {
    current.transport!.messages.push({ id: "root", sequence: 1, text: "shared", addressedParticipantIds: ["a", "b"], effectiveParticipantIds: ["a", "b"],
      primaryRevision: 0, status: "unknown", createdAt: at(),
      attempts: [{ id: "ta", epoch: 1, state: "failed", code: "RESULT_UNCONFIRMED", unspawned: false, startedAt: at(), endedAt: at() }],
      deliveries: [{ participantId: "a", turnId: "ta", state: "failed", outputMessageId: null }, { participantId: "b", turnId: "tb", state: "succeeded", outputMessageId: null }] });
    current.turns = [
      { id: "ta", messageId: "root", participantId: "a", workItemId: null, executionId: "ea", executionRevision: 0, channel: "execution", epoch: 1, configRevision: 0, profileHash: "a".repeat(64), profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" }, state: "failed", failureCode: "RESULT_UNCONFIRMED" },
      { id: "tb", messageId: "root", participantId: "b", workItemId: null, executionId: "eb", executionRevision: 0, channel: "execution", epoch: 1, configRevision: 0, profileHash: "a".repeat(64), profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" }, state: "succeeded" },
    ] as any;
    current.executions = [
      { id: "ea", rootMessageId: "root", ownerParticipantId: "a", revision: 0, state: "failed", budget: testExecutionBudget(1, 8, 100), delegations: [], resultMessageId: null, closingMessageId: null },
      { id: "eb", rootMessageId: "root", ownerParticipantId: "b", revision: 0, state: "waiting", waitingReason: "user", budget: testExecutionBudget(1, 8, 100), delegations: [], resultMessageId: null, closingMessageId: null },
    ];
  }, "test");
  let current = api.store.read(value.workspaceId, value.id), view = await client.show(value.workspaceId, value.id);
  assert.deepEqual(view.executionRecovery?.unconfirmedExecutionIds, ["ea"], "only the member with unconfirmed evidence is actionable");
  assert.ok(view.requestClosures?.some(closure => closure.executionId === "ea"));
  await client.command(value.workspaceId, value.id, { kind: "request.close", executionId: "ea", expectedRequestRevision: 0 }, "close-a", current.revision);
  current = api.store.read(value.workspaceId, value.id); view = await client.show(value.workspaceId, value.id);
  assert.equal(view.executionRecovery?.unknownBlocked, false, "closing A clears the unresolved unknown while B remains waiting");
  assert.equal(view.executionRecovery?.unconfirmedExecutionIds.includes("eb"), false);
  assert.equal(current.executions!.find(execution => execution.id === "eb")!.state, "waiting");
  assert.notEqual(current.transport!.messages.find(message => message.id === "root")!.status, "cancelled", "closing A must not cancel the shared root still owned by B");
}));

test("restart recovery preserves an explicit user pause but revokes grants from the old runtime", async () => {
  for (const [state, reason] of [["paused", "user"], ["paused", "service_restart"], ["active", "service_restart"]] as const) {
    await recoveryFixture(async (api, value) => {
      value.state = state;
      value.transport!.queue = { frozen: true, reason, ownerInstanceId: "old" };
      value.dispatchGrants = [{ id: "g", rootMessageId: "root", state: "active", createdAt: at() }];
      await api.store.save(value);
      const next = createConversationApi({ root: api.store.root });
      await next.start({ instanceId: "new" });
      try {
        const recovered = next.store.read(value.workspaceId, value.id);
        assert.equal(recovered.transport!.queue.reason, reason === "user" ? "user" : "service_restart");
        assert.equal(recovered.dispatchGrants?.find(grant => grant.id === "g")?.state, "revoked", `${state}/${reason}`);
      } finally { await next.stop(); }
    });
  }
});

test("pausing or deleting through conversation control revokes active dispatch grants", () => {
  const value: any = { state: "paused", participants: [{ id: "a", name: "a", enabled: true }], transport: { queue: { frozen: true, reason: "user", ownerInstanceId: "o" }, events: [],
    messages: [{ id: "root", sequence: 1, text: "queued", addressedParticipantIds: ["a"], effectiveParticipantIds: ["a"], primaryRevision: 0, status: "queued", createdAt: at() }] },
    dispatchGrants: [{ id: "g", rootMessageId: "root", state: "active", createdAt: at() }], executions: [] };
  assert.equal(canDispatchMessage(value, value.transport.messages[0]), true);
  requestConversationControl(value, "pause", "pause-again");
  assert.equal(value.dispatchGrants[0].state, "revoked");
  assert.equal(canDispatchMessage(value, value.transport.messages[0]), false);
});

test("a paused root waiting on a session decision remains resumable and can answer after resume", () => coordinationFixture(async ({ api, value, client }) => {
  const sent = await client.send(value.workspaceId, value.id, "ask", "send-decision", ["a"]);
  const executor = new ConversationExecutor(api, { async run() {
    return { state: "failed", code: "NATIVE_SESSION_UNAVAILABLE", text: "", unspawned: true, startedAt: null, endedAt: at(), safeToRetry: true };
  } });
  try {
    await executor.tick(); await executor.idle();
    let view = await client.show(value.workspaceId, value.id);
    assert.equal(view.sessionDecisions?.length, 1);
    let current = api.store.read(value.workspaceId, value.id);
    await client.command(value.workspaceId, value.id, { kind: "pause" }, "pause-decision", current.revision);
    current = api.store.read(value.workspaceId, value.id); view = await client.show(value.workspaceId, value.id);
    assert.equal(current.state, "paused");
    assert.equal(view.messageRevisionStatus?.continueMessageId, sent.messageId);
    assert.deepEqual(resolveResumePlan(current).resumableRootIds, [sent.messageId]);
    assert.equal(view.messageRevisionStatus?.resumeTargets?.[0]?.executionIds.length, 1);
    await client.command(value.workspaceId, value.id, { kind: "resume" }, "resume-decision", current.revision);
    current = api.store.read(value.workspaceId, value.id); view = await client.show(value.workspaceId, value.id);
    assert.equal(current.state, "active");
    assert.notEqual(current.executions![0].state, "paused");
    const decision = view.sessionDecisions![0];
    await client.command(value.workspaceId, value.id, { kind: "sessionDecision.answer", participantId: decision.participantId, messageId: decision.messageId,
      attemptId: decision.attemptId, expectedEpoch: decision.epoch, decision: "cancel" }, "cancel-decision", current.revision);
    assert.equal((await client.show(value.workspaceId, value.id)).sessionDecisions?.length ?? 0, 0);
  } finally { await executor.stop().catch(() => undefined); }
}));

test("resuming a paused budget-wait execution returns to waiting so an allowance can be added", () => {
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", revision: 4, state: "paused", suspendedState: "waiting", waitingReason: "budget",
    budget: testExecutionBudget(1, 1, 0, 1_800_000), delegations: [], resultMessageId: null, closingMessageId: null };
  const value: any = { id: "c", state: "active", participants: [{ id: "a", name: "a", enabled: true }], executions: [execution], turns: [],
    transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "o" }, messages: [{ id: "root", sequence: 1, text: "budget", status: "succeeded",
      addressedParticipantIds: ["a"], primaryRevision: 0 }] } };
  controlMessageExecution(value, "x", "resume", 4);
  assert.equal(execution.state, "waiting");
  assert.equal(execution.waitingReason, "budget");
  assert.equal(execution.suspendedState, undefined);
  assert.equal(execution.revision, 5);
});

test("execution recovery projects unconfirmed internal work messages by work item", () => coordinationFixture(async ({ api, value, client }) => {
  await api.update(value.workspaceId, value.id, current => {
    current.transport!.messages.push({ id: "origin", sequence: 1, text: "work", addressedParticipantIds: ["a"], effectiveParticipantIds: ["a"], primaryRevision: 0, status: "succeeded", createdAt: at() });
    current.transport!.messages.push({ id: "task", sequence: 2, text: "task", workItemId: "w", internal: true, addressedParticipantIds: ["a"], primaryRevision: 0, status: "unknown", createdAt: at(),
      deliveries: [{ participantId: "a", turnId: "tw", state: "unknown", outputMessageId: null }] });
    current.work = [workItem(current.id, "w", "origin") as any];
  }, "test");
  const view = await client.show(value.workspaceId, value.id);
  assert.deepEqual(view.executionRecovery?.unconfirmedWorkItemIds, ["w"]);
  assert.equal(view.executionRecovery?.unknownBlocked, true);
}));
