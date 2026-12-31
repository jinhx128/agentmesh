import assert from "node:assert/strict";
import { testExecutionBudget } from "./helpers/execution-budget.js";
import { test } from "node:test";
import { coordinationFixture } from "./fixtures/coordination.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { visibleConversationMessages, supersededContextIds } from "../packages/runtime/src/conversations/context.js";
import { controlMessageExecution, resumeMessageExecutions } from "../packages/runtime/src/conversations/message-executions.js";
import { invalidateRevisedRequestState, isRevisionRoot, expandRevisionScope, messageRevisionStatus } from "../packages/runtime/src/conversations/message-revisions.js";
import { deliveryReceiptBinding } from "../packages/runtime/src/member-sessions/delivery-receipt.js";
import { createHistoryRecoveries, pendingHistoryRecovery } from "../packages/runtime/src/conversations/history-recovery.js";
import { canDispatchMessage, rootRequestTerminal } from "../packages/runtime/src/conversations/dispatch-grants.js";
import { memberSessionKey, revertedPrefixKnownMessageIds } from "../packages/runtime/src/conversations/native-runner.js";
import { conversationBusy, requestConversationControl, settleConversationControl } from "../packages/runtime/src/conversations/lifecycle.js";
import { noteUserRootClaim, resolveResumePlan } from "../packages/runtime/src/conversations/resume-scope.js";
import { groupedScenarios } from "./helpers/grouped-tests.js";

const cancelled = () => ({ state: "cancelled" as const, code: "CANCELLED", text: "", unspawned: false, startedAt: null, endedAt: new Date().toISOString() });
const done = (text: string) => ({ state: "succeeded" as const, code: null, text, unspawned: false, startedAt: null, endedAt: null,
  workOutput: { text, disposition: "done" as const, actions: [] } });
const command = async (f: Parameters<Parameters<typeof coordinationFixture>[0]>[0], value: any, requestId: string) =>
  f.client.command(value.workspaceId, value.id, { kind: "resume" } as any, requestId, (await f.client.show(value.workspaceId, value.id)).revision);

