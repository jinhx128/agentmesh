import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { NativeConversationRunner } from "../packages/runtime/src/conversations/native-runner.js";
import { APPROVAL_EXPIRE_MS, QUESTION_EXPIRE_MS, approvalWaiting, awaitApproval, awaitQuestion, questionWaiting, type ApprovalDecision, type QuestionDecision } from "../packages/runtime/src/conversations/approvals.js";
import { allowFixtureWrites } from "../packages/runtime/src/conversations/native/boundary.js";
import { startInvocationProcess } from "../packages/runtime/src/invocations/process.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { installFakeNativeCli } from "./fixtures/fake-native-cli.js";
// Fake CLIs record their calls in fixture directories under the system temporary directory.
allowFixtureWrites(os.tmpdir());

test("confirmations expire after half an hour and questions after two hours", async (t) => {
  const approvalWindowMs = 30 * 60 * 1000, questionWindowMs = 2 * 60 * 60 * 1000;
  assert.equal(APPROVAL_EXPIRE_MS, approvalWindowMs);
  assert.equal(QUESTION_EXPIRE_MS, questionWindowMs);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const approvalId = `expiry-approval-${process.pid}-${Date.now()}`;
  let approval: ApprovalDecision | undefined;
  const approvalDone = awaitApproval(approvalId, APPROVAL_EXPIRE_MS).then(decision => { approval = decision; });
  t.mock.timers.tick(approvalWindowMs - 1);
  await Promise.resolve();
  assert.equal(approval, undefined);
  assert.equal(approvalWaiting(approvalId), true);
  t.mock.timers.tick(1);
  await approvalDone;
  assert.deepEqual(approval, { allow: false, scope: "once", reason: "expired" });
  assert.equal(approvalWaiting(approvalId), false);

  const questionId = `expiry-question-${process.pid}-${Date.now()}`;
  let question: QuestionDecision | undefined;
  const questionDone = awaitQuestion(questionId, QUESTION_EXPIRE_MS).then(answer => { question = answer; });
  t.mock.timers.tick(questionWindowMs - 1);
  await Promise.resolve();
  assert.equal(question, undefined);
  assert.equal(questionWaiting(questionId), true);
  t.mock.timers.tick(1);
  await questionDone;
  assert.deepEqual(question, { action: "expire", answers: {} });
  assert.equal(questionWaiting(questionId), false);
});

type Tool = "codex-cli" | "claude-code-cli" | "opencode-cli";
async function until(check: () => boolean, ms = 10000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(check(), "fixture did not reach the expected point");
}

/** A workspace-write member that asks before each change; the fake CLI asks to run `echo X > b.txt`. */
async function fixture(tool: Tool, body: (f: { root: string; api: ReturnType<typeof createConversationApi>; client: ConversationClient; executor: ConversationExecutor;
  workspaceId: string; conversationId: string; pending: () => Promise<{ id: string; title: string; kind: string }>; answers: () => unknown[]; get: (route: string) => Promise<any> }) => Promise<void>, confirm = true) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-approvals-"))), oldPath = process.env.PATH;
  mkdirSync(root + "/bin"); mkdirSync(root + "/workspace");
  installFakeNativeCli(root + "/bin", tool, root, { reply: "JSON.stringify({text:'done',disposition:'done',actions:[]})" });
  writeFileSync(root + "/approve", "yes");
  process.env.PATH = root + "/bin" + path.delimiter + oldPath;
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const c = (await client.create({ workspaceId: ws.id, title: "approvals", mode: "single", primaryParticipantIndex: 0, permissionMode: "workspace-write", ...(confirm ? { confirmChanges: true } : {}),
      participants: [{ profileId: "direct", name: "A", profile: { toolId: tool, model: "test", reasoningEffort: "none" } }] })).conversationId;
    const pending = async () => {
      await until(() => (api.store.read(ws.id, c).approvals ?? []).some(a => a.state === "pending"));
      return api.store.read(ws.id, c).approvals!.find(a => a.state === "pending")!;
    };
    const answers = () => existsSync(root + "/approvals.jsonl") ? readFileSync(root + "/approvals.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    const headers = { authorization: `Bearer ${service.endpoint.token}`, "x-agentmesh-protocol-version": "1", "x-agentmesh-data-version": String(service.endpoint.dataVersion), "x-agentmesh-instance-id": service.endpoint.instanceId, "x-agentmesh-epoch": String(service.endpoint.epoch) };
    const get = async (route: string) => (await fetch(service.endpoint.url + route, { headers })).json();
    await body({ root, api, client, executor, workspaceId: ws.id, conversationId: c, pending, answers, get });
  } finally { await executor.stop(); await service.close(); process.env.PATH = oldPath; rmSync(root, { recursive: true, force: true }); }
}

