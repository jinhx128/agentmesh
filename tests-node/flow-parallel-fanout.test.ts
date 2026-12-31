import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createFlowRun, dispatchFlowStage } from "../packages/runtime/src/flow/index.js";
import { defaultExecutionPolicy } from "../packages/runtime/src/flow/execution-policy.js";
import { loadStatus, saveStatus } from "../packages/runtime/src/packet/io.js";
import { InvocationPermitError, InvocationResourcePermits } from "../packages/runtime/src/invocations/resource-permits.js";
import { agentCallPermitError, runAgentCallAsync } from "../packages/runtime/src/adapters.js";
import { writeExecutable } from "./helpers/write-side-runtime.js";

function readerScript(name: string, other: string, mode: "barrier" | "write-check" | "log-wait") {
  return `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (!args.includes("--permission-mode") || !args.includes("plan")) { console.error("missing read-only mode"); process.exit(2); }
if (!args.includes("--tools") || !args.includes("Read,Grep,Glob,WebSearch,WebFetch")) { console.error("missing read-only tools"); process.exit(3); }
if (args.some(arg => arg.includes("--output-file"))) { console.error("read-only lane received output file"); process.exit(4); }
const dir = process.env.MARKER_DIR;
if (!dir) process.exit(5);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, ${JSON.stringify(name + ".started")}), "1");
if (${JSON.stringify(mode)} === "barrier") {
  const deadline = Date.now() + 4000;
  while (!fs.existsSync(path.join(dir, ${JSON.stringify(other + ".started")}))) {
    if (Date.now() > deadline) { console.error("parallel peer never started"); process.exit(6); }
  }
} else if (${JSON.stringify(mode)} === "log-wait") {
  const deadline = Date.now() + 4000;
  while (!fs.existsSync(path.join(dir, ${JSON.stringify(other + ".finished")}))) {
    if (Date.now() > deadline) { console.error("peer never finished"); process.exit(6); }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  // Give the runtime enough time to publish a log immediately if it still does.
  await new Promise(resolve => setTimeout(resolve, 300));
  const peerLog = process.env.PEER_LOG;
  if (!peerLog || fs.existsSync(peerLog)) { console.error("peer log visible before stage settle"); process.exit(9); }
} else {
  await new Promise(resolve => setTimeout(resolve, 120));
}
fs.writeFileSync(path.join(dir, ${JSON.stringify(name + ".finished")}), "1");
const body = "# Review " + ${JSON.stringify(name)} + "\\n\\nOK\\n\\n\`\`\`agentmesh-stage-summary\\n{\\"task\\":\\"parallel review\\",\\"outcome\\":\\"${name} ok\\",\\"process\\":\\"fake\\"}\\n\`\`\`\\n";
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: body }) + "\\n");
`;
}

async function workspaceFixture(t: TestContext, config: string, markerDir: string) {
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "flow-parallel-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => cwd);
  const configPath = path.join(cwd, "config.toml");
  writeFileSync(configPath, "schema_version = 1\n\n" + config);
  return { cwd, configPath, markerDir };
}

test("read claims share a workspace while a write claim waits with a classified timeout", async t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "permit-read-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  const permitDir = path.join(root, "permits");
  mkdirSync(workspace); mkdirSync(permitDir);
  const permits = new InvocationResourcePermits({ directory: permitDir });
  const first = await permits.acquire([workspace], { mode: "read", timeoutMs: 500 });
  const second = await permits.acquire([workspace], { mode: "read", timeoutMs: 500 });
  assert.equal(first.mode, "read");
  let busy: unknown;
  try { await permits.acquire([workspace], { mode: "write", timeoutMs: 80 }); } catch (error) { busy = error; }
  assert.ok(busy instanceof InvocationPermitError);
  assert.equal(busy.code, "permit_timeout");
  assert.ok(busy.waitMs >= 60);
  await assert.rejects(first.markWriteAttempt(), /read-only invocation permit cannot record a write attempt/);
  await first.prepareSpawn();
  await second.prepareSpawn();
  const generationsFile = path.join(permitDir, "write-generations.json");
  assert.equal(JSON.parse(readFileSync(generationsFile, "utf8")).writes.length, 0);
  await first.releaseUnspawned();
  await second.releaseUnspawned();
  const writer = await permits.acquire([workspace], { mode: "write", timeoutMs: 500 });
  await writer.prepareSpawn();
  assert.equal(JSON.parse(readFileSync(generationsFile, "utf8")).writes.length, 1);
  await writer.releaseUnspawned();
});

