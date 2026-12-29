import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildActivitySummary,
  buildStageSummary,
  extractDecisionSummary,
  extractStageSummary,
  parseSummaryContentJson,
  readSummaryFile,
} from "../packages/runtime/src/summary.js";
import {
  completeCallRecord,
  createCallRecord,
  listCallResultEvents,
  markCallResult,
  readCallRecord,
  selectCallResult,
} from "../packages/runtime/src/calls/history.js";
import { makeWorkspace, runCli, writeConfig } from "./helpers/write-side-runtime.js";

function tempWorkspace(): string {
  return mkdtempSync(path.join(os.tmpdir(), "agentmesh-summary-"));
}

function call(root: string, comparisonGroupId?: string) {
  const created = createCallRecord({
    workspace: root,
    cwd: root,
    agentId: "reviewer",
    adapter: "command",
    promptSource: "inline",
    promptContent: "review the change",
    comparisonGroupId,
  });
  completeCallRecord(created, { status: "success", stdout: "answer" });
  return created;
}

function writeCallConfig(root: string): string {
  return writeConfig(root, [
    "[agents.reviewer]",
    'label = "Reviewer"',
    'adapter = "command"',
    `command = ${JSON.stringify(process.execPath)}`,
    "args = []",
    'capabilities = ["plan"]',
    "",
  ].join("\n"));
}

test("decision artifacts extract one trailing agentmesh-summary fenced block", () => {
  const markdown = [
    "# Decision",
    "",
    "## Accepted",
    "",
    "- Ship the change.",
    "",
    "```agentmesh-summary",
    '{"task":" 核对发布条件 ","outcome":" 可以发布 ","process":" 门禁全部通过 "}',
    "```",
    "",
  ].join("\n");
  assert.deepEqual(extractDecisionSummary(markdown).content, {
    task: "核对发布条件",
    outcome: "可以发布",
    process: "门禁全部通过",
  });
  assert.equal(extractDecisionSummary(markdown).warning, undefined);

  const tilde = "~~~agentmesh-summary\n{\"task\":\"t\",\"outcome\":\"o\"}\n~~~\n";
  assert.deepEqual(extractDecisionSummary(tilde).content, { task: "t", outcome: "o" });
});

test("decision summary warnings cover missing duplicate trailing empty invalid and invalid schema", () => {
  const block = "```agentmesh-summary\n{\"task\":\"t\",\"outcome\":\"o\"}\n```";
  assert.match(extractDecisionSummary("# Decision\n").warning ?? "", /missing/);
  assert.match(extractDecisionSummary(`${block}\n${block}\n`).warning ?? "", /exactly one.*found 2/);
  assert.match(extractDecisionSummary(`${block}\nafter text\n`).warning ?? "", /final content/);
  assert.match(extractDecisionSummary("```agentmesh-summary\n```\n").warning ?? "", /empty/);
  assert.match(extractDecisionSummary("```agentmesh-summary\nnot json\n```\n").warning ?? "", /not valid JSON/);
  assert.match(extractDecisionSummary("```agentmesh-summary\n{\"task\":\"t\"}\n```\n").warning ?? "", /invalid summary/);
  assert.match(extractDecisionSummary("```agentmesh-summary\n{\"task\":\"t\",\"outcome\":\"o\",\"extra\":1}\n```\n").warning ?? "", /invalid summary/);
  const tooLong = "x".repeat(301);
  assert.match(extractDecisionSummary(`\`\`\`agentmesh-summary\n{"task":"t","outcome":"${tooLong}"}\n\`\`\`\n`).warning ?? "", /invalid summary/);
});

