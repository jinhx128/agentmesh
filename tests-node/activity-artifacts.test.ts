import assert from "node:assert/strict";
import { chmodSync, closeSync, copyFileSync, mkdtempSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { prepareActivityArtifactRevealPath, publishRevealCopy, readActivityArtifact, readActivityArtifactBase64, readActivityAttachmentPreview } from "../packages/runtime/src/service/artifacts.js";
import { writeFileAtomic } from "../packages/runtime/src/packet/io.js";
import { secureActivityTree } from "../packages/runtime/src/service/activity.js";
import { MAX_ATTACHMENT_FILE_BYTES, MAX_ATTACHMENT_TOTAL_BYTES } from "../packages/runtime/src/attachments.js";

test("activity artifacts return a bounded preview by default and full stderr on request", () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-activity-artifact-")));
  try {
    const dir = path.join(root, "calls", "call-1");
    mkdirSync(path.join(root, "calls"), { mode: 0o700 });
    mkdirSync(dir, { mode: 0o700 });
    const text = "x".repeat(300 * 1024) + "END_OF_LARGE_STDERR";
    writeFileSync(path.join(dir, "stderr.txt"), text, { mode: 0o600 });
    const preview = readActivityArtifact(root, "call", "call-1", "stderr.txt");
    assert.equal(preview.truncated, true);
    assert.equal(preview.text.length <= 256 * 1024, true);
    const full = readActivityArtifact(root, "call", "call-1", "stderr.txt", { full: true });
    assert.equal(full.truncated, false);
    assert.equal(full.size, Buffer.byteLength(text));
    assert.equal(full.text, text);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("staged call attachments can be read as base64 previews without escaping the record directory", () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-activity-attachment-")));
  try {
    const dir = path.join(root, "calls", "call-1", "attachments");
    mkdirSync(path.join(root, "calls"), { mode: 0o700 });
    mkdirSync(path.join(root, "calls", "call-1"), { mode: 0o700 });
    mkdirSync(dir, { mode: 0o700 });
    const bytes = Buffer.from("RIFF....WEBP-image-bytes");
    writeFileSync(path.join(dir, "7.webp"), bytes, { mode: 0o600 });
    const preview = readActivityArtifactBase64(root, "call", "call-1", "attachments/7.webp");
    assert.equal(preview.data, bytes.toString("base64"));
    assert.equal(preview.mimeType, "image/webp");
    assert.equal(preview.size, bytes.length);
    assert.equal(preview.truncated, false);
    const sniffed = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    writeFileSync(path.join(dir, "screenshot"), sniffed, { mode: 0o600 });
    assert.equal(readActivityArtifactBase64(root, "call", "call-1", "attachments/screenshot").mimeType, "image/png");
    assert.throws(() => readActivityArtifactBase64(root, "call", "call-1", "../call-2/attachments/7.webp"), /INVALID_ARTIFACT/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("staged record attachments preview text, spreadsheets and documents like conversation files", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-activity-preview-")));
  try {
    const dir = path.join(root, "runs", "run-1", "attachments");
    mkdirSync(path.join(root, "runs"), { mode: 0o700 });
    mkdirSync(path.join(root, "runs", "run-1"), { mode: 0o700 });
    mkdirSync(dir, { mode: 0o700 });
    copyFileSync("tests-node/fixtures/documents/sales-preview.xlsx", path.join(dir, "sales-preview.xlsx"));
    chmodSync(path.join(dir, "sales-preview.xlsx"), 0o600);
    writeFileSync(path.join(dir, "notes.md"), "# 标题\n\n正文", { mode: 0o600 });
    const sheet = await readActivityAttachmentPreview(root, "run", "run-1", "attachments/sales-preview.xlsx", { name: "sales-preview.xlsx", mimeType: "application/octet-stream" });
    assert.equal(sheet.mimeType, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    assert.equal(sheet.binary, true);
    assert.match(sheet.text!, /## 销售数据/);
    assert.match(sheet.text!, /ORD-001/);
    const markdown = await readActivityAttachmentPreview(root, "run", "run-1", "attachments/notes.md", { name: "notes.md", mimeType: "text/markdown" });
    assert.equal(markdown.text, "# 标题\n\n正文");
    assert.equal(markdown.truncated, false);
    await assert.rejects(() => readActivityAttachmentPreview(root, "run", "run-1", "../other/attachments/x"), /INVALID_ARTIFACT/);
    const revealed = prepareActivityArtifactRevealPath(root, "run", "run-1", "attachments/notes.md");
    assert.notEqual(path.dirname(revealed), dir, "reveal copies stay outside the private authority tree so Finder metadata cannot break storage validation");
    assert.equal(path.basename(revealed), "notes.md");
    assert.equal(readFileSync(revealed, "utf8"), "# 标题\n\n正文");
    assert.equal(statSync(revealed).mode & 0o077, 0, "revealed copies stay private to the current user");
    assert.throws(() => prepareActivityArtifactRevealPath(root, "run", "run-1", "../other/attachments/x"), /INVALID_ARTIFACT/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("repeated reveal keeps user-edited copies and never leaves partial copies", () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-activity-reveal-")));
  try {
    const dir = path.join(root, "runs", "run-reveal", "attachments");
    mkdirSync(path.join(root, "runs"), { mode: 0o700 });
    mkdirSync(path.join(root, "runs", "run-reveal"), { mode: 0o700 });
    mkdirSync(dir, { mode: 0o700 });
    const original = "原始内容\n", edited = "用户修改后的内容\n";
    writeFileSync(path.join(dir, "notes.md"), original, { mode: 0o600 });
    const first = prepareActivityArtifactRevealPath(root, "run", "run-reveal", "attachments/notes.md");
    assert.equal(path.basename(first), "notes.md");
    assert.equal(readFileSync(first, "utf8"), original);
    writeFileSync(first, edited);
    const second = prepareActivityArtifactRevealPath(root, "run", "run-reveal", "attachments/notes.md");
    assert.notEqual(second, first, "an edited reveal copy is not overwritten");
    assert.equal(readFileSync(first, "utf8"), edited, "the user's edited copy stays intact");
    assert.equal(readFileSync(second, "utf8"), original, "the repeat reveal gets an intact source copy");
    assert.match(path.basename(second), /^notes-[0-9a-f]{8}\.md$/);
    assert.equal(prepareActivityArtifactRevealPath(root, "run", "run-reveal", "attachments/notes.md"), second, "identical content reuses the content-addressed copy");
    assert.deepEqual(readdirSync(path.dirname(second)).filter(name => name.startsWith(".copy-")), [], "temporary copies are cleaned up");
    assert.equal(readdirSync(dir).includes(".DS_Store"), false, "Finder metadata never appears in private storage");
    writeFileSync(path.join(dir, "notes.md"), "更新后的附件\n", { mode: 0o600 });
    const changed = prepareActivityArtifactRevealPath(root, "run", "run-reveal", "attachments/notes.md");
    assert.notEqual(changed, first);
    assert.notEqual(changed, second);
    assert.equal(readFileSync(changed, "utf8"), "更新后的附件\n");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("only the exact CLI call envelope is unwrapped, preserving business JSON output", async () => {
  const { unwrapCallOutput } = await import("../apps/studio-web/src/features/workspaces/WorkspaceActivityRecords.js");
  const envelope = JSON.stringify({ schema_version: 2, call_id: "call-1", status: "success", result_status: "completed", exit_code: 0, output: "answer", stderr: "" });
  assert.equal(unwrapCallOutput(envelope), "answer");
  const business = JSON.stringify({ schema_version: 1, call_id: "biz-1", output: "keep", name: "dataset", items: [1, 2] });
  assert.equal(unwrapCallOutput(business), business);
  const partial = JSON.stringify({ schema_version: 2, output: "keep", summary: "business" });
  assert.equal(unwrapCallOutput(partial), partial);
});

test("AgentMesh atomically written and agent-produced activity artifacts stay private", () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-private-activity-")));
  try {
    const runDir = path.join(root, "runs", "demo"), prompts = path.join(runDir, "prompts");
    mkdirSync(prompts, { recursive: true, mode: 0o755 });
    const atomic = path.join(runDir, "request.md"), agentWritten = path.join(runDir, "execute.md");
    writeFileAtomic(atomic, "request");
    writeFileSync(agentWritten, "agent output", { mode: 0o644 });
    chmodSync(prompts, 0o755);
    assert.equal(statSync(atomic).mode & 0o777, 0o600);
    assert.equal(statSync(agentWritten).mode & 0o777, 0o644);
    secureActivityTree(runDir);
    for (const directory of [runDir, prompts]) assert.equal(statSync(directory).mode & 0o777, 0o700);
    for (const file of [atomic, agentWritten]) assert.equal(statSync(file).mode & 0o777, 0o600);
    symlinkSync(atomic, path.join(runDir, "alias"));
    assert.throws(() => secureActivityTree(runDir), /UNSAFE_ACTIVITY_ARTIFACT/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("reveal copy rejects a source shortened before the expected length and leaves no partial file", () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-activity-short-read-")));
  try {
    const source = path.join(root, "source.md"), targetDir = path.join(root, "target");
    writeFileSync(source, "ab", { mode: 0o600 });
    mkdirSync(targetDir, { mode: 0o700 });
    const fd = openSync(source, "r");
    try {
      assert.throws(() => publishRevealCopy(fd, 5, targetDir, "source.md"), /INVALID_ARTIFACT/);
    } finally { closeSync(fd); }
    assert.deepEqual(readdirSync(targetDir), [], "no partial copy or temporary file remains");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("attachment input limits stay bounded at 32 MiB per file and 256 MiB total", () => {
  assert.equal(MAX_ATTACHMENT_FILE_BYTES, 32 * 1024 * 1024);
  assert.equal(MAX_ATTACHMENT_TOTAL_BYTES, 256 * 1024 * 1024);
});
