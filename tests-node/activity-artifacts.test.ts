import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readActivityArtifact, readActivityArtifactBase64 } from "../packages/runtime/src/service/artifacts.js";
import { completeCallRecord, createCallRecord } from "../packages/runtime/src/calls/history.js";
import { readStudioCall } from "../packages/app-server/src/calls-browser.js";
import { writeFileAtomic } from "../packages/runtime/src/packet/io.js";
import { secureActivityTree } from "../packages/runtime/src/service/activity.js";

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

test("legacy studio call detail returns complete stderr when full is requested", () => {
  const workspace = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-legacy-call-full-")));
  try {
    const call = createCallRecord({ workspace, cwd: workspace, agentId: "a", adapter: "command", promptSource: "inline", promptContent: "ask" });
    const stderr = "e".repeat(40_000) + "STDERR_TAIL_MARKER";
    completeCallRecord(call, { status: "success", stdout: "ok", stderr });
    const preview = readStudioCall(call.record.id, { cwd: workspace });
    assert.equal(preview.stderr.truncated, true);
    const full = readStudioCall(call.record.id, { cwd: workspace, full: true });
    assert.equal(full.stderr.truncated, false);
    assert.equal(full.stderr.content, stderr);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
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

test("legacy studio call full output is still bounded to 32 MiB", () => {
  const workspace = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-legacy-call-limit-")));
  try {
    const call = createCallRecord({ workspace, cwd: workspace, agentId: "a", adapter: "command", promptSource: "inline", promptContent: "ask" });
    const limit = 32 * 1024 * 1024;
    writeFileSync(path.join(call.callDir, "stderr.txt"), Buffer.alloc(limit + 16, 72));
    const full = readStudioCall(call.record.id, { cwd: workspace, full: true });
    assert.equal(full.stderr.truncated, true);
    assert.equal(full.stderr.content.length, limit);
    assert.ok(full.stderr.content.startsWith("HHHH"));
  } finally { rmSync(workspace, { recursive: true, force: true }); }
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