/** What each tool's protocol carries back for an allow and a deny. */
const native: Record<Tool, { allow: unknown; deny: (answer: any) => boolean }> = {
  "codex-cli": { allow: { decision: "accept" }, deny: answer => answer.decision === "decline" },
  "claude-code-cli": { allow: { behavior: "allow", updatedInput: { command: "echo X > b.txt" }, toolUseID: "tu-1" }, deny: answer => answer.behavior === "deny" && /不要创建/.test(answer.message) },
  "opencode-cli": { allow: { outcome: { outcome: "selected", optionId: "once" } }, deny: answer => answer.outcome?.optionId === "reject" },
};

for (const tool of ["codex-cli", "claude-code-cli", "opencode-cli"] as const) {
  test(`${tool} waits for the person's answer and passes an allow to the CLI`, () => fixture(tool, async f => {
    await f.client.send(f.workspaceId, f.conversationId, "change something");
    await f.executor.tick();
    const approval = await f.pending();
    assert.equal(approval.kind, "command"); assert.equal(approval.title, "echo X > b.txt");
    assert.ok(["starting", "running"].includes(f.api.store.read(f.workspaceId, f.conversationId).turns!.at(-1)!.state), "the call waits, it does not fail");
    await f.client.command(f.workspaceId, f.conversationId, { kind: "approval.answer", approvalId: approval.id, decision: "allow" }, "allow");
    await f.executor.idle();
    const value = f.api.store.read(f.workspaceId, f.conversationId);
    assert.equal(value.turns!.at(-1)!.state, "succeeded");
    assert.equal(value.approvals!.find(a => a.id === approval.id)!.state, "allowed");
    assert.deepEqual(f.answers(), [native[tool].allow]);
  }));

  test(`${tool} passes a refusal with the person's reason`, () => fixture(tool, async f => {
    await f.client.send(f.workspaceId, f.conversationId, "change something");
    await f.executor.tick();
    const approval = await f.pending();
    await f.client.command(f.workspaceId, f.conversationId, { kind: "approval.answer", approvalId: approval.id, decision: "deny", message: "不要创建 b.txt" }, "deny");
    await f.executor.idle();
    const value = f.api.store.read(f.workspaceId, f.conversationId);
    assert.equal(value.approvals!.find(a => a.id === approval.id)!.state, "denied");
    assert.ok(native[tool].deny(f.answers()[0]), JSON.stringify(f.answers()));
  }));
}

test("a waiting confirmation shows in the sidebar list and the desktop inbox, and clears once answered", () => fixture("opencode-cli", async f => {
  await f.client.send(f.workspaceId, f.conversationId, "change something");
  await f.executor.tick();
  const approval = await f.pending();
  const heads = f.api.inboxHeads().find(row => row.conversationId === f.conversationId)!;
  assert.deepEqual(heads.approvals.map(a => [a.id, a.member, a.kind, a.title]), [[approval.id, "A", "command", "echo X > b.txt"]]);
  const sidebar = async () => ((await f.get("/api/v1/conversations?view=sidebar")).conversations as any[]).find(row => row.id === f.conversationId);
  assert.equal((await sidebar()).pendingApprovals, 1);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "approval.answer", approvalId: approval.id, decision: "allow" }, "allow");
  await f.executor.idle();
  assert.deepEqual(f.api.inboxHeads().find(row => row.conversationId === f.conversationId)!.approvals, []);
  assert.equal((await sidebar()).pendingApprovals, undefined);
}));

