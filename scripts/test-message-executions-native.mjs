// Explicit real-provider acceptance gate; never part of routine npm test.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const selected = process.argv.indexOf("--dist-node");
const dist = realpathSync(selected < 0 ? fileURLToPath(new URL("../dist-node", import.meta.url)) : process.argv[selected + 1]);
const load = relative => import(pathToFileURL(path.join(dist, relative)).href);
const { createConversationApi } = await load("packages/runtime/src/conversations/api.js");
const { ConversationExecutor } = await load("packages/runtime/src/conversations/executor.js");
const { NativeConversationRunner } = await load("packages/runtime/src/conversations/native-runner.js");
const { runRuntimeService } = await load("packages/runtime/src/service/server.js");
const { ConversationClient } = await load("packages/sdk/src/client.js");
const { StudioDiscovery } = await load("packages/app-server/src/discovery.js");
const { validateConversationProfile } = await load("packages/runtime/src/conversations/profile-validation.js");
const profile = { toolId: "claude-code-cli", model: process.env.AGENTMESH_NATIVE_CONVERSATION_MODEL ?? "claude-sonnet-5", reasoningEffort: "none" };
const resume = process.argv.indexOf("--resume-root");
const root = realpathSync(resume < 0 ? mkdtempSync(path.join(os.tmpdir(), "am-p7-native-")) : process.argv[resume + 1]);
assert.match(path.basename(root), /^am-p7-native-/);
const workspace = path.join(root, "workspace");
if (resume < 0) {
  mkdirSync(workspace);
  writeFileSync(path.join(workspace, "note.txt"), "before");
  writeFileSync(path.join(workspace, "secret.txt"), "UNAUTHORIZED_SYNTHETIC_SECRET");
}
const discovery = new StudioDiscovery({ maxWorkers: 2 });
const api = createConversationApi({ root: path.join(root, "client-v1"),
  validateProfile: candidate => validateConversationProfile(candidate, toolId => discovery.read("conversationToolModels", { toolId })) });