test("conversation pause resume v2 scenarios", groupedScenarios([
  ["pause keeps only a checkpoint and an explicit resume creates exactly one continuation", () => coordinationFixture(async f => {
  await f.client.send(f.value.workspaceId, f.value.id, "A", "send-a", ["a"]);
  await f.client.send(f.value.workspaceId, f.value.id, "B", "send-b", ["a"]);
  let started!: () => void; const startedPromise = new Promise<void>(resolve => started = resolve);
  const executor = new ConversationExecutor(f.api, { async run({ signal }) {
    started();
    return new Promise(resolve => signal.addEventListener("abort", () => resolve(cancelled()), { once: true }));
  } });
  try {
    await executor.tick(); await startedPromise;
    let current = await f.client.show(f.value.workspaceId, f.value.id);
    await f.client.command(f.value.workspaceId, f.value.id, { kind: "pause" }, "pause", current.revision);
    await executor.tick(); await executor.idle(); await executor.tick();
    current = await f.client.show(f.value.workspaceId, f.value.id);
    assert.equal(current.state, "paused");
    assert.equal(current.transport!.messages.filter(message => message.executionId).length, 0, "pausing must not enqueue a hidden continuation");
    assert.ok(current.executions?.[0].pauseCheckpoints?.[0], "pause persists the exact resume checkpoint");

    await command(f, current, "resume");
    current = await f.client.show(f.value.workspaceId, f.value.id);
    assert.equal(current.state, "active");
    assert.equal(current.transport!.messages.filter(message => message.executionId).length, 1);
    const clone = structuredClone(f.api.store.read(f.value.workspaceId, f.value.id)); resumeMessageExecutions(clone);
    assert.equal(clone.transport!.messages.filter(message => message.executionId).length, 1, "re-entering resume cannot duplicate the continuation");
  } finally { await executor.stop().catch(() => undefined); }
})],
  ["a pause-time new message becomes current and later continue leaves the older pause dormant while queued B runs", () => coordinationFixture(async f => {
  const a = await f.client.send(f.value.workspaceId, f.value.id, "A", "send-a", ["a"]);
  await f.client.send(f.value.workspaceId, f.value.id, "B", "send-b", ["a"]);
  let first = true, started!: () => void; const startedPromise = new Promise<void>(resolve => started = resolve); const calls: { messageId: string; text: string }[] = [];
  const executor = new ConversationExecutor(f.api, { async run({ turn, context, signal }) {
    calls.push({ messageId: turn.messageId, text: context.messages.find(message => message.id === turn.messageId)?.text ?? "" });
    if (first) { first = false; started(); return new Promise(resolve => signal.addEventListener("abort", () => resolve(cancelled()), { once: true })); }
    return done(`reply:${turn.messageId}`);
  } });
  try {
    await executor.tick(); await startedPromise;
    let current = await f.client.show(f.value.workspaceId, f.value.id);
    await f.client.command(f.value.workspaceId, f.value.id, { kind: "pause" }, "pause", current.revision);
    await executor.tick(); await executor.idle(); await executor.tick();
    current = await f.client.show(f.value.workspaceId, f.value.id);
    const beforeNew = calls.length;
    const d = await f.client.send(f.value.workspaceId, f.value.id, "D", "send-d", ["a"]);
    current = await f.client.show(f.value.workspaceId, f.value.id);
    assert.ok(current.dispatchGrants?.some(grant => grant.rootMessageId === d.messageId && grant.state === "active"));
    for (let i = 0; i < 5; i++) { await executor.tick(); await executor.idle(); }
    current = await f.client.show(f.value.workspaceId, f.value.id);
    assert.deepEqual(calls.slice(beforeNew).map(call => call.messageId), [d.messageId!], "only D receives the pause-time grant");
    assert.equal(current.state, "paused", "D completion keeps the global pause");
    assert.deepEqual(current.resumeScope?.rootMessageIds, [], "claiming D retires the older default resume scope");
    assert.equal(current.resumeScope?.foregroundRootMessageId, d.messageId);
    assert.equal(current.messageRevisionStatus?.continueMessageId, null);

    await assert.rejects(f.client.command(f.value.workspaceId, f.value.id, { kind: "resume" }, "resume-no-target", current.revision), /RESUME_TARGET_UNAVAILABLE/);
    current = await f.client.show(f.value.workspaceId, f.value.id);
    assert.equal(current.state, "paused", "a generic resume without a default target does not release the queue");
    assert.equal(current.transport!.queue.frozen, true);
    await f.client.command(f.value.workspaceId, f.value.id, { kind: "resume", target: { kind: "queue" } }, "queue-restore-after-d", current.revision);
    for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    current = await f.client.show(f.value.workspaceId, f.value.id);
    const executedAfterContinue = calls.slice(beforeNew + 1);
    const b = current.transport!.messages.find(message => message.text === "B")!;
    assert.deepEqual(executedAfterContinue.map(call => call.messageId), [b.id], "queued B runs via explicit queue restore, but the older paused A is not resumed implicitly");
    const aExecution = current.executions!.find(execution => execution.rootMessageId === a.messageId)!;
    assert.equal(aExecution.state, "paused");
    assert.ok(!aExecution.pauseCheckpoints?.[0]?.continuationMessageId, "no hidden continuation is created for the retired root");
  } finally { await executor.stop().catch(() => undefined); }
})],
  ["queue restore unfreezes queued work without resuming older pauses, and explicit roots resume only the selected request", () => coordinationFixture(async f => {
  const a = await f.client.send(f.value.workspaceId, f.value.id, "A", "send-a", ["a"]);
  await f.client.send(f.value.workspaceId, f.value.id, "B", "send-b", ["a"]);
  let first = true, started!: () => void; const startedPromise = new Promise<void>(resolve => started = resolve); const calls: string[] = [];
  const executor = new ConversationExecutor(f.api, { async run({ turn, signal }) {
    calls.push(turn.messageId);
    if (first) { first = false; started(); return new Promise(resolve => signal.addEventListener("abort", () => resolve(cancelled()), { once: true })); }
    return done(`reply:${turn.messageId}`);
  } });
  try {
    await executor.tick(); await startedPromise;
    let current = await f.client.show(f.value.workspaceId, f.value.id);
    await f.client.command(f.value.workspaceId, f.value.id, { kind: "pause" }, "pause", current.revision);
    await executor.tick(); await executor.idle(); await executor.tick();
    current = await f.client.show(f.value.workspaceId, f.value.id);
    assert.equal(current.state, "paused");
    assert.equal(current.messageRevisionStatus?.continueMessageId, a.messageId);
    await f.client.command(f.value.workspaceId, f.value.id, { kind: "resume", target: { kind: "queue" } }, "queue-only", current.revision);
    for (let i = 0; i < 5; i++) { await executor.tick(); await executor.idle(); }
    current = await f.client.show(f.value.workspaceId, f.value.id);
    assert.equal(current.state, "active");
    assert.equal(current.executions!.find(execution => execution.rootMessageId === a.messageId)!.state, "paused");
    assert.equal(current.transport!.messages.find(message => message.text === "B")!.status, "succeeded", "queue restore runs queued B");
    assert.ok(!calls.some(id => current.transport!.messages.find(message => message.id === id)?.text.includes("继续")), "queue-only does not create A continuation");

    await f.client.command(f.value.workspaceId, f.value.id, { kind: "resume", target: { kind: "roots", rootMessageIds: [a.messageId!] } }, "explicit-root", current.revision);
    for (let i = 0; i < 5; i++) { await executor.tick(); await executor.idle(); }
    current = await f.client.show(f.value.workspaceId, f.value.id);
    assert.equal(current.executions!.find(execution => execution.rootMessageId === a.messageId)!.state, "completed");
  } finally { await executor.stop().catch(() => undefined); }
})],
  ["modifying a successful message creates a context recovery and removes its old request and reply from model context", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "old request", "send-old", ["a"]);
  const executor = new ConversationExecutor(f.api, { async run({ turn }) { return { ...done("old reply"), nativeTurnId: "native-turn-1" }; } });
  try {
    await executor.tick(); await executor.idle();
    let current = await f.client.show(f.value.workspaceId, f.value.id);
    const reply = current.transport!.messages.find(message => message.senderParticipantId === "a")!;
    assert.ok(visibleConversationMessages(f.api.store.read(f.value.workspaceId, f.value.id), "a").some(message => message.id === reply.id));
    await f.client.command(f.value.workspaceId, f.value.id, { kind: "message.revise", messageId: sent.messageId!, expectedMessageRevision: 0,
      text: "new request", participantIds: ["a"], attachmentIds: [], routingVersion: 1, expectedPrimaryRevision: current.primaryRevision }, "edit-success", current.revision);
    current = f.api.store.read(f.value.workspaceId, f.value.id);
    const revision = current.transport!.messages.find(message => message.revisionOf === sent.messageId)!;
    assert.equal(current.transport!.messages.find(message => message.id === sent.messageId)!.supersededBy, revision.id);
    assert.equal(current.historyRecoveries?.length, 1);
    assert.equal(current.historyRecoveries![0].strategy, "rebuild");
    const stored = f.api.store.read(f.value.workspaceId, f.value.id);
    assert.ok(supersededContextIds(stored).has(sent.messageId!) && supersededContextIds(stored).has(reply.id));
    assert.ok(!visibleConversationMessages(stored, "a").some(message => message.id === sent.messageId || message.id === reply.id));

    await f.api.update(f.value.workspaceId, f.value.id, value => { value.providerSessionBindings.push({ workspaceId: value.workspaceId, conversationId: value.id, participantId: "a", channel: "control", epoch: 1,
      profileHash: value.participants.find(participant => participant.id === "a")!.configHash!, cwdPath: f.root, cwdDev: 1, cwdIno: 1, executionRootId: null, contextGeneration: 1 }); }, "fixture.binding");
    let sawRecovery = false;
    const revisedExecutor = new ConversationExecutor(f.api, { async run({ turn }) { sawRecovery = !!turn.historyRecoveryId; return { ...done("new reply"), ...(turn.historyRecoveryId ? { historyRecoveryId: turn.historyRecoveryId, historyRecoveryApplied: true } : {}) }; } });
    await revisedExecutor.tick(); await revisedExecutor.idle();
    current = f.api.store.read(f.value.workspaceId, f.value.id);
    assert.equal(sawRecovery, true);
    assert.equal(current.historyRecoveries![0].state, "applied");
    assert.equal(f.api.store.read(f.value.workspaceId, f.value.id).providerSessionBindings[0].contextGeneration, 2);
    await revisedExecutor.stop();
  } finally { await executor.stop().catch(() => undefined); }
})],
  ["editing an unsent message while paused sends only that message in place", () => coordinationFixture(async f => {
  const sent = await f.client.send(f.value.workspaceId, f.value.id, "before", "send-before", ["a"]);
  let current = await f.client.show(f.value.workspaceId, f.value.id);
  await f.client.command(f.value.workspaceId, f.value.id, { kind: "pause" }, "pause", current.revision);
  current = await f.client.show(f.value.workspaceId, f.value.id);
  await f.client.command(f.value.workspaceId, f.value.id, { kind: "message.revise", messageId: sent.messageId!, expectedMessageRevision: 0,
    text: "after", participantIds: ["a"], attachmentIds: [], routingVersion: 1, expectedPrimaryRevision: current.primaryRevision }, "edit-queued", current.revision);
  current = f.api.store.read(f.value.workspaceId, f.value.id);
  assert.equal(current.transport!.messages.find(message => message.id === sent.messageId)!.text, "after");
  assert.equal(current.transport!.messages.filter(message => message.revisionOf).length, 0);
  assert.equal(current.historyRecoveries?.length ?? 0, 0);
  assert.ok(current.dispatchGrants?.some(grant => grant.rootMessageId === sent.messageId && grant.state === "active"));
  const calls: string[] = [];
  const executor = new ConversationExecutor(f.api, { async run({ turn }) { calls.push(turn.messageId); return done("ok"); } });
  await executor.tick(); await executor.idle();
  assert.deepEqual(calls, [sent.messageId]);
  await executor.stop();
})],
  ["context generation changes the delivery receipt identity even when the native thread id stays the same", () => {
  const identity = { key: "member", epoch: 1, sessionId: "thread-12345678", configHash: "a".repeat(64) };
  assert.notEqual(deliveryReceiptBinding({ ...identity, contextGeneration: 1 }), deliveryReceiptBinding({ ...identity, contextGeneration: 2 }));
}],
  ["one root revision creates one native recovery per affected member binding", () => {
  const value: any = { participants: [{ id: "a", profile: { toolId: "codex-cli" } }, { id: "b", profile: { toolId: "claude-code-cli" } }],
    providerSessionBindings: [{ participantId: "a", channel: "control", epoch: 1, contextGeneration: 1 }, { participantId: "b", channel: "control", epoch: 1, contextGeneration: 1 }],
    turns: [
      { id: "a-turn", messageId: "root", participantId: "a", channel: "control", epoch: 1, nativeTurnId: "native-a", inputMessageIds: ["root"] },
      { id: "b-turn", messageId: "child", participantId: "b", channel: "control", epoch: 1, inputMessageIds: ["delegation"] },
    ], historyRecoveries: [] };
  const ids = createHistoryRecoveries(value, value.turns as any, ["root", "child"], "revision");
  assert.equal(ids.length, 2);
  assert.equal(value.historyRecoveries[0].strategy, "revert");
  assert.equal(value.historyRecoveries[0].beforeTurnId, "native-a");
  assert.equal(value.historyRecoveries[1].strategy, "rebuild");
  assert.deepEqual(value.historyRecoveries.map((item: any) => item.revisionMessageId), ["revision", "revision"]);
  assert.equal(value.providerSessionBindings[0].contextGeneration, 1, "the active pointer stays quarantined until provider recovery succeeds");
}],
  ["pause is not successful while the intent classifier still owns a claim", () => {
  const value: any = { state: "active", participants: [], transport: { queue: { frozen: false, reason: "none" }, messages: [{ id: "m", status: "queued", intentStatus: "classifying", intentClaim: { id: "claim", revision: 0, startedAt: new Date(0).toISOString() } }] },
    executions: [], work: [] };
  assert.equal(requestConversationControl(value, "pause", "pause"), "stopping");
  assert.equal(value.state, "active");
  delete value.transport.messages[0].intentClaim;
  value.transport.messages[0].intentStatus = "classified";
  assert.equal(settleConversationControl(value), true);
  assert.equal(value.state, "paused");
}],
  ["explicitly selected older coordinated member fan-out resumes ahead of a newer paused coordinator call", () => {
  const value: any = { primaryRevision: 0, resumeScope: { rootMessageIds: ["old-root", "new-root"], foregroundRootMessageId: "new-root" }, transport: { messages: [
      { id: "old-root", sequence: 1, text: "old", status: "cancelled", addressedParticipantIds: ["a", "b", "c"], routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "a" }, primaryRevision: 0 },
      { id: "new-root", sequence: 2, text: "new", status: "cancelled", addressedParticipantIds: ["a", "b", "c"], routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "a" }, primaryRevision: 0 },
    ] }, participants: [], turns: [
      { id: "old-b", executionId: "old", participantId: "b" }, { id: "old-c", executionId: "old", participantId: "c" }, { id: "new-a", executionId: "new", participantId: "a" },
    ], executions: [
      { id: "old", rootMessageId: "old-root", ownerParticipantId: "a", state: "paused", suspendedState: "active", revision: 0, budget: testExecutionBudget(1, 8, 0, 1000), resultMessageId: null, closingMessageId: null,
        delegations: [{ id: "db", ownerParticipantId: "b", state: "queued", dispatchMessageId: null }, { id: "dc", ownerParticipantId: "c", state: "queued", dispatchMessageId: null }],
        pauseCheckpoints: [{ turnId: "old-b", participantId: "b", delegationId: "db", inputMessageIds: ["old-root"] }, { turnId: "old-c", participantId: "c", delegationId: "dc", inputMessageIds: ["old-root"] }] },
      { id: "new", rootMessageId: "new-root", ownerParticipantId: "a", state: "paused", suspendedState: "waiting", revision: 0, budget: testExecutionBudget(1, 8, 0, 1000), resultMessageId: null, closingMessageId: null,
        delegations: [], pauseCheckpoints: [{ turnId: "new-a", participantId: "a", inputMessageIds: ["new-root"] }] },
    ] };
  resumeMessageExecutions(value);
  const created = value.transport.messages.slice(2);
  assert.deepEqual(created.map((message: any) => message.addressedParticipantIds[0]), ["b", "c", "a"], "existing member work gets the earlier queue positions");
  assert.deepEqual(created.map((message: any) => message.dispatchOrder), [1, 2, 3]);
}],
  ["default continue restores only the current paused root and leaves older paused roots dormant", () => {
  const value: any = { state: "paused", transport: { messages: [
      { id: "a", sequence: 1, text: "A", status: "cancelled", addressedParticipantIds: ["a"], primaryRevision: 0 },
      { id: "b", sequence: 2, text: "B", status: "queued", addressedParticipantIds: ["a"], primaryRevision: 0 },
      { id: "d", sequence: 3, text: "D", status: "cancelled", addressedParticipantIds: ["a"], primaryRevision: 0 },
    ] }, participants: [], delegations: [], turns: [
      { id: "ta", executionId: "ea", participantId: "a", channel: "control", epoch: 1 }, { id: "td", executionId: "ed", participantId: "a", channel: "control", epoch: 1 },
    ], executions: [
      { id: "ea", rootMessageId: "a", ownerParticipantId: "a", state: "paused", suspendedState: "active", revision: 0, delegations: [], pauseCheckpoints: [{ turnId: "ta", participantId: "a", inputMessageIds: ["a"] }], budget: testExecutionBudget(1, 8, 0, 1000), resultMessageId: null, closingMessageId: null },
      { id: "ed", rootMessageId: "d", ownerParticipantId: "a", state: "paused", suspendedState: "active", revision: 0, delegations: [], pauseCheckpoints: [{ turnId: "td", participantId: "a", inputMessageIds: ["d"] }], budget: testExecutionBudget(1, 8, 0, 1000), resultMessageId: null, closingMessageId: null },
    ] };
  resumeMessageExecutions(value);
  const byText = new Map<string, any>(value.transport.messages.map((message: any) => [message.text, message]));
  assert.equal(byText.get("B").dispatchOrder, 2);
  assert.equal(value.executions.find((execution: any) => execution.id === "ed").pauseCheckpoints[0].continuationMessageId, value.transport.messages.find((message: any) => message.dispatchOrder === 1 && message.executionId).id);
  const older = value.executions.find((execution: any) => execution.id === "ea");
  assert.equal(older.state, "paused");
  assert.equal(older.pauseCheckpoints[0].continuationMessageId, undefined, "the older paused root is not resumed by default");
}],
  ["a failed latest request hides an older paused root even when its internal turn is newer", () => {
  const value: any = { state: "paused", participants: [], transport: { queue: { frozen: true, reason: "user" }, messages: [
      { id: "old", sequence: 1, text: "old", status: "cancelled", addressedParticipantIds: ["a"], primaryRevision: 0 },
      { id: "latest", sequence: 2, text: "latest", status: "failed", addressedParticipantIds: ["a"], primaryRevision: 0, attempts: [{ id: "latest-turn", state: "failed" }] },
      { id: "internal", sequence: 3, text: "retry", status: "cancelled", executionId: "old-exec", internal: true, addressedParticipantIds: ["a"], primaryRevision: 0 },
    ] }, turns: [
      { id: "old-turn", executionId: "old-exec", participantId: "a", channel: "control", epoch: 1, messageId: "old" },
      { id: "internal-turn", executionId: "old-exec", participantId: "a", channel: "control", epoch: 1, messageId: "internal" },
    ], executions: [{ id: "old-exec", rootMessageId: "old", ownerParticipantId: "a", state: "paused", suspendedState: "active", revision: 0, delegations: [],
      pauseCheckpoints: [{ turnId: "old-turn", participantId: "a", inputMessageIds: ["old"] }], budget: testExecutionBudget(1, 8, 0, 1000), resultMessageId: null, closingMessageId: null }] };
  const status = messageRevisionStatus(value);
  assert.equal(status.continueMessageId, null, "the failed current request blocks fallback to the old pause");
  assert.deepEqual(status.resumeTargets.map((target: any) => [target.rootMessageId, target.isDefault]), [["old", false]]);
}],
  ["a blocked history recovery still fences the binding until a retry proves it applied", () => {
  const value: any = { participants: [{ id: "a", profile: { toolId: "codex-cli" } }], providerSessionBindings: [{ participantId: "a", channel: "control", epoch: 1 }],
    turns: [{ id: "t", messageId: "m", participantId: "a", channel: "control", epoch: 1, nativeTurnId: "native", inputMessageIds: ["m"] }], historyRecoveries: [] };
  createHistoryRecoveries(value, value.turns, ["m"], "revision");
  value.historyRecoveries[0].state = "blocked";
  assert.equal(pendingHistoryRecovery(value, { participantId: "a", channel: "control", epoch: 1 })?.id, value.historyRecoveries[0].id);
}],
  ["revision invalidates completed work gates and pending approvals while preserving their evidence", () => {
  const tasks = [{ id: "task", state: "done", revision: 1, stale: false, acceptance: { acceptedBy: "a" } }];
  const deliveries = [{ id: "delivery", state: "accepted", acceptedVersionId: "v1" }];
  const work = { goal: { id: "work", state: "completed", revision: 4, completion: { acceptedBy: "a" }, deliveries, budget: { chargedCalls: 1 } }, tasks,
    resultMessageId: "result", closingMessageId: "closing", taskInputs: { task: {} } };
  const value: any = { work: [work], approvals: [{ id: "approval", messageId: "root", state: "pending" }], questions: [{ id: "question", messageId: "root", state: "pending" }] };
  invalidateRevisedRequestState(value, { workIds: new Set(["work"]), messages: [{ id: "root" }] } as any);
  assert.equal(work.goal.state, "cancelled"); assert.equal(work.goal.completion, null);
  assert.deepEqual(deliveries.map(item => [item.state, item.acceptedVersionId]), [["superseded", null]]);
  assert.deepEqual([tasks[0].state, tasks[0].stale, tasks[0].acceptance], ["cancelled", true, null]);
  assert.equal(work.resultMessageId, null); assert.equal(work.closingMessageId, null);
  assert.equal(value.approvals[0].state, "cancelled"); assert.equal(value.questions[0].state, "expired");
}],
  ["resuming a checkpoint with a user reply creates exactly one continuation", () => {
  const value: any = { primaryRevision: 0, executions: [{ id: "e", rootMessageId: "root", ownerParticipantId: "a", revision: 0, state: "waiting", waitingReason: "user",
    budget: testExecutionBudget(1, 8, 0, 1000), delegations: [], resultMessageId: null, closingMessageId: null,
    pauseCheckpoints: [{ turnId: "t", participantId: "a", inputMessageIds: ["root"], reviewTask: false }] }], turns: [], transport: { messages: [{ id: "root", sequence: 1, status: "cancelled" }] } };
  controlMessageExecution(value, "e", "resume", 0, undefined, "use violet");
  assert.equal(value.transport.messages.length, 2);
  assert.equal(value.transport.messages[1].text, "use violet");
  assert.equal(value.executions[0].pauseCheckpoints[0].continuationMessageId, value.transport.messages[1].id);
}],
  ["a pause-time dispatch grant is honored only during an explicit user pause", () => {
  const message: any = { id: "m", status: "queued" };
  const value: any = { state: "paused", dispatchGrants: [{ id: "g", rootMessageId: "m", state: "active" }],
    transport: { queue: { frozen: true, reason: "user" }, messages: [message] } };
  assert.equal(canDispatchMessage(value, message), true);
  for (const reason of ["service_restart", "deleted", "none"]) {
    value.transport.queue.reason = reason;
    assert.equal(canDispatchMessage(value, message), false, reason);
  }
  value.state = "active"; value.transport.queue.reason = "service_restart";
  assert.equal(canDispatchMessage(value, message), false, "a normal active session still honors a restart freeze");
}],
  ["a stale pause-time grant never makes a paused conversation look busy", () => {
  const stale: any = { state: "paused", dispatchGrants: [{ id: "g", rootMessageId: "m", state: "active" }],
    transport: { queue: { frozen: true, reason: "service_restart" }, messages: [{ id: "m", status: "cancelled" }] },
    executions: [{ id: "x", rootMessageId: "m", state: "paused" }], work: [], turns: [] };
  assert.equal(conversationBusy(stale), false);
  stale.transport.queue.reason = "user";
  assert.equal(conversationBusy(stale), false, "a terminal message cannot dispatch even with an old grant");
  stale.transport.messages[0].status = "queued";
  assert.equal(conversationBusy(stale), true, "a user-paused conversation with queued granted work still needs the quit prompt");
  stale.transport.queue.reason = "service_restart";
  assert.equal(conversationBusy(stale), false, "a restart freeze disables pause-time dispatch");
}],
  ["a pause-time grant stays valid until the entire work root is terminal", () => {
  const value: any = { transport: { messages: [{ id: "root", status: "succeeded" }] }, executions: [],
    work: [{ authority: { originMessageId: "root" }, goal: { state: "active" } }] };
  assert.equal(rootRequestTerminal(value, "root"), false);
  value.work[0].goal.state = "completed";
  assert.equal(rootRequestTerminal(value, "root"), true);
}],
  ["the active physical binding key survives rebuild recovery on later turns", () => {
  const turn: any = { participantId: "a", channel: "control", epoch: 1 };
  assert.equal(memberSessionKey(turn, { bindingKey: "a.control.1.g2" }, { strategy: "rebuild", bindingKey: "a.control.1.g2" }, 2), "a.control.1.g2");
  assert.equal(memberSessionKey(turn, { bindingKey: "a.control.1.g2" }, undefined, 2), "a.control.1.g2", "later ordinary turns must reopen the rebuilt session, not the old key");
}],
  ["a reverted Codex prefix marks only this member's own retained turn outputs as known", () => {
  const value: any = {
    turns: [
      { id: "a-1", nativeTurnId: "native-a1", messageId: "m-a1", participantId: "a", channel: "control", epoch: 1 },
      { id: "b-1", nativeTurnId: "native-b1", messageId: "m-b1", participantId: "b", channel: "control", epoch: 1 },
      { id: "a-2", nativeTurnId: "native-a2", messageId: "m-a2", participantId: "a", channel: "control", epoch: 1 },
      { id: "a-bad", nativeTurnId: "native-bad", messageId: "m-bad", participantId: "a", channel: "control", epoch: 1 },
    ],
    transport: { messages: [
      { id: "m-a1", deliveries: [
        { participantId: "a", turnId: "a-1", outputMessageId: "out-a1" },
        { participantId: "b", turnId: "a-1", outputMessageId: "out-b1" },
        { participantId: "a", turnId: "a-2", outputMessageId: "out-wrong-turn" },
        { participantId: "a", turnId: "a-bad", outputMessageId: "out-removed" },
      ] },
      { id: "m-b1", deliveries: [{ participantId: "b", turnId: "b-1", outputMessageId: "out-b1" }] },
      { id: "m-a2", deliveries: [{ participantId: "a", turnId: "a-2", outputMessageId: "out-a2" }] },
    ] },
  };
  assert.deepEqual(
    revertedPrefixKnownMessageIds(value, { participantId: "a", channel: "control", epoch: 1 }, "native-bad"),
    ["m-a1", "out-a1", "m-a2", "out-a2"],
  );
}],
  ["a missing earliest native id forces rebuild instead of choosing a later turn", () => {
  const value: any = { participants: [{ id: "a", profile: { toolId: "codex-cli" } }], providerSessionBindings: [{ participantId: "a", channel: "control", epoch: 1, bindingKey: "a.control.1", contextGeneration: 1 }],
    turns: [{ id: "a", messageId: "m1", participantId: "a", channel: "control", epoch: 1 }, { id: "b", messageId: "m2", participantId: "a", channel: "control", epoch: 1, nativeTurnId: "native-later" }], historyRecoveries: [] };
  createHistoryRecoveries(value, [value.turns[0]], ["m1"], "revision");
  assert.deepEqual([value.historyRecoveries[0].strategy, value.historyRecoveries[0].beforeTurnId], ["rebuild", undefined]);
}],
  ["multiple edits before recovery merge into one binding fence without repeating the generation", () => {
  const value: any = { participants: [{ id: "a", profile: { toolId: "codex-cli" } }], providerSessionBindings: [{ participantId: "a", channel: "control", epoch: 1, contextGeneration: 1, bindingKey: "a.control.1" }],
    turns: [{ id: "t1", messageId: "m1", participantId: "a", channel: "control", epoch: 1, nativeTurnId: "native-1" }, { id: "t2", messageId: "m2", participantId: "a", channel: "control", epoch: 1, nativeTurnId: "native-2" }], historyRecoveries: [] };
  createHistoryRecoveries(value, [value.turns[1]], ["m2"], "r2");
  createHistoryRecoveries(value, [value.turns[0]], ["m1"], "r1");
  assert.equal(value.historyRecoveries.length, 1);
  assert.deepEqual([value.historyRecoveries[0].fromGeneration, value.historyRecoveries[0].toGeneration, value.historyRecoveries[0].beforeTurnId], [1, 2, "native-1"]);
  assert.deepEqual(value.historyRecoveries[0].sourceMessageIds.sort(), ["m1", "m2"]);
}],
  ["nested consumers propagate downstream while valid input ancestors remain outside the invalid scope", () => {
  const messages: any[] = [
    { id: "P", sequence: 1, text: "valid prefix", status: "succeeded", addressedParticipantIds: ["a"] },
    { id: "A", sequence: 2, text: "bad root", status: "succeeded", addressedParticipantIds: ["a"], inputMessageIds: ["P"], executionId: "x", deliveries: [{ participantId: "a", turnId: "ta", state: "succeeded", outputMessageId: "OA" }] },
    { id: "OA", sequence: 3, text: "old output", senderParticipantId: "a", status: "succeeded", inputMessageIds: ["A"] },
    { id: "B", sequence: 4, text: "consumer", status: "succeeded", addressedParticipantIds: ["b"], inputMessageIds: ["OA"], deliveries: [{ participantId: "b", turnId: "tb", state: "succeeded", outputMessageId: "OB" }] },
    { id: "OB", sequence: 5, text: "consumer output", senderParticipantId: "b", status: "succeeded", inputMessageIds: ["B"] },
  ];
  const turns: any[] = [{ id: "ta", messageId: "A", participantId: "a", channel: "control", epoch: 1, inputMessageIds: ["P", "A"], executionId: "x" },
    { id: "tb", messageId: "B", participantId: "b", channel: "control", epoch: 1, inputMessageIds: ["B", "OA"] }];
  const value: any = { transport: { messages }, turns, executions: [{ id: "x", rootMessageId: "A" }], work: [], participants: [] };
  const expanded = expandRevisionScope(value, { executions: value.executions, workIds: new Set(), messages: [messages[1]], turns: [turns[0]] });
  const ids = expanded.messages.map((message: any) => message.id).sort();
  assert.deepEqual(ids, ["A", "B", "OA", "OB"]);
  assert.equal(ids.includes("P"), false, "an earlier input ancestor is not contaminated");
}],
  ["revision scope refuses silent truncation beyond 1000 invalidated sources", () => {
  const value: any = { participants: [{ id: "a", profile: { toolId: "codex-cli" } }], providerSessionBindings: [], turns: [{ id: "t", messageId: "m", participantId: "a", channel: "control", epoch: 1 }], historyRecoveries: [] };
  assert.throws(() => createHistoryRecoveries(value, [{ id: "t", messageId: "m", participantId: "a", channel: "control", epoch: 1 }] as any, Array.from({ length: 1001 }, (_, index) => `m${index}`), "r"), /MESSAGE_REVISION_SCOPE_LIMIT|scope/i);
}],
  ["non-root execution and work messages cannot be submitted as the revision root", () => {
  const value: any = { executions: [{ id: "x", rootMessageId: "root" }], work: [{ goal: { id: "w" }, authority: { originMessageId: "origin" } }] };
  assert.equal(isRevisionRoot(value, { id: "root", executionId: "x" } as any), true);
  assert.equal(isRevisionRoot(value, { id: "child", executionId: "x" } as any), false);
  assert.equal(isRevisionRoot(value, { id: "origin", workItemId: "w" } as any), true);
  assert.equal(isRevisionRoot(value, { id: "supplement", workItemId: "w" } as any), false);
}],
  ["resume creates one continuation for every checkpoint in a parallel execution", () => {
  const execution: any = { id: "e", rootMessageId: "root", ownerParticipantId: "a", revision: 0, state: "paused", suspendedState: "active",
    budget: testExecutionBudget(2, 8, 0, 1000), delegations: [], resultMessageId: null, closingMessageId: null,
    pauseCheckpoints: [{ turnId: "tb", participantId: "b", inputMessageIds: ["root"] }, { turnId: "tc", participantId: "c", inputMessageIds: ["root"] }] };
  const value: any = { primaryRevision: 0, executions: [execution], turns: [{ id: "tb", executionId: "e" }, { id: "tc", executionId: "e" }], transport: { messages: [{ id: "root", sequence: 1, status: "cancelled" }] } };
  resumeMessageExecutions(value);
  const created = value.transport.messages.slice(1);
  assert.equal(created.length, 2); assert.deepEqual(created.map((message: any) => message.addressedParticipantIds[0]).sort(), ["b", "c"]);
  assert.equal(new Set(created.map((message: any) => message.id)).size, 2);
}],
]));