test("a running member call counts in the sidebar list, so the conversation can show a spinner", () => fixture("opencode-cli", async f => {
  const sidebar = async () => ((await f.get("/api/v1/conversations?view=sidebar")).conversations as any[]).find(row => row.id === f.conversationId);
  await f.client.send(f.workspaceId, f.conversationId, "change something");
  await f.executor.tick();
  const approval = await f.pending();
  assert.equal((await sidebar()).running, 1, "the call is starting or running while it waits");
  await f.client.command(f.workspaceId, f.conversationId, { kind: "approval.answer", approvalId: approval.id, decision: "allow" }, "allow");
  await f.executor.idle();
  assert.equal((await sidebar()).running, undefined, "a finished call stops counting");
}));

test("a member waiting for confirmation holds only its own workspace: full access elsewhere runs, the same workspace waits and says why", () => fixture("opencode-cli", async f => {
  await f.client.send(f.workspaceId, f.conversationId, "change something");
  await f.executor.tick();
  const approval = await f.pending();
  const member = (title: string) => ({ workspaceId: "", title, mode: "single" as const, primaryParticipantIndex: 0, permissionMode: "full-access" as const, confirmedFullAccess: true,
    participants: [{ profileId: "direct", name: "B", profile: { toolId: "opencode-cli", model: "test", reasoningEffort: "none" } }] });
  mkdirSync(f.root + "/other");
  const other = await f.client.openWorkspace(f.root + "/other");
  const elsewhere = (await f.client.create({ ...member("另一个工作区"), workspaceId: other.id })).conversationId;
  const same = (await f.client.create({ ...member("同一个工作区"), workspaceId: f.workspaceId })).conversationId;
  rmSync(f.root + "/approve");
  await f.client.send(other.id, elsewhere, "hello");
  await f.client.send(f.workspaceId, same, "hello");
  await f.executor.tick();
  await until(() => f.api.store.read(other.id, elsewhere).turns?.at(-1)?.state === "succeeded");
  await until(() => !!f.api.store.read(f.workspaceId, same).turns?.at(-1)?.waitingFor);
  assert.match(f.api.store.read(f.workspaceId, same).turns!.at(-1)!.waitingFor!, /^等A（approvals）在等你确认同一工作区$/);
  await f.client.command(f.workspaceId, f.conversationId, { kind: "approval.answer", approvalId: approval.id, decision: "allow" }, "allow");
  await f.executor.idle(); await f.executor.tick(); await f.executor.idle();
  const after = f.api.store.read(f.workspaceId, same).turns!.at(-1)!;
  assert.equal(after.state, "succeeded"); assert.equal(after.waitingFor, undefined);
}));

/** What each tool receives when the person answers "blue" (and, for Claude, sizes S and L), or skips. */
const asked: Record<Tool, { answered: (answer: any) => boolean; skipped: (answer: any) => boolean }> = {
  "codex-cli": { answered: a => JSON.stringify(a) === JSON.stringify({ answers: { color: { answers: ["blue"] } } }), skipped: a => JSON.stringify(a) === JSON.stringify({ answers: {} }) },
  "claude-code-cli": { answered: a => a.behavior === "allow" && a.updatedInput.answers["red or blue?"] === "blue" && a.updatedInput.answers["which sizes?"] === "S, L",
    skipped: a => a.behavior === "deny" && /跳过/.test(a.message) },
  "opencode-cli": { answered: a => JSON.stringify(a) === JSON.stringify({ action: "accept", content: { q0: "blue" } }), skipped: a => a.action === "decline" },
};

