import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { controlMessageExecution, validateMessageExecutionActions } from "../packages/runtime/src/conversations/message-executions.js";
import { queueCoordinatedRetry } from "../packages/runtime/src/conversations/coordinated-retry.js";
import { canDispatchMessage, hasUnresolvedDispatchUnknown } from "../packages/runtime/src/conversations/dispatch-grants.js";
import { conversationBusy, requestConversationControl } from "../packages/runtime/src/conversations/lifecycle.js";
import { deliveryStatus, isMemberQueueHead } from "../packages/runtime/src/conversations/member-queue.js";
import { requestCloseStatus } from "../packages/runtime/src/conversations/request-close.js";
import { conversationFixture, coordinationFixture } from "./fixtures/coordination.js";
import { testExecutionBudget } from "./helpers/execution-budget.js";

const at = (minutes = 0) => new Date(Date.now() - minutes * 60_000).toISOString();
const profile = { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" };
const turn = (id: string, messageId: string, executionId: string, participantId: string, state: "failed" | "unknown", failureCode?: string) => ({
  id, messageId, participantId, workItemId: null, executionId, executionRevision: 0, channel: "execution" as const,
  epoch: 1, configRevision: 0, profileHash: "a".repeat(64), profile, state, ...(failureCode ? { failureCode } : {}),
});

test("closing one shared-root member ignores another manually closed member's leftover unknown attempt", () => coordinationFixture(async ({ api, value, client }) => {
  const receipt = { requestId: "closed-a", closedAt: at(), resultUnverified: true as const, turnProofs: [{ turnId: "ta", evidenceHash: "a".repeat(64) }] };
  await api.update(value.workspaceId, value.id, current => {
    current.transport!.messages.push({ id: "root", sequence: 1, text: "shared", addressedParticipantIds: ["a", "b"], effectiveParticipantIds: ["a", "b"], primaryRevision: 0,
      status: "unknown", createdAt: at(),
      attempts: [{ id: "ta", epoch: 1, state: "unknown", code: null, unspawned: false, startedAt: at(), endedAt: null },
        { id: "tb", epoch: 1, state: "failed", code: "RESULT_UNCONFIRMED", unspawned: false, startedAt: at(), endedAt: at() }],
      deliveries: [{ participantId: "a", turnId: "ta", state: "unknown", outputMessageId: null }, { participantId: "b", turnId: "tb", state: "failed", outputMessageId: null }] });
    current.turns = [turn("ta", "root", "ea", "a", "unknown"), turn("tb", "root", "eb", "b", "failed", "RESULT_UNCONFIRMED")] as any;
    current.executions = [
      { id: "ea", rootMessageId: "root", ownerParticipantId: "a", revision: 3, state: "cancelled", budget: testExecutionBudget(1, 8, 100), delegations: [], resultMessageId: null, closingMessageId: null, manualClose: receipt },
      { id: "eb", rootMessageId: "root", ownerParticipantId: "b", revision: 0, state: "failed", budget: testExecutionBudget(1, 8, 100), delegations: [], resultMessageId: null, closingMessageId: null },
    ];
  }, "test");
  const current = api.store.read(value.workspaceId, value.id);
  const status = requestCloseStatus(current, { executionId: "eb" }, api.store.root);
  assert.equal(status.allowed, true, "closed member A must not block B's proof");
  const view = await client.show(value.workspaceId, value.id);
  assert.ok(view.requestClosures?.some(closure => closure.executionId === "eb" && closure.allowed));
  await client.command(value.workspaceId, value.id, { kind: "request.close", executionId: "eb", expectedRequestRevision: 0 }, "close-b", current.revision);
  const closed = api.store.read(value.workspaceId, value.id);
  assert.equal(closed.executions!.find(execution => execution.id === "eb")!.manualClose?.resultUnverified, true);
}));

test("closing a member does not cancel a shared queued root that still belongs to an unclaimed member", () => coordinationFixture(async ({ api, value, client }) => {
  await api.update(value.workspaceId, value.id, current => {
    current.transport!.messages.push({ id: "root", sequence: 1, text: "shared", addressedParticipantIds: ["b", "c"], effectiveParticipantIds: ["b", "c"], primaryRevision: 0,
      status: "queued", createdAt: at(),
      attempts: [{ id: "tb", epoch: 1, state: "failed", code: "RESULT_UNCONFIRMED", unspawned: false, startedAt: at(), endedAt: at() }],
      deliveries: [{ participantId: "b", turnId: "tb", state: "failed", outputMessageId: null }] });
    current.turns = [turn("tb", "root", "eb", "b", "failed", "RESULT_UNCONFIRMED")] as any;
    current.executions = [{ id: "eb", rootMessageId: "root", ownerParticipantId: "b", revision: 0, state: "failed", budget: testExecutionBudget(1, 8, 100),
      delegations: [], resultMessageId: null, closingMessageId: null }];
  }, "test");
  const current = api.store.read(value.workspaceId, value.id);
  await client.command(value.workspaceId, value.id, { kind: "request.close", executionId: "eb", expectedRequestRevision: 0 }, "close-b", current.revision);
  const root = api.store.read(value.workspaceId, value.id).transport!.messages.find(message => message.id === "root")!;
  assert.equal(root.status, "queued", "member C must still be able to claim the shared root");
  assert.notEqual(root.disposition, "cancelled");
}));

test("a manually closed shared-root member's unknown delivery no longer blocks that member or executor shutdown", () => coordinationFixture(async ({ api, value }) => {
  const receipt = { requestId: "closed-b", closedAt: at(), resultUnverified: true as const, turnProofs: [{ turnId: "tb", evidenceHash: "a".repeat(64) }] };
  await api.update(value.workspaceId, value.id, current => {
    current.transport!.messages.push({ id: "root", sequence: 1, text: "shared", addressedParticipantIds: ["b", "c"], effectiveParticipantIds: ["b", "c"], primaryRevision: 0,
      status: "unknown", createdAt: at(),
      attempts: [{ id: "tb", epoch: 1, state: "unknown", code: null, unspawned: false, startedAt: at(), endedAt: null }],
      deliveries: [{ participantId: "b", turnId: "tb", state: "unknown", outputMessageId: null }] });
    current.transport!.messages.push({ id: "next", sequence: 2, text: "follow up", addressedParticipantIds: ["b"], effectiveParticipantIds: ["b"], primaryRevision: 0, status: "queued", createdAt: at() });
    current.turns = [turn("tb", "root", "eb", "b", "unknown")] as any;
    current.executions = [{ id: "eb", rootMessageId: "root", ownerParticipantId: "b", revision: 2, state: "cancelled", budget: testExecutionBudget(1, 8, 100),
      delegations: [], resultMessageId: null, closingMessageId: null, manualClose: receipt }];
  }, "test");
  const current = api.store.read(value.workspaceId, value.id), root = current.transport!.messages.find(message => message.id === "root")!;
  assert.equal(hasUnresolvedDispatchUnknown(current), false);
  assert.equal(deliveryStatus(root, current), "queued", "unclaimed member C still owns the shared root");
  const next = current.transport!.messages.find(message => message.id === "next")!;
  assert.equal(isMemberQueueHead(current, next, "b"), true, "B's closed delivery must not hold B's next message");
  const executor = new ConversationExecutor(api, { async run() { throw new Error("must not run"); } });
  await executor.stop();
}));

test("a completed execution that still carries RESULT_UNCONFIRMED is exposed and can be manually closed", () => coordinationFixture(async ({ api, value, client }) => {
  await api.update(value.workspaceId, value.id, current => {
    current.transport!.messages.push({ id: "root", sequence: 1, text: "done", addressedParticipantIds: ["a", "b"], effectiveParticipantIds: ["a", "b"], primaryRevision: 0, status: "succeeded", createdAt: at() });
    current.transport!.messages.push({ id: "dispatch", sequence: 2, text: "step", executionId: "ec", delegationId: "d", addressedParticipantIds: ["b"], effectiveParticipantIds: ["b"],
      primaryRevision: 0, status: "failed", createdAt: at(),
      attempts: [{ id: "tx", epoch: 1, state: "failed", code: "RESULT_UNCONFIRMED", unspawned: false, startedAt: at(), endedAt: at() }],
      deliveries: [{ participantId: "b", turnId: "tx", state: "failed", outputMessageId: null }] });
    current.turns = [{ ...turn("tx", "dispatch", "ec", "b", "failed", "RESULT_UNCONFIRMED"), executionRevision: 4, delegationId: "d", delegationRevision: 1 }] as any;
    current.executions = [{ id: "ec", rootMessageId: "root", ownerParticipantId: "a", revision: 4, state: "completed", budget: testExecutionBudget(2, 8, 100),
      delegations: [{ id: "d", parentId: null, ownerParticipantId: "b", reviewerParticipantId: null, request: "work", dependsOn: [], depth: 1, revision: 1,
        state: "done", inputMessageIds: [], dispatchMessageId: "dispatch", resultMessageId: null }], resultMessageId: null, closingMessageId: null }];
  }, "test");
  const view = await client.show(value.workspaceId, value.id);
  assert.ok(view.executionRecovery?.unconfirmedExecutionIds.includes("ec"));
  const closure = view.requestClosures?.find(item => item.executionId === "ec");
  assert.ok(closure, "completed+unconfirmed must expose a manual-close exit");
  assert.equal(closure.allowed, true);
  const current = api.store.read(value.workspaceId, value.id);
  await client.command(value.workspaceId, value.id, { kind: "request.close", executionId: "ec", expectedRequestRevision: 4 }, "close-completed", current.revision);
  const after = await client.show(value.workspaceId, value.id);
  assert.equal(after.executions!.find(execution => execution.id === "ec")!.state, "cancelled");
  assert.equal(after.executions!.find(execution => execution.id === "ec")!.manualClose?.resultUnverified, true);
  assert.equal(after.executionRecovery?.unknownBlocked, false);
}));

test("reworking a failed delegation with unconfirmed evidence is rejected", () => {
  const value = conversationFixture();
  value.transport!.messages.push({ id: "root", sequence: 1, text: "coordinate", addressedParticipantIds: ["a", "b"], effectiveParticipantIds: ["a", "b"], primaryRevision: 0,
    routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "a" } as any, status: "running", createdAt: at() });
  value.transport!.messages.push({ id: "dispatch", sequence: 2, text: "work", executionId: "x", delegationId: "d", addressedParticipantIds: ["b"], primaryRevision: 0,
    status: "failed", createdAt: at(), attempts: [{ id: "tx", epoch: 1, state: "failed", code: "RESULT_UNCONFIRMED", unspawned: false, startedAt: at(), endedAt: at() }] });
  value.executions = [{ id: "x", rootMessageId: "root", ownerParticipantId: "a", revision: 1, state: "active", budget: testExecutionBudget(2, 8, 100, 300000, "a", { coordinated: true, members: ["a", "b"] }),
    delegations: [{ id: "d", parentId: null, ownerParticipantId: "b", reviewerParticipantId: null, request: "work", dependsOn: [], depth: 1, revision: 1,
      state: "failed", failureCode: "RESULT_UNCONFIRMED", inputMessageIds: [], dispatchMessageId: "dispatch", resultMessageId: null }],
    resultMessageId: null, closingMessageId: null }] as any;
  const subject: any = { ...turn("coord", "root", "x", "a", "failed", "RESULT_UNCONFIRMED"), state: "succeeded", executionRevision: 1 }; delete subject.failureCode;
  assert.throws(() => validateMessageExecutionActions(value, subject, { text: "retry", disposition: "done", actions: [
    { kind: "task.rework", taskId: "d", ownerParticipantId: "b", request: "redo", expectedTaskRevision: 1 },
  ] } as any), /DELEGATION_REWORK_UNSAFE/);
});