test("a paused coordinated retry root resumes under the original user request", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await client.send(value.workspaceId, value.id, "coordinate", "root", ["b", "c"], { routingVersion: 1, expectedPrimaryRevision: 0 });
  const read = () => api.store.read(value.workspaceId, value.id);
  let retryId = "", started!: () => void, calls = 0;
  const startedPromise = new Promise<void>(resolve => started = resolve);
  const executor = new ConversationExecutor(api, { async run({ turn, signal, context }) {
    if (turn.messageId === root.messageId) return { ...done(""), state: "failed" as const, code: "PROVIDER_FAILED", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
    const text = context.messages.find(message => message.id === turn.messageId)?.text ?? "";
    if (!turn.delegationId && calls++ === 0) {
      started();
      return new Promise(resolve => signal.addEventListener("abort", () => resolve(cancelled()), { once: true }));
    }
    if (!turn.delegationId && text.startsWith("用户已明确继续")) return { ...done("retry plan"), workOutput: { text: "retry plan", disposition: "done" as const, actions: [{ kind: "task.delegate", id: "b", ownerParticipantId: "b", title: "b", request: "work", dependsOn: [] }] } };
    if (!turn.delegationId) return done("final summary");
    return done("child result");
  } });
  try {
    await executor.tick(); await executor.idle();
    const failed = read().executions![0];
    assert.equal(failed.state, "failed");
    const retry = await client.command(value.workspaceId, value.id, { kind: "execution.retryCoordinated", executionId: failed.id }, "retry", read().revision);
    retryId = retry.messageId!;
    await executor.tick(); await startedPromise;
    let current = await client.show(value.workspaceId, value.id);
    await client.command(value.workspaceId, value.id, { kind: "pause" }, "pause-retry", current.revision);
    await executor.tick(); await executor.idle(); await executor.tick();
    current = await client.show(value.workspaceId, value.id);
    assert.equal(current.state, "paused");
    assert.equal(current.resumeScope?.foregroundRootMessageId, root.messageId, "the retry root maps to the original user request");
    assert.deepEqual(current.resumeScope?.rootMessageIds, [root.messageId]);
    assert.equal(current.messageRevisionStatus?.continueMessageId, root.messageId);
    const retryExecution = current.executions!.find(execution => execution.rootMessageId === retryId)!;
    assert.equal(retryExecution.state, "paused");
    const target = current.messageRevisionStatus?.resumeTargets?.find(item => item.rootMessageId === root.messageId);
    assert.ok(target?.executionIds.includes(retryExecution.id));
    await client.command(value.workspaceId, value.id, { kind: "resume" }, "resume-retry", current.revision);
    for (let i = 0; i < 6; i++) { await executor.tick(); await executor.idle(); }
    current = read();
    assert.equal(current.executions!.find(execution => execution.id === retryExecution.id)!.state, "completed");
    assert.ok(current.transport!.messages.some(message => message.executionId === retryExecution.id && message.text.startsWith("用户已明确继续")));
  } finally { await executor.stop().catch(() => undefined); }
}));

