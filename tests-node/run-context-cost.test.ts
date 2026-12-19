import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildStagePrompt } from "../packages/runtime/src/flow/prompt.js";
import { makeWorkspace } from "./helpers/write-side-runtime.js";

test("workflow prompt cost control removes exact duplicate bodies and keeps independent review sources", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDir = path.join(workspace, ".agentmesh", "runs", "context-cost");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
    schema_version: 2, run_id: "context-cost", workflow: "context-cost",
    stages: ["plan", "execute", "review", "decide"], stage_nodes: [
      { id: "plan", type: "plan", occurrence: 1 }, { id: "execute", type: "execute", occurrence: 1 },
      { id: "review", type: "review", occurrence: 1 }, { id: "decide", type: "decide", occurrence: 1 },
    ], stage_assignments: { plan: ["current"], execute: ["current"], review: ["opus", "deepseek"], decide: ["current"] },
    run_status: "awaiting_current", current_stage: "decide",
    stage_status: { plan: "completed", execute: "completed", review: "completed", decide: "planned" },
    stage_attempts: {}, user_gate: false,
  }));
  writeFileSync(path.join(runDir, "request.md"), "# Request\n\nKeep independent findings.\n");
  writeFileSync(path.join(runDir, "assignment.toml"), "");
  const shared = "Verification evidence: all 42 cases passed.\n";
  writeFileSync(path.join(runDir, "plan.md"), shared);
  writeFileSync(path.join(runDir, "handoff.md"), shared);
  writeFileSync(path.join(runDir, "findings.md"), "# Findings\n\nNo blocking defect.\n");
  mkdirSync(path.join(runDir, "reviews"), { recursive: true });
  writeFileSync(path.join(runDir, "reviews", "opus.md"), "Opus independent source: no blocking defect.\n");
  writeFileSync(path.join(runDir, "reviews", "deepseek.md"), "DeepSeek independent source: no blocking defect.\n");
  const prompt = buildStagePrompt(runDir, "decide", workspace);
  assert.equal(prompt.match(/Verification evidence: all 42 cases passed\./g)?.length, 1);
  assert.match(prompt, /Identical content already appears in plan\.md/);
  assert.match(prompt, /Prior Output: review/);
  assert.equal(prompt.match(/Opus independent source: no blocking defect\./g)?.length, 1);
  assert.equal(prompt.match(/DeepSeek independent source: no blocking defect\./g)?.length, 1);
});