test("a waiting reply at exhausted budget resumes with an allowance and a paused active execution returns to budget wait", () => {
  const root = { id: "root", sequence: 1, text: "go", status: "succeeded", addressedParticipantIds: ["a"], primaryRevision: 0 };
  const waiting: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", revision: 3, state: "waiting", waitingReason: "user",
    budget: testExecutionBudget(2, 2, 0, 300_000), delegations: [], resultMessageId: null, closingMessageId: null };
  const value: any = { id: "c", state: "active", participants: [{ id: "a", name: "a", enabled: true }], executions: [waiting], turns: [],
    transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "o" }, messages: [root] } };
  controlMessageExecution(value, "x", "resume", 3, { calls: 2, durationMs: 0, target: { kind: "member", participantId: "a" } }, "补充信息");
  assert.equal(waiting.state, "active");
  assert.equal(waiting.budget.maxCalls, 4);
  assert.ok(value.transport.messages.some((message: any) => message.executionId === "x" && message.status === "queued"));

  const paused: any = { id: "y", rootMessageId: "root2", ownerParticipantId: "a", revision: 5, state: "paused", suspendedState: "active",
    budget: testExecutionBudget(2, 2, 0, 300_000), delegations: [], resultMessageId: null, closingMessageId: null };
  value.executions = [paused];
  value.transport.messages = [{ id: "root2", sequence: 1, text: "go2", status: "succeeded", addressedParticipantIds: ["a"], primaryRevision: 0 }];
  controlMessageExecution(value, "y", "resume", 5);
  assert.equal(paused.state, "waiting");
  assert.equal(paused.waitingReason, "budget");
  assert.equal(paused.suspendedState, undefined);
  assert.equal(paused.revision, 6);
});

