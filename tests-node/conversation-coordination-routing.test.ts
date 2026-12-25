import assert from "node:assert/strict";
import { testExecutionBudget } from "./helpers/execution-budget.js";
import { test } from "node:test";
import { spawn } from "node:child_process";
import path from "node:path";
import { ConversationSchema } from "../packages/core/src/conversations.js";
import { ConversationExecutionSchema } from "../packages/core/src/conversation-executions.js";
import { coordinationFixture } from "./fixtures/coordination.js";

for (const kind of ["send", "intent.submit"] as const) test(`${kind} freezes one coordinator while retaining the user's multi-address selection`, () => coordinationFixture(async ({ api, value, client }) => {
  const command = { kind, text: "work together", participantIds: ["b", "c"], routingVersion: 1, expectedPrimaryRevision: 0 } as any;
  const receipt = await client.command(value.workspaceId, value.id, command, "coordinated");
  assert.deepEqual(await client.command(value.workspaceId, value.id, command, "coordinated"), receipt);
  const stored = api.store.read(value.workspaceId, value.id), message = stored.transport!.messages[0] as any;
  assert.deepEqual(message.addressedParticipantIds, ["b", "c"]);
  assert.deepEqual(message.effectiveParticipantIds, ["a"]);
  assert.deepEqual(message.routing, { version: 1, mode: "coordinated", coordinatorParticipantId: "a", primaryRevision: 0 });
  assert.equal(stored.transport!.messages.length, 1);
  assert.deepEqual((await client.show(value.workspaceId, value.id) as any).capabilities.routingVersions, [1, 2]);
}));

test("direct defaults and a single explicit member never add a coordinator", () => coordinationFixture(async ({ api, value, client }) => {
  await client.send(value.workspaceId, value.id, "primary", "primary");
  await client.send(value.workspaceId, value.id, "B only", "single", ["b"]);
  const messages = api.store.read(value.workspaceId, value.id).transport!.messages as any[];
  assert.deepEqual(messages.map(m => m.effectiveParticipantIds), [["a"], ["b"]]);
  assert.ok(messages.every(m => m.routing.mode === "direct" && !m.routing.coordinatorParticipantId));
}, { primaryCoordination: false }));

test("mixed clients fail closed for multi-address and stale primary revisions without accepting a message", () => coordinationFixture(async ({ api, value, client }) => {
  await assert.rejects(client.send(value.workspaceId, value.id, "old", "old", ["b", "c"]), /COORDINATION_CLIENT_UPGRADE_REQUIRED/);
  await assert.rejects(client.command(value.workspaceId, value.id, { kind: "send", text: "no preview", participantIds: ["b", "c"], routingVersion: 1 } as any), /PRIMARY_REVISION_REQUIRED/);
  await assert.rejects(client.command(value.workspaceId, value.id, { kind: "send", text: "stale", participantIds: ["a", "c"], routingVersion: 1, expectedPrimaryRevision: 1 } as any), /PRIMARY_REVISION_CONFLICT/);
  assert.equal(api.store.read(value.workspaceId, value.id).transport!.messages.length, 0);
}));

test("versioned schema binds delivery and unique execution ownership but reads legacy broadcasts unchanged", () => coordinationFixture(async ({ api, value, client }) => {
  await client.command(value.workspaceId, value.id, { kind: "send", text: "both", participantIds: ["a", "b"], routingVersion: 1, expectedPrimaryRevision: 0 } as any);
  const current = api.store.read(value.workspaceId, value.id);
  const invalid = structuredClone(current); invalid.transport!.messages[0].effectiveParticipantIds = ["b"];
  assert.equal(ConversationSchema.safeParse(invalid).success, false);
  const wrongDelivery = structuredClone(current); wrongDelivery.transport!.messages[0].deliveries = [{ participantId: "b", turnId: "wrong", state: "starting", outputMessageId: null }];
  assert.equal(ConversationSchema.safeParse(wrongDelivery).success, false);
  const legacy = structuredClone(value); legacy.transport!.messages.push({ id: "legacy", text: "broadcast", sequence: 1, primaryRevision: 0, addressedParticipantIds: ["b", "c"], status: "queued" });
  assert.deepEqual(ConversationSchema.parse(legacy).transport!.messages[0].addressedParticipantIds, ["b", "c"]);
  assert.equal((ConversationSchema.parse(legacy).transport!.messages[0] as any).routing, undefined);
  const execution = ConversationExecutionSchema.parse({ id: "execution", rootMessageId: current.transport!.messages[0].id, ownerParticipantId: "a", revision: 0, state: "active", budget: testExecutionBudget(0, 8, 0, 300000), delegations: [], resultMessageId: null, closingMessageId: null });
  const duplicate = structuredClone(current); duplicate.executions = [execution, { ...execution, id: "other" }];
  assert.equal(ConversationSchema.safeParse(duplicate).success, false);
  const wrongOwner = structuredClone(current); wrongOwner.executions = [{ ...execution, ownerParticipantId: "b" }];
  assert.equal(ConversationSchema.safeParse(wrongOwner).success, false);
}));

