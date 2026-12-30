import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { freezeConversationTurn } from "../packages/runtime/src/conversations/lifecycle.js";
import { effectivePermissionMode, isPlanOnlyRequest } from "../packages/runtime/src/conversations/permission-settings.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { type ConversationCommand, AgentMeshClientError, ConversationClient } from "../packages/sdk/src/client.js";
import { conversationFixture, coordinationFixture } from "./fixtures/coordination.js";

test("new and invited members inherit only confirmed full access, overrides and revision fences survive disk reads", async t => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-permission-settings-")));
  const directory = path.join(root, "workspace"); mkdirSync(directory);
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async p => p });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  t.after(async () => { await service.close(); rmSync(root, { force: true, recursive: true }); });
  const client = new ConversationClient(service.endpoint), workspace = await client.openWorkspace(directory);
  const profile = { toolId: "claude-code-cli", model: "fixture", reasoningEffort: "none" };
  const creator = { workspaceId: workspace.id, title: "test modes", mode: "team" as const, primaryParticipantIndex: 0,
    participants: [{ profileId: "p", name: "B", profile }, { profileId: "p", name: "C", profile, permissionMode: "read-only" as const }] };
  const verifyConfirmation = (names: string[]) => (error: unknown) => {
    assert.ok(error instanceof AgentMeshClientError); assert.equal(error.status, 409); assert.equal(error.code, "FULL_ACCESS_CONFIRMATION_REQUIRED");
    assert.deepEqual((error.details?.participants as { name: string }[]).map(p => p.name), names); return true;
  };
  await assert.rejects(client.create({ ...creator, permissionMode: "full-access" }), verifyConfirmation(["B"]));
  await assert.rejects(client.create({ ...creator, participants: [{ ...creator.participants[0], permissionMode: "full-access" }, creator.participants[1]] }), verifyConfirmation(["B"]));
  assert.equal(api.store.list().length, 0);
  const receipt = await client.create(creator), read = () => api.store.read(workspace.id, receipt.conversationId);
  const [b, c] = read().participants;
  const change = (command: ConversationCommand, rev = read().revision) => client.command(workspace.id, receipt.conversationId, command, randomUUID(), rev);
  assert.equal(read().executionRoot?.path, directory); assert.equal(read().executionRootId, `source:${workspace.id}`);
  assert.equal(read().permissionMode, "workspace-write"); assert.equal(b.permissionMode, undefined); assert.equal(c.permissionMode, "read-only");
  await assert.rejects(change({ kind: "permission.set", permissionMode: "full-access" }), verifyConfirmation(["B"]));
  await change({ kind: "permission.set", permissionMode: "full-access", confirmedFullAccess: true });
  await assert.rejects(change({ kind: "permission.set", permissionMode: "read-only" }, 0), /REVISION_CONFLICT/);
  await change({ kind: "primary.set", targetParticipantId: c.id });
  assert.equal(effectivePermissionMode(read(), b.id), "full-access"); assert.equal(effectivePermissionMode(read(), c.id), "read-only");
  await assert.rejects(change({ kind: "member.permission.set", participantId: c.id, permissionMode: null }), verifyConfirmation(["C"]));
  await change({ kind: "member.permission.set", participantId: c.id, permissionMode: null, confirmedFullAccess: true });
  assert.equal(read().participants[1].permissionMode, undefined);
  const invite = { kind: "invite" as const, participant: { profileId: "p", name: "D", profile }, grant: { boundarySequence: 0, selectedMessageIds: [] } };
  await assert.rejects(change(invite), verifyConfirmation(["D"]));
  await change({ ...invite, confirmedFullAccess: true });
  const d = read().participants[2]; assert.equal(effectivePermissionMode(read(), d.id), "full-access");
  await change({ ...invite, participant: { ...invite.participant, name: "E", permissionMode: "read-only" } });
  assert.equal(effectivePermissionMode(read(), read().participants[3].id), "read-only");
  await change({ ...invite, confirmedFullAccess: true, participant: { ...invite.participant, name: "F", profile: { ...profile, contextLevel: "skills" } } });
  assert.equal(read().participants[4].profile?.contextLevel, "skills");
  const createdFull = await client.create({ ...creator, permissionMode: "full-access", confirmedFullAccess: true });
  assert.equal(api.store.read(workspace.id, createdFull.conversationId).permissionMode, "full-access");
  renameSync(directory, path.join(root, "previous")); mkdirSync(directory);
  await assert.rejects(change({ kind: "member.permission.set", participantId: b.id, permissionMode: "workspace-write" }), /PERMISSION_ROOT_CHANGED/);
});