for (const tool of ["codex-cli", "claude-code-cli", "opencode-cli"] as const) {
  test(`${tool} asks the person a question even without ask-me-first, and the answer goes back to the call`, () => fixture(tool, async f => {
    rmSync(f.root + "/approve"); writeFileSync(f.root + "/question", "yes");
    await f.client.send(f.workspaceId, f.conversationId, "ask me");
    await f.executor.tick();
    await until(() => (f.api.store.read(f.workspaceId, f.conversationId).questions ?? []).some(q => q.state === "pending"));
    const question = f.api.store.read(f.workspaceId, f.conversationId).questions!.find(q => q.state === "pending")!;
    assert.equal(question.questions[0].question, "red or blue?");
    assert.deepEqual(question.questions[0].options.map(o => o.label), ["red", "blue"]);
    if (tool === "codex-cli") assert.equal(question.questions[1].secret, true, "a secret question is marked and only skippable");
    if (tool === "claude-code-cli") assert.equal(question.questions[1].multiple, true);
    await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "question.answer", questionId: question.id, action: "submit", answers: { [question.questions[0].id]: ["red", "blue"] } }, "two"), /QUESTION_ANSWER_INVALID/);
    const answers: Record<string, string[]> = { [question.questions[0].id]: ["blue"], ...(tool === "claude-code-cli" ? { [question.questions[1].id]: ["S", "L"] } : {}),
      ...(tool === "codex-cli" ? { [question.questions[1].id]: ["sk-secret"] } : {}) };
    await f.client.command(f.workspaceId, f.conversationId, { kind: "question.answer", questionId: question.id, action: "submit", answers }, "answer");
    await f.executor.idle();
    const value = f.api.store.read(f.workspaceId, f.conversationId), saved = value.questions!.find(q => q.id === question.id)!;
    assert.equal(value.turns!.at(-1)!.state, "succeeded");
    assert.equal(saved.state, "answered");
    assert.equal(JSON.stringify(value).includes("sk-secret"), false, "a secret answer is never stored");
    const received = readFileSync(f.root + "/questions.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(asked[tool].answered(received[0]), JSON.stringify(received[0]));
  }, false));

  test(`${tool} lets the person skip a question`, () => fixture(tool, async f => {
    rmSync(f.root + "/approve"); writeFileSync(f.root + "/question", "yes");
    await f.client.send(f.workspaceId, f.conversationId, "ask me");
    await f.executor.tick();
    await until(() => (f.api.store.read(f.workspaceId, f.conversationId).questions ?? []).some(q => q.state === "pending"));
    const question = f.api.store.read(f.workspaceId, f.conversationId).questions!.find(q => q.state === "pending")!;
    await f.client.command(f.workspaceId, f.conversationId, { kind: "question.answer", questionId: question.id, action: "skip" }, "skip");
    await f.executor.idle();
    assert.equal(f.api.store.read(f.workspaceId, f.conversationId).questions!.find(q => q.id === question.id)!.state, "skipped");
    const received = readFileSync(f.root + "/questions.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(asked[tool].skipped(received[0]), JSON.stringify(received[0]));
  }, false));
}

test("without ask-me-first the CLI is never asked through AgentMesh, and its question is refused", () => fixture("codex-cli", async f => {
  await f.client.send(f.workspaceId, f.conversationId, "change something");
  await f.executor.tick(); await f.executor.idle();
  const value = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal(value.approvals, undefined);
  assert.deepEqual(f.answers(), [{ decision: "decline" }]);
}, false));

test("cancelling a request while it waits refuses the confirmation and the card ends", () => fixture("claude-code-cli", async f => {
  await f.client.send(f.workspaceId, f.conversationId, "change something");
  await f.executor.tick();
  const approval = await f.pending();
  const value = f.api.store.read(f.workspaceId, f.conversationId), execution = value.executions!.at(-1)!;
  await f.client.command(f.workspaceId, f.conversationId, { kind: "execution.control", executionId: execution.id, expectedExecutionRevision: execution.revision, action: "cancel" }, "cancel", value.revision);
  await f.executor.tick(); await f.executor.idle();
  const after = f.api.store.read(f.workspaceId, f.conversationId);
  assert.equal(after.approvals!.find(a => a.id === approval.id)!.state, "cancelled");
  // A late answer reaches nothing.
  await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "approval.answer", approvalId: approval.id, decision: "allow" }, "late"), /APPROVAL_NOT_PENDING/);
}));

test("a held timeout does not count while the person decides", async () => {
  const handle = startInvocationProcess({ command: process.execPath, args: ["-e", "setTimeout(() => {}, 5000)"], cwd: os.tmpdir(), env: process.env, timeoutMs: 300 });
  const release = handle.holdTimeout();
  await new Promise(resolve => setTimeout(resolve, 600));
  let settled = false; void handle.result.then(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(settled, false, "held time is not counted");
  release();
  const result = await handle.result;
  assert.equal(result.timedOut, true);
});
