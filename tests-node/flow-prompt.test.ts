import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { buildStagePrompt, withReviewerSessionDelta } from "../packages/runtime/src/flow/prompt.js";
import { makeWorkspace } from "./helpers/write-side-runtime.js";

test("prompt assembly references context without replaying local content", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDir = path.join(workspace, ".agentmesh", "runs", "bounded-context-prompt");
  mkdirSync(runDir, { recursive: true });

  writeFileSync(
    path.join(runDir, "status.json"),
    JSON.stringify(
      {
        schema_version: 2,
        run_id: "bounded-context-prompt",
        workflow: "bounded-context-prompt",
        stages: ["plan"],
        stage_nodes: [{ id: "plan", type: "plan", occurrence: 1 }],
        stage_assignments: {
          plan: ["current"],
        },
        run_status: "awaiting_current",
        current_stage: "plan",
        stage_status: { plan: "planned" },
        stage_attempts: {},
        user_gate: false,
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(path.join(runDir, "request.md"), "# Request\n\nInspect bounded context.\n");
  writeFileSync(path.join(runDir, "assignment.toml"), "[stage_assignments]\nplan = [\"current\"]\n");
  const context = ["# Context", "", "CONTEXT_PREFIX", "x".repeat(50_000), "CONTEXT_TAIL_SHOULD_NOT_REPLAY"].join("\n");
  writeFileSync(path.join(runDir, "context.md"), context);

  const prompt = buildStagePrompt(runDir, "plan", workspace);

  assert.match(prompt, /Packet Directory: \.agentmesh\/runs\/bounded-context-prompt/);
  assert.match(prompt, /## Context Reference/);
  assert.match(prompt, /Context artifact: context\.md/);
  assert.match(prompt, /Context path: \.agentmesh\/runs\/bounded-context-prompt\/context\.md/);
  assert.match(prompt, new RegExp(`Context bytes: ${Buffer.byteLength(context, "utf-8")}`));
  assert.match(prompt, /Read or scan the context path above only when needed/);
  assert.doesNotMatch(prompt, /CONTEXT_PREFIX/);
  assert.doesNotMatch(prompt, /AgentMesh prompt assembly truncated context\.md/);
  assert.doesNotMatch(prompt, /CONTEXT_TAIL_SHOULD_NOT_REPLAY/);
  assert.ok(Buffer.byteLength(prompt, "utf-8") < 6_000, "prompt should reference context instead of replaying it");
});

test("resumed reviewer prompt adds one bounded current-packet delta without leaking provider state", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDir = path.join(workspace, ".agentmesh", "runs", "resumed-prompt");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    path.join(runDir, "status.json"),
    JSON.stringify({
      schema_version: 2,
      run_id: "resumed-prompt",
      workflow: "resumed-prompt",
      stages: ["review"],
      stage_nodes: [{ id: "review", type: "review", occurrence: 1 }],
      stage_assignments: { review: ["reviewer"] },
      run_status: "running",
      current_stage: "review",
      stage_status: { review: "running" },
      stage_attempts: {},
      user_gate: false,
    }, null, 2) + "\n",
  );
  writeFileSync(path.join(runDir, "request.md"), "# Request\n\nCURRENT_REQUEST\n");
  writeFileSync(path.join(runDir, "assignment.toml"), "[stage_assignments]\nreview = [\"reviewer\"]\n");
  writeFileSync(path.join(runDir, "context.md"), [
    "## Scoped Git Diff",
    "",
    "diff --git a/z.ts b/z.ts",
    "diff --git a/a.ts b/a.ts",
    "diff --git a/z.ts b/z.ts",
    "",
    "## Verification",
    "",
    "CURRENT_VERIFICATION",
    "",
    "## Project Correction",
    "",
    "CURRENT_CORRECTION",
  ].join("\n"));

  const base = buildStagePrompt(runDir, "review", workspace, "reviewer");
  const resumed = withReviewerSessionDelta(base, readFileSync(path.join(runDir, "context.md"), "utf-8"));

  assert.doesNotMatch(base, /## Since Last Reviewer Session Turn/);
  assert.match(resumed, /CURRENT_REQUEST/);
  assert.match(resumed, /Context artifact: context\.md/);
  assert.match(resumed, /CURRENT_VERIFICATION/);
  assert.match(resumed, /CURRENT_CORRECTION/);
  assert.match(resumed, /## Since Last Reviewer Session Turn/);
  assert.match(resumed, /- changed_files: a\.ts, z\.ts/);
  assert.match(resumed, /- previous_file_line_references_are_stale: true/);
  assert.match(resumed, /- authoritative_evidence: current packet request\/diff\/verification\/corrections/);
  assert.equal(resumed.match(/## Since Last Reviewer Session Turn/g)?.length, 1);
  assert.doesNotMatch(resumed, /session-test-123|raw-host-token/);
});

test("resumed delta only replaces the terminal AgentMesh-owned sentinel block", () => {
  const prompt = [
    "## Request",
    "",
    "## Since Last Reviewer Session Turn",
    "",
    "This is user request text and must survive.",
    "",
    "## Assignment",
    "",
    "ASSIGNMENT_SURVIVES",
  ].join("\n");
  const context = ["## Diff", "", "diff --git a/a.ts b/a.ts", "", "## Verification", "", "VERIFY_SURVIVES"].join("\n");
  const once = withReviewerSessionDelta(prompt, context);
  const twice = withReviewerSessionDelta(once, context);

  assert.match(twice, /This is user request text and must survive/);
  assert.match(twice, /ASSIGNMENT_SURVIVES/);
  assert.equal(twice.match(/## Since Last Reviewer Session Turn/g)?.length, 2);
  assert.equal(twice.match(/agentmesh:reviewer-session-delta:start/g)?.length, 1);
  assert.equal(twice.match(/agentmesh:reviewer-session-delta:end/g)?.length, 1);
  assert.equal(twice.match(/^## Current Authoritative Evidence$/gm)?.length, 1);
});

test("resumed authoritative evidence bounds each category without losing verification or early corrections", () => {
  const prompt = ["## Request", "", "REQUEST_SURVIVES", "", "## Current Authoritative Evidence", "", "user-authored same heading survives"].join("\n");
  const context = [
    "## Diff", "", "DIFF_MARKER", "d".repeat(22_000),
    "", "## Verification", "", "VERIFICATION_MARKER", "v".repeat(22_000),
    "", "## Project Correction", "", "Correction ID: alpha", "ALPHA_MARKER", "a".repeat(22_000),
    "", "## Project Correction", "", "Correction ID: beta", "BETA_MARKER", "b".repeat(22_000),
    "", "## Project Correction", "", "Correction ID: gamma", "GAMMA_MARKER", "g".repeat(22_000),
    "", "## Project Correction", "", "Correction ID: omega", "OMEGA_MARKER", "o".repeat(22_000),
  ].join("\n");
  const once = withReviewerSessionDelta(prompt, context);
  const twice = withReviewerSessionDelta(once, context);

  assert.match(twice, /DIFF_MARKER/);
  assert.match(twice, /VERIFICATION_MARKER/);
  assert.match(twice, /### Scoped Git Diff[\s\S]*?- original_bytes: 22012/);
  assert.match(twice, /### Verification[\s\S]*?- original_bytes: 22020/);
  assert.match(twice, /### Project Correction[\s\S]*?- original_bytes: [0-9]+/);
  assert.match(twice, /Correction ID: alpha/);
  assert.match(twice, /Correction ID: beta|omitted_correction_ids: beta/);
  assert.match(twice, /omitted_correction_count: [1-9]/);
  assert.match(twice, /omitted_correction_ids: (gamma|omega)/);
  assert.match(twice, /AgentMesh prompt assembly truncated current diff evidence/);
  assert.match(twice, /AgentMesh prompt assembly truncated current verification evidence/);
  assert.match(twice, /AgentMesh prompt assembly truncated current correction alpha/);
  assert.equal(twice.match(/^## Current Authoritative Evidence$/gm)?.length, 2);
  assert.equal(twice.match(/^## Since Last Reviewer Session Turn$/gm)?.length, 1);
  assert.equal(twice.match(/agentmesh:reviewer-session-delta:start/g)?.length, 1);
  assert.equal(twice.match(/agentmesh:reviewer-session-delta:end/g)?.length, 1);
  assert.ok(Buffer.byteLength(twice, "utf-8") < 32_000);
});

test("decide prompt preserves packet-derived non-hermetic risk when prior findings are bounded", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDir = path.join(workspace, ".agentmesh", "runs", "decide-provenance");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
    schema_version: 2, run_id: "decide-provenance", workflow: "w-67ef1b1f", stages: ["review", "decide"],
    stage_nodes: [{ id: "review", type: "review", occurrence: 1 }, { id: "decide", type: "decide", occurrence: 1 }],
    run_status: "awaiting_current", current_stage: "decide", stage_status: { review: "completed", decide: "planned" },
    stage_assignments: { review: ["reviewer"], decide: ["current"] }, stage_attempts: { review: [{ lane_id: "review:reviewer", actual_agent: "reviewer", status: "completed", session_mode: "resumed", hermetic: false, non_hermetic_reason: "session_resume" }], decide: [] }, user_gate: false,
    resolved_reviewer_session_policy: { requested_mode: "independent", effective_mode: "independent", source: "workflow" },
  }, null, 2) + "\n");
  writeFileSync(path.join(runDir, "request.md"), "# Request\n\nDecide current evidence.\n");
  writeFileSync(path.join(runDir, "assignment.toml"), "[stage_assignments]\ndecide = [\"current\"]\n");
  writeFileSync(path.join(runDir, "findings.md"), `# Findings\n\n${"x".repeat(10_000)}\n`);
  mkdirSync(path.join(runDir, "reviews"), { recursive: true });
  writeFileSync(path.join(runDir, "reviews", "reviewer.md"), "usable review evidence\n");

  const prompt = buildStagePrompt(runDir, "decide", workspace, "current");

  assert.match(prompt, /## Reviewer Session Provenance/);
  assert.match(prompt, /reviewer: reviewer/);
  assert.match(prompt, /## Independent Release Evidence Risk/);
  assert.match(prompt, /needs_decision: resumed\/non-hermetic reviewer evidence/);
  assert.doesNotMatch(prompt, /session-test-123|raw-host-token/);
});

test("decide prompts include the trailing agentmesh-summary JSON contract", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDir = path.join(workspace, ".agentmesh", "runs", "summary-contract");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
    schema_version: 2, run_id: "summary-contract", workflow: "w-4963ede2", stages: ["plan", "decide"],
    stage_nodes: [{ id: "plan", type: "plan", occurrence: 1 }, { id: "decide", type: "decide", occurrence: 1 }],
    run_status: "awaiting_current", current_stage: "decide", stage_status: { plan: "completed", decide: "planned" },
    stage_assignments: { plan: ["current"], decide: ["current"] }, stage_attempts: {}, user_gate: false,
  }, null, 2) + "\n");
  writeFileSync(path.join(runDir, "request.md"), "# Request\n\nDecide the plan.\n");
  writeFileSync(path.join(runDir, "assignment.toml"), "[stage_assignments]\ndecide = [\"current\"]\n");
  writeFileSync(path.join(runDir, "plan.md"), "# Plan\n\nReady.\n");

  const prompt = buildStagePrompt(runDir, "decide", workspace, "current");
  assert.match(prompt, /## Decision Summary Contract/);
  assert.match(prompt, /```agentmesh-summary/);
  assert.match(prompt, /`task` \(required, 1-100 characters\)/);
  assert.match(prompt, /`outcome` \(required, 1-300 characters\)/);
  assert.match(prompt, /`process` \(optional, 1-200 characters\)/);
  assert.match(prompt, /no text after the closing fence/);
  assert.match(prompt, /exactly one `agentmesh-summary` block/);
  assert.doesNotMatch(prompt, /agentmesh-stage-summary/, "decide reuses its decision summary block");
});

test("non-decide stage prompts include the trailing agentmesh-stage-summary contract", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDir = path.join(workspace, ".agentmesh", "runs", "stage-summary-contract");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
    schema_version: 2, run_id: "stage-summary-contract", workflow: "w-4963ede2", stages: ["plan"],
    stage_nodes: [{ id: "plan", type: "plan", occurrence: 1 }],
    run_status: "awaiting_current", current_stage: "plan", stage_status: { plan: "planned" },
    stage_assignments: { plan: ["current"] }, stage_attempts: {}, user_gate: false,
  }, null, 2) + "\n");
  writeFileSync(path.join(runDir, "request.md"), "# Request\n\nPlan the work.\n");
  writeFileSync(path.join(runDir, "assignment.toml"), "[stage_assignments]\nplan = [\"current\"]\n");

  const prompt = buildStagePrompt(runDir, "plan", workspace, "current");
  assert.match(prompt, /## Stage Summary Contract/);
  assert.match(prompt, /```agentmesh-stage-summary/);
  assert.match(prompt, /`task` \(required, 1-100 characters\): what this stage was asked to do/);
  assert.match(prompt, /`outcome` \(required, 1-300 characters\)/);
  assert.match(prompt, /`process` \(optional, 1-200 characters\)/);
  assert.match(prompt, /At the very end of `plan\.md`/);
  assert.match(prompt, /no text after the closing fence/);
  assert.match(prompt, /exactly one `agentmesh-stage-summary` block/);
  assert.doesNotMatch(prompt, /## Decision Summary Contract/);
});

test("prompt assembly displays absolute packet directory when run is outside cwd", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDir = path.join(workspace, ".agentmesh", "runs", "absolute-context-prompt");
  mkdirSync(runDir, { recursive: true });

  writeFileSync(
    path.join(runDir, "status.json"),
    JSON.stringify(
      {
        schema_version: 2,
        run_id: "absolute-context-prompt",
        workflow: "absolute-context-prompt",
        stages: ["plan"],
        stage_nodes: [{ id: "plan", type: "plan", occurrence: 1 }],
        stage_assignments: {
          plan: ["current"],
        },
        run_status: "awaiting_current",
        current_stage: "plan",
        stage_status: { plan: "planned" },
        stage_attempts: {},
        user_gate: false,
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(path.join(runDir, "request.md"), "# Request\n\nInspect absolute packet path.\n");
  writeFileSync(path.join(runDir, "assignment.toml"), "[stage_assignments]\nplan = [\"current\"]\n");

  const prompt = buildStagePrompt(runDir, "plan", path.join(workspace, "elsewhere"));
  const displayRunDir = runDir.split(path.sep).join("/");

  assert.match(prompt, new RegExp(`Packet Directory: ${escapeRegExp(displayRunDir)}`));
});

test("prompt assembly marks truncated context references", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDir = path.join(workspace, ".agentmesh", "runs", "truncated-context-reference");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    path.join(runDir, "status.json"),
    JSON.stringify(
      {
        schema_version: 2,
        run_id: "truncated-context-reference",
        workflow: "truncated-context-reference",
        stages: ["plan"],
        stage_nodes: [{ id: "plan", type: "plan", occurrence: 1 }],
        stage_assignments: { plan: ["current"] },
        run_status: "awaiting_current",
        current_stage: "plan",
        stage_status: { plan: "planned" },
        stage_attempts: {},
        user_gate: false,
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(path.join(runDir, "request.md"), "# Request\n\nInspect truncated context.\n");
  writeFileSync(path.join(runDir, "assignment.toml"), "[stage_assignments]\nplan = [\"current\"]\n");
  writeFileSync(
    path.join(runDir, "context.md"),
    "AGENTMESH_CONTEXT_TRUNCATED\nmax_bytes = 100\noriginal_bytes = 1000\n",
  );

  const prompt = buildStagePrompt(runDir, "plan", workspace);

  assert.match(prompt, /Context status: truncated/);
  assert.match(prompt, /Context original bytes: 1000/);
});

test("execute prompts require a structured handoff", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDir = path.join(workspace, ".agentmesh", "runs", "execute-handoff-contract");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    path.join(runDir, "status.json"),
    JSON.stringify(
      {
        schema_version: 2,
        run_id: "execute-handoff-contract",
        workflow: "execute-handoff-contract",
        stages: ["execute"],
        stage_nodes: [{ id: "execute", type: "execute", occurrence: 1 }],
        stage_assignments: { execute: ["current"] },
        run_status: "awaiting_current",
        current_stage: "execute",
        stage_status: { execute: "planned" },
        stage_attempts: {},
        user_gate: false,
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(path.join(runDir, "request.md"), "# Request\n\nImplement safely.\n");
  writeFileSync(path.join(runDir, "assignment.toml"), "[stage_assignments]\nexecute = [\"current\"]\n");

  const prompt = buildStagePrompt(runDir, "execute", workspace);

  assert.match(prompt, /## Handoff Contract/);
  assert.match(prompt, /changed files/i);
  assert.match(prompt, /verification/i);
  assert.match(prompt, /residual risk/i);
});

test("prompt assembly marks missing prior artifacts", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDir = path.join(workspace, ".agentmesh", "runs", "missing-prior-artifact");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    path.join(runDir, "status.json"),
    JSON.stringify(
      {
        schema_version: 2,
        run_id: "missing-prior-artifact",
        workflow: "missing-prior-artifact",
        stages: ["plan", "execute"],
        stage_nodes: [
          { id: "plan", type: "plan", occurrence: 1 },
          { id: "execute", type: "execute", occurrence: 1 },
        ],
        stage_assignments: { plan: ["current"], execute: ["current"] },
        run_status: "awaiting_current",
        current_stage: "execute",
        stage_status: { plan: "completed", execute: "planned" },
        stage_attempts: {},
        user_gate: false,
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(path.join(runDir, "request.md"), "# Request\n\nHandle missing evidence.\n");
  writeFileSync(path.join(runDir, "assignment.toml"), "[stage_assignments]\nexecute = [\"current\"]\n");

  const prompt = buildStagePrompt(runDir, "execute", workspace);

  assert.match(prompt, /Artifact unavailable: plan\.md/);
});

test("prompt assembly bounds large release summaries", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDir = path.join(workspace, ".agentmesh", "runs", "bounded-release-summary-prompt");
  mkdirSync(runDir, { recursive: true });

  writeFileSync(
    path.join(runDir, "status.json"),
    JSON.stringify(
      {
        schema_version: 2,
        run_id: "bounded-release-summary-prompt",
        workflow: "bounded-release-summary-prompt",
        stages: ["decide"],
        stage_nodes: [{ id: "decide", type: "decide", occurrence: 1 }],
        stage_assignments: {
          decide: ["current"],
        },
        run_status: "awaiting_current",
        current_stage: "decide",
        stage_status: { decide: "planned" },
        stage_attempts: {},
        user_gate: false,
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(path.join(runDir, "request.md"), "# Request\n\nInspect bounded release summary.\n");
  writeFileSync(path.join(runDir, "assignment.toml"), "[stage_assignments]\ndecide = [\"current\"]\n");
  writeFileSync(
    path.join(runDir, "release-summary.md"),
    [
      "# Release Evidence Summary",
      "",
      "RELEASE_SUMMARY_PREFIX",
      "x".repeat(50_000),
      "RELEASE_SUMMARY_TAIL_SHOULD_NOT_REPLAY",
      "",
    ].join("\n"),
  );

  const prompt = buildStagePrompt(runDir, "decide", workspace);

  assert.match(prompt, /RELEASE_SUMMARY_PREFIX/);
  assert.match(prompt, /AgentMesh prompt assembly truncated release-summary\.md/);
  assert.match(prompt, /showing 24000\/[0-9]+ bytes/);
  assert.match(prompt, /RELEASE_SUMMARY_TAIL_SHOULD_NOT_REPLAY/);
  assert.ok(Buffer.byteLength(prompt, "utf-8") < 30_000, "prompt should not replay full release summary");
});

test("prompt assembly truncates long prior review raw outputs while preserving ordered labels", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDir = path.join(workspace, ".agentmesh", "runs", "bounded-review-prompt");
  mkdirSync(path.join(runDir, "reviews", "review_2"), { recursive: true });

  const firstReview = [
    "FIRST_REVIEW_START",
    "a".repeat(9_000),
    "FIRST_REVIEW_TAIL_SHOULD_NOT_REPLAY",
  ].join("\n");
  const secondReview = [
    "SECOND_REVIEW_START",
    "b".repeat(9_000),
    "SECOND_REVIEW_TAIL_SHOULD_NOT_REPLAY",
  ].join("\n");
  const repeatedReview = [
    "REPEATED_REVIEW_START",
    "c".repeat(9_000),
    "REPEATED_REVIEW_TAIL_SHOULD_NOT_REPLAY",
  ].join("\n");

  writeFileSync(
    path.join(runDir, "status.json"),
    JSON.stringify(
      {
        schema_version: 2,
        run_id: "bounded-review-prompt",
        workflow: "bounded-review-prompt",
        stages: ["plan", "review", "decide", "review", "decide"],
        stage_nodes: [
          { id: "plan", type: "plan", occurrence: 1 },
          { id: "review", type: "review", occurrence: 1 },
          { id: "decide", type: "decide", occurrence: 1 },
          { id: "review_2", type: "review", occurrence: 2 },
          { id: "decide_2", type: "decide", occurrence: 2 },
        ],
        stage_assignments: {
          plan: ["current"],
          review: ["reviewer_a", "reviewer_b"],
          decide: ["current"],
          review_2: ["reviewer_c"],
          decide_2: ["current"],
        },
        run_status: "awaiting_current",
        current_stage: "decide_2",
        stage_status: { plan: "completed", review: "completed", decide: "completed", review_2: "completed", decide_2: "planned" },
        stage_attempts: {},
        user_gate: false,
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(path.join(runDir, "request.md"), "# Request\n\nShip bounded prompt evidence.\n");
  writeFileSync(path.join(runDir, "assignment.toml"), "[stage_assignments]\ndecide_2 = [\"current\"]\n");
  writeFileSync(path.join(runDir, "plan.md"), "# Plan\n\nUse ordered evidence.\n");
  writeFileSync(
    path.join(runDir, "findings.md"),
    [
      "# Findings",
      "",
      "First review summary.",
      "",
      "## Raw Review Outputs",
      "",
      "### reviewer_a",
      "",
      firstReview,
      "",
    ].join("\n"),
  );
  writeFileSync(path.join(runDir, "decision.md"), "# Decision\n\nContinue after first review.\n");
  writeFileSync(
    path.join(runDir, "findings_2.md"),
    [
      "# Findings",
      "",
      "Repeated review summary.",
      "",
      "## Raw Review Outputs",
      "",
      "### reviewer_c",
      "",
      repeatedReview,
      "",
    ].join("\n"),
  );
  writeFileSync(path.join(runDir, "reviews", "reviewer_a.md"), firstReview + "\n");
  writeFileSync(path.join(runDir, "reviews", "reviewer_b.md"), secondReview + "\n");
  writeFileSync(path.join(runDir, "reviews", "review_2", "reviewer_c.md"), repeatedReview + "\n");

  const prompt = buildStagePrompt(runDir, "decide_2", workspace);

  assert.match(prompt, /## Prior Output: review \(Findings\)/);
  assert.match(prompt, /## Prior Output: decide \(Decision\)/);
  assert.match(prompt, /## Prior Output: review_2 \(Findings\)/);
  assert.match(prompt, /## Prior Raw Reviews: review \(review\)/);
  assert.match(prompt, /## Prior Raw Reviews: review_2 \(review\)/);
  assert.match(prompt, /AgentMesh prompt assembly truncated/);
  assert.match(prompt, /First review summary/);
  assert.match(prompt, /Repeated review summary/);
  assert.match(prompt, /FIRST_REVIEW_TAIL_SHOULD_NOT_REPLAY/);
  assert.match(prompt, /SECOND_REVIEW_TAIL_SHOULD_NOT_REPLAY/);
  assert.match(prompt, /REPEATED_REVIEW_TAIL_SHOULD_NOT_REPLAY/);
  assert.ok(Buffer.byteLength(prompt, "utf-8") < 18_000, "prompt should stay bounded");
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("prompt assembly suppresses identical prior evidence while retaining provenance", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDir = path.join(workspace, ".agentmesh", "runs", "dedup-evidence");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
    schema_version: 2, run_id: "dedup-evidence", workflow: "dedup-evidence",
    stages: ["plan", "execute", "verify"], stage_nodes: [
      { id: "plan", type: "plan", occurrence: 1 }, { id: "execute", type: "execute", occurrence: 1 },
      { id: "verify", type: "verify", occurrence: 1 },
    ], stage_assignments: { plan: ["current"], execute: ["current"], verify: ["current"] },
    run_status: "awaiting_current", current_stage: "verify",
    stage_status: { plan: "completed", execute: "completed", verify: "planned" },
    stage_attempts: {}, user_gate: false,
  }));
  writeFileSync(path.join(runDir, "request.md"), "# Request\n\nKeep evidence.\n");
  writeFileSync(path.join(runDir, "assignment.toml"), "");
  const evidence = "Unique test evidence: 42 cases passed.\n";
  writeFileSync(path.join(runDir, "plan.md"), evidence);
  writeFileSync(path.join(runDir, "handoff.md"), evidence);
  const prompt = buildStagePrompt(runDir, "verify", workspace);
  assert.equal(prompt.match(/Unique test evidence: 42 cases passed\./g)?.length, 1);
  assert.match(prompt, /Identical content already appears in plan\.md/);
  assert.match(prompt, /## Prior Output: execute \(Handoff\)/);
});

test("prompt assembly keeps each independent review artifact even when their bodies match", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDir = path.join(workspace, ".agentmesh", "runs", "review-no-dedup");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
    schema_version: 2, run_id: "review-no-dedup", workflow: "review-no-dedup",
    stages: ["review", "review_2", "decide"], stage_nodes: [
      { id: "review", type: "review", occurrence: 1 }, { id: "review_2", type: "review", occurrence: 2 },
      { id: "decide", type: "decide", occurrence: 1 },
    ], stage_assignments: { review: ["opus"], review_2: ["deepseek"], decide: ["current"] },
    run_status: "awaiting_current", current_stage: "decide",
    stage_status: { review: "completed", review_2: "completed", decide: "planned" },
    stage_attempts: {}, user_gate: false,
  }));
  writeFileSync(path.join(runDir, "request.md"), "# Request\n\nIndependent reviews.\n");
  writeFileSync(path.join(runDir, "assignment.toml"), "");
  const finding = "No blocking findings. Evidence: all checks passed.\n";
  writeFileSync(path.join(runDir, "findings.md"), finding);
  writeFileSync(path.join(runDir, "findings_2.md"), finding);
  const prompt = buildStagePrompt(runDir, "decide", workspace);
  assert.equal(prompt.match(/No blocking findings\. Evidence: all checks passed\./g)?.length, 2);
  assert.doesNotMatch(prompt, /Identical content already appears in findings\.md/);
});


test("prompt dedup hashes raw artifacts and does not collide after identical truncation", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDir = path.join(workspace, ".agentmesh", "runs", "truncated-dedup");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
    schema_version: 2, run_id: "truncated-dedup", workflow: "truncated-dedup",
    stages: ["plan", "execute", "verify", "decide"], stage_nodes: [
      { id: "plan", type: "plan", occurrence: 1 }, { id: "execute", type: "execute", occurrence: 1 },
      { id: "verify", type: "verify", occurrence: 1 }, { id: "decide", type: "decide", occurrence: 1 },
    ], stage_assignments: { plan: ["current"], execute: ["current"], verify: ["current"], decide: ["current"] },
    run_status: "awaiting_current", current_stage: "decide",
    stage_status: { plan: "completed", execute: "completed", verify: "completed", decide: "planned" },
    stage_attempts: {}, user_gate: false,
  }));
  writeFileSync(path.join(runDir, "request.md"), "# Request\n\nDifferent middles.\n");
  writeFileSync(path.join(runDir, "assignment.toml"), "");
  const head = "A".repeat(4_000), tail = "Z".repeat(3_000);
  writeFileSync(path.join(runDir, "plan.md"), `${head}PLAN-UNIQUE-MIDDLE${tail}`);
  writeFileSync(path.join(runDir, "handoff.md"), `${head}EXEC-UNIQUE-MIDDLE${tail}`);
  writeFileSync(path.join(runDir, "verification.md"), "Verified.");
  const prompt = buildStagePrompt(runDir, "decide", workspace);
  assert.doesNotMatch(prompt, /Identical content already appears in plan\.md/);
  assert.match(prompt, /AgentMesh omitted middle content/);
  assert.match(prompt, /## Prior Output: execute/);
});

test("multi-agent decide candidates use member summary contracts and fallback prompts use the actual output path", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const decideRun = path.join(workspace, ".agentmesh", "runs", "decide-fanout-prompt");
  mkdirSync(decideRun, { recursive: true });
  writeFileSync(path.join(decideRun, "status.json"), JSON.stringify({
    schema_version: 2, run_id: "decide-fanout-prompt", workflow: "w-4963ede2", stages: ["decide"],
    stage_nodes: [{ id: "decide", type: "decide", occurrence: 1 }],
    run_status: "awaiting_current", current_stage: "decide", stage_status: { decide: "planned" },
    stage_assignments: { decide: ["agent-a", "agent-b"] }, stage_attempts: {}, user_gate: false,
  }, null, 2) + "\n");
  writeFileSync(path.join(decideRun, "request.md"), "# Request\n\nDecide.\n");
  const candidatePrompt = buildStagePrompt(decideRun, "decide", workspace, "agent-b", {
    outputPath: path.join(decideRun, "outputs", "decide", "agent-b.md"),
  });
  assert.match(candidatePrompt, /## Decision Summary Contract/);
  assert.match(candidatePrompt, /this decision lane/);
  assert.match(candidatePrompt, /At the very end of `outputs\/decide\/agent-b\.md`/);
  assert.doesNotMatch(candidatePrompt, /this run was asked to do/);

  const reviewRun = path.join(workspace, ".agentmesh", "runs", "review-fallback-prompt");
  mkdirSync(reviewRun, { recursive: true });
  writeFileSync(path.join(reviewRun, "status.json"), JSON.stringify({
    schema_version: 2, run_id: "review-fallback-prompt", workflow: "w-4963ede2", stages: ["review"],
    stage_nodes: [{ id: "review", type: "review", occurrence: 1 }],
    run_status: "awaiting_current", current_stage: "review", stage_status: { review: "planned" },
    stage_assignments: { review: ["agent-a", "agent-b"] }, stage_attempts: {}, user_gate: false,
  }, null, 2) + "\n");
  writeFileSync(path.join(reviewRun, "request.md"), "# Request\n\nReview.\n");
  const fallbackPrompt = buildStagePrompt(reviewRun, "review", workspace, "agent-b", {
    outputPath: path.join(reviewRun, "reviews", "agent-a.md"),
  });
  assert.match(fallbackPrompt, /At the very end of `reviews\/agent-a\.md`/);
  assert.doesNotMatch(fallbackPrompt, /At the very end of `reviews\/agent-b\.md`/);
});