test("adopting a mode in a legacy conversation fences a new root, keeps running grants frozen and never replays work", () => coordinationFixture(async ({ api, client, value }) => {
  const read = () => api.store.read(value.workspaceId, value.id);
  assert.equal(read().permissionMode, undefined); assert.equal(effectivePermissionMode(read(), "a"), undefined);
  const first = await client.send(value.workspaceId, value.id, "one", "first", ["a"]);
  const second = await client.send(value.workspaceId, value.id, "two", "second", ["b"]);
  const command = (c: ConversationCommand) => client.command(value.workspaceId, value.id, c, randomUUID(), read().revision);
  await command({ kind: "permission.set", permissionMode: "workspace-write" });
  await api.update(value.workspaceId, value.id, current => freezeConversationTurn(current, first.messageId!, "a"), "turn.prepared");
  await command({ kind: "permission.set", permissionMode: "read-only" });
  const next = await api.update(value.workspaceId, value.id, current => freezeConversationTurn(current, second.messageId!, "b"), "turn.prepared");
  assert.equal(next.permissionMode, "read-only"); assert.equal(read().turns![0].permissionMode, "workspace-write");
  assert.equal(read().transport!.messages.length, 2);
  await command({ kind: "member.permission.set", participantId: "b", permissionMode: "full-access", confirmedFullAccess: true });
  assert.equal(read().participants[1].permissionMode, "full-access");
}, { primaryCoordination: false }));

test("root configuration keeps grants for the same directory and drops all write authority on a new worktree", () => coordinationFixture(async ({ value, root, api, client }) => {
  const directory = path.join(root, "workspace");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8" });
  git("init", "-q"); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "base");
  const read = () => api.store.read(value.workspaceId, value.id);
  const command = (c: ConversationCommand) => client.command(value.workspaceId, value.id, c, randomUUID(), read().revision);
  await command({ kind: "permission.set", permissionMode: "full-access", confirmedFullAccess: true });
  await command({ kind: "member.permission.set", participantId: "b", permissionMode: "workspace-write" });
  const [repo] = (await client.gitRepositories(value.workspaceId)).repositories;
  const configure = (mode: "source" | "worktree") => client.execution(value.workspaceId, value.id, { operation: "configure", mode, requestId: randomUUID(), expectedRevision: read().revision, repositoryId: repo.id, expectedBase: repo.head });
  await configure("source");
  assert.equal(read().permissionMode, "full-access"); assert.equal(effectivePermissionMode(read(), "b"), "workspace-write");
  await configure("worktree");
  assert.equal(read().executionRoot?.kind, "worktree"); assert.equal(read().permissionMode, "read-only");
  assert.ok(read().participants.every(member => effectivePermissionMode(read(), member.id) === "read-only"));
  await assert.rejects(command({ kind: "permission.set", permissionMode: "full-access" }), /FULL_ACCESS_CONFIRMATION_REQUIRED/);
}));

test("plan-only message in a legacy conversation pins the source for this turn and preserves its original default", () => coordinationFixture(async ({ value, root, api, client }) => {
  const receipt = await client.command(value.workspaceId, value.id, { kind: "send", text: "plan", planOnly: true });
  const current = api.store.read(value.workspaceId, value.id);
  assert.equal(current.permissionMode, undefined); assert.equal(current.executionRoot?.path, path.join(root, "workspace"));
  assert.equal(freezeConversationTurn(current, receipt.messageId!, "a").permissionMode, "read-only");
  assert.equal(effectivePermissionMode(current, "a"), undefined);
  const intent = await client.command(value.workspaceId, value.id, { kind: "intent.submit", text: "plan through classification", planOnly: true });
  assert.equal(api.store.read(value.workspaceId, value.id).transport!.messages.find(m => m.id === intent.messageId)?.planOnly, true);
}));

test("plan restrictions follow nested execution retries, but do not leak through cited context", () => {
  const value = conversationFixture();
  const messages = value.transport!.messages;
  const message = (id: string, fields: Partial<typeof messages[number]> = {}) => ({ id, sequence: messages.length + 1, text: id, addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued" as const, ...fields });
  const root = message("root", { planOnly: true }), retry = message("retry", { retryOfExecutionId: "original" }), child = message("child", { executionId: "retry-execution" });
  messages.push(root, retry, child);
  const execution = (id: string, rootMessageId: string) => ({ id, rootMessageId, ownerParticipantId: "a", revision: 0, state: "active" as const,
    budget: { calls: 0, maxCalls: 8, elapsedMs: 0, maxDurationMs: 300000, members: [{ participantId: "a", limit: 8, charged: 0, reserved: 0 }] }, delegations: [], resultMessageId: null, closingMessageId: null });
  value.executions = [execution("original", "root"), execution("retry-execution", "retry")];
  assert.equal(isPlanOnlyRequest(value, child), true);
  assert.equal(isPlanOnlyRequest(value, message("execute", { inputMessageIds: ["root"] })), false);
  assert.equal(isPlanOnlyRequest(value, message("orphan", { retryOfExecutionId: "missing" })), true);
});