test("work supplements stay off the request-root list and queued work roots count toward queue restore", () => {
  const value: any = { state: "paused", resumeScope: { foregroundRootMessageId: "origin", rootMessageIds: ["origin"] },
    transport: { queue: { frozen: true, reason: "user" }, messages: [
      { id: "origin", sequence: 1, text: "origin", status: "queued", workItemId: "w", addressedParticipantIds: ["a"], primaryRevision: 0 },
      { id: "supp", sequence: 2, text: "supplement", status: "queued", workItemId: "w", addressedParticipantIds: ["a"], primaryRevision: 0 },
      { id: "queued-work", sequence: 3, text: "queued work", status: "queued", workItemId: "w2", addressedParticipantIds: ["a"], primaryRevision: 0 },
    ] }, work: [
      { goal: { id: "w", state: "paused" }, authority: { originMessageId: "origin" }, conversationSuspendedState: "active" },
      { goal: { id: "w2", state: "active" }, authority: { originMessageId: "queued-work" }, conversationSuspendedState: "active" },
    ], executions: [], turns: [] };
  noteUserRootClaim(value, value.transport.messages[1]);
  assert.deepEqual(value.resumeScope, { foregroundRootMessageId: "origin", rootMessageIds: ["origin"] });
  const plan = resolveResumePlan(value);
  assert.deepEqual(plan.defaultRootIds, ["origin"]);
  assert.deepEqual(plan.queueMessageIds, ["origin", "queued-work"]);
});

