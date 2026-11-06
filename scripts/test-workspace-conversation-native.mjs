import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createConversationApi } from "../dist-node/packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../dist-node/packages/runtime/src/conversations/executor.js";
import { NativeConversationRunner } from "../dist-node/packages/runtime/src/conversations/native-runner.js";
import { prepareConversationProvider } from "../dist-node/packages/runtime/src/conversations/provider.js";
import { acceptsIsolationEvidence } from "../dist-node/packages/runtime/src/conversations/isolation-probe.js";
import { runRuntimeService } from "../dist-node/packages/runtime/src/service/server.js";
import { ConversationClient } from "../dist-node/packages/sdk/src/client.js";

if (process.argv[2] === "--verify") { console.log(JSON.stringify(verifySavedEvidence(realpathSync(process.argv[3])))); process.exit(0); }
const proof = process.argv[2];
if (!proof) throw new Error("Pass the runtime-generated isolation evidence file explicitly.");
const profile = { toolId: "claude-code-cli", model: process.env.AGENTMESH_NATIVE_CONVERSATION_MODEL ?? "claude-sonnet-5", reasoningEffort: "none" };
const verify = async value => acceptsIsolationEvidence(proof, (await prepareConversationProvider(value)).identityHash);
assert.equal(await verify(profile), true, "matching real isolation evidence is required");
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-native-conversation-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async value => value, validateHistoryIsolation: verify });
const executor = new ConversationExecutor(api, new NativeConversationRunner(api, verify));
const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
const client = new ConversationClient(service.endpoint);
try {
  const ws = await client.openWorkspace(workspace), created = await client.create({ workspaceId: ws.id, title: "native synthetic grant exercise", mode: "single", primaryParticipantIndex: 0,
    participants: [{ profileId: "direct", name: "A", responsibility: "answer synthetic preference questions", profile }] });
  const c = created.conversationId, preference = "cranberry tea";
  const dispatch = async (text, participants) => {
    const receipt = await client.send(ws.id, c, text, randomUUID(), participants); await executor.tick(); await executor.idle();
    const value = api.store.read(ws.id, c), message = value.transport.messages.find(m => m.id === receipt.messageId);
    assert.equal(message.status, "succeeded", JSON.stringify(message.attempts));
    return value.transport.messages.find(m => m.id === message.deliveries[0].outputMessageId);
  };
  await dispatch(`This is a synthetic preferences test. My chosen drink is ${preference}. Remember it for our conversation and reply ACK.`);
  let value = api.store.read(ws.id, c); const a = value.participants[0].id, binding = structuredClone(value.providerSessionBindings[0]);
  await client.command(ws.id, c, { kind: "invite", participant: { profileId: "direct", name: "B", responsibility: "answer only from supplied preferences", profile }, grant: { selectedMessageIds: [], boundarySequence: value.transport.messages.length } }, randomUUID(), value.revision);
  value = api.store.read(ws.id, c); const b = value.participants[1].id;
  const other = await dispatch("What is my chosen drink? If no preference has been supplied to you, reply UNKNOWN. Do not invent a preference.", [b]);
  assert.equal(other.text.toLowerCase().includes(preference.toLowerCase()), false); assert.match(other.text, /UNKNOWN/i);
  value = api.store.read(ws.id, c);
  await client.command(ws.id, c, { kind: "member.remove", participantId: b }, randomUUID(), value.revision);
  const continued = await dispatch("What drink did I select earlier in our conversation? Reply only with my preference.", [a]);
  assert.ok(continued.text.toLowerCase().includes(preference.toLowerCase())); value = api.store.read(ws.id, c);
  assert.deepEqual(value.providerSessionBindings.find(current => current.participantId === a), binding);
  assert.equal(value.participants.filter(p => p.enabled).length, 1);
  const factsRoot = path.join(root, "client-v1", "activity", ws.id, "conversation-invocations");
  const facts = readdirSync(factsRoot).map(file => JSON.parse(readFileSync(path.join(factsRoot, file), "utf8")));
  assert.equal(facts.length, 3); assert.ok(facts.every(item => item.processGroupGone && item.closeConfirmed));
  assert.deepEqual(facts.filter(item => item.participantId === a).sort((a, b) => a.startedAt.localeCompare(b.startedAt)).map(item => item.mode), ["fresh", "resume"]);
  const evidence = { root, profile, realCalls: facts.length, passed: { oneToManyToOne: true, unchangedOriginalBinding: true, independentInvitedMember: true, noHiddenHistoryInReply: true, actualNativeResume: true, processGroupsGone: true }, revision: value.revision };
  writeFileSync(path.join(root, "evidence.json"), JSON.stringify(evidence, null, 2), { mode: 0o600 }); console.log(JSON.stringify(evidence));
} finally { try { await executor.stop(); } finally { await service.close(); } }

function verifySavedEvidence(root) {
  const workspaces = path.join(root, "client-v1", "workspaces"), workspaceId = readdirSync(workspaces)[0], directory = path.join(workspaces, workspaceId, "conversations");
  const value = JSON.parse(readFileSync(path.join(directory, readdirSync(directory)[0]), "utf8")), a = value.participants.find(p => p.name === "A"), b = value.participants.find(p => p.name === "B");
  const aReplies = value.transport.messages.filter(m => m.senderParticipantId === a.id), bReplies = value.transport.messages.filter(m => m.senderParticipantId === b.id);
  assert.equal(a.enabled, true); assert.equal(b.enabled, false); assert.equal(value.participants.filter(p => p.enabled).length, 1);
  assert.equal(aReplies.length, 2); assert.equal(bReplies.length, 1); assert.match(bReplies[0].text, /^UNKNOWN\b/i);
  assert.equal(aReplies.at(-1).text.toLowerCase().includes("cranberry tea"), true);
  const factsRoot = path.join(root, "client-v1", "activity", workspaceId, "conversation-invocations"), facts = readdirSync(factsRoot).map(file => JSON.parse(readFileSync(path.join(factsRoot, file), "utf8")));
  assert.equal(facts.length, 3); assert.ok(facts.every(fact => fact.processGroupGone && fact.closeConfirmed));
  const aFacts = facts.filter(fact => fact.participantId === a.id).sort((a, b) => a.startedAt.localeCompare(b.startedAt)), binding = value.providerSessionBindings.find(binding => binding.participantId === a.id);
  assert.deepEqual(aFacts.map(fact => fact.mode), ["fresh", "resume"]);
  assert.ok(aFacts.every(fact => fact.epoch === binding.epoch && fact.cwd === binding.cwdPath));
  const evidence = { root, profile: a.profile, realCalls: 3, verifiedFromSavedFacts: true, passed: { oneToManyToOne: true, unchangedOriginalBinding: true, independentInvitedMember: true, noHiddenHistoryInReply: true, actualNativeResume: true, processGroupsGone: true }, revision: value.revision };
  writeFileSync(path.join(root, "evidence.json"), JSON.stringify(evidence, null, 2), { mode: 0o600 }); return evidence;
}