test("legacy claims without mode remain compatible and are treated as write claims", async t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "permit-legacy-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  const permitDir = path.join(root, "permits");
  mkdirSync(workspace); mkdirSync(permitDir);
  const permits = new InvocationResourcePermits({ directory: permitDir });
  const writer = await permits.acquire([workspace], { mode: "write", timeoutMs: 500 });
  const stored = JSON.parse(readFileSync(path.join(permitDir, "claims", `${writer.id}.json`), "utf8"));
  assert.equal(stored.mode, undefined);
  const inspected = await permits.inspectRecovery();
  assert.equal(inspected.claims.length, 1);
  await assert.rejects(permits.acquire([workspace], { mode: "read", timeoutMs: 60 }), (error: unknown) => error instanceof InvocationPermitError && error.code === "permit_timeout");
  await writer.releaseUnspawned();
});

test("a blocked read-only invocation reports permit_timeout separately from adapter timeout", async t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "permit-classify-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => root);
  const workspace = path.join(root, "workspace");
  const permitDir = path.join(root, ".local/share/agentmesh/invocation-permits");
  mkdirSync(workspace); mkdirSync(permitDir, { recursive: true });
  const reader = path.join(workspace, "reader.mjs");
  writeExecutable(reader, `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(path.join(root, "started"))}, "1");
`);
  const configPath = path.join(root, "config.toml");
  writeFileSync(configPath, [
    "schema_version = 1",
    "[agents.reader]",
    'adapter = "claude-code-cli"',
    `command = ${JSON.stringify(reader)}`,
    'args = ["-p"]',
    'model = "test-model"',
    'context_level = "lean"',
    "",
  ].join("\n"));
  const permits = new InvocationResourcePermits({ directory: permitDir });
  const holder = await permits.acquire([workspace], { mode: "write", timeoutMs: 500 });
  const started = Date.now();
  let failure: unknown;
  try {
    await runAgentCallAsync({ agentName: "reader", prompt: "read", cwd: workspace, configPath, readOnly: true, permitWaitMs: 80 });
  } catch (error) { failure = error; }
  assert.ok(failure instanceof Error);
  const permitError = agentCallPermitError(failure);
  assert.ok(permitError);
  assert.equal(permitError.code, "permit_timeout");
  assert.ok(permitError.waitMs >= 60);
  assert.ok(Date.now() - started < 3000);
  assert.equal(existsSync(path.join(root, "started")), false);
  await holder.releaseUnspawned();
});

