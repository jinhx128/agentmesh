import assert from "node:assert/strict";
import test from "node:test";
import { ConversationSchema, type ConversationIntentProposal } from "@agentmesh/core";
import { workGoalForProposal } from "../packages/runtime/src/conversations/intent.js";
import { ConversationExecutor, type ConversationTurnRunner } from "../packages/runtime/src/conversations/executor.js";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os"; import path from "node:path";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { parseIntentClassifierOutput } from "../packages/runtime/src/conversations/intent-classifier.js";
const conversation = ConversationSchema.parse({ schemaVersion: 1, id: "c", workspaceId: "w", title: "t", state: "active", primaryParticipantId: "a", primaryRevision: 0, participants: [{ id: "a", profileId: "p", name: "A", responsibility: "lead", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, configHash: null }], historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0 });
test("work creation preserves the canonical goal identity and origin", () => { const work: ConversationIntentProposal = { messageId: "m2", kind: "work.create", participantIds: ["a"], targetWorkItemId: null, title: "request", request: "request", explanation: "fixture", ambiguity: "none", proposedSteps: [] }; const overlay = workGoalForProposal(work, "c", "a"); assert.equal(overlay.goal.id, overlay.authority.id); assert.equal(overlay.authority.originMessageId, "m2"); });

test("provider classifier output requires one successful structured final JSON result", () => {
  assert.deepEqual(parseIntentClassifierOutput(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify({ kind: "chat" }) })), { kind: "chat" });
  assert.throws(() => parseIntentClassifierOutput(JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "{}" })), /CLASSIFIER/);
  assert.throws(() => parseIntentClassifierOutput("not-json"), /CLASSIFIER/);
  assert.deepEqual(parseIntentClassifierOutput(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: '```json\n{"kind":"chat"}\n```' })), { kind: "chat" });
  assert.deepEqual(parseIntentClassifierOutput([
    JSON.stringify({ type: "thread.started", thread_id: "thread-test-123" }),
    JSON.stringify({ type: "item.completed", item: { type: "error", message: "configuration warning" } }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ kind: "work.create" }) } }),
    JSON.stringify({ type: "turn.completed", usage: {} }),
  ].join("\n")), { kind: "work.create" });
  assert.deepEqual(parseIntentClassifierOutput([
    JSON.stringify({ type: "step_start", sessionID: "ses_test_123", part: {} }),
    JSON.stringify({ type: "text", sessionID: "ses_test_123", part: { type: "text", text: JSON.stringify({ kind: "work.update" }) } }),
    JSON.stringify({ type: "step_finish", sessionID: "ses_test_123", part: { reason: "stop" } }),
  ].join("\n")), { kind: "work.update" });
});