test("stage artifacts extract one trailing agentmesh-stage-summary fenced block", () => {
  const markdown = [
    "# Plan",
    "",
    "Concrete steps.",
    "",
    "```agentmesh-stage-summary",
    '{"task":" 制定实施步骤 ","outcome":" 计划就绪 ","process":" 核对了验收口径 "}',
    "```",
    "",
  ].join("\n");
  assert.deepEqual(extractStageSummary(markdown).content, {
    task: "制定实施步骤",
    outcome: "计划就绪",
    process: "核对了验收口径",
  });
  assert.equal(extractStageSummary(markdown).warning, undefined);
  assert.deepEqual(
    extractStageSummary("~~~agentmesh-stage-summary\n{\"task\":\"t\",\"outcome\":\"o\"}\n~~~\n").content,
    { task: "t", outcome: "o" },
  );
  assert.match(extractStageSummary("# Plan\n").warning ?? "", /missing an `agentmesh-stage-summary` block/);
  const block = "```agentmesh-stage-summary\n{\"task\":\"t\",\"outcome\":\"o\"}\n```";
  assert.match(extractStageSummary(`${block}\n${block}\n`).warning ?? "", /exactly one.*found 2/);
  assert.match(extractStageSummary(`${block}\nafter\n`).warning ?? "", /final content/);
  assert.match(extractStageSummary("```agentmesh-stage-summary\n```\n").warning ?? "", /empty/);
  assert.match(extractStageSummary("```agentmesh-stage-summary\nnot json\n```\n").warning ?? "", /not valid JSON/);
  const decisionOnly = "```agentmesh-summary\n{\"task\":\"t\",\"outcome\":\"o\"}\n```\n";
  assert.match(extractStageSummary(decisionOnly).warning ?? "", /missing an `agentmesh-stage-summary` block/);
});

test("buildStageSummary adds runtime provenance and keeps source stage", () => {
  const summary = buildStageSummary(
    parseSummaryContentJson('{"task":"t","outcome":"o","process":"   "}').content!,
    {
      sourceRef: "outputs/review/a.md",
      nodeId: "review",
      agentId: "reviewer_a",
      generatedAt: "2026-12-29T00:00:00.000Z",
    },
  );
  assert.deepEqual(summary, {
    version: 1,
    task: "t",
    outcome: "o",
    source: "stage",
    generated_at: "2026-12-29T00:00:00.000Z",
    source_ref: "outputs/review/a.md",
    node_id: "review",
    agent_id: "reviewer_a",
  });
});

test("summary JSON parsing is strict and unreadable files become warnings", () => {
  assert.deepEqual(parseSummaryContentJson('{"task":" t ","outcome":" o ","process":" p "}').content, {
    task: "t",
    outcome: "o",
    process: "p",
  });
  assert.match(parseSummaryContentJson('{"task":"","outcome":"o"}').warning ?? "", /invalid summary/);
  assert.match(parseSummaryContentJson('{"task":"t","outcome":"o","extra":true}').warning ?? "", /invalid summary/);
  assert.match(parseSummaryContentJson("not json").warning ?? "", /not valid JSON/);
  const root = tempWorkspace();
  test.after(() => rmSync(root, { recursive: true, force: true }));
  assert.match(readSummaryFile(path.join(root, "missing.json")).warning ?? "", /could not be read/);
});

test("buildActivitySummary adds runtime provenance and omits a blank process", () => {
  const summary = buildActivitySummary(
    parseSummaryContentJson('{"task":"t","outcome":"o","process":"   "}').content!,
    { source: "caller", sourceRef: "output.md", generatedAt: "2026-12-28T00:00:00.000Z" },
  );
  assert.deepEqual(summary, {
    version: 1,
    task: "t",
    outcome: "o",
    source: "caller",
    generated_at: "2026-12-28T00:00:00.000Z",
    source_ref: "output.md",
  });
});

test("call mark stores a validated caller summary with output provenance", () => {
  const root = tempWorkspace();
  test.after(() => rmSync(root, { recursive: true, force: true }));
  const created = call(root);
  const updated = markCallResult({
    callDir: created.callDir,
    status: "accepted",
    updatedByEntrypoint: "cli",
    reason: "used",
    updatedAt: "2026-12-28T01:02:03.000Z",
    summaryContent: { task: " 复核接口 ", outcome: " 通过 ", process: " 检查 diff " },
  });
  assert.equal(updated.result_status, "accepted");
  assert.deepEqual(updated.summary, {
    version: 1,
    task: "复核接口",
    outcome: "通过",
    process: "检查 diff",
    source: "caller",
    generated_at: "2026-12-28T01:02:03.000Z",
    source_ref: "output.md",
  });
  assert.equal(updated.summary_warning, undefined);
  assert.deepEqual(readCallRecord(created.callDir).summary, updated.summary);
});

