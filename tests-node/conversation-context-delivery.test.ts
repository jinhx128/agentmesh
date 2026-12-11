import { createLegacyConversation } from './helpers/legacy-conversation.js';
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { NativeConversationRunner } from "../packages/runtime/src/conversations/native-runner.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { createConversationAttachmentApi } from "../packages/runtime/src/conversations/attachment-api.js";
import { RoomMemberSessionStore } from "../packages/runtime/src/member-sessions/member-session.js";
import { ConversationContextDelivery } from "../packages/runtime/src/conversations/context-delivery.js";
import type { Conversation } from "@agentmesh/core";
import type { ConversationTurn } from "../packages/runtime/src/conversations/executor.js";
import { allowFixtureWrites } from "../packages/runtime/src/conversations/native/boundary.js";
import { installFakeNativeCli } from "./fixtures/fake-native-cli.js";
// Fake CLIs record their calls in fixture directories under the system temporary directory.
allowFixtureWrites(os.tmpdir());

test("native member resume supplies each prior message once and bootstraps each member independently", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-context-delivery-")));
  const workspace = path.join(root, "workspace"), bin = path.join(root, "bin"), capture = path.join(root, "calls.jsonl"), oldPath = process.env.PATH;
  mkdirSync(workspace); mkdirSync(bin);
  installFakeNativeCli(bin, "claude-code-cli", root, { reply: "JSON.stringify({text:'native reply '+id,disposition:'done',actions:[]})" });
  process.env.PATH = bin + path.delimiter + oldPath;
  const api = createConversationApi({ root: path.join(root, "authority"), validateProfile: async p => p });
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
    await send("SECOND_UNIQUE_REQUEST");
    let prompts = readFileSync(capture, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(prompts[0].id, prompts[1].id);
    const contents = readFileSync(path.join(root, "contents.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(Buffer.from(contents[0].find((block: any) => block.type === "image").source.data, "base64"), bytes);
    assert.equal(contents[1].some((block: any) => block.type === "image"), false, "the same image must not be resent on resume");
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

test("records fully delivered inside a read result are remembered as delivered", async () => {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-delivery-read-")));
  const value = { turns: [] } as unknown as Conversation, turn = { participantId: "b", epoch: 1, channel: "control" } as unknown as ConversationTurn;
  const claim = { key: "owned-session", epoch: 1, sessionId: "native", token: "token", directory, mode: "fresh" as const };
  const settled = { ...claim, mode: "ready" as const };
  const store = { assertOwned() {} } as unknown as RoomMemberSessionStore;
  const delivery = new ConversationContextDelivery(value, turn, claim as never, "identity");
  await delivery.acknowledge(store, settled as never, "turn-1", { messages: [{ id: "copy" }], inputMessageIds: ["copy"], bytes: 10, omittedCount: 0, requestStates: [], omittedStateCount: 0 } as never, [], [], ["r0", "r1"]);
  const resumed = new ConversationContextDelivery(value, turn, { ...claim, mode: "resume" } as never, "identity");
  assert.ok(resumed.knownMessageIds.has("copy"), "the ordinary message is known");
  assert.ok(resumed.knownMessageIds.has("r0") && resumed.knownMessageIds.has("r1"), "the records the read delivered are known too");
  rmSync(directory, { recursive: true, force: true });
});

test("a delivery receipt at the id cap still records a new read instead of failing", async () => {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-delivery-cap-")));
  const value = { turns: [] } as unknown as Conversation, turn = { participantId: "b", epoch: 1, channel: "control" } as unknown as ConversationTurn;
  const claim = { key: "owned-session", epoch: 1, sessionId: "native", token: "token", directory, mode: "fresh" as const };
  const settled = { ...claim, mode: "ready" as const }, store = { assertOwned() {} } as unknown as RoomMemberSessionStore;
  const context = (id: string) => ({ messages: [{ id }], inputMessageIds: [id], bytes: 10, omittedCount: 0, requestStates: [], omittedStateCount: 0 }) as never;
  await new ConversationContextDelivery(value, turn, claim as never, "identity").acknowledge(store, settled as never, "turn-1", context("copy-1"), [], [], Array.from({ length: 10000 }, (_, i) => `old-${i}`));
  const second = new ConversationContextDelivery(value, turn, { ...claim, mode: "resume" } as never, "identity");
  assert.equal(second.knownMessageIds.size, 10000, "the receipt is read back at its cap");
  await second.acknowledge(store, settled as never, "turn-2", { messages: [{ id: "copy-2" }, { id: "old-0" }], inputMessageIds: ["copy-2", "old-0"], bytes: 10, omittedCount: 0, requestStates: [], omittedStateCount: 0 } as never, [], [], ["fresh-record"]);
  const third = new ConversationContextDelivery(value, turn, { ...claim, mode: "resume" } as never, "identity");
  assert.ok(third.knownMessageIds.has("fresh-record") && third.knownMessageIds.has("copy-2"), "the newest ids survive the cap");
  assert.ok(third.knownMessageIds.has("old-0"), "a record re-sent this turn is refreshed to the newest end instead of evicted");
  assert.ok(third.knownMessageIds.size <= 10000);
  rmSync(directory, { recursive: true, force: true });
});

test("a record whose image was deferred is not recorded as delivered", async () => {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-delivery-deferred-")));
  const value = { turns: [] } as unknown as Conversation, turn = { participantId: "b", epoch: 1, channel: "control" } as unknown as ConversationTurn;
  const claim = { key: "owned-session", epoch: 1, sessionId: "native", token: "token", directory, mode: "fresh" as const };
  const settled = { ...claim, mode: "ready" as const }, store = { assertOwned() {} } as unknown as RoomMemberSessionStore;
  const context = { messages: [{ id: "with-image" }, { id: "plain" }], inputMessageIds: ["with-image", "plain"], bytes: 10, omittedCount: 0, requestStates: [], omittedStateCount: 0 } as never;
  await new ConversationContextDelivery(value, turn, claim as never, "identity").acknowledge(store, settled as never, "turn-1", context, [], [], [], ["with-image"]);
  const next = new ConversationContextDelivery(value, turn, { ...claim, mode: "resume" } as never, "identity");
  assert.ok(next.knownMessageIds.has("plain"), "the ordinary record is delivered");
  assert.ok(!next.knownMessageIds.has("with-image"), "the deferred record stays selectable, so its image can be sent later");
  rmSync(directory, { recursive: true, force: true });
});

test("a released version 1 receipt keeps its ids, except records whose image was never delivered", async () => {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-delivery-v1-")));
  const claim = { key: "owned-session", epoch: 1, sessionId: "native", token: "token", directory, mode: "fresh" as const };
  writeFileSync(path.join(directory, "context-delivery.json"), JSON.stringify({ schemaVersion: 1,
    bindingHash: createHash("sha256").update(JSON.stringify([claim.key, claim.epoch, claim.sessionId, "identity"])).digest("hex"),
    messageIds: ["with-image", "plain"], materialHashes: [], lastTurnId: "turn-0" }));
  const value = { turns: [], transport: { messages: [{ id: "with-image", attachmentIds: ["a1"] }, { id: "plain" }] } } as unknown as Conversation;
  const delivery = new ConversationContextDelivery(value, { participantId: "b", epoch: 1, channel: "control" } as unknown as ConversationTurn, { ...claim, mode: "resume" } as never, "identity");
  assert.ok(delivery.knownMessageIds.has("plain"), "a released receipt only ever recorded records that were sent");
  assert.ok(!delivery.knownMessageIds.has("with-image"), "a record whose image may not have been delivered is offered again");
  rmSync(directory, { recursive: true, force: true });
});

for (const version of [2, 3]) test(`a version ${version} receipt from an unreleased build is distrusted, and the next write is version 4`, async () => {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), `am-delivery-v${version}-`)));
  const claim = { key: "owned-session", epoch: 1, sessionId: "native", token: "token", directory, mode: "fresh" as const };
  const bindingHash = createHash("sha256").update(JSON.stringify([claim.key, claim.epoch, claim.sessionId, "identity"])).digest("hex");
  writeFileSync(path.join(directory, "context-delivery.json"), JSON.stringify({ schemaVersion: version, bindingHash, messageIds: ["maybe-never-sent"], materialHashes: ["c".repeat(64)], stateKeys: ["s:1"], turns: 4, lastTurnId: "turn-0" }));
  const value = { turns: [], transport: { messages: [{ id: "maybe-never-sent" }] } } as unknown as Conversation;
  const turn = { participantId: "b", epoch: 1, channel: "control" } as unknown as ConversationTurn;
  const delivery = new ConversationContextDelivery(value, turn, { ...claim, mode: "resume" } as never, "identity");
  assert.ok(!delivery.knownMessageIds.has("maybe-never-sent"), "the id cannot prove delivery, so the record is offered once more");
  assert.ok(delivery.knownStateKeys.has("s:1") && delivery.turns === 4 && delivery.isKnownMaterial({ x: 1 }) === false, "states and turn counters are kept");
  await delivery.acknowledge({ assertOwned() {} } as unknown as RoomMemberSessionStore, { ...claim, mode: "ready" } as never, "turn-1", { messages: [{ id: "maybe-never-sent" }], inputMessageIds: ["maybe-never-sent"], bytes: 10, omittedCount: 0, requestStates: [], omittedStateCount: 0 } as never, []);
  assert.equal(JSON.parse(readFileSync(path.join(directory, "context-delivery.json"), "utf8")).schemaVersion, 4);
  assert.ok(new ConversationContextDelivery(value, turn, { ...claim, mode: "resume" } as never, "identity").knownMessageIds.has("maybe-never-sent"), "once sent through current code, the record stays known");
  rmSync(directory, { recursive: true, force: true });
});