test("intent submit persists one canonical work item and ambiguity does not create work", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-intent-api-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ classifyMessages: true, root: path.join(root, "client-v1") }); const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  const runner: ConversationTurnRunner = { async run() { return { state: "succeeded", code: null, text: "answer", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() }; } };
  const classifier = { async classify(value: any, messageId: string, text: string): Promise<ConversationIntentProposal> { const kind = text === "刚才那个" ? "clarify" : "work.create"; return { messageId, kind, participantIds: [value.primaryParticipantId], targetWorkItemId: null, title: "fixture", request: text, explanation: "test fixture", ambiguity: kind === "clarify" ? "needs_user_choice" : "none", proposedSteps: [] }; } };
  const executor = new ConversationExecutor(api, runner, classifier);
  try { const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), created = await client.create({ workspaceId: ws.id, title: "intent", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "p", name: "A", responsibility: "lead" }] });
    const c = created.conversationId, first = await client.submitIntent(ws.id, c, "请修复登录接口", "intent-1", undefined, 0); await executor.tick(); await executor.idle();
    let value = api.store.read(ws.id, c); assert.equal(first.conversationId, c); assert.equal(value.work?.length, 1); assert.equal(value.work?.[0].authority.originMessageId, first.messageId); assert.equal(value.work?.[0].authority.coordinatorParticipantId, value.primaryParticipantId); assert.equal(value.transport!.messages[0].workItemId, value.work?.[0].goal.id); assert.equal(value.transport!.messages[0].intentKind, "work.create");
    await client.command(ws.id, c, { kind: "intent.submit", text: "刚才那个" }, "intent-2", value.revision); await executor.tick(); await executor.idle(); value = api.store.read(ws.id, c); assert.equal(value.work?.length, 1); assert.equal(value.transport!.messages[1].intentKind, "clarify");
  } finally { await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("intent classification is deferred outside the serialized command and controls can commit while classifier waits", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-intent-queue-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ classifyMessages: true, root: path.join(root, "client-v1"), validateProfile: async profile => profile }); const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  let release!: () => void; const waiting = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [], runner: ConversationTurnRunner = { async run() { return { state: "succeeded", code: null, text: "answer", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() }; } };
  const classifier = { async classify(value: any, messageId: string, text: string) { calls.push(text); if (calls.length === 1) await waiting; return { messageId, kind: "work.create" as const, participantIds: [value.primaryParticipantId], targetWorkItemId: null, title: text, request: text, explanation: "clear", ambiguity: "none" as const, proposedSteps: ["answer"] }; } };
  const executor = new ConversationExecutor(api, runner, classifier);
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), created = await client.create({ workspaceId: ws.id, title: "intent", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "p", name: "A", responsibility: "lead", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } }] });
    const c = created.conversationId, accepted = await client.submitIntent(ws.id, c, "请修复登录接口", "i1", undefined, 0);
    assert.equal((api.store.read(ws.id, c).transport!.messages[0] as any).intentStatus, "pending"); const dispatch = executor.tick();
    while (calls.length === 0) await new Promise(resolve => setImmediate(resolve));
    const before = api.store.read(ws.id, c); await client.command(ws.id, c, { kind: "primary.set", targetParticipantId: before.participants[0].id }, "control", before.revision);
    assert.equal(calls.length, 1); release(); await dispatch; await executor.idle();
    const after = api.store.read(ws.id, c); assert.equal(after.work?.length, 1); assert.equal(after.work![0].authority.originMessageId, accepted.messageId); assert.equal((after.transport!.messages[0] as any).intentStatus, "classified");
  } finally { release(); await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("ambiguous classification blocks later ordinary intent until the user chooses a resolution", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-intent-choice-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ classifyMessages: true, root: path.join(root, "client-v1"), validateProfile: async profile => profile }); const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  const runner: ConversationTurnRunner = { async run() { return { state: "succeeded", code: null, text: "answer", unspawned: false, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() }; } };
  const classifier = { async classify(value: any, messageId: string, text: string) { return { messageId, kind: "clarify" as const, participantIds: [value.primaryParticipantId], targetWorkItemId: null, title: text, request: text, explanation: "ambiguous target", ambiguity: "needs_user_choice" as const, proposedSteps: [] }; } };
  const executor = new ConversationExecutor(api, runner, classifier);
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), created = await client.create({ workspaceId: ws.id, title: "choice", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "p", name: "A", responsibility: "lead", profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } }] });
    const c = created.conversationId, first = await client.submitIntent(ws.id, c, "请帮我处理刚才那个", "first", undefined, 0), second = await client.submitIntent(ws.id, c, "请修复另一个接口", "second", undefined, first.revision);
    await executor.tick(); await executor.idle(); let value = api.store.read(ws.id, c); assert.equal((value.transport!.messages[0] as any).intentStatus, "needs_user_choice"); assert.equal((value.transport!.messages[1] as any).intentStatus, "pending"); assert.equal(value.work?.length ?? 0, 0);
    await client.command(ws.id, c, { kind: "intent.resolve", messageId: first.messageId!, decision: "chat" }, "resolve", value.revision);
    await executor.tick(); await executor.idle(); value = api.store.read(ws.id, c); assert.equal((value.transport!.messages[1] as any).intentStatus, "needs_user_choice"); assert.equal(value.work?.length ?? 0, 0);
  } finally { await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("classifier failure is persisted as a non-replayed intent with an explicit retry path", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-intent-failure-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ classifyMessages: true, root: path.join(root, "client-v1") }); const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  const runner: ConversationTurnRunner = { async run() { throw new Error("member must not run while classification fails"); } }, classifier = { async classify() { throw new Error("INTENT_CLASSIFIER_TIMEOUT"); } }, executor = new ConversationExecutor(api, runner, classifier);
  try { const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), created = await client.create({ workspaceId: ws.id, title: "failure", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "p", name: "A", responsibility: "lead" }] });
    const c = created.conversationId, r = await client.submitIntent(ws.id, c, "请完成工作", "failure", undefined, 0); await executor.tick(); await executor.idle(); let value = api.store.read(ws.id, c); assert.equal(value.transport!.messages[0].intentStatus, "failed"); assert.equal(value.transport!.messages[0].classificationAttempts?.[0].code, "INTENT_CLASSIFIER_TIMEOUT");
    await client.command(ws.id, c, { kind: "intent.resolve", messageId: r.messageId!, decision: "retry_classification" }, "retry-intent", value.revision); value = api.store.read(ws.id, c); assert.equal((value.transport!.messages[0] as any).intentStatus, "pending");
  } finally { await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
});
