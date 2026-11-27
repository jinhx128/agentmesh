import { createLegacyConversation } from './helpers/legacy-conversation.js';
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { NativeConversationRunner } from "../packages/runtime/src/conversations/native-runner.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { createConversationAttachmentApi } from "../packages/runtime/src/conversations/attachment-api.js";
import { RoomMemberSessionStore } from "../packages/runtime/src/rooms/member-session.js";
import { ConversationContextDelivery } from "../packages/runtime/src/conversations/context-delivery.js";
import type { Conversation } from "@agentmesh/core";
import type { ConversationTurn } from "../packages/runtime/src/conversations/executor.js";

test("native member resume supplies each prior message once and bootstraps each member independently", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-context-delivery-")));
  const workspace = path.join(root, "workspace"), bin = path.join(root, "bin"), capture = path.join(root, "prompts.jsonl"), oldPath = process.env.PATH;
  mkdirSync(workspace); mkdirSync(bin);
  writeFileSync(path.join(bin, "claude"), `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args=process.argv.slice(2);
if(args.includes('--version')) console.log('fixture 1');
else if(args.includes('--help')) console.log('--bare auto-memory --safe-mode --tools --session-id --resume');
else { let input=''; process.stdin.on('data',c=>input+=c); process.stdin.on('end',()=>{
  const id=args[args.indexOf(args.includes('--resume')?'--resume':'--session-id')+1];
  appendFileSync(${JSON.stringify(capture)},JSON.stringify({id,input,args})+'\\n');
  console.log(JSON.stringify({type:'system',subtype:'init',cwd:process.cwd(),tools:[],mcp_servers:[],session_id:id}));
  console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:id,result:JSON.stringify({text:'native reply '+id,disposition:'done',actions:[]})}));
}); }`, { mode: 0o700 });
  process.env.PATH = bin + path.delimiter + oldPath;
  const api = createConversationApi({ root: path.join(root, "authority"), validateProfile: async p => p, validateHistoryIsolation: async () => true });
  const attachments = createConversationAttachmentApi(api);
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: async (req, res, context) => await attachments.handle(req, res) || await api.handle(req, res, context), onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace);
    const profile = { toolId: "claude-code-cli", model: "fixture", reasoningEffort: "none" };
    const id = (await createLegacyConversation(api, client, { workspaceId: ws.id, title: "incremental", primaryCoordination: false, mode: "team", primaryParticipantIndex: 0,
      participants: ["A", "B"].map(name => ({ profileId: "direct", name, profile })) })).conversationId;
    const participants = api.store.read(ws.id, id).participants;
    const send = async (text: string, member = participants[0].id, attachmentIds: string[] = []) => {
      const before = api.store.read(ws.id, id);
      await client.command(ws.id, id, { kind: "send", text, participantIds: [member], attachmentIds }, crypto.randomUUID(), before.revision);
      await executor.tick(); await executor.idle();
      const after = api.store.read(ws.id, id);
      assert.equal(after.turns!.at(-1)!.state, "succeeded");
    };
    const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rZkAAAAASUVORK5CYII=", "base64");
    const uploaded = await client.uploadAttachment(ws.id, id, { name: "image.png", mimeType: "image/png", bytes }, participants.map(member => ({ participantId: member.id, access: "read" })));
    await send("FIRST_UNIQUE_REQUEST", participants[0].id, [uploaded.attachment.id]);
    if (process.platform === "darwin" && ws.volumeId) {
      // Recreate the pre-upgrade index and both binding records after a mount renumbering.
      const indexFile = path.join(api.store.root, "call-run-index.json"), index = JSON.parse(readFileSync(indexFile, "utf8"));
      const legacy = index.workspaces.find((w: { id: string }) => w.id === ws.id);
      delete legacy.volumeId; delete legacy.birthtimeMs; legacy.dev += 2;
      writeFileSync(indexFile, JSON.stringify(index));
      const conversation = api.store.read(ws.id, id), prior = conversation.providerSessionBindings[0];
      delete prior.cwdVolumeId; delete prior.cwdBirthtimeMs; prior.cwdDev = legacy.dev;
      const sessions = path.join(api.store.root, "activity", ws.id, "conversation-sessions");
      const [directory] = readdirSync(sessions);
      const file = path.join(sessions, directory, "binding.json"), binding = JSON.parse(readFileSync(file, "utf8"));
      binding.cwdIdentity = { dev: legacy.dev, ino: prior.cwdIno }; writeFileSync(file, JSON.stringify(binding));
      const revision = conversation.revision++; await api.store.save(conversation, revision);
      await assert.rejects(client.openWorkspace(workspace), /WORKSPACE_IDENTITY_CHANGED/);
      await client.confirmWorkspaceDirectory(ws.id, workspace);
    }
    await send("SECOND_UNIQUE_REQUEST");
    let prompts = readFileSync(capture, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(prompts[0].id, prompts[1].id);
    assert.ok(prompts[0].args.includes("--input-format"));
    assert.deepEqual(Buffer.from(JSON.parse(prompts[0].input).message.content[1].source.data, "base64"), bytes);
    assert.equal(prompts[1].args.includes("--input-format"), false, "the same image must not be resent on resume");
    assert.match(prompts[1].input, /SECOND_UNIQUE_REQUEST/);
    assert.doesNotMatch(prompts[1].input, /FIRST_UNIQUE_REQUEST|native reply/, "a native session already contains its prior user input and own reply");
    await send("B_FIRST_REQUEST", participants[1].id);
    prompts = readFileSync(capture, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.notEqual(prompts[2].id, prompts[0].id);
    assert.match(prompts[2].input, /FIRST_UNIQUE_REQUEST/);
    await send("B_SECOND_REQUEST", participants[1].id);
    prompts = readFileSync(capture, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.doesNotMatch(prompts[3].input, /FIRST_UNIQUE_REQUEST|B_FIRST_REQUEST|native reply/);
    const before = api.store.read(ws.id, id);
    await client.command(ws.id, id, { kind: "member.config", participantId: participants[0].id, profile, expectedEpoch: 1, replaceSession: true }, "replace", before.revision);
    await send("NEW_EPOCH_REQUEST");
    prompts = readFileSync(capture, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.notEqual(prompts[4].id, prompts[0].id);
    assert.match(prompts[4].input, /FIRST_UNIQUE_REQUEST|SECOND_UNIQUE_REQUEST/, "a replacement session must bootstrap authorized history again");
    const current = await client.show(ws.id, id), last = current.transport!.messages.filter(m => !m.senderParticipantId && !m.internal).at(-1)!;
    await client.command(ws.id, id, { kind: "message.revise", messageId: last.id, expectedMessageRevision: last.messageRevision ?? 0, text: "REVISION_UNIQUE_REQUEST", participantIds: [participants[0].id], attachmentIds: [], routingVersion: 1, expectedPrimaryRevision: current.primaryRevision }, "revision-native", current.revision);
    await executor.tick(); await executor.idle();
    prompts = readFileSync(capture, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(prompts[5].id, prompts[4].id, "a correction resumes the same provider identity");
    assert.ok(prompts[5].args.includes("--resume"));
    assert.match(prompts[5].input, /REVISION_UNIQUE_REQUEST/);
    assert.doesNotMatch(prompts[5].input, /NEW_EPOCH_REQUEST|FIRST_UNIQUE_REQUEST|native reply/);
  } finally {
    await executor.stop(); await service.close(); process.env.PATH = oldPath; rmSync(root, { recursive: true, force: true });
  }
});

test("delivery acknowledgements survive restart, follow the actual provider ID, and never advance on an unspawned call", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-delivery-receipt-")));
  const value = { turns: [], transport: { messages: [] } } as unknown as Conversation;
  const turn = { id: "turn1", participantId: "a", channel: "control", epoch: 1 } as ConversationTurn;
  const context = { messages: [{ id: "m1", sequence: 1, text: "visible" }], inputMessageIds: ["m1"], bytes: 263, omittedCount: 0 } as any;
  const material = { id: "attachment", hash: "old", status: "TEXT_PROVIDED", text: "original" };
  try {
    const sessions = new RoomMemberSessionStore(root, { directory: root });
    let binding = await sessions.open("c", "a.control.1", "claude-code-cli", false);
    let claim = await sessions.claim(binding, "not-started", "profile");
    const pending = new ConversationContextDelivery(value, turn, claim, "profile");
    assert.equal(pending.knownMessageIds.size, 0);
    await sessions.settle(claim, "unspawned");
    binding = await sessions.open("c", "a.control.1", "claude-code-cli", true);
    claim = await sessions.claim(binding, turn.id, "profile");
    const first = new ConversationContextDelivery(value, turn, claim, "profile");
    assert.deepEqual(first.pendingMaterials([material]), [material]);
    const bound = await sessions.bindProviderSessionId(claim, "provider-real-session-123");
    const image = { id: 'i', name: 'large.png', hash: 'original', size: 8000000, access: 'read', status: 'IMAGE_PROVIDED', imagePreview: 'first_frame_only' };
    const doc = { id: 'd', name: 'notes.pdf', hash: 'original', size: 9000, access: 'read', status: 'DOCUMENT_TEXT_PROVIDED', truncated: false };
    await first.acknowledge(sessions, bound, turn.id, context, [material, { ...doc, text: 'full extracted text' }, { ...image, image: { mimeType: 'image/webp', data: 'encoded' } }]);
    await sessions.settle(bound, "ready");
    const restarted = new RoomMemberSessionStore(root, { directory: root });
    binding = await restarted.open("c", "a.control.1", "claude-code-cli", true);
    claim = await restarted.claim(binding, "turn2", "profile");
    assert.equal(claim.mode, "resume");
    const second = new ConversationContextDelivery(value, turn, claim, "profile");
    assert.equal(second.isKnownMaterial({ ...image, imagePreview: 'optimized' }), true, 'identify the original before encoding another preview');
    assert.equal(second.isKnownMaterial({ ...image, hash: 'replaced' }), false);
    assert.equal(second.isKnownMaterial(doc), true);
    assert.equal(second.isKnownMaterial({ ...doc, truncated: true }), false);
    assert.equal(second.isKnownMaterial({ ...doc, hash: 'updated' }), false);
    assert.equal(second.knownMessageIds.has("m1"), true);
    assert.deepEqual(second.pendingMaterials([material]), []);
    assert.equal(second.pendingMaterials([{ ...material, hash: "changed", text: "updated" }]).length, 1);
    for (const changed of [{ ...claim, mode: "fresh" as const }, { ...claim, sessionId: "different-session" }, { ...claim, epoch: claim.epoch + 1 }]) {
      assert.equal(new ConversationContextDelivery(value, turn, changed, "profile").knownMessageIds.size, 0);
    }
    assert.equal(new ConversationContextDelivery(value, turn, claim, "other-profile").knownMessageIds.size, 0);
    await assert.rejects(second.acknowledge(restarted, { ...claim, token: crypto.randomUUID() }, "turn2", context, []), /OWNERSHIP_CHANGED/);
    await restarted.settle(claim, "unspawned");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
