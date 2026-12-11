import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RollbackError, rollbackRuntimeMarkers } from "../packages/runtime/src/maintenance/rollback.js";

const fixture = () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-rollback-")));
  const conversations = path.join(root, "workspaces", "ws1", "conversations"), receipts = path.join(root, "activity", "ws1", "conversation-sessions", "abc");
  mkdirSync(conversations, { recursive: true }); mkdirSync(receipts, { recursive: true });
  return { root, conversations, receipts };
};

test("the rollback clears runtime markers and receipt versions an older binary would reject", () => {
  const { root, conversations, receipts } = fixture();
  writeFileSync(path.join(conversations, "c1.json"), JSON.stringify({ id: "c1", transport: { messages: [
    { id: "m1", text: "read", runtime: "read-result" }, { id: "m2", text: "ordinary" }] } }));
  writeFileSync(path.join(receipts, "context-delivery.json"), JSON.stringify({ schemaVersion: 3, bindingHash: "b".repeat(64), messageIds: ["m1"], materialHashes: [], lastTurnId: "t" }));
  writeFileSync(path.join(receipts, "unrelated.json"), JSON.stringify({ keep: true }));
  const counts = rollbackRuntimeMarkers(root);
  assert.deepEqual(counts, { conversations: 1, messages: 1, receipts: 1, files: 2 });
  const conversation = JSON.parse(readFileSync(path.join(conversations, "c1.json"), "utf8"));
  assert.ok(!("runtime" in conversation.transport.messages[0]), "the marker an older strict schema rejects is gone");
  assert.equal(conversation.transport.messages[1].text, "ordinary");
  const receipt = JSON.parse(readFileSync(path.join(receipts, "context-delivery.json"), "utf8"));
  assert.equal(receipt.schemaVersion, 1, "an older binary reads version 1 receipts");
  assert.deepEqual(receipt.messageIds, ["m1"]);
  assert.deepEqual(JSON.parse(readFileSync(path.join(receipts, "unrelated.json"), "utf8")), { keep: true }, "unrelated files are untouched");
  assert.deepEqual(rollbackRuntimeMarkers(root), { conversations: 0, messages: 0, receipts: 0, files: 2 }, "running it twice changes nothing");
  rmSync(root, { recursive: true, force: true });
});

test("the rollback changes only conversation and receipt locations, never look-alike files elsewhere", () => {
  const { root, conversations, receipts } = fixture();
  const evidence = path.join(root, "activity", "ws1", "calls", "example");
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, "evidence.json"), JSON.stringify({ transport: { messages: [{ id: "m", runtime: "read-result" }] } }));
  writeFileSync(path.join(root, "workspaces", "ws1", "conversations", "notes.json.bak"), JSON.stringify({ transport: { messages: [{ runtime: "read-result" }] } }));
  assert.deepEqual(rollbackRuntimeMarkers(root), { conversations: 0, messages: 0, receipts: 0, files: 0 }, "look-alike JSON is not a target");
  assert.equal(JSON.parse(readFileSync(path.join(evidence, "evidence.json"), "utf8")).transport.messages[0].runtime, "read-result");
  rmSync(root, { recursive: true, force: true });
  void conversations; void receipts;
});

test("an unreadable target stops the rollback and names the file", () => {
  const { root, receipts } = fixture();
  const file = path.join(receipts, "context-delivery.json");
  writeFileSync(file, JSON.stringify({ schemaVersion: 2, bindingHash: "b".repeat(64), messageIds: [] }));
  chmodSync(file, 0o000);
  try {
    assert.throws(() => rollbackRuntimeMarkers(root), (error: unknown) => error instanceof RollbackError && error.file === file && /cannot read/.test((error as Error).message));
  } finally { chmodSync(file, 0o600); rmSync(root, { recursive: true, force: true }); }
});

test("an interrupted write leaves no temporary file an older binary would reject", () => {
  const { root, conversations } = fixture();
  const leftover = path.join(conversations, ".c1.json.123e4567-e89b-42d3-a456-426614174000.tmp");
  writeFileSync(leftover, "{}");
  rollbackRuntimeMarkers(root);
  assert.throws(() => readFileSync(leftover), /ENOENT/, "the stale write temp is removed");
  rmSync(root, { recursive: true, force: true });
});