test("call rejected keeps the summary while invalid summary input clears it without blocking status", () => {
  const root = tempWorkspace();
  test.after(() => rmSync(root, { recursive: true, force: true }));
  const created = call(root);
  const accepted = markCallResult({
    callDir: created.callDir,
    status: "accepted",
    updatedByEntrypoint: "cli",
    summaryContent: { task: "t", outcome: "o" },
  });
  assert.equal(accepted.summary?.outcome, "o");
  const rejected = markCallResult({
    callDir: created.callDir,
    status: "rejected",
    updatedByEntrypoint: "cli",
    summaryContent: { task: "t2", outcome: "o2" },
  });
  assert.equal(rejected.result_status, "rejected");
  assert.equal(rejected.summary?.task, "t2");
  assert.equal(rejected.summary_warning, undefined);

  const invalid = markCallResult({
    callDir: created.callDir,
    status: "accepted",
    updatedByEntrypoint: "cli",
    summaryContent: { task: "", outcome: "o3" },
  });
  assert.equal(invalid.result_status, "accepted");
  assert.equal(invalid.summary, undefined);
  assert.match(invalid.summary_warning ?? "", /invalid summary/);
  assert.equal(listCallResultEvents(created.callDir).length, 3);
  assert.equal(readCallRecord(created.callDir).summary, undefined);
  assert.match(readCallRecord(created.callDir).summary_warning ?? "", /invalid summary/);
});

test("selecting a comparison call clears the superseded call summary and stores the selected one", () => {
  const root = tempWorkspace();
  test.after(() => rmSync(root, { recursive: true, force: true }));
  const first = call(root, "group-1");
  const second = call(root, "group-1");
  markCallResult({
    callDir: first.callDir,
    status: "accepted",
    updatedByEntrypoint: "cli",
    summaryContent: { task: "first", outcome: "old" },
  });
  const selected = selectCallResult({
    callDir: second.callDir,
    updatedByEntrypoint: "cli",
    summaryContent: { task: "second", outcome: "new" },
  });
  assert.equal(selected.result_status, "accepted");
  assert.equal(selected.summary?.task, "second");
  assert.equal(selected.summary?.source_ref, "output.md");
  const superseded = readCallRecord(first.callDir);
  assert.equal(superseded.result_status, "superseded");
  assert.equal(superseded.summary, undefined);
  assert.equal(superseded.summary_warning, undefined);
});

test("calls mark CLI accepts --summary-file and warns on invalid summary files without failing", () => {
  const root = tempWorkspace();
  test.after(() => rmSync(root, { recursive: true, force: true }));
  writeCallConfig(root);
  const created = call(root);
  writeFileSync(path.join(root, "summary.json"), JSON.stringify({ task: " CLI 任务 ", outcome: " CLI 结论 " }));
  const accepted = runCli(root, [
    "calls", "mark", created.record.id, "--status", "accepted", "--summary-file", "summary.json", "--json",
  ]);
  assert.equal(accepted.status, 0, accepted.stderr);
  const acceptedPayload = JSON.parse(accepted.stdout);
  assert.equal(acceptedPayload.result_status, "accepted");
  assert.equal(acceptedPayload.summary.task, "CLI 任务");
  assert.equal(acceptedPayload.summary.outcome, "CLI 结论");
  assert.equal(acceptedPayload.summary.source, "caller");
  assert.equal(acceptedPayload.summary.source_ref, "output.md");
  assert.equal(acceptedPayload.summary_warning, undefined);

  writeFileSync(path.join(root, "bad-summary.json"), "{not json");
  const rejected = runCli(root, [
    "calls", "mark", created.record.id, "--status", "rejected", "--summary-file", "bad-summary.json", "--json",
  ]);
  assert.equal(rejected.status, 0, rejected.stderr);
  const rejectedPayload = JSON.parse(rejected.stdout);
  assert.equal(rejectedPayload.result_status, "rejected");
  assert.equal(rejectedPayload.summary, undefined);
  assert.match(rejectedPayload.summary_warning ?? "", /not valid JSON/);

  const missing = runCli(root, [
    "calls", "mark", created.record.id, "--status", "accepted", "--summary-file", "missing.json", "--json",
  ]);
  assert.equal(missing.status, 0, missing.stderr);
  const missingPayload = JSON.parse(missing.stdout);
  assert.equal(missingPayload.result_status, "accepted");
  assert.match(missingPayload.summary_warning ?? "", /could not be read/);
});