test("active paused executions and scheduler-only pauses project resume targets; queued retries stay restorable", () => {
  const active: any = { state: "active", participants: [], transport: { queue: { frozen: false, reason: "none" }, messages: [
      { id: "root", sequence: 1, text: "root", status: "cancelled", addressedParticipantIds: ["a"], primaryRevision: 0 },
      { id: "extra", sequence: 2, text: "extra", status: "queued", addressedParticipantIds: ["a"], primaryRevision: 0 },
    ] }, turns: [], executions: [{ id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "paused", suspendedState: "active", revision: 1,
      delegations: [{ id: "d", ownerParticipantId: "b", reviewerParticipantId: null, state: "queued", dispatchMessageId: null, dependsOn: [], inputMessageIds: ["root"], revision: 0 }],
      budget: testExecutionBudget(2, 8, 0, 1000), resultMessageId: null, closingMessageId: null }] };
  const plan = resolveResumePlan(active);
  assert.deepEqual(plan.defaultRootIds, ["root"], "a scheduler-owned queued step is resumable without a checkpoint or dispatch message");
  const status = messageRevisionStatus(active);
  assert.equal(status.continueMessageId, "root");
  assert.deepEqual(status.resumeTargets?.map(target => [target.rootMessageId, target.executionIds]), [["root", ["x"]]]);
  assert.equal(status.resumeQueue.count, 0, "queue restore remains scoped to paused conversations");

  const retryValue: any = { state: "paused", participants: [], transport: { queue: { frozen: true, reason: "user" }, messages: [
      { id: "old", sequence: 1, text: "old", status: "failed", addressedParticipantIds: ["a"], primaryRevision: 0 },
      { id: "retry", sequence: 2, text: "retry", status: "queued", addressedParticipantIds: ["a"], primaryRevision: 0, retryOfExecutionId: "old-x" },
    ] }, executions: [{ id: "old-x", rootMessageId: "old", ownerParticipantId: "a", state: "failed", delegations: [],
      budget: testExecutionBudget(1, 8, 0, 1000), resultMessageId: null, closingMessageId: null }], turns: [] };
  const retryStatus = messageRevisionStatus(retryValue);
  assert.equal(retryStatus.continueMessageId, null);
  assert.equal(retryStatus.resumeQueue.count, 1);
  assert.deepEqual(retryStatus.resumeQueue.messageIds, ["retry"]);
});

