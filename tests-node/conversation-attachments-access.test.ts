import assert from "node:assert/strict";
import test from "node:test";
import { attachmentAccess, attachmentVisibleTo } from "../packages/runtime/src/conversations/attachments.js";
import { ConversationSchema } from "../packages/core/src/index.js";

test("attachment visibility is participant and permission scoped", () => {
  const value = ConversationSchema.parse({ schemaVersion: 1, id: "c", workspaceId: "ws", title: "t", state: "active", primaryParticipantId: "a", primaryRevision: 0,
    participants: [{ id: "a", profileId: "a", name: "A", responsibility: "work", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, configHash: null }, { id: "b", profileId: "b", name: "B", responsibility: "review", enabled: true, joinedSequence: 1, leftSequence: null, sessionEpoch: 1, configHash: null }], historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0,
    attachments: [{ id: "att", conversationId: "c", uploaderParticipantId: "user", name: "x", mimeType: "text/plain", size: 1, contentHash: "a".repeat(64), source: { kind: "upload", attachmentId: "att", contentHash: "a".repeat(64) }, permissions: [{ participantId: "b", access: "read", revision: 0 }], permissionRevision: 0, createdAt: new Date().toISOString() }] });
  assert.equal(attachmentVisibleTo(value, "att", "a"), false); assert.equal(attachmentVisibleTo(value, "att", "b"), true); assert.equal(attachmentAccess(value, "att", "b"), "read"); assert.equal(attachmentAccess(value, "att", "missing"), null);
});