test("a receipt migrated at the state and material caps still accepts one more delivery", async () => {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-delivery-caps-")));
  const claim = { key: "owned-session", epoch: 1, sessionId: "native", token: "token", directory, mode: "fresh" as const };
  const hex = (n: number) => n.toString(16).padStart(64, "0");
  writeFileSync(path.join(directory, "context-delivery.json"), JSON.stringify({ schemaVersion: 1,
    bindingHash: createHash("sha256").update(JSON.stringify([claim.key, claim.epoch, claim.sessionId, "identity"])).digest("hex"),
    messageIds: [], materialHashes: Array.from({ length: 10000 }, (_, i) => hex(i)), stateKeys: Array.from({ length: 10000 }, (_, i) => `e:${i}`), lastTurnId: "turn-0" }));
  const value = { turns: [], transport: { messages: [] } } as unknown as Conversation;
  const delivery = new ConversationContextDelivery(value, { participantId: "b", epoch: 1, channel: "control" } as unknown as ConversationTurn, { ...claim, mode: "resume" } as never, "identity");
  await delivery.acknowledge({ assertOwned() {} } as unknown as RoomMemberSessionStore, { ...claim, mode: "ready" } as never, "turn-1",
    { messages: [], inputMessageIds: [], bytes: 0, omittedCount: 0, requestStates: [{ executionId: "new", stateRevision: 1 }], omittedStateCount: 0 } as never, [{ fresh: "material" }]);
  const stored = JSON.parse(readFileSync(path.join(directory, "context-delivery.json"), "utf8"));
  assert.equal(stored.stateKeys.length, 10000); assert.ok(stored.stateKeys.includes("new:1"), "the newest state is kept");
  assert.equal(stored.materialHashes.length, 10000);
  rmSync(directory, { recursive: true, force: true });
});
