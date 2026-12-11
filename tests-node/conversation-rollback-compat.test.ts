import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConversationSchema } from "@agentmesh/core";
import { RollbackError, rollbackRuntimeMarkers } from "../packages/runtime/src/maintenance/rollback.js";

const conversation = (id: string, messages?: unknown[]) => ConversationSchema.parse({ schemaVersion: 1, id, workspaceId: "ws1", title: "t", state: "active", primaryParticipantId: "a", primaryRevision: 0,
  participants: [{ id: "a", profileId: "direct", name: "A", responsibility: "answer", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, toolId: "claude-code-cli", configHash: "a".repeat(64), configRevision: 0, profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" } }],
  historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0,
  ...(messages ? { transport: { queue: { frozen: false, reason: "none", ownerInstanceId: "owner" }, messages, events: [], receipts: [] } } : {}) });
const message = (id: string, extra: Record<string, unknown> = {}) => ({ id, sequence: 1, text: id, addressedParticipantIds: ["a"], primaryRevision: 0, status: "succeeded", ...extra });
const receipt = (schemaVersion: number, ids: string[]) => JSON.stringify({ schemaVersion, bindingHash: "b".repeat(64), messageIds: ids, materialHashes: [], lastTurnId: "t" });

const fixture = () => {
  // The authority root sits one level below its parent, which holds the shared storage lock directory.
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-rollback-"))), root = path.join(base, "client-v1");
  const conversations = path.join(root, "workspaces", "ws1", "conversations"), receipts = path.join(root, "activity", "ws1", "conversation-sessions", "a".repeat(64));
  mkdirSync(conversations, { recursive: true, mode: 0o700 }); mkdirSync(receipts, { recursive: true, mode: 0o700 });
  for (const directory of [root, path.join(root, "workspaces"), path.join(root, "workspaces", "ws1"), path.join(root, "activity"), path.join(root, "activity", "ws1"), path.join(root, "activity", "ws1", "conversation-sessions"), conversations, receipts]) chmodSync(directory, 0o700);
  writeFileSync(path.join(root, "manifest.json"), "{}", { mode: 0o600 }); writeFileSync(path.join(root, "call-run-index.json"), "{}", { mode: 0o600 });
  return { base, root, conversations, receipts, done: () => rmSync(base, { recursive: true, force: true }) };
};
const put = (file: string, body: string) => writeFileSync(file, body, { mode: 0o600 });

test("the rollback clears runtime markers and writes receipts an older binary reads", async () => {
  const { root, conversations, receipts, done } = fixture();
  put(path.join(conversations, "c1.json"), JSON.stringify(conversation("c1", [message("m1", { runtime: "read-result", internal: true }), message("m2")])));
  put(path.join(receipts, "context-delivery.json"), receipt(4, ["m1"]));
  const counts = await rollbackRuntimeMarkers(root);
  assert.deepEqual(counts, { conversations: 1, messages: 1, receipts: 1, files: 2 });
  const stored = JSON.parse(readFileSync(path.join(conversations, "c1.json"), "utf8"));
  assert.ok(!("runtime" in stored.transport.messages[0]), "the marker an older strict schema rejects is gone");
  assert.equal(stored.transport.messages[1].text, "m2");
  const old = JSON.parse(readFileSync(path.join(receipts, "context-delivery.json"), "utf8"));
  assert.equal(old.schemaVersion, 1);
  assert.deepEqual(old.messageIds, ["m1"], "a version 4 receipt is trusted, so its ids survive");
  assert.deepEqual(await rollbackRuntimeMarkers(root), { conversations: 0, messages: 0, receipts: 0, files: 2 }, "running it twice changes nothing");
  done();
});

for (const version of [2, 3]) test(`a version ${version} receipt loses its ids on rollback, because they were never proof of delivery`, async () => {
  const { root, receipts, done } = fixture();
  put(path.join(receipts, "context-delivery.json"), receipt(version, ["unsent"]));
  await rollbackRuntimeMarkers(root);
  assert.deepEqual(JSON.parse(readFileSync(path.join(receipts, "context-delivery.json"), "utf8")).messageIds, [], "an older reader must not inherit unproven ids");
  done();
});

test("a conversation with no transport is valid and passes", async () => {
  const { root, conversations, done } = fixture();
  put(path.join(conversations, "c1.json"), JSON.stringify(conversation("c1")));
  assert.deepEqual(await rollbackRuntimeMarkers(root), { conversations: 0, messages: 0, receipts: 0, files: 1 });
  done();
});

test("look-alike files and nested paths are never changed", async () => {
  const { root, conversations, done } = fixture();
  const nested = path.join(root, "activity", "ws1", "calls", "k", "workspaces", "ws", "conversations");
  mkdirSync(nested, { recursive: true });
  writeFileSync(path.join(nested, "c.json"), JSON.stringify({ transport: { messages: [{ id: "m", runtime: "read-result" }] } }));
  writeFileSync(path.join(root, "activity", "ws1", "calls", "k", "evidence.json"), JSON.stringify({ transport: { messages: [{ runtime: "read-result" }] } }));
  put(path.join(conversations, "c1.json.bak"), "{}");
  const trap = path.join(root, "activity", "ws1", "calls", ".log.123e4567-e89b-42d3-a456-426614174000.tmp");
  writeFileSync(trap, "keep");
  assert.deepEqual(await rollbackRuntimeMarkers(root), { conversations: 0, messages: 0, receipts: 0, files: 0 });
  assert.equal(JSON.parse(readFileSync(path.join(nested, "c.json"), "utf8")).transport.messages[0].runtime, "read-result");
  assert.equal(readFileSync(trap, "utf8"), "keep", "a temp outside the two locations is not ours to delete");
  done();
});

test("structure that is not a conversation or receipt this build wrote stops the rollback with the path", async () => {
  for (const [name, body, relative] of [
    ["receipt {}", "{}", "receipt"], ["receipt v9", receipt(9, []), "receipt"], ["receipt missing lastTurnId", JSON.stringify({ schemaVersion: 4, bindingHash: "b".repeat(64), messageIds: [], materialHashes: [] }), "receipt"],
    ["conversation null message", JSON.stringify({ ...conversation("c1"), transport: { messages: [null] } }), "conversation"], ["conversation not json", "{", "conversation"],
  ] as const) {
    const { root, conversations, receipts, done } = fixture();
    const file = relative === "receipt" ? path.join(receipts, "context-delivery.json") : path.join(conversations, "c1.json");
    writeFileSync(file, body);
    await assert.rejects(rollbackRuntimeMarkers(root), (error: unknown) => error instanceof RollbackError && error.file === file, name);
    done();
  }
});

test("a symlink or directory in place of a target is an error, not a silent skip", async () => {
  const { root, conversations, receipts, done } = fixture();
  const real = path.join(path.dirname(root), "elsewhere.json");
  writeFileSync(real, receipt(4, []));
  symlinkSync(real, path.join(receipts, "context-delivery.json"));
  await assert.rejects(rollbackRuntimeMarkers(root), (error: unknown) => error instanceof RollbackError && error.file === path.join(receipts, "context-delivery.json"));
  rmSync(path.join(receipts, "context-delivery.json"));
  mkdirSync(path.join(conversations, "c1.json"));
  await assert.rejects(rollbackRuntimeMarkers(root), (error: unknown) => error instanceof RollbackError && error.file === path.join(conversations, "c1.json"));
  done();
});

test("an unreadable target stops the rollback and names the file", async () => {
  const { root, receipts, done } = fixture();
  const file = path.join(receipts, "context-delivery.json");
  writeFileSync(file, receipt(2, []));
  chmodSync(file, 0o000);
  try { await assert.rejects(rollbackRuntimeMarkers(root), (error: unknown) => error instanceof RollbackError && error.file === file && /cannot read/.test((error as Error).message)); }
  finally { chmodSync(file, 0o600); done(); }
});

test("stale write temps are removed in both spellings, and file permissions survive the rewrite", async () => {
  const { root, conversations, receipts, done } = fixture();
  const uuid = "123e4567-e89b-42d3-a456-426614174000";
  put(path.join(conversations, `.c1.json.${uuid}.tmp`), "{}");
  put(path.join(conversations, `c1.json.${uuid}.tmp`), "{}"); // what the earlier script wrote, without the leading dot
  put(path.join(receipts, `.context-delivery.json.${uuid}.tmp`), "{}");
  const file = path.join(receipts, "context-delivery.json");
  writeFileSync(file, receipt(3, ["m"]));
  chmodSync(file, 0o400);
  mkdirSync(path.join(path.dirname(root), "locks"), { mode: 0o700 });
  mkdirSync(path.join(receipts, "locks"), { mode: 0o700 });
  const previous = process.umask(0o277); // strips the owner write bit from every file created while it is active
  try { await rollbackRuntimeMarkers(root); } finally { process.umask(previous); }
  assert.equal(statSync(file).mode & 0o777, 0o400, "the original mode is restored even under a restrictive umask");
  for (const leftover of [path.join(conversations, `.c1.json.${uuid}.tmp`), path.join(conversations, `c1.json.${uuid}.tmp`), path.join(receipts, `.context-delivery.json.${uuid}.tmp`)])
    assert.throws(() => readFileSync(leftover), /ENOENT/);
  done();
});

test("a directory that is not a healthy authority root is refused before anything changes", async () => {
  const { root, receipts, conversations, done } = fixture();
  put(path.join(receipts, "context-delivery.json"), receipt(4, ["m"]));
  rmSync(path.join(root, "manifest.json"));
  await assert.rejects(rollbackRuntimeMarkers(root), (error: unknown) => error instanceof RollbackError && /not a client authority root/.test((error as Error).message));
  assert.equal(JSON.parse(readFileSync(path.join(receipts, "context-delivery.json"), "utf8")).schemaVersion, 4, "nothing was rewritten");
  await assert.rejects(rollbackRuntimeMarkers(conversations), (error: unknown) => error instanceof RollbackError, "a subdirectory is not a root either");
  done();
});

test("a pending restore marker, a linked workspace, loose permissions and a misplaced conversation all stop the rollback", async () => {
  const marker = fixture();
  writeFileSync(`${marker.root}.restore-marker`, "{}");
  await assert.rejects(rollbackRuntimeMarkers(marker.root), (error: unknown) => error instanceof RollbackError && /restore is pending/.test((error as Error).message));
  marker.done();

  const link = fixture(), elsewhere = path.join(link.base, "elsewhere", "conversations");
  mkdirSync(elsewhere, { recursive: true, mode: 0o700 });
  put(path.join(elsewhere, "c1.json"), JSON.stringify(conversation("c1", [message("m1", { runtime: "read-result", internal: true })])));
  symlinkSync(path.join(link.base, "elsewhere"), path.join(link.root, "workspaces", "linked"));
  await assert.rejects(rollbackRuntimeMarkers(link.root), (error: unknown) => error instanceof RollbackError && /regular directory/.test((error as Error).message));
  assert.ok("runtime" in JSON.parse(readFileSync(path.join(elsewhere, "c1.json"), "utf8")).transport.messages[0], "the linked tree was not touched");
  link.done();

  const loose = fixture();
  put(path.join(loose.receipts, "context-delivery.json"), receipt(4, []));
  chmodSync(path.join(loose.receipts, "context-delivery.json"), 0o640);
  await assert.rejects(rollbackRuntimeMarkers(loose.root), (error: unknown) => error instanceof RollbackError && /not private/.test((error as Error).message));
  loose.done();

  const misplaced = fixture();
  put(path.join(misplaced.conversations, "other.json"), JSON.stringify(conversation("c1", [message("m1", { runtime: "read-result", internal: true })])));
  await assert.rejects(rollbackRuntimeMarkers(misplaced.root), (error: unknown) => error instanceof RollbackError && /does not belong/.test((error as Error).message));
  misplaced.done();
});

test("only claim directories and the two receipt temp spellings are cleaned, never other files", async () => {
  const { root, conversations, receipts, done } = fixture();
  const id = "123e4567-e89b-42d3-a456-426614174000";
  put(path.join(receipts, `notes.json.${id}.tmp`), "keep");
  const odd = path.join(root, "activity", "ws1", "conversation-sessions", "not-a-claim-key");
  mkdirSync(odd, { mode: 0o500 });
  put(path.join(conversations, `.c1.json.${id}.tmp`), "{}");
  await rollbackRuntimeMarkers(root);
  assert.equal(readFileSync(path.join(receipts, `notes.json.${id}.tmp`), "utf8"), "keep", "an unrelated temp-shaped file in a claim directory stays");
  assert.throws(() => readFileSync(path.join(conversations, `.c1.json.${id}.tmp`)), /ENOENT/);
  chmodSync(odd, 0o700);
  done();
});
