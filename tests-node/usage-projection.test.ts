import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { completeCallRecord, createCallRecord } from "../packages/runtime/src/calls/history.js";
import { summarizeRunUsage } from "../packages/runtime/src/flow/usage-summary.js";

test("usage projection preserves unknown values and keeps private session material out of call records", () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "agentmesh-usage-projection-"));
  try {
    const created = createCallRecord({ workspace, cwd: workspace, agentId: "a", adapter: "codex-cli", promptSource: "inline", promptContent: "hello" });
    const record = completeCallRecord(created, { status: "success", stdout: "answer" });
    const saved = readFileSync(path.join(created.callDir, "call.json"), "utf8");
    assert.equal(record.usage, null);
    assert.equal(record.tokens_in, null);
    assert.doesNotMatch(saved, /provider_session|session_id|access_token/);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
  const empty = summarizeRunUsage({});
  assert.equal(empty.input_coverage, "unknown");
  assert.equal(empty.input_total, null);
});
