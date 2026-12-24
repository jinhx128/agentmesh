import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { freezeConversationTurn, assertWorkCoordinator, memberRemovalImpact } from "../packages/runtime/src/conversations/lifecycle.js";
import { turnExecutionProfile } from "../packages/runtime/src/conversations/native-runner.js";
import { RoomGoalSchema } from "@agentmesh/core";

async function fixture(run: (value: { api: ReturnType<typeof createConversationApi>; client: ConversationClient; workspaceId: string; conversationId: string }) => Promise<void>, primaryCoordination?: boolean) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-member-lifecycle-")));
  const workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => profile });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace);
    const created = await client.create({ workspaceId: ws.id, title: "lifecycle", mode: "team", primaryParticipantIndex: 0, ...(primaryCoordination === undefined ? {} : { primaryCoordination }),
      participants: ["A", "B", "C"].map(name => ({ profileId: "direct", name, responsibility: "work", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "high", env: ["ROUTE=fixture"] } })) });
    await run({ api, client, workspaceId: ws.id, conversationId: created.conversationId });
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
}

test("member removal requires an explicit disposition for pending messages", () => fixture(async ({ client, workspaceId: w, conversationId: c }) => {
  const initial = await client.show(w, c);
  await client.send(w, c, "retain this request", "request", [initial.participants[1].id]);
  const before = await client.show(w, c);
  await assert.rejects(client.command(w, c, { kind: "member.remove", participantId: before.participants[1].id }, "remove", before.revision), /PENDING_MESSAGE_DECISION_REQUIRED/);
  assert.equal((await client.show(w, c)).participants[0].enabled, true);
}, false));

test("a queued lone @B is answered directly, so removing B cancels that pending request instead of leaving coordination open", () => fixture(async ({ api, client, workspaceId: w, conversationId: c }) => {
  const initial = await client.show(w, c), b = initial.participants[1].id;
  assert.equal(initial.primaryCoordination, true);
  const sent = await client.send(w, c, "retain this request", "request", [b]);
  const before = await client.show(w, c), message = before.transport!.messages.find(m => m.id === sent.messageId);
  assert.equal(message?.routing?.mode, "direct");
  assert.deepEqual(memberRemovalImpact(api.store.read(w, c), b).pendingMessageIds, [sent.messageId]);
  await assert.rejects(client.command(w, c, { kind: "member.remove", participantId: b }, "remove", before.revision), /PENDING_MESSAGE_DECISION_REQUIRED/);
  await client.command(w, c, { kind: "member.remove", participantId: b, pendingMessages: { kind: "cancel" } }, "remove", before.revision);
  const after = await client.show(w, c);
  assert.equal(after.participants.find(p => p.id === b)?.enabled, false);
  assert.equal(after.transport!.messages.find(m => m.id === sent.messageId)?.status, "cancelled");
}));

test("a person can rename the conversation, and the rename stops automatic titles", () => fixture(async ({ api, client, workspaceId: w, conversationId: c }) => {
  await api.update(w, c, value => { value.titleAuto = true; }, "fixture.title");
  const before = await client.show(w, c);
  await client.command(w, c, { kind: "title.set", title: "  新名称  " }, "rename", before.revision);
  const after = await client.show(w, c);
  assert.equal(after.title, "新名称");
  assert.equal((after as typeof after & { titleAuto?: boolean }).titleAuto, undefined);
}));

test("the info dialog saves several settings by expecting the revision each earlier command produced", () => fixture(async ({ client, workspaceId: w, conversationId: c }) => {
  const before = await client.show(w, c), other = before.participants[1].id;
  const steps = [
    { kind: "title.set", title: "合并保存" },
    { kind: "permission.set", permissionMode: "workspace-write", confirmChanges: false },
    { kind: "primary.set", targetParticipantId: other, expectedPrimaryRevision: before.primaryRevision },
    { kind: "participation.set", enabled: true },
    { kind: "rebind.set", enabled: true },
    { kind: "request.duration.set", durationMs: 300000 },
  ] as const;
  // Reusing the revision of the first read fails from the second command on.
  await client.command(w, c, steps[0], "stale-1", before.revision);
  await assert.rejects(client.command(w, c, steps[1], "stale-2", before.revision), /REVISION_CONFLICT/);
  let revision = before.revision + 1;
  for (const [index, step] of steps.slice(1).entries()) { await client.command(w, c, step, `chain-${index}`, revision); revision++; }
  const after = await client.show(w, c);
  assert.equal(after.revision, revision);
  assert.equal(after.title, "合并保存");
  assert.equal(after.permissionMode, "workspace-write");
  assert.equal(after.primaryParticipantId, other);
  assert.equal(after.coordinatorAutoParticipation, true);
  assert.equal(after.rebindOnRouteChange, true);
  assert.equal(after.requestDurationMs, 300000);
}));