test("auto participation is off by default and freezes only primary-led multi-member rounds", () => coordinationFixture(async ({ api, value, client }) => {
  assert.equal((await client.show(value.workspaceId, value.id)).coordinatorAutoParticipation, false);
  await client.command(value.workspaceId, value.id, { kind: "participation.set", enabled: true }, "auto-on", (await client.show(value.workspaceId, value.id)).revision);
  assert.equal((await client.show(value.workspaceId, value.id)).coordinatorAutoParticipation, true);
  const send = (ids: string[], key: string, extra: Record<string, unknown> = {}) => client.command(value.workspaceId, value.id,
    { kind: "send", text: "hello", participantIds: ids, routingVersion: 2, expectedPrimaryRevision: 0, expectedPrimaryCoordination: true, expectedCoordinatorAutoParticipation: true, ...extra }, key);
  const round = await send(["b", "c"], "auto-round");
  let message = api.store.read(value.workspaceId, value.id).transport!.messages.find(m => m.id === round.messageId)!;
  assert.deepEqual(message.routing, { version: 2, mode: "coordinated", coordinatorParticipantId: "a", coordinatorSource: "primary", coordinatorAutoParticipation: true, primaryRevision: 0 });
  const single = await send(["b"], "auto-single");
  message = api.store.read(value.workspaceId, value.id).transport!.messages.find(m => m.id === single.messageId)!;
  assert.deepEqual(message.routing, { version: 2, mode: "direct", primaryRevision: 0 });
  assert.deepEqual(message.effectiveParticipantIds, ["b"]);
  await assert.rejects(send(["b", "c"], "auto-stale", { expectedCoordinatorAutoParticipation: false }), /COORDINATION_SETTING_CHANGED/);
  await client.command(value.workspaceId, value.id, { kind: "coordination.set", enabled: false }, "coordination-off", (await client.show(value.workspaceId, value.id)).revision);
  const peer = await client.command(value.workspaceId, value.id,
    { kind: "send", text: "hello", participantIds: ["b", "c"], routingVersion: 2, expectedPrimaryRevision: 0, expectedPrimaryCoordination: false, expectedCoordinatorAutoParticipation: true }, "auto-peer");
  message = api.store.read(value.workspaceId, value.id).transport!.messages.find(m => m.id === peer.messageId)!;
  assert.deepEqual(message.routing, { version: 2, mode: "coordinated", coordinatorParticipantId: "b", coordinatorSource: "first_selected", primaryRevision: 0 });
}));

test("explicit source permissions include the coordinator and cannot be expanded by multi-address", () => coordinationFixture(async ({ api, value, client }) => {
  await api.update(value.workspaceId, value.id, v => {
    v.transport!.messages.push({ id: "old", text: "hidden from a", sequence: 1, primaryRevision: 0, addressedParticipantIds: ["b"], status: "succeeded" });
    v.participants[0].joinedSequence = 1;
  }, "fixture");
  await assert.rejects(client.command(value.workspaceId, value.id, { kind: "send", text: "use old", participantIds: ["b", "c"], routingVersion: 1, expectedPrimaryRevision: 0, inputMessageIds: ["old"] } as any), /HISTORY_SCOPE_DENIED/);
  assert.equal(api.store.read(value.workspaceId, value.id).transport!.messages.length, 1);
}));

test("SDK and CLI use explicit primary revision, preserve routing through edits, and never reroute an old queue", () => coordinationFixture(async ({ api, value, client, root }) => {
  await api.update(value.workspaceId, value.id, v => { v.transport!.messages.push({ id: "old", text: "old", sequence: 1, primaryRevision: 0, addressedParticipantIds: ["b", "c"], status: "queued" }); }, "fixture");
  const args = [path.join(process.cwd(), "dist-node/packages/cli/src/cli.js"), "conversations", "send", value.id, "--workspace-id", value.workspaceId, "--text", "cli", "--participant-id", "b", "--participant-id", "c", "--expected-primary-revision", "0", "--request-id", "cli-route", "--json"];
  const result = await new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, AGENTMESH_RUNTIME_DIRECTORY: path.join(root, "runtime") }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = ""; child.stdout.on("data", data => out += data); child.stderr.on("data", data => err += data); child.once("error", reject); child.once("close", code => resolve({ code, out, err }));
  });
  assert.equal(result.code, 0, result.err);
  const receipt = await client.send(value.workspaceId, value.id, "sdk", "sdk-route", ["b", "c"], { routingVersion: 1, expectedPrimaryRevision: 0 });
  await client.command(value.workspaceId, value.id, { kind: "message.edit", messageId: receipt.messageId!, text: "edited" }, "edit", receipt.revision);
  const stored = api.store.read(value.workspaceId, value.id);
  assert.deepEqual(stored.transport!.messages.map(m => m.effectiveParticipantIds), [undefined, ["a"], ["a"]]);
  assert.deepEqual(stored.transport!.messages[0].addressedParticipantIds, ["b", "c"]);
  assert.equal(stored.transport!.messages[0].routing, undefined);
  assert.equal(stored.transport!.messages[2].text, "edited");
  await client.command(value.workspaceId, value.id, { kind: "coordination.set", enabled: false }, "off", stored.revision);
  const peerArgs = args.map(arg => arg === "cli-route" ? "cli-peer" : arg).concat("--coordinator-id", "c");
  const peer = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, peerArgs, { env: { ...process.env, AGENTMESH_RUNTIME_DIRECTORY: path.join(root, "runtime") }, stdio: "ignore" });
    child.once("error", reject); child.once("close", resolve);
  });
  assert.equal(peer, 0); assert.deepEqual(api.store.read(value.workspaceId, value.id).transport!.messages.at(-1)?.effectiveParticipantIds, ["c"]);
}));

