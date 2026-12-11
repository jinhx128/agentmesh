import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { rollbackRuntimeMarkers } from "../packages/runtime/src/maintenance/rollback.js";

test("the rollback clears runtime markers and receipt versions an older binary would reject", () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-rollback-")));
  const conversations = path.join(root, "workspaces", "ws1", "conversations"), receipts = path.join(root, "activity", "ws1", "conversation-sessions", "abc");
  mkdirSync(conversations, { recursive: true }); mkdirSync(receipts, { recursive: true });
  writeFileSync(path.join(conversations, "c1.json"), JSON.stringify({ id: "c1", transport: { messages: [
    { id: "m1", text: "read", runtime: "read-result" }, { id: "m2", text: "ordinary" }] } }));
  writeFileSync(path.join(receipts, "context-delivery.json"), JSON.stringify({ schemaVersion: 2, bindingHash: "b".repeat(64), messageIds: ["m1"], materialHashes: [], lastTurnId: "t" }));
  writeFileSync(path.join(receipts, "unrelated.json"), JSON.stringify({ keep: true }));
  const counts = rollbackRuntimeMarkers(root);
  assert.deepEqual(counts, { conversations: 1, messages: 1, receipts: 1, files: 3 });
  const conversation = JSON.parse(readFileSync(path.join(conversations, "c1.json"), "utf8"));
  assert.ok(!("runtime" in conversation.transport.messages[0]), "the marker an older strict schema rejects is gone");
  assert.equal(conversation.transport.messages[1].text, "ordinary");
  const receipt = JSON.parse(readFileSync(path.join(receipts, "context-delivery.json"), "utf8"));
  assert.equal(receipt.schemaVersion, 1, "an older binary reads version 1 receipts");
  assert.deepEqual(JSON.parse(readFileSync(path.join(receipts, "unrelated.json"), "utf8")), { keep: true }, "unrelated files are untouched");
  assert.deepEqual(rollbackRuntimeMarkers(root), { conversations: 0, messages: 0, receipts: 0, files: 3 }, "running it twice changes nothing");
  rmSync(root, { recursive: true, force: true });
});