test("member tool is immutable even when the replacement tool validates", () => fixture(async ({ client, workspaceId: w, conversationId: c }) => {
  const before = await client.show(w, c);
  await assert.rejects(client.command(w, c, { kind: "member.config", participantId: before.primaryParticipantId,
    profile: { toolId: "codex-cli", model: "other", reasoningEffort: "high" } }, "change-tool", before.revision), /PARTICIPANT_TOOL_FIXED/);
  assert.equal((await client.show(w, c)).participants[0].profile?.toolId, "claude-code-cli");
}));

test("unknown active ownership blocks removal and deletion without losing evidence", () => fixture(async ({ api, client, workspaceId: w, conversationId: c }) => {
  await client.send(w, c, "possibly executed");
  const stored = api.store.read(w, c), revision = stored.revision;
  stored.transport!.messages[0].status = "unknown";
  stored.transport!.messages[0].attempts = [{ id: "attempt", epoch: 1, state: "unknown", code: "lost", unspawned: false, startedAt: new Date().toISOString(), endedAt: null }];
  stored.revision++; await api.store.save(stored, revision);
  await assert.rejects(client.command(w, c, { kind: "member.remove", participantId: stored.primaryParticipantId }, "remove", stored.revision), /PRIMARY_CHANGE_BUSY/);
  await assert.rejects(client.command(w, c, { kind: "delete" }, "delete", stored.revision), /WAITING_RECONCILE/);
  assert.equal((await client.show(w, c)).transport?.messages[0].status, "unknown");
}));

test("legacy redirect preserves recipients, while busy primary removal is rejected", () => fixture(async ({ api, client, workspaceId: w, conversationId: c }) => {
  await client.send(w, c, "for A"); const before = await client.show(w, c), [a, b] = before.participants;
  await assert.rejects(client.command(w, c, { kind: "member.remove", participantId: a.id, pendingMessages: { kind: "redirect", participantId: b.id } }, "missing-replacement", before.revision), /PRIMARY_CHANGE_BUSY/);
  // Persist a pre-routing broadcast fixture; new sends must retain frozen routing.
  await api.update(w, c, v => { v.primaryParticipantId = b.id; v.primaryRevision++; delete v.transport!.messages[0].routing; }, "fixture.legacy");
  const legacy = await client.show(w, c);
  await client.command(w, c, { kind: "member.remove", participantId: a.id, pendingMessages: { kind: "redirect", participantId: b.id } }, "redirect", legacy.revision);
  const after = await client.show(w, c), message = after.transport!.messages[0];
  assert.deepEqual(message.addressedParticipantIds, [a.id]); assert.deepEqual(message.effectiveParticipantIds, [b.id]); assert.equal(message.status, "queued");
  await client.command(w, c, { kind: "delete" }, "delete", after.revision);
  await assert.rejects(client.show(w, c), /NOT_FOUND/);
}));

test("cancelling one recipient of a multi-recipient message preserves the other recipient", () => fixture(async ({ api, client, workspaceId: w, conversationId: c }) => {
  const value = await client.show(w, c), [a, b, next] = value.participants;
  await client.send(w, c, "shared", "shared", [a.id]);
  const queued = api.store.read(w, c); delete queued.transport!.messages[0].routing;
  queued.transport!.messages[0].addressedParticipantIds = [a.id, b.id]; queued.transport!.messages[0].effectiveParticipantIds = [a.id, b.id];
  queued.transport!.messages[0].deliveries = [{ participantId: a.id, turnId: "turn-a", state: "succeeded", outputMessageId: null }]; queued.transport!.messages[0].status = "running"; queued.revision++; await api.store.save(queued, queued.revision - 1);
  await client.command(w, c, { kind: "member.remove", participantId: b.id, replacementParticipantId: next.id, pendingMessages: { kind: "cancel" } }, "cancel-one", queued.revision);
  const after = api.store.read(w, c); assert.deepEqual(after.transport!.messages[0].effectiveParticipantIds, [a.id]); assert.equal(after.transport!.messages[0].status, "running"); assert.equal(after.participants.find(p => p.id === b.id)?.enabled, false);
}));