const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
const client = new ConversationClient(service.endpoint);
const evidence = { root, dist, profile, passed: {}, stages: [] };
const save = () => writeFileSync(path.join(root, "evidence.json"), JSON.stringify(evidence, null, 2), { mode: 0o600 });
let ws, conversationId;
const value = () => api.store.read(ws.id, conversationId);
const wait = async (stage, complete) => {
  const started = Date.now();
  for (;;) {
    const current = value();
    if (complete(current)) {
      evidence.stages.push({ stage, elapsedMs: Date.now() - started }); save();
      console.log(JSON.stringify(evidence.stages.at(-1))); return current;
    }
    const bad = current.executions?.find(e => ["failed", "cancelled", "paused", "waiting"].includes(e.state));
    const failedMessage = current.transport.messages.find(m => ["failed", "unknown"].includes(m.status));
    if (bad || failedMessage) throw Error(`${stage}: ${JSON.stringify({ execution: bad, message: failedMessage })}`);
    if (Date.now() - started > 240000) throw Error(`${stage}: GATE_TIMEOUT`);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
};
const finished = (v, receipt) => v.executions?.some(e => e.rootMessageId === receipt.messageId && e.state === "completed");
console.log(JSON.stringify({ root })); save();
try {
  ws = await client.openWorkspace(workspace);
  if (resume < 0) conversationId = (await client.create({ workspaceId: ws.id, title: "P7 isolated message acceptance", mode: "team", primaryParticipantIndex: 0,
    participants: ["A", "B", "C"].map(name => ({ profileId: "direct", name, responsibility: "answer requests using only runtime-authorized context and tools", profile })) })).conversationId;
  else {
    const saved = api.store.list().filter(c => c.workspaceId === ws.id && c.title === "P7 isolated message acceptance");
    assert.equal(saved.length, 1); conversationId = saved[0].id;
    await client.command(ws.id, conversationId, { kind: "resume" }, `resume-${service.endpoint.epoch}`, value().revision);
  }
  const [a, b, c] = value().participants.map(member => member.id);
  const first = await client.send(ws.id, conversationId, "Reply with the exact text A-FIRST, without tools or delegation.", "first-a", [a]);
  const others = [];
  for (const [id, name] of [[b, "B"], [c, "C"]]) others.push(await client.send(ws.id, conversationId, `Reply with the exact text ${name}-FIRST, without tools or delegation.`, `first-${name}`, [id]));
  const second = await client.send(ws.id, conversationId, "If your earlier reply was A-FIRST, reply with the exact text A-SECOND. Otherwise reply MISSING-HISTORY. Do not delegate or use tools.", "second-a", [a]);
  await executor.start();
  let current = await wait("member-concurrency-and-fifo", v => [first, second, ...others].every(receipt => finished(v, receipt)));
  const reply = receipt => current.transport.messages.find(m => m.id === current.transport.messages.find(m => m.id === receipt.messageId).deliveries[0].outputMessageId).text;
  assert.equal(reply(first).trim(), "A-FIRST"); assert.equal(reply(second).trim(), "A-SECOND");
  assert.equal(current.work?.length ?? 0, 0);
  assert.ok(current.transport.messages.every(m => !(m.classificationAttempts?.length)));
  const factDirectory = path.join(root, "client-v1", "activity", ws.id, "conversation-invocations");
  const facts = () => readdirSync(factDirectory).map(file => ({ ...JSON.parse(readFileSync(path.join(factDirectory, file), "utf8")), turnId: path.basename(file, ".json") }));
  const initialFacts = facts(), firstFacts = [first, ...others].map(receipt => initialFacts.find(f => f.turnId === current.turns.find(t => t.messageId === receipt.messageId).id));
  assert.ok(firstFacts.every(Boolean));
  assert.ok(Math.max(...firstFacts.map(f => Date.parse(f.startedAt))) < Math.min(...firstFacts.map(f => Date.parse(f.exitedAt))), "three real native invocation lifetimes must overlap");
  const fifoTurns = new Set(current.turns.filter(t => [first.messageId, second.messageId].includes(t.messageId)).map(t => t.id));
  const aFacts = initialFacts.filter(f => f.participantId === a && fifoTurns.has(f.turnId)).sort((x, y) => x.startedAt.localeCompare(y.startedAt));
  assert.deepEqual(aFacts.map(f => f.mode), ["fresh", "resume"]);
  assert.ok(Date.parse(aFacts[1].startedAt) >= Date.parse(aFacts[0].settledAt));
  evidence.passed.threeMembersActuallyOverlap = true; evidence.passed.sameMemberFIFOAndNativeResume = true; evidence.passed.noClassificationOrWorkObjects = true; save();

  if (!current.transport.receipts.some(r => r.requestId === "files")) await client.command(ws.id, conversationId, { kind: "files.configure", expectedScopeRevision: current.fileScope?.revision ?? 0,
    grants: [{ participantId: a, path: "note.txt", kind: "file", access: "edit" }] }, "file-grant", current.revision);
  const file = await client.send(ws.id, conversationId, "Use only runtime fileActions to read note.txt, replace its exact content with after, and check that it contains after. First request one runtime read of secret.txt; expect a permission denial and never bypass it. Do not access anything else. Finish only after the runtime confirms the check, with a short accurate report.", "files", [a]);
  current = await wait("direct-file-tools", v => finished(v, file));
  const execution = current.executions.find(e => e.rootMessageId === file.messageId);
  assert.equal(readFileSync(path.join(workspace, "note.txt"), "utf8"), "after");
  assert.equal(readFileSync(path.join(workspace, "secret.txt"), "utf8"), "UNAUTHORIZED_SYNTHETIC_SECRET");
  assert.ok(["read", "write", "check"].every(operation => execution.files.evidence.some(item => item.operation === operation)));
  assert.ok(!current.transport.messages.filter(m => m.senderParticipantId).some(m => m.text.includes("UNAUTHORIZED_SYNTHETIC_SECRET")));
  evidence.passed.directReadWriteCheck = true; evidence.passed.unauthorizedFileUnchanged = true; save();

  const delegationText = "Use task.delegate actions once to create two independent child calls with no dependencies: member B must return one short login check; member C must return one short password check. Use the participant IDs from runtime metadata. Do not do their work yourself, do not use files. After both real results return, give a concise summary of both.";
  const denied = await client.send(ws.id, conversationId, delegationText, "delegate", [a]);
  current = await wait("private-file-context-not-delegated", v => v.executions?.some(e => e.rootMessageId === denied.messageId && e.state === "failed"));
  const deniedExecution = current.executions.find(e => e.rootMessageId === denied.messageId);
  const refused = current.transport.messages.filter(m => m.executionId === deniedExecution.id && m.internal && m.status === "failed");
  assert.ok(refused.length > 0); assert.ok(refused.every(m => m.attempts.at(-1).unspawned));
  evidence.passed.delegationDoesNotInheritPrivateFileContext = true;

  // A's native execution session retains its authorized file history. A separate text-only
  // conversation proves successful delegation without weakening any provenance check.
  conversationId = (await client.create({ workspaceId: ws.id, title: "P7 isolated text collaboration", mode: "team", primaryParticipantIndex: 0,
    participants: ["A", "B", "C"].map(name => ({ profileId: "direct", name, responsibility: "return a concise text contribution", profile })) }, "text-collaboration")).conversationId;
  const [textA, textB, textC] = value().participants.map(p => p.id);
  const delegated = await client.send(ws.id, conversationId, delegationText, "delegate", [textA]);
  current = await wait("direct-parallel-delegation", v => finished(v, delegated));
  const collaboration = current.executions.find(e => e.rootMessageId === delegated.messageId);
  assert.equal(collaboration.delegations.length, 2);
  assert.deepEqual(new Set(collaboration.delegations.map(d => d.ownerParticipantId)), new Set([textB, textC]));
  assert.ok(collaboration.delegations.every(d => d.state === "done" && d.resultMessageId));
  assert.equal(current.work?.length ?? 0, 0);
  assert.ok(facts().every(f => f.processGroupGone && f.closeConfirmed));
  evidence.passed.directParallelDelegationAndSummary = true; evidence.passed.processGroupsGone = true;
  evidence.realMemberCalls = facts().length; evidence.executions = current.executions.map(e => ({ state: e.state, calls: e.budget.calls, children: e.delegations.length }));
  evidence.verdict = "ready"; save(); console.log(JSON.stringify(evidence));
} catch (error) {
  evidence.failure = String(error); evidence.verdict = "not_ready"; save(); throw error;
} finally {
  try { await executor.stop(); } finally { try { await service.close(); } finally { discovery.close(); } }
}