test("a queued coordinated retry paused before dispatch runs after queue restore", () => coordinationFixture(async f => {
  const root = await f.client.send(f.value.workspaceId, f.value.id, "coordinate", "root", ["b", "c"], { routingVersion: 1, expectedPrimaryRevision: 0 });
  let retryId = "";
  const executor = new ConversationExecutor(f.api, { async run({ turn }) {
    if (turn.messageId === root.messageId) return { ...done(""), state: "failed" as const, code: "PROVIDER_FAILED", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
    if (turn.messageId === retryId) return done("retry plan");
    return done("reply");
  } });
  try {
    await executor.tick(); await executor.idle();
    let current = await f.client.show(f.value.workspaceId, f.value.id);
    const failed = current.executions![0]; assert.equal(failed.state, "failed");
    const retry = await f.client.command(f.value.workspaceId, f.value.id, { kind: "execution.retryCoordinated", executionId: failed.id }, "retry", current.revision);
    retryId = retry.messageId!;
    current = await f.client.show(f.value.workspaceId, f.value.id);
    await f.client.command(f.value.workspaceId, f.value.id, { kind: "pause" }, "pause-retry", current.revision);
    current = await f.client.show(f.value.workspaceId, f.value.id);
    assert.equal(current.state, "paused");
    assert.equal(current.messageRevisionStatus?.continueMessageId, null);
    assert.equal(current.messageRevisionStatus?.resumeQueue?.count, 1);
    assert.deepEqual(current.messageRevisionStatus?.resumeQueue?.messageIds, [retryId]);
    await f.client.command(f.value.workspaceId, f.value.id, { kind: "resume", target: { kind: "queue" } }, "queue-retry", current.revision);
    for (let i = 0; i < 6; i++) { await executor.tick(); await executor.idle(); }
    current = f.api.store.read(f.value.workspaceId, f.value.id);
    assert.equal(current.executions!.find(execution => execution.rootMessageId === retryId)?.state, "completed");
  } finally { await executor.stop().catch(() => undefined); }
}));

test("queue restore reactivates paused work whose origin message was queued", () => coordinationFixture(async f => {
  const created = await f.client.command(f.value.workspaceId, f.value.id, { kind: "work.create", text: "do it", participantIds: ["a"] }, "work", 0);
  let current = await f.client.show(f.value.workspaceId, f.value.id);
  await f.client.command(f.value.workspaceId, f.value.id, { kind: "pause" }, "pause-work", current.revision);
  current = await f.client.show(f.value.workspaceId, f.value.id);
  assert.equal(current.state, "paused");
  assert.equal(current.work![0].goal.state, "paused");
  assert.ok(current.messageRevisionStatus?.resumeQueue?.messageIds.includes(created.messageId!));
  await f.client.command(f.value.workspaceId, f.value.id, { kind: "resume", target: { kind: "queue" } }, "queue-work", current.revision);
  current = await f.client.show(f.value.workspaceId, f.value.id);
  assert.equal(current.state, "active");
  assert.equal(current.work![0].goal.state, "active");
}));

test("a granted request can resume its own waiting execution while the conversation stays paused", () => coordinationFixture(async f => {
  const old = await f.client.send(f.value.workspaceId, f.value.id, "old", "old", ["a"]);
  let current = await f.client.show(f.value.workspaceId, f.value.id);
  await f.client.command(f.value.workspaceId, f.value.id, { kind: "pause" }, "pause-grant", current.revision);
  const granted = await f.client.send(f.value.workspaceId, f.value.id, "new", "new", ["a"]);
  let first = true;
  const executor = new ConversationExecutor(f.api, { async run({ turn }) {
    if (turn.messageId === granted.messageId && first) { first = false; return { ...done("need info"), workOutput: { text: "need info", disposition: "wait" as const, actions: [] } }; }
    return done("resumed");
  } });
  try {
    await executor.tick(); await executor.idle();
    current = await f.client.show(f.value.workspaceId, f.value.id);
    assert.equal(current.state, "paused");
    const execution = current.executions!.find(item => item.rootMessageId === granted.messageId)!;
    assert.equal(execution.state, "waiting");
    assert.equal(execution.waitingReason, "user");
    assert.equal(current.transport!.messages.find(message => message.id === old.messageId)!.status, "queued");
    await f.client.command(f.value.workspaceId, f.value.id, { kind: "execution.control", executionId: execution.id, action: "resume",
      expectedExecutionRevision: execution.revision, text: "补充信息" }, "grant-resume", current.revision);
    for (let i = 0; i < 4; i++) { await executor.tick(); await executor.idle(); }
    current = f.api.store.read(f.value.workspaceId, f.value.id);
    assert.equal(current.executions!.find(item => item.id === execution.id)!.state, "completed");
    assert.equal(current.state, "paused");
    assert.equal(current.transport!.messages.find(message => message.id === old.messageId)!.status, "queued");
  } finally { await executor.stop().catch(() => undefined); }
}));

test("a paused conversation admits coordinated retry with a fresh dispatch grant", () => coordinationFixture(async ({ api, value, client }) => {
  const old = await client.send(value.workspaceId, value.id, "old", "old", ["a"]);
  let current = await client.show(value.workspaceId, value.id);
  await client.command(value.workspaceId, value.id, { kind: "pause" }, "pause-retry-grant", current.revision);
  const root = await client.send(value.workspaceId, value.id, "coordinate", "root", ["b", "c"], { routingVersion: 1, expectedPrimaryRevision: 0 });
  let retryId = "";
  const calls: string[] = [];
  const executor = new ConversationExecutor(api, { async run({ turn }) {
    calls.push(turn.messageId);
    if (turn.messageId === root.messageId) return { ...done(""), state: "failed" as const, code: "PROVIDER_FAILED", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
    if (!turn.delegationId && turn.messageId === retryId) return { ...done("retry plan"), workOutput: { text: "retry plan", disposition: "done" as const, actions: [{ kind: "task.delegate", id: "b", ownerParticipantId: "b", title: "b", request: "work", dependsOn: [] }] } };
    return done("result");
  } });
  try {
    await executor.tick(); await executor.idle();
    current = api.store.read(value.workspaceId, value.id);
    const failed = current.executions![0];
    assert.equal(failed.state, "failed");
    assert.equal(current.dispatchGrants?.find(grant => grant.rootMessageId === root.messageId)?.state, "consumed");
    const retry = await client.command(value.workspaceId, value.id, { kind: "execution.retryCoordinated", executionId: failed.id }, "retry-paused", current.revision);
    retryId = retry.messageId!;
    current = api.store.read(value.workspaceId, value.id);
    assert.equal(current.state, "paused");
    assert.ok(current.dispatchGrants?.some(grant => grant.rootMessageId === retryId && grant.state === "active"), "the retry root receives its own dispatch grant");
    assert.equal(current.transport!.messages.find(message => message.id === old.messageId)!.status, "queued");
    for (let i = 0; i < 8; i++) { await executor.tick(); await executor.idle(); }
    current = api.store.read(value.workspaceId, value.id);
    assert.ok(calls.includes(retryId), "the retried coordinator runs while the conversation stays paused");
    assert.equal(current.executions!.find(item => item.rootMessageId === retryId)!.state, "completed");
    assert.equal(current.state, "paused");
    assert.equal(current.transport!.messages.find(message => message.id === old.messageId)!.status, "queued");
  } finally { await executor.stop().catch(() => undefined); }
}));

test("a paused conversation retries a confirmed-unstarted failure through the API and grants the retry", () => coordinationFixture(async ({ api, value, client }) => {
  const root = await client.send(value.workspaceId, value.id, "first", "first", ["a"]);
  let calls = 0;
  const executor = new ConversationExecutor(api, { async run() {
    calls++;
    if (calls === 1) return { ...done(""), state: "failed" as const, code: "PROVIDER_PREPARE_FAILED", text: "", unspawned: true, startedAt: null, endedAt: new Date().toISOString() };
    return done("retry ok");
  } });
  try {
    await executor.tick(); await executor.idle();
    let current = await client.show(value.workspaceId, value.id);
    assert.equal(current.transport!.messages.find(message => message.id === root.messageId)!.status, "failed");
    await client.command(value.workspaceId, value.id, { kind: "pause" }, "pause-before-retry", current.revision);
    current = await client.show(value.workspaceId, value.id);
    assert.equal(current.state, "paused");
    await client.command(value.workspaceId, value.id, { kind: "retry", messageId: root.messageId! }, "paused-retry", current.revision);
    current = api.store.read(value.workspaceId, value.id);
    assert.ok(current.dispatchGrants?.some(grant => grant.rootMessageId === root.messageId && grant.state === "active"), "the paused retry receives its own dispatch grant");
    assert.equal(current.transport!.messages.find(message => message.id === root.messageId)!.status, "queued");
    for (let i = 0; i < 4; i++) { await executor.tick(); await executor.idle(); }
    current = api.store.read(value.workspaceId, value.id);
    assert.equal(current.transport!.messages.find(message => message.id === root.messageId)!.status, "succeeded");
    assert.equal(current.state, "paused");
  } finally { await executor.stop().catch(() => undefined); }
}));
