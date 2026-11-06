import assert from "node:assert/strict";
import test from "node:test";
import { ConversationAttachmentSchema, ConversationSchema } from "../packages/core/src/index.js";

test("attachment metadata is scoped to a conversation and permissions are explicit", () => {
  const attachment = ConversationAttachmentSchema.parse({ id: "att", conversationId: "c", uploaderParticipantId: "user", name: "note.txt", mimeType: "text/plain", size: 4, contentHash: "a".repeat(64), source: { kind: "upload", attachmentId: "att", contentHash: "a".repeat(64) }, permissions: [{ participantId: "p", access: "read", revision: 0 }], permissionRevision: 0, createdAt: new Date().toISOString() });
  assert.equal(attachment.permissions[0].access, "read");
  assert.equal(ConversationSchema.safeParse({ schemaVersion: 1, id: "c", workspaceId: "ws", title: "t", state: "active", primaryParticipantId: "p", primaryRevision: 0, participants: [{ id: "p", profileId: "p", name: "P", responsibility: "work", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, configHash: null }], historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0, attachments: [attachment] }).success, true);
});
