import test from "node:test";
import assert from "node:assert/strict";
import { cliFailureDetail } from "../packages/runtime/src/conversations/cli-error.js";

const extract = (tool: string, record: unknown, stderr = "") => cliFailureDetail(tool, { stdout: JSON.stringify(record), stderr, exitCode: 1 });
test("native errors preserve the actual provider wording and distinguish per-tool envelopes", () => {
  assert.equal(extract("opencode-cli", { type: "error", error: { status: 403, response: { body: JSON.stringify({ error: { message: "本周期的配额已用完" }, request: "PRIVATE_INPUT" }) } } }), "HTTP 403 · 本周期的配额已用完");
  assert.equal(extract("codex-cli", { type: "turn.failed", error: { message: "model is no longer available" } }), "model is no longer available");
  assert.equal(extract("claude-code-cli", { type: "result", is_error: true, errors: ["Rate limit reached", "Try after 08:00"] }), "Rate limit reached；Try after 08:00");
  assert.equal(extract("antigravity-cli", { event: "rpc_error", message: "Daily request limit reached" }, "AGY_ACP_PROVIDER_ERROR"), "Daily request limit reached");
});
test("diagnostics select the failure line, redact credentials before truncation and exclude replies, dumps and stack frames", () => {
  const output = { stdout: '{"type":"text","part":{"text":"private model output"}}', stderr: 'DEBUG prompt PRIVATE_INPUT\nError: DNS ENOTFOUND https://alice:private@models.test/api?key=secret Authorization: Bearer unknown-credential x-api-key=my-api-key PRIVATE_VALUE\n    at stack (hidden.js:12)', exitCode: 1 };
  const detail = cliFailureDetail("opencode-cli", output, { MODEL_TOKEN: "PRIVATE_VALUE" });
  assert.match(detail!, /DNS ENOTFOUND https:\/\/models\.test/);
  assert.doesNotMatch(detail!, /private|secret|credential|my-api-key|PRIVATE|stack/);
  assert.equal(extract("claude-code-cli", { type: "result", is_error: false, result: "error from the conversation" }), undefined);
  assert.equal(extract("codex-cli", {}, '{"request":{"input":"private"}}'), undefined);
  assert.equal(cliFailureDetail("codex-cli", { stdout:"", stderr:"Permission denied", exitCode:1 }), "Permission denied");
  assert.equal(cliFailureDetail("codex-cli", { stdout:"", stderr:"debug-only", exitCode:0 }), undefined);
  assert.equal(extract("codex-cli", { type:"error", message:"x".repeat(800) })!.length, 500);
});

test("JSON stderr exposes only the diagnostic, and a recovered retry never explains a later validation failure", () => {
  const lines = [JSON.stringify({ type: "error", message: "retrying after disconnect" }), JSON.stringify({ type: "turn.completed" })];
  assert.equal(cliFailureDetail("codex-cli", { stdout: lines.join("\n"), stderr: "", exitCode: 0 }), undefined);
  const stderr = JSON.stringify({level:"error", msg:"cannot reach host request body: {\"messages\":[\"private\"]}", headers:{cookie:"private"}});
  assert.equal(cliFailureDetail("opencode-cli", {stdout:"", stderr, exitCode:1}), "cannot reach host");
});