test("review fanout runs certified read-only lanes in parallel and publishes both outputs after all settle", { timeout: 30000 }, async t => {
  const markerDir = realpathSync(mkdtempSync(path.join(tmpdir(), "flow-markers-")));
  t.after(() => rmSync(markerDir, { recursive: true, force: true }));
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "flow-parallel-run-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => cwd);
  const readerA = path.join(cwd, "reader-a.mjs"), readerB = path.join(cwd, "reader-b.mjs");
  writeExecutable(readerA, readerScript("reader_a", "reader_b", "barrier"));
  writeExecutable(readerB, readerScript("reader_b", "reader_a", "barrier"));
  const configPath = path.join(cwd, "config.toml");
  writeFileSync(configPath, [
    "schema_version = 1",
    `[agents.reader_a]`,
    'adapter = "claude-code-cli"',
    `command = ${JSON.stringify(readerA)}`,
    'args = ["-p"]',
    'model = "test-model"',
    'context_level = "lean"',
    `env = ["MARKER_DIR=${markerDir}"]`,
    "",
    `[agents.reader_b]`,
    'adapter = "claude-code-cli"',
    `command = ${JSON.stringify(readerB)}`,
    'args = ["-p"]',
    'model = "test-model"',
    'context_level = "lean"',
    `env = ["MARKER_DIR=${markerDir}"]`,
    "",
  ].join("\n"));
  const runDir = await createFlowRun({
    plan: null, execute: null, review: [], decide: null,
    stages: ["review", "decide"],
    stageAssignments: { review: ["reader_a", "reader_b"], decide: ["current"] },
    task: "parallel read-only review", runId: "parallel-read-review",
    workflow: "w-9d94d0db", releaseGate: false,
    readOnlyCapableAgents: new Set(["reader_a", "reader_b"]),
  }, cwd);
  const statusBefore = loadStatus(runDir);
  assert.deepEqual(statusBefore.stage_lane_modes?.review, { reader_a: "read", reader_b: "read" });
  assert.equal((statusBefore as any).resolved_execution_policy?.max_fanout_concurrency, 2);
  await dispatchFlowStage(runDir, "review", { configPath, timeoutSecs: 10 }, cwd);
  const status = loadStatus(runDir);
  assert.equal(status.stage_status.review, "completed");
  const laneAttempts = status.stage_attempts.review.filter(attempt => attempt.lane_id !== "review:stage-summary");
  const summaryAttempt = status.stage_attempts.review.find(attempt => attempt.lane_id === "review:stage-summary");
  assert.equal(laneAttempts.length, 2);
  assert.equal(summaryAttempt, undefined);
  assert.ok(laneAttempts.every(attempt => attempt.status === "completed"));
  assert.ok(laneAttempts.every(attempt => attempt.session_mode === "fresh"));
  assert.ok(laneAttempts.every(attempt => typeof attempt.permit_wait_ms === "number" && attempt.permit_wait_ms >= 0));
  assert.equal(status.stage_results?.review?.origin, "aggregator");
  assert.match(readFileSync(path.join(runDir, "reviews", "reader_a.md"), "utf8"), /Review reader_a/);
  assert.match(readFileSync(path.join(runDir, "reviews", "reader_b.md"), "utf8"), /Review reader_b/);
  const events = readFileSync(path.join(runDir, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const started = events.filter(event => event.event === "stage.agent_started");
  assert.equal(started.length, 2);
  assert.ok(started.every(event => event.access_mode === "read"));
});

test("read-only lane logs stay unpublished until every lane settles", { timeout: 30000 }, async t => {
  const markerDir = realpathSync(mkdtempSync(path.join(tmpdir(), "flow-markers-")));
  t.after(() => rmSync(markerDir, { recursive: true, force: true }));
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "flow-log-settle-run-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => cwd);
  const slowReader = path.join(cwd, "slow-reader.mjs"), fastReader = path.join(cwd, "fast-reader.mjs");
  writeExecutable(slowReader, readerScript("slow_reader", "fast_reader", "log-wait"));
  writeExecutable(fastReader, readerScript("fast_reader", "slow_reader", "write-check"));
  const runDir = await createFlowRun({
    plan: null, execute: null, review: [], decide: null,
    stages: ["review", "decide"],
    stageAssignments: { review: ["slow_reader", "fast_reader"], decide: ["current"] },
    task: "log settle review", runId: "parallel-log-settle",
    workflow: "w-9d94d0db", releaseGate: false,
    readOnlyCapableAgents: new Set(["slow_reader", "fast_reader"]),
  }, cwd);
  const peerLog = path.join(runDir, "logs", "review", "fast_reader.stdout.log");
  const configPath = path.join(cwd, "config.toml");
  writeFileSync(configPath, [
    "schema_version = 1",
    "[agents.slow_reader]",
    'adapter = "claude-code-cli"',
    `command = ${JSON.stringify(slowReader)}`,
    'args = ["-p"]',
    'model = "test-model"',
    'context_level = "lean"',
    `env = ["MARKER_DIR=${markerDir}", "PEER_LOG=${peerLog}"]`,
    "",
    "[agents.fast_reader]",
    'adapter = "claude-code-cli"',
    `command = ${JSON.stringify(fastReader)}`,
    'args = ["-p"]',
    'model = "test-model"',
    'context_level = "lean"',
    `env = ["MARKER_DIR=${markerDir}"]`,
    "",
  ].join("\n"));
  await dispatchFlowStage(runDir, "review", { configPath, timeoutSecs: 10 }, cwd);
  assert.match(readFileSync(peerLog, "utf8"), /Review fast_reader/);
  assert.match(readFileSync(path.join(runDir, "logs", "review", "slow_reader.stdout.log"), "utf8"), /Review slow_reader/);
  assert.equal(loadStatus(runDir).stage_status.review, "completed");
});

test("a lane downgraded to write at dispatch updates frozen lane modes and events", { timeout: 30000 }, async t => {
  const markerDir = realpathSync(mkdtempSync(path.join(tmpdir(), "flow-markers-")));
  t.after(() => rmSync(markerDir, { recursive: true, force: true }));
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "flow-downgrade-run-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => cwd);
  const readerA = path.join(cwd, "reader-a.mjs"), readerB = path.join(cwd, "reader-b.mjs"), writerA = path.join(cwd, "writer-a.mjs");
  writeExecutable(readerA, readerScript("reader_a", "reader_b", "write-check"));
  writeExecutable(readerB, readerScript("reader_b", "reader_a", "write-check"));
  writeExecutable(writerA, `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.some(arg => arg === "--permission-mode" || arg === "--strict-mcp-config" || arg === "--permission-prompts")) { console.error("write lane received read-only args"); process.exit(7); }
const output = args[args.indexOf("--output-file") + 1];
fs.writeFileSync(output, "# Review reader_a\\n\\nOK\\n");
`);
  const configPath = path.join(cwd, "config.toml");
  const readOnlyConfig = [
    "schema_version = 1",
    "[agents.reader_a]",
    'adapter = "claude-code-cli"',
    `command = ${JSON.stringify(readerA)}`,
    'args = ["-p"]',
    'model = "test-model"',
    'context_level = "lean"',
    `env = ["MARKER_DIR=${markerDir}"]`,
    "",
    "[agents.reader_b]",
    'adapter = "claude-code-cli"',
    `command = ${JSON.stringify(readerB)}`,
    'args = ["-p"]',
    'model = "test-model"',
    'context_level = "lean"',
    `env = ["MARKER_DIR=${markerDir}"]`,
    "",
  ].join("\n");
  writeFileSync(configPath, readOnlyConfig);
  const runDir = await createFlowRun({
    plan: null, execute: null, review: [], decide: null,
    stages: ["review", "decide"],
    stageAssignments: { review: ["reader_a", "reader_b"], decide: ["current"] },
    task: "lane downgrade review", runId: "downgrade-review",
    workflow: "w-9d94d0db", releaseGate: false,
    readOnlyCapableAgents: new Set(["reader_a", "reader_b"]),
  }, cwd);
  assert.deepEqual(loadStatus(runDir).stage_lane_modes?.review, { reader_a: "read", reader_b: "read" });
  // Config changes after creation: reader_a is no longer certifiable read-only.
  writeFileSync(configPath, [
    "schema_version = 1",
    "[agents.reader_a]",
    'adapter = "command"',
    `command = ${JSON.stringify(writerA)}`,
    'args = []',
    'output_file_arg = "--output-file"',
    `env = ["MARKER_DIR=${markerDir}"]`,
    "",
    "[agents.reader_b]",
    'adapter = "claude-code-cli"',
    `command = ${JSON.stringify(readerB)}`,
    'args = ["-p"]',
    'model = "test-model"',
    'context_level = "lean"',
    `env = ["MARKER_DIR=${markerDir}"]`,
    "",
  ].join("\n"));
  await dispatchFlowStage(runDir, "review", { configPath, timeoutSecs: 10 }, cwd);
  const status = loadStatus(runDir);
  assert.equal(status.stage_status.review, "completed");
  assert.match(readFileSync(path.join(runDir, "reviews", "reader_a.md"), "utf8"), /Review reader_a/);
  assert.match(readFileSync(path.join(runDir, "reviews", "reader_b.md"), "utf8"), /Review reader_b/);
  assert.deepEqual(status.stage_lane_modes?.review, { reader_a: "write", reader_b: "read" });
  const events = readFileSync(path.join(runDir, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(events.filter(event => event.event === "stage.lane_modes_resolved").length, 1);
  const started = events.filter(event => event.event === "stage.agent_started");
  assert.equal(started.find(event => event.agent === "reader_a")?.access_mode, "write");
  assert.equal(started.find(event => event.agent === "reader_b")?.access_mode, "read");
});

test("a failed post-settle publication is classified and recorded as a failed attempt", { timeout: 30000 }, async t => {
  if (process.getuid?.() === 0) { t.skip("chmod does not deny reads or writes to root"); return; }
  const markerDir = realpathSync(mkdtempSync(path.join(tmpdir(), "flow-markers-")));
  t.after(() => rmSync(markerDir, { recursive: true, force: true }));
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "flow-publish-fail-run-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => cwd);
  const readerA = path.join(cwd, "reader-a.mjs"), readerB = path.join(cwd, "reader-b.mjs");
  writeExecutable(readerA, readerScript("reader_a", "reader_b", "write-check"));
  writeExecutable(readerB, readerScript("reader_b", "reader_a", "write-check"));
  const configPath = path.join(cwd, "config.toml");
  writeFileSync(configPath, [
    "schema_version = 1",
    "[agents.reader_a]",
    'adapter = "claude-code-cli"',
    `command = ${JSON.stringify(readerA)}`,
    'args = ["-p"]',
    'model = "test-model"',
    'context_level = "lean"',
    `env = ["MARKER_DIR=${markerDir}"]`,
    "",
    "[agents.reader_b]",
    'adapter = "claude-code-cli"',
    `command = ${JSON.stringify(readerB)}`,
    'args = ["-p"]',
    'model = "test-model"',
    'context_level = "lean"',
    `env = ["MARKER_DIR=${markerDir}"]`,
    "",
  ].join("\n"));
  const runDir = await createFlowRun({
    plan: null, execute: null, review: [], decide: null,
    stages: ["review", "decide"],
    stageAssignments: { review: ["reader_a", "reader_b"], decide: ["current"] },
    task: "publish failure review", runId: "publish-fail-review",
    workflow: "w-9d94d0db", releaseGate: false,
    readOnlyCapableAgents: new Set(["reader_a", "reader_b"]),
  }, cwd);
  // Make the output directory unwritable so post-settle publication fails.
  const outputDir = path.join(runDir, "reviews");
  mkdirSync(outputDir, { recursive: true });
  chmodSync(outputDir, 0o500);
  try {
    await assert.rejects(dispatchFlowStage(runDir, "review", { configPath, timeoutSecs: 10 }, cwd));
  } finally {
    chmodSync(outputDir, 0o700);
  }
  const status = loadStatus(runDir);
  assert.equal(status.stage_status.review, "failed");
  const attempts = status.stage_attempts.review ?? [];
  for (const agent of ["reader_a", "reader_b"]) {
    assert.ok(attempts.some(attempt => attempt.status === "failed" && attempt.error_kind === "publish_failed" && attempt.actual_agent === agent));
  }
  const events = readFileSync(path.join(runDir, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(events.filter(event => event.event === "stage.agent_publish_failed").length, 2);
});

test("write lanes act as a barrier behind active read lanes", { timeout: 30000 }, async t => {
  const markerDir = realpathSync(mkdtempSync(path.join(tmpdir(), "flow-markers-")));
  t.after(() => rmSync(markerDir, { recursive: true, force: true }));
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "flow-barrier-run-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => cwd);
  const reader = path.join(cwd, "reader.mjs"), writer = path.join(cwd, "writer.mjs");
  writeExecutable(reader, readerScript("reader", "writer", "write-check"));
  writeExecutable(writer, `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const dir = process.env.MARKER_DIR;
if (!fs.existsSync(path.join(dir, "reader.finished"))) { console.error("writer overlapped active reader"); process.exit(8); }
fs.writeFileSync(path.join(dir, "writer.started"), "1");
const outputFile = process.argv[process.argv.indexOf("--output-file") + 1];
fs.writeFileSync(outputFile, "# Review writer\\n\\nOK\\n");
`);
  const configPath = path.join(cwd, "config.toml");
  writeFileSync(configPath, [
    "schema_version = 1",
    "[agents.reader]",
    'adapter = "claude-code-cli"',
    `command = ${JSON.stringify(reader)}`,
    'args = ["-p"]',
    'model = "test-model"',
    'context_level = "lean"',
    `env = ["MARKER_DIR=${markerDir}"]`,
    "",
    "[agents.writer]",
    'adapter = "command"',
    `command = ${JSON.stringify(writer)}`,
    'args = []',
    'output_file_arg = "--output-file"',
    `env = ["MARKER_DIR=${markerDir}"]`,
    "",
  ].join("\n"));
  const runDir = await createFlowRun({
    plan: null, execute: null, review: [], decide: null,
    stages: ["review", "decide"],
    stageAssignments: { review: ["reader", "writer"], decide: ["current"] },
    task: "mixed read and write fanout", runId: "mixed-read-write",
    workflow: "w-9d94d0db", releaseGate: false,
    readOnlyCapableAgents: new Set(["reader"]),
  }, cwd);
  assert.deepEqual(loadStatus(runDir).stage_lane_modes?.review, { reader: "read", writer: "write" });
  await dispatchFlowStage(runDir, "review", { configPath, timeoutSecs: 10 }, cwd);
  assert.equal(loadStatus(runDir).stage_status.review, "completed");
  assert.match(readFileSync(path.join(runDir, "reviews", "reader.md"), "utf8"), /Review reader/);
  assert.match(readFileSync(path.join(runDir, "reviews", "writer.md"), "utf8"), /Review writer/);
});

test("old packets without frozen lane modes stay serial and write-only", async t => {
  const markerDir = realpathSync(mkdtempSync(path.join(tmpdir(), "flow-markers-")));
  t.after(() => rmSync(markerDir, { recursive: true, force: true }));
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "flow-legacy-run-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => cwd);
  const writerA = path.join(cwd, "writer-a.mjs"), writerB = path.join(cwd, "writer-b.mjs");
  const script = (name: string) => `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const dir = process.env.MARKER_DIR;
fs.writeFileSync(path.join(dir, ${JSON.stringify(name + ".active")}), "1");
const other = ${JSON.stringify(name === "a" ? "b" : "a")};
if (fs.existsSync(path.join(dir, other + ".active"))) { console.error("legacy lanes overlapped"); process.exit(9); }
await new Promise(resolve => setTimeout(resolve, 80));
fs.rmSync(path.join(dir, ${JSON.stringify(name + ".active")}));
const outputFile = process.argv[process.argv.indexOf("--output-file") + 1];
fs.writeFileSync(outputFile, "# Review ${name}\\n");
`;
  writeExecutable(writerA, script("a"));
  writeExecutable(writerB, script("b"));
  const configPath = path.join(cwd, "config.toml");
  writeFileSync(configPath, [
    "schema_version = 1",
    "[agents.a]",
    'adapter = "command"',
    `command = ${JSON.stringify(writerA)}`,
    'args = []',
    'output_file_arg = "--output-file"',
    `env = ["MARKER_DIR=${markerDir}"]`,
    "",
    "[agents.b]",
    'adapter = "command"',
    `command = ${JSON.stringify(writerB)}`,
    'args = []',
    'output_file_arg = "--output-file"',
    `env = ["MARKER_DIR=${markerDir}"]`,
    "",
  ].join("\n"));
  const runDir = await createFlowRun({
    plan: null, execute: null, review: [], decide: null,
    stages: ["review", "decide"],
    stageAssignments: { review: ["a", "b"], decide: ["current"] },
    task: "legacy packet fanout", runId: "legacy-fanout",
    workflow: "w-9d94d0db", releaseGate: false,
  }, cwd);
  const status = loadStatus(runDir);
  delete status.stage_lane_modes;
  saveStatus(runDir, status);
  await dispatchFlowStage(runDir, "review", { configPath, timeoutSecs: 10 }, cwd);
  assert.equal(loadStatus(runDir).stage_status.review, "completed");
});

test("single-slot fanout keeps frozen read lanes read-only", async t => {
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "flow-single-slot-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runDir = await createFlowRun({
    plan: null, execute: null, review: [], decide: null,
    stages: ["review", "decide"],
    stageAssignments: { review: ["reader_a", "reader_b"], decide: ["current"] },
    task: "single slot review", runId: "single-slot-review",
    workflow: "w-9d94d0db", releaseGate: false,
    readOnlyCapableAgents: new Set(["reader_a", "reader_b"]),
    executionPolicy: { ...defaultExecutionPolicy(), max_fanout_concurrency: 1 },
  }, cwd);
  assert.deepEqual(loadStatus(runDir).stage_lane_modes?.review, { reader_a: "read", reader_b: "read" });
});