test("calls select CLI stores the selected summary and clears the superseded summary", () => {
  const root = tempWorkspace();
  test.after(() => rmSync(root, { recursive: true, force: true }));
  writeCallConfig(root);
  const first = call(root, "group-cli");
  const second = call(root, "group-cli");
  writeFileSync(path.join(root, "first.json"), JSON.stringify({ task: "first", outcome: "old" }));
  writeFileSync(path.join(root, "second.json"), JSON.stringify({ task: "second", outcome: "new" }));
  const marked = runCli(root, [
    "calls", "mark", first.record.id, "--status", "accepted", "--summary-file", "first.json", "--json",
  ]);
  assert.equal(marked.status, 0, marked.stderr);
  const selected = runCli(root, [
    "calls", "select", second.record.id, "--summary-file", "second.json", "--json",
  ]);
  assert.equal(selected.status, 0, selected.stderr);
  const payload = JSON.parse(selected.stdout);
  assert.equal(payload.result_status, "accepted");
  assert.equal(payload.summary.task, "second");
  assert.equal(payload.summary.source_ref, "output.md");
  const superseded = readCallRecord(first.callDir);
  assert.equal(superseded.result_status, "superseded");
  assert.equal(superseded.summary, undefined);
  assert.equal(superseded.summary_warning, undefined);
});

test("summary parsing ignores ordinary fenced code with extra info fields and bounds persisted warnings", () => {
  const markdown = [
    "# Plan",
    "",
    "```markdown title=\"design.md\"",
    "ordinary fenced block",
    "```",
    "",
    "```agentmesh-stage-summary",
    '{"task":"t","outcome":"o"}',
    "```",
    "",
  ].join("\n");
  assert.deepEqual(extractStageSummary(markdown).content, { task: "t", outcome: "o" });
  const hugeKey = "x".repeat(10_000);
  const parsed = parseSummaryContentJson(JSON.stringify({ task: "t", outcome: "o", [hugeKey]: 1 }));
  assert.ok(parsed.warning && parsed.warning.length <= 512 && parsed.warning.endsWith("…"));
});

test("calls select refuses to mutate records with a newer read-only schema", () => {
  const root = tempWorkspace();
  test.after(() => rmSync(root, { recursive: true, force: true }));
  writeCallConfig(root);
  const first = call(root, "group-readonly");
  const second = call(root, "group-readonly");
  markCallResult({
    callDir: first.callDir,
    status: "accepted",
    updatedByEntrypoint: "cli",
    summaryContent: { task: "first", outcome: "old" },
  });
  const firstFile = path.join(first.callDir, "call.json");
  const record = JSON.parse(readFileSync(firstFile, "utf-8"));
  writeFileSync(firstFile, JSON.stringify({ ...record, schema_version: 99 }));
  assert.throws(() => selectCallResult({
    callDir: second.callDir,
    updatedByEntrypoint: "cli",
    summaryContent: { task: "second", outcome: "new" },
  }), /newer call record schema/);
  const unchanged = JSON.parse(readFileSync(firstFile, "utf-8"));
  assert.equal(unchanged.result_status, "accepted");
  assert.equal(unchanged.summary.task, "first");
  assert.equal(readFileSync(path.join(first.callDir, "result-events.jsonl"), "utf-8").trim().split("\n").length, 1);
  assert.equal(readCallRecord(second.callDir).result_status, "unprocessed");
});

test("calls mark treats a trailing --summary-file as missing path and clears stale summary", () => {
  const root = tempWorkspace();
  test.after(() => rmSync(root, { recursive: true, force: true }));
  writeCallConfig(root);
  const created = call(root);
  const first = runCli(root, [
    "calls", "mark", created.record.id, "--status", "accepted",
    "--summary-file", "pending.json", "--json",
  ]);
  assert.equal(first.status, 0, first.stderr);
  const missing = runCli(root, [
    "calls", "mark", created.record.id, "--status", "rejected", "--summary-file",
  ]);
  assert.equal(missing.status, 0, missing.stderr);
  const record = readCallRecord(created.callDir);
  assert.equal(record.result_status, "rejected");
  assert.equal(record.summary, undefined);
  assert.match(record.summary_warning ?? "", /missing path/);
});