test("a paused disposition retry receives a dispatch grant for its execution root", () => {
  const value = conversationFixture();
  value.state = "paused";
  value.transport!.queue = { frozen: true, reason: "user", ownerInstanceId: "o" };
  value.transport!.messages.push({ id: "root", sequence: 1, text: "coordinate", addressedParticipantIds: ["a", "b"], effectiveParticipantIds: ["a"], primaryRevision: 0,
    routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "a" } as any, status: "failed", createdAt: at() });
  value.transport!.messages.push({ id: "disposition", sequence: 2, text: "dispose", executionId: "x", addressedParticipantIds: ["a"], effectiveParticipantIds: ["a"],
    primaryRevision: 0, status: "failed", createdAt: at(), delivery: undefined,
    deliveries: [{ participantId: "a", turnId: "td", state: "failed", outputMessageId: null }],
    attempts: [{ id: "td", epoch: 1, state: "failed", code: "PROVIDER_RESPONSE_INVALID", unspawned: false, startedAt: at(), endedAt: at() }] } as any);
  value.executions = [{ id: "x", rootMessageId: "root", ownerParticipantId: "a", revision: 2, state: "failed", budget: testExecutionBudget(2, 8, 100, 300_000, "a", { coordinated: true, members: ["a", "b"] }),
    delegations: [{ id: "d", parentId: null, ownerParticipantId: "b", reviewerParticipantId: null, request: "work", dependsOn: [], depth: 1, revision: 1,
      state: "failed", failureCode: "PROVIDER_PREPARE_FAILED", inputMessageIds: [], dispatchMessageId: null, resultMessageId: null }],
    resultMessageId: null, closingMessageId: null, dispositionMessageId: "disposition" }] as any;
  value.turns = [{ ...turn("td", "disposition", "x", "a", "failed", "PROVIDER_RESPONSE_INVALID") }] as any;
  const id = queueCoordinatedRetry(value, "x");
  const message = value.transport!.messages.find(item => item.id === id)!;
  assert.equal(message.executionId, "x");
  assert.ok(value.dispatchGrants?.some(grant => grant.rootMessageId === "root" && grant.state === "active"));
  assert.equal(canDispatchMessage(value, message), true);
});

test("conversationBusy includes an active granted execution that has not generated its next message", () => {
  const value = conversationFixture();
  value.state = "paused";
  value.transport!.queue = { frozen: true, reason: "user", ownerInstanceId: "o" };
  value.executions = [{ id: "x", rootMessageId: "root", ownerParticipantId: "a", revision: 1, state: "active", budget: testExecutionBudget(1, 8, 0, 300_000),
    delegations: [], resultMessageId: null, closingMessageId: null }] as any;
  assert.equal(conversationBusy(value), false);
  value.dispatchGrants = [{ id: "g", rootMessageId: "root", state: "active", createdAt: at() }];
  assert.equal(conversationBusy(value), true);
  requestConversationControl(value, "pause", "quit");
  assert.equal(value.dispatchGrants[0].state, "revoked");
});