test("coordinated attachments require permission for the unselected primary and every participant", () => coordinationFixture(async ({ api, value, client }) => {
  const uploaded = await client.uploadAttachment(value.workspaceId, value.id, { name: "note.txt", mimeType: "text/plain", bytes: Buffer.from("hello"), requestId: "upload" }, ["b", "c"].map(participantId => ({ participantId, access: "read" as const })));
  const options = { routingVersion: 1 as const, expectedPrimaryRevision: 0, attachmentIds: [uploaded.attachment.id] };
  await assert.rejects(client.send(value.workspaceId, value.id, "read", "denied", ["b", "c"], options), /ATTACHMENT_SCOPE_DENIED/);
  const current = await client.show(value.workspaceId, value.id);
  await client.command(value.workspaceId, value.id, { kind: "attachment.permissions", attachmentId: uploaded.attachment.id, expectedPermissionRevision: 0, permissions: ["a", "b", "c"].map(participantId => ({ participantId, access: "read" })) }, "grant", current.revision);
  await client.send(value.workspaceId, value.id, "read", "allowed", ["b", "c"], options);
  assert.deepEqual(api.store.read(value.workspaceId, value.id).transport!.messages[0].effectiveParticipantIds, ["a"]);
}));

test("old conversations start off; addressing the primary or everyone still coordinates while new direct messages are sent to exactly the selected members", () => coordinationFixture(async ({ api, value, client }) => {
  await api.update(value.workspaceId, value.id, stored => { delete stored.primaryCoordination; }, "fixture.legacy");
  assert.equal((await client.show(value.workspaceId, value.id)).primaryCoordination, false);
  for (const ids of [undefined, ["a"], ["b"], ["b", "c"], ["a", "b"], ["a", "b", "c", "d"]]) {
    await client.send(value.workspaceId, value.id, "route", `route-${ids?.join("") ?? "default"}`, ids, { routingVersion: 1, expectedPrimaryRevision: 0, expectedPrimaryCoordination: false });
  }
  const messages = api.store.read(value.workspaceId, value.id).transport!.messages;
  assert.deepEqual(messages.map(message => [message.routing?.mode, message.effectiveParticipantIds]), [
    ["direct", ["a"]], ["direct", ["a"]], ["direct", ["b"]], ["direct", ["b", "c"]], ["coordinated", ["a"]], ["coordinated", ["a"]],
  ]);
}));

for (const kind of ["send", "intent.submit"] as const) test(`v2 ${kind} freezes ordered or explicitly selected peer and rejects an ineligible lead`, () => coordinationFixture(async ({ api, value, client }) => {
  const send = (ids: string[], lead?: string, key = ids.join("") + (lead ?? "")) => client.command(value.workspaceId, value.id,
    { kind, text: "collaborate", participantIds: ids, routingVersion: 2, expectedPrimaryRevision: 0, expectedPrimaryCoordination: false, ...(lead && { coordinatorParticipantId: lead }) }, key);
  for (const [ids, lead, expected, source] of [
    [["b", "c"], undefined, "b", "first_selected"], [["c", "b"], undefined, "c", "first_selected"],
    [["c", "b"], "b", "b", "explicit"], [["b", "a"], undefined, "a", "primary"],
    [["b"], undefined, "b", undefined], [["c"], undefined, "c", undefined],
  ] as const) {
    const receipt = await send([...ids], lead); const stored = api.store.read(value.workspaceId, value.id);
    const msg = stored.transport!.messages.find(m => m.id === receipt.messageId)!;
    assert.deepEqual(msg.addressedParticipantIds, ids); assert.deepEqual(msg.effectiveParticipantIds, [expected]);
    assert.deepEqual(msg.routing, source ? { version: 2, mode: "coordinated", coordinatorParticipantId: expected, coordinatorSource: source, primaryRevision: 0 }
      : { version: 2, mode: "direct", primaryRevision: 0 });
    assert.equal(stored.primaryParticipantId, "a"); assert.equal(msg.intentStatus, undefined);
  }
  await assert.rejects(send(["b", "c"], "d"), /INVALID_ROUND_COORDINATOR/);
  await assert.rejects(send(["b", "a"], "b"), /INVALID_ROUND_COORDINATOR/);
  await assert.rejects(send(["c", "gone"], "c"), /INVALID_RECIPIENT/);
  assert.equal(api.store.read(value.workspaceId, value.id).transport!.messages.length, 6);
}, { primaryCoordination: false, classifyMessages: true }));
