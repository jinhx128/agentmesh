import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConversationAttachmentStore } from "../packages/runtime/src/conversations/attachment-store.js";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { createConversationAttachmentApi } from "../packages/runtime/src/conversations/attachment-api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
test("attachment upload resumes by offset, verifies actual bytes and rejects conflicting replay", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-upload-")));
    mkdirSync(path.join(root, "authority"), { mode: 0o700 });
    try {
        const store = new ConversationAttachmentStore(path.join(root, "authority"));
        const init = await store.begin("w", "c", { requestId: "request", name: "中文.txt", mimeType: "text/plain", size: 6 });
        assert.equal((await store.chunk("w", "c", init.id, 0, Buffer.from("abc"))).offset, 3);
        assert.equal((await store.chunk("w", "c", init.id, 0, Buffer.from("abc"))).offset, 3);
        await assert.rejects(store.chunk("w", "c", init.id, 0, Buffer.from("xxx")), /CONFLICT/);
        const resumed = await new ConversationAttachmentStore(path.join(root, "authority")).status("w", "c", init.id);
        assert.equal(resumed.offset, 3);
        await store.chunk("w", "c", init.id, 3, Buffer.from("def"));
        const completed = await store.complete("w", "c", init.id);
        assert.equal(completed.size, 6);
        assert.equal((await store.read("w", "c", init.id)).toString(), "abcdef");
        assert.equal((await store.complete("w", "c", init.id)).contentHash, completed.contentHash);
        await assert.rejects(store.status("w", "other", init.id), /NOT_FOUND/);
    }
    finally {
        rmSync(root, { recursive: true, force: true });
    }
});
test("cancelled or incomplete uploads never become usable attachments and request identity cannot change size", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-upload-cancel-")));
    mkdirSync(path.join(root, "authority"), { mode: 0o700 });
    try {
        const store = new ConversationAttachmentStore(path.join(root, "authority"));
        const input = { requestId: "r", name: "file.bin", mimeType: "application/octet-stream", size: 8 }, u = await store.begin("w", "c", input);
        await assert.rejects(store.complete("w", "c", u.id), /INCOMPLETE/);
        await assert.rejects(store.begin("w", "c", { ...input, size: 9 }), /CONFLICT/);
        await store.cancel("w", "c", u.id);
        await assert.rejects(store.chunk("w", "c", u.id, 0, Buffer.from("a")), /CANCELLED/);
        await assert.rejects(store.read("w", "c", u.id), /NOT_READY/);
    }
    finally {
        rmSync(root, { recursive: true, force: true });
    }
});
test("HTTP and public SDK transfer actual bytes, keep permissions scoped and make completion idempotent", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-upload-http-"))), workspace = path.join(root, "workspace");
    mkdirSync(workspace);
    const api = createConversationApi({ root: path.join(root, "client-v1") }), attachments = createConversationAttachmentApi(api), service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: async (req, res, context) => await attachments.handle(req, res) || await api.handle(req, res, context), onStart: api.start, onStop: api.stop });
    try {
        const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), created = await client.create({ workspaceId: ws.id, title: "files", mode: "team", primaryParticipantIndex: 0, participants: ["A", "B"].map(name => ({ profileId: "p", name, responsibility: "work" })) }), c = created.conversationId, value = await client.show(ws.id, c), [a, b] = value.participants;
        const bytes = Buffer.from("hello from a real upload"), input = { name: "notes.txt", mimeType: "text/plain", bytes, requestId: "same-file" };
        const first = await client.uploadAttachment(ws.id, c, input, [{ participantId: a.id, access: "read" }]);
        const duplicate = await client.uploadAttachment(ws.id, c, input, [{ participantId: a.id, access: "read" }]);
        assert.equal(first.attachment.id, duplicate.attachment.id);
        await assert.rejects(client.uploadAttachment(ws.id, c, { ...input, bytes: Buffer.alloc(bytes.length, 120) }, [{ participantId: a.id, access: "read" }]), /CONFLICT/);
        assert.equal((await client.show(ws.id, c)).attachments!.length, 1);
        assert.equal(Buffer.from(await client.downloadAttachment(ws.id, c, first.attachment.id, a.id)).toString(), bytes.toString());
        await assert.rejects(client.downloadAttachment(ws.id, c, first.attachment.id, b.id), /SCOPE_DENIED/);
        const command = { kind: "send" as const, text: "See the attachment", participantIds: [a.id], attachmentIds: [first.attachment.id] };
        const sent = await client.command(ws.id, c, command, "send-file"), again = await client.command(ws.id, c, command, "send-file");
        assert.equal(sent.messageId, again.messageId);
        assert.equal((await client.messages(ws.id, c)).messages.length, 1);
        await assert.rejects(client.command(ws.id, c, { ...command, participantIds: [b.id] }, "send-denied"), /SCOPE_DENIED/);
        await service.close();
        const reopened = createConversationApi({ root: path.join(root, "client-v1") }), reopenedAttachments = createConversationAttachmentApi(reopened), second = await runRuntimeService({ directory: path.join(root, "runtime"), handler: async (req, res, context) => await reopenedAttachments.handle(req, res) || await reopened.handle(req, res, context), onStart: reopened.start, onStop: reopened.stop });
        try {
            const after = new ConversationClient(second.endpoint);
            assert.equal(Buffer.from(await after.downloadAttachment(ws.id, c, first.attachment.id, a.id)).toString(), bytes.toString());
            assert.equal((await after.show(ws.id, c)).transport?.queue.frozen, true);
        }
        finally {
            await second.close();
        }
    }
    finally {
        await service.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("upload initialization recovers an empty orphan and preserves unknown nonempty bytes", async () => {
  const { unlinkSync, writeFileSync, readFileSync } = await import("node:fs");
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-upload-init-crash-"))), authority = path.join(root, "authority"); mkdirSync(authority, { mode: 0o700 });
  try {
    const store = new ConversationAttachmentStore(authority), input = { requestId: "r", name: "notes", mimeType: "text/plain", size: 3 };
    const first = await store.begin("w", "c", input), directory = path.join(authority, "activity", "attachments", "w", "c", first.id);
    unlinkSync(path.join(directory, "upload.json"));
    assert.deepEqual(await store.begin("w", "c", input), first);
    unlinkSync(path.join(directory, "upload.json"));
    writeFileSync(path.join(directory, "bytes.part"), "unknown");
    await assert.rejects(store.begin("w", "c", input), /UPLOAD_INITIALIZATION_UNKNOWN/);
    assert.equal(readFileSync(path.join(directory, "bytes.part"), "utf8"), "unknown");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("attachment completion verifies the declared source content before promoting bytes", async () => {
  const { createHash } = await import("node:crypto");
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-upload-source-"))), authority = path.join(root, "authority"); mkdirSync(authority, { mode: 0o700 });
  try {
    const store = new ConversationAttachmentStore(authority), contentHash = createHash("sha256").update("abc").digest("hex");
    const upload = await store.begin("w", "c", { requestId: "source", name: "notes", mimeType: "text/plain", size: 3, contentHash } as any);
    await store.chunk("w", "c", upload.id, 0, Buffer.from("abd"));
    await assert.rejects(store.complete("w", "c", upload.id), /UPLOAD_HASH_MISMATCH/);
    assert.equal((await store.status("w", "c", upload.id)).state, "open");
    await assert.rejects(store.read("w", "c", upload.id), /NOT_READY/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