test("model changes freeze the old turn and reuse the same native session on the next turn", () => fixture(async ({ api, client, workspaceId: w, conversationId: c }) => {
  const sent = await client.send(w, c, "first"), value = api.store.read(w, c), a = value.participants[0];
  const turn = freezeConversationTurn(value, sent.messageId!, a.id); value.revision++; await api.store.save(value, value.revision - 1);
  const profile = { toolId: "claude-code-cli", model: "next", reasoningEffort: "low" };
  await client.command(w, c, { kind: "member.config", participantId: a.id, profile }, "normal", value.revision);
  const frozen = api.store.read(w, c); assert.equal(frozen.participants[0].profile!.model, "test"); assert.equal(frozen.turns![0].profile.model, "test");
  assert.equal(frozen.turns![0].profile.env, undefined, "turns do not duplicate credential-bearing env"); assert.deepEqual(turnExecutionProfile(frozen, frozen.turns![0]).env, ["ROUTE=fixture"]);
  assert.equal(frozen.participants[0].pendingConfig!.revision, 1); assert.equal(frozen.participants[0].pendingConfig!.replaceSession, false);
  const next = await client.send(w, c, "next A", "next-a", [a.id]);
  const ready = api.store.read(w, c); ready.turns![0].state = "succeeded"; ready.transport!.messages[0].status = "succeeded";
  ready.transport!.messages[0].attempts![0].state = "succeeded";
  ready.transport!.messages[0].deliveries![0].state = "succeeded";
  ready.providerSessionBindings.push({ workspaceId: w, conversationId: c, participantId: a.id, channel: "control", epoch: 1, profileHash: turn.profileHash, cwdPath: "/private/old-control", cwdDev: 1, cwdIno: 1, executionRootId: null });
  const nextTurn = freezeConversationTurn(ready, next.messageId!, a.id);
  assert.equal(nextTurn.epoch, 1); assert.equal(nextTurn.profile.model, "next"); assert.equal(ready.turns![0].profile.model, "test");
  assert.equal(ready.providerSessionBindings[0].epoch, 1); assert.equal(ready.providerSessionBindings[0].profileHash, nextTurn.profileHash);
  const applied = ready.transport!.events.filter(event => event.kind === "member.config.applied").at(-1)!;
  assert.equal((applied.payload.previous as any)?.profile.model, "test");
  assert.equal((applied.payload.profile as any)?.env, undefined, "applied events do not duplicate the new profile env");
  ready.revision++; await api.store.save(ready, ready.revision - 1);
}));

test("an explicit replacement still starts a new epoch and leaves the old binding behind", () => fixture(async ({ api, client, workspaceId: w, conversationId: c }) => {
  const sent = await client.send(w, c, "first"), value = api.store.read(w, c), a = value.participants[0];
  const turn = freezeConversationTurn(value, sent.messageId!, a.id); value.revision++; await api.store.save(value, value.revision - 1);
  const profile = { toolId: "claude-code-cli", model: "next", reasoningEffort: "low" };
  const changed = await client.command(w, c, { kind: "member.config", participantId: a.id, profile, expectedEpoch: 1, replaceSession: true }, "explicit", value.revision);
  const frozen = api.store.read(w, c); assert.equal(frozen.participants[0].pendingConfig!.replaceSession, true);
  await assert.rejects(client.command(w, c, { kind: "primary.set", targetParticipantId: frozen.participants[1].id }, "switch", changed.revision), /PRIMARY_CHANGE_BUSY/);
  const next = await client.send(w, c, "next A", "next-a", [a.id]);
  const ready = api.store.read(w, c); ready.turns![0].state = "succeeded"; ready.transport!.messages[0].status = "succeeded";
  ready.transport!.messages[0].attempts![0].state = "succeeded";
  ready.transport!.messages[0].deliveries![0].state = "succeeded";
  ready.providerSessionBindings.push({ workspaceId: w, conversationId: c, participantId: a.id, channel: "control", epoch: 1, profileHash: turn.profileHash, cwdPath: "/private/old-control", cwdDev: 1, cwdIno: 1, executionRootId: null });
  const nextTurn = freezeConversationTurn(ready, next.messageId!, a.id);
  assert.equal(nextTurn.epoch, 2); assert.equal(nextTurn.profile.model, "next"); assert.equal(ready.turns![0].profile.model, "test"); assert.equal(ready.providerSessionBindings[0].epoch, 1);
  ready.revision++; await api.store.save(ready, ready.revision - 1);
}));

