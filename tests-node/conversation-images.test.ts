import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConversationAttachmentStore } from "../packages/runtime/src/conversations/attachment-store.js";
import { conversationMaterials } from "../packages/runtime/src/conversations/materials.js";
import { attachConversationImages, conversationImageBatch, prepareImagePreview, reapConversationImageInputs } from "../packages/runtime/src/conversations/image-input.js";
import { fileDigest } from "../packages/runtime/src/workspaces/files.js";
import { InvocationResourcePermits } from "../packages/runtime/src/invocations/resource-permits.js";
import sharp from "sharp";
import { randomBytes } from "node:crypto";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rZkAAAAASUVORK5CYII=", "base64");
test("invalid or oversized originals fail explicitly; an optimized animation is identified as a first-frame preview", async () => {
  await assert.rejects(prepareImagePreview(Buffer.alloc(32 * 1024 * 1024 + 1), 'image/png'), /IMAGE_INPUT_ORIGINAL_TOO_LARGE/);
  await assert.rejects(prepareImagePreview(Buffer.from('not decodable'), 'image/png'), /IMAGE_INPUT_PREVIEW_FAILED/);
  const animated = await sharp(Buffer.from([255, 0, 0, 0, 0, 255]), { raw: { width: 1, height: 2, channels: 3, pageHeight: 1 } }).gif({ delay: [100, 100] }).toBuffer();
  const preview = await prepareImagePreview(animated, 'image/gif');
  assert.equal(preview.firstFrameOnly, true);
  assert.equal((await sharp(Buffer.from(preview.image.data, 'base64')).metadata()).height, 1);
});
test("a large original survives upload unchanged while all eight bounded copies fit the same model turn", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-large-image-")));
  try {
    const store = new ConversationAttachmentStore(root), size = 1600;
    const bytes = await sharp(randomBytes(size * size * 3), { raw: { width: size, height: size, channels: 3 } }).png().toBuffer();
    assert.ok(bytes.length > 5 * 1024 * 1024);
    const upload = await store.begin("w", "c", { requestId: "large", name: "desktop.png", mimeType: "image/png", size: bytes.length });
    for (let at = 0; at < bytes.length; at += 128 * 1024) await store.chunk("w", "c", upload.id, at, bytes.subarray(at, at + 128 * 1024));
    const completed = await store.complete("w", "c", upload.id);
    const value: any = { id: "c", workspaceId: "w", participants: [{ id: "a", enabled: true, sessionEpoch: 1 }], attachments: [{ ...completed, conversationId: "c", source: { kind: "upload" }, permissions: [{ participantId: "a", epoch: 1, access: "read" }] }] };
    const context: any = { messages: [{ attachmentIds: [upload.id] }] };
    assert.deepEqual(await conversationMaterials({ root } as any, value, "b", context), []);
    const [material] = await conversationMaterials({ root } as any, value, "a", context);
    const preview = Buffer.from(material.image!.data, "base64"), meta = await sharp(preview).metadata();
    assert.equal(material.image!.mimeType, `image/${meta.format}`);
    assert.equal(meta.width, size); assert.equal(meta.height, size);
    assert.ok(preview.length <= 2 * 1024 * 1024); assert.deepEqual(await store.read("w", "c", upload.id), bytes);
    assert.equal(conversationImageBatch(Array.from({ length: 8 }, (_, i) => ({ ...material, id: String(i) })), []).materials.length, 8);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("nine historical images are delivered in bounded batches with the current request first", () => {
  const pending = Array.from({ length: 9 }, (_, index) => ({ id: String(index), name: `${index}.png`, status: "IMAGE_PROVIDED", image: { mimeType: "image/png" as const, data: png.toString("base64") } }));
  const first = conversationImageBatch(pending, ["8"]);
  assert.equal(first.materials.length, 8); assert.ok(first.materials.some(item => item.id === "8"));
  assert.equal(first.deferred.length, 1); assert.equal("image" in first.deferred[0], false);
  const delivered = new Set(first.materials.map(item => item.id)), next = conversationImageBatch(pending.filter(item => !delivered.has(item.id)), []);
  assert.equal(next.materials.length, 1); assert.equal(next.deferred.length, 0);
  assert.equal(new Set([...first.materials, ...next.materials].map(item => item.id)).size, 9);
});

test("durable image staging survives unknown spawn and is reaped after confirmed permit release", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-image-reap-"))), activity = path.join(root, "activity"), binding = path.join(activity, "w", "conversation-sessions", "a".repeat(64));
  mkdirSync(binding, { recursive: true, mode: 0o700 }); mkdirSync(path.join(activity, "control-permits"), { mode: 0o700 });
  const original: any = { adapterId: "codex-cli", command: ["codex", "exec", "-"], stdin: "describe" };
  const media = attachConversationImages("codex-cli", original, [{ mimeType: "image/png", data: png.toString("base64") }], binding);
  const staged = media.invocation.command[media.invocation.command.indexOf("--image") + 1];
  try {
    const permits = new InvocationResourcePermits({ directory: path.join(activity, "control-permits") }), permit = await permits.acquire([root]);
    media.registerPermit(permit.id); await permit.prepareSpawn();
    assert.equal(await reapConversationImageInputs(activity), 0); assert.equal(existsSync(staged), true, "unknown startup cannot delete image bytes");
    await permit.releaseUnspawned(); // This test launcher knows it never spawned.
    assert.equal(await reapConversationImageInputs(activity), 1); assert.equal(existsSync(staged), false);
    assert.equal(await reapConversationImageInputs(activity), 0, "restarted collector is idempotent");
  } finally { media.cleanup(); rmSync(root, { recursive: true, force: true }); }
});
test("workspace image references provide complete bytes beyond the text preview limit", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-image-reference-"))), workspace = path.join(root, "workspace");
  mkdirSync(workspace); const bytes = Buffer.concat([png, Buffer.alloc(96 * 1024)]); writeFileSync(path.join(workspace, "image.png"), bytes);
  const stat = statSync(workspace), store: any = { root: path.join(root, "authority"), listClientWorkspaces: () => [{ id: "w", path: workspace, label: "w", dev: stat.dev, ino: stat.ino }] };
  const value: any = { id: "c", workspaceId: "w", executionRootId: "source:w", participants: [{ id: "a", enabled: true, sessionEpoch: 1 }], attachments: [{
    id: "image", conversationId: "c", name: "image.png", mimeType: "image/png", size: bytes.length, contentHash: fileDigest(bytes),
    source: { kind: "workspace", workspaceId: "w", executionRootId: "source:w", relativePath: "image.png" }, permissions: [{ participantId: "a", epoch: 1, access: "read" }],
  }] };
  try {
    const [material] = await conversationMaterials(store, value, "a", { messages: [{ attachmentIds: ["image"] }] } as any);
    assert.equal(material.status, "IMAGE_PROVIDED"); assert.deepEqual(Buffer.from(material.image!.data, "base64"), bytes);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("authorized image attachments supply actual image bytes while denied members receive no metadata", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-image-material-"))), authority = path.join(root, "authority");
  mkdirSync(authority, { mode: 0o700 });
  const store = new ConversationAttachmentStore(authority);
  try {
    const upload = await store.begin("w", "c", { requestId: "image", name: "screenshot.png", mimeType: "image/png", size: png.length });
    await store.chunk("w", "c", upload.id, 0, png);
    const completed = await store.complete("w", "c", upload.id);
    const value: any = { id: "c", workspaceId: "w", participants: ["a", "b"].map(id => ({ id, enabled: true, sessionEpoch: 1 })),
      attachments: [{ id: upload.id, conversationId: "c", name: "screenshot.png", mimeType: "image/png", size: png.length, contentHash: completed.contentHash,
        source: { kind: "upload" }, permissions: [{ participantId: "a", epoch: 1, access: "read" }] }] };
    const context: any = { messages: [{ attachmentIds: [upload.id] }] };
    const materials: any[] = await conversationMaterials({ root: authority } as any, value, "a", context);
    assert.equal(materials[0].status, "IMAGE_PROVIDED");
    assert.equal(materials[0].image.mimeType, "image/png");
    assert.deepEqual(Buffer.from(materials[0].image.data, "base64"), png);
    assert.deepEqual(await conversationMaterials({ root: authority } as any, value, "b", context), []);
    value.attachments[0].mimeType = "application/octet-stream";
    assert.equal((await conversationMaterials({ root: authority } as any, value, "a", context) as any[])[0].status, "IMAGE_PROVIDED", "native file drops may not provide a MIME type");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const toolId of ["claude-code-cli", "codex-cli", "opencode-cli", "antigravity-cli"]) test(`${toolId} carries images as native structured input and releases only its staged copy`, () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-image-input-")));
  const original: any = { adapterId: toolId, command: [toolId, "run", toolId === "opencode-cli" ? "describe image" : "-"], stdin: toolId === "antigravity-cli" ? JSON.stringify({ prompt: "describe image" }) : "describe image", captureStdout: true, nonInteractive: true };
  const image = { mimeType: "image/png" as const, data: png.toString("base64") };
  try {
    const prepared = attachConversationImages(toolId, original, [image], root);
    let file: string | undefined;
    if (toolId === "claude-code-cli") {
      assert.ok(prepared.invocation.command.includes("--input-format"));
      const input = JSON.parse(prepared.invocation.stdin!);
      assert.equal(input.message.content[0].text, "describe image");
      assert.deepEqual(Buffer.from(input.message.content[1].source.data, "base64"), png);
    } else if (toolId === "antigravity-cli") assert.deepEqual(JSON.parse(prepared.invocation.stdin!).images, [image]);
    else {
      file = prepared.invocation.command[prepared.invocation.command.indexOf(toolId === "codex-cli" ? "--image" : "--file") + 1];
      assert.deepEqual(readFileSync(file), png);
      assert.ok(file.startsWith(root + path.sep));
      assert.equal(prepared.invocation.command.at(-1), original.command.at(-1));
    }
    assert.equal(original.command.length, 3);
    prepared.cleanup(); if (file) assert.equal(existsSync(file), false);
    assert.throws(() => attachConversationImages(toolId, original, [{ ...image, data: Buffer.from("fake image").toString("base64") }], root), /IMAGE_INPUT_INVALID/);
    assert.throws(() => attachConversationImages(toolId, original, Array(9).fill(image), root), /IMAGE_INPUT_TOO_LARGE/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("already delivered text materials do not consume the next turn's new-file budget", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-material-budget-"))), authority = path.join(root, "authority");
  mkdirSync(authority, { mode: 0o700 }); const store = new ConversationAttachmentStore(authority);
  try {
    const attachments: any[] = [];
    for (const [index, content] of [Buffer.alloc(64 * 1024, 65), Buffer.from("new-file-body")].entries()) {
      const upload = await store.begin("w", "c", { requestId: `text-${index}`, name: `${index}.txt`, mimeType: "text/plain", size: content.length });
      await store.chunk("w", "c", upload.id, 0, content); const completed = await store.complete("w", "c", upload.id);
      attachments.push({ ...completed, id: upload.id, conversationId: "c", source: { kind: "upload" }, permissions: [{ participantId: "a", epoch: 1, access: "read" }] });
    }
    const value: any = { id: "c", workspaceId: "w", participants: [{ id: "a", enabled: true, sessionEpoch: 1 }], attachments };
    const prior = await conversationMaterials({ root: authority } as any, value, "a", { messages: [{ attachmentIds: [attachments[0].id] }] } as any);
    const next = await conversationMaterials({ root: authority } as any, value, "a", { messages: [{ attachmentIds: attachments.map(a => a.id) }] } as any, material => JSON.stringify(material) === JSON.stringify(prior[0]));
    assert.equal(next.length, 1); assert.equal(next[0].text, "new-file-body"); assert.equal(next[0].truncated, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
