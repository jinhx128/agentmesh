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

test("derived attachment access is the intersection of every source permission", () => {
  const participant = (id: string) => ({ id, profileId: id, name: id, responsibility: "work", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, configHash: null });
  const attachment = (id: string, members: string[]) => ({ id, conversationId: "c", uploaderParticipantId: "user" as const, name: "x", mimeType: "text/plain", size: 1, contentHash: "a".repeat(64), source: { kind: "upload" as const, attachmentId: id, contentHash: "a".repeat(64) }, permissions: members.map(participantId => ({ participantId, access: "read" as const, revision: 0 })), permissionRevision: 0, createdAt: new Date().toISOString() });
  const value = ConversationSchema.parse({ schemaVersion: 1, id: "c", workspaceId: "ws", title: "t", state: "active", primaryParticipantId: "a", primaryRevision: 0, participants: [participant("a"), participant("b")], historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0,
    attachments: [attachment("private", ["a"]), attachment("public", ["a", "b"]), { ...attachment("summary", ["a", "b"]), source: { kind: "derived", parentAttachmentIds: ["private", "public"], operation: "summary" } }] });
  assert.equal(attachmentAccess(value, "summary", "b"), null);
  assert.equal(attachmentAccess(value, "summary", "a"), "read");
});

test("conversation schema rejects attachment sources from another scope and unsafe relative paths", () => {
  const base = { schemaVersion: 1, id: "c", workspaceId: "ws", title: "t", state: "active", primaryParticipantId: "a", primaryRevision: 0, participants: [{ id: "a", profileId: "a", name: "a", responsibility: "work", enabled: true, joinedSequence: 0, leftSequence: null, sessionEpoch: 1, configHash: null }], historyGrants: [], providerSessionBindings: [], executionRootId: null, executionEpoch: 1, revision: 0 };
  const attachment = { id: "file", conversationId: "other", uploaderParticipantId: "user", name: "x", mimeType: "text/plain", size: 1, contentHash: "a".repeat(64), source: { kind: "upload", attachmentId: "file", contentHash: "a".repeat(64) }, permissions: [], permissionRevision: 0, createdAt: new Date().toISOString() };
  assert.equal(ConversationSchema.safeParse({ ...base, attachments: [attachment] }).success, false);
  assert.equal(ConversationSchema.safeParse({ ...base, attachments: [{ ...attachment, conversationId: "c", source: { kind: "workspace", workspaceId: "ws", executionRootId: null, relativePath: "../../secret", contentHash: "a".repeat(64) } }] }).success, false);
});