test("pending member configuration applies only the latest value and saving the active value clears it", () => fixture(async ({ api, client, workspaceId: w, conversationId: c }) => {
  const initial = await client.show(w, c), a = initial.participants[0];
  const b = { ...a.profile!, model: "b", reasoningEffort: "low" }, next = { ...a.profile!, model: "c", reasoningEffort: "high" };
  let receipt = await client.command(w, c, { kind: "member.config", participantId: a.id, profile: b }, "b", initial.revision);
  assert.equal(api.store.read(w, c).participants[0].pendingConfig?.profile.model, "b");
  receipt = await client.command(w, c, { kind: "member.config", participantId: a.id, profile: next }, "c", receipt.revision);
  let pending = api.store.read(w, c).participants[0].pendingConfig!;
  assert.equal(pending.profile.model, "c"); assert.equal(pending.revision, 2);
  receipt = await client.command(w, c, { kind: "member.config", participantId: a.id, profile: a.profile! }, "back-a", receipt.revision);
  assert.equal(api.store.read(w, c).participants[0].pendingConfig, undefined);
  receipt = await client.command(w, c, { kind: "member.config", participantId: a.id, profile: a.profile! }, "same-a", receipt.revision);
  assert.equal(api.store.read(w, c).participants[0].pendingConfig, undefined);
  assert.equal(api.store.read(w, c).participants[0].profile?.model, a.profile!.model);
}));

test("work handoff fences late coordinator actions and retains unrelated execution tasks", () => fixture(async ({ api, client, workspaceId: w, conversationId: c }) => {
  const value = api.store.read(w, c), [a, b, next] = value.participants;
  const goal = RoomGoalSchema.parse({ id: "g", revision: 0, title: "work", request: "do", state: "active", generation: 1, criteriaVersion: 1, criteria: ["done"],
    deliveries: [{ id: "d", kind: "custom", title: "text", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null }],
    budget: { maxCalls: 4, reservedClosingCalls: 1, activeDurationMs: 60000, maxConcurrency: 2, chargedCalls: 0, startedCalls: 0, activeElapsedMs: 0 }, completion: null });
  value.work = [{ goal, authority: { id: goal.id, conversationId: c, originMessageId: null, presentation: "lightweight", ownerParticipantId: a.id, coordinatorParticipantId: a.id, authorityRevision: 0, budgetRevision: 0 },
    tasks: [{ id: "t", goalId: goal.id, revision: 0, title: "B continues", ownerId: b.id, reviewerId: null, reviewBaselineRevision: 0, stale: false, criteria: ["done"], required: true, waiver: null, acceptance: null, state: "running", suspended: false, dependsOn: [], waitingOn: [], priority: 0, nextStep: null }] }];
  value.revision++; await api.store.save(value, value.revision - 1);
  await assert.rejects(client.command(w, c, { kind: "member.remove", participantId: a.id }, "unsafe-remove", value.revision), /PRIMARY_CHANGE_BUSY/);
  const result = await client.command(w, c, { kind: "work.handoff", workItemId: goal.id, targetParticipantId: next.id, expectedAuthorityRevision: 0, reason: "user transfer" }, "handoff", value.revision);
  const after = api.store.read(w, c); assert.equal(after.work![0].goal.state, "active"); assert.equal(after.work![0].tasks[0].ownerId, b.id); assert.equal(after.work![0].authority.ownerParticipantId, next.id);
  assert.throws(() => assertWorkCoordinator(after, goal.id, a.id, 0), /WORK_AUTHORITY_CONFLICT/);
  assert.doesNotThrow(() => assertWorkCoordinator(after, goal.id, next.id, 1));
  await assert.rejects(client.command(w, c, { kind: "work.handoff", workItemId: goal.id, targetParticipantId: b.id, expectedAuthorityRevision: 0, reason: "late" }, "late", result.revision), /WORK_AUTHORITY_CONFLICT/);
}));
