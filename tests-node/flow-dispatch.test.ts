import { PROJECT_VERSION } from "./helpers/project-version.js";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { loadArtifacts } from "../packages/runtime/src/packet/io.js";
import { withRunMutationLockAsync } from "../packages/runtime/src/packet/lock.js";
import { dispatchFlowStage } from "../packages/runtime/src/flow/dispatch.js";
import { addCorrection, supersedeCorrection } from "../packages/runtime/src/corrections/index.js";
import {
  listRegisteredWorkspaces,
  recordWorkspaceActivity,
} from "../packages/runtime/src/workspaces/registry.js";
import { captureSideRuntimeCli } from "./helpers/cli-in-process.js";
import {
  makeWorkspace,
  writeConfig,
  writeExecutable,
  writeRunMutationLock,
} from "./helpers/write-side-runtime.js";
import { groupedScenarios } from "./helpers/grouped-tests.js";

// Session state-machine integration uses disposable fake CLIs. Production
// dispatch remains fresh-only unless this explicit experimental gate is set.
process.env.AGENTMESH_ENABLE_EXPERIMENTAL_REVIEWER_SESSIONS = "1";

function bashString(value: string): string {
  return JSON.stringify(value);
}

function workspaceRegistry(workspace: string): string {
  return path.join(workspace, ".home", ".config", "agentmesh", "workspaces.json");
}

function resetRecordedAt(workspace: string, timestamp: string): void {
  recordWorkspaceActivity(workspace, {
    registryPath: workspaceRegistry(workspace),
    now: timestamp,
  });
}

function assertWorkspaceRecordRefreshed(workspace: string, staleTimestamp: string): void {
  const entries = listRegisteredWorkspaces({ registryPath: workspaceRegistry(workspace) });
  const entry = entries.find((item) => item.path === realpathSync(workspace));
  assert.ok(entry, "workspace should be registered");
  assert.equal(entry.enabled, true);
  assert.notEqual(entry.last_recorded_at, staleTimestamp);
  assert.match(entry.last_recorded_at ?? "", /^\d{4}-\d{2}-\d{2}T/);
}

function writeOutputAgent(scriptPath: string, body: string): void {
  writeExecutable(
    scriptPath,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "mkdir -p \"$(dirname \"$output_file\")\"",
      body,
      "",
    ].join("\n"),
  );
}

function generatedRunText(runDir: string): string {
  const files = readdirSync(runDir, { recursive: true })
    .map((entry) => path.join(runDir, entry.toString()))
    .filter((filePath) => statSync(filePath).isFile());
  return files.map((filePath) => readFileSync(filePath, "utf-8")).join("\n");
}

test("flow dispatch scenarios", groupedScenarios([
  ["flow dispatch, attach, resume, and retry refresh current workspace registry activity", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const planner = path.join(workspace, "planner.sh");
  const modeFile = path.join(workspace, "retry-mode.txt");
  writeOutputAgent(
    planner,
    [
      `mode_file=${bashString(modeFile)}`,
      "if [[ -f \"$mode_file\" ]] && grep -q fail \"$mode_file\"; then",
      "  echo 'planned failure' >&2",
      "  exit 7",
      "fi",
      "printf '# Plan\\n\\nDispatched.\\n' > \"$output_file\"",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.planner]",
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );

  const dispatchRun = await captureSideRuntimeCli(workspace, [
    "--config", config, "flow", "run", "--plan", "planner", "--execute", "current", "--review", "current", "--decide", "current",
    "--task", "dispatch records workspace", "--run-id", "dispatch-records-workspace",
  ]);
  assert.equal(dispatchRun.status, 0, dispatchRun.stderr);
  const dispatchStale = "2026-06-10T00:00:00.000Z";
  resetRecordedAt(workspace, dispatchStale);
  const dispatch = await captureSideRuntimeCli(workspace, ["--config", config, "flow", "dispatch", "dispatch-records-workspace", "--stage", "plan"]);
  assert.equal(dispatch.status, 0, dispatch.stderr);
  assertWorkspaceRecordRefreshed(workspace, dispatchStale);

  const attachRun = await captureSideRuntimeCli(workspace, [
    "flow", "run", "--plan", "current", "--execute", "current", "--review", "current", "--decide", "current",
    "--task", "attach records workspace", "--run-id", "attach-records-workspace",
  ]);
  assert.equal(attachRun.status, 0, attachRun.stderr);
  const attachStale = "2026-06-10T00:01:00.000Z";
  resetRecordedAt(workspace, attachStale);
  const attach = await captureSideRuntimeCli(workspace, ["flow", "attach", "attach-records-workspace", "--stage", "plan", "--text", "# Plan\n\nAttached."]);
  assert.equal(attach.status, 0, attach.stderr);
  assertWorkspaceRecordRefreshed(workspace, attachStale);

  const resumeRun = await captureSideRuntimeCli(workspace, [
    "flow", "run", "--plan", "current", "--execute", "current", "--review", "current", "--decide", "current",
    "--task", "resume records workspace", "--run-id", "resume-records-workspace",
  ]);
  assert.equal(resumeRun.status, 0, resumeRun.stderr);
  const resumeStale = "2026-06-10T00:02:00.000Z";
  resetRecordedAt(workspace, resumeStale);
  const resume = await captureSideRuntimeCli(workspace, ["flow", "resume", "resume-records-workspace", "--stage", "plan"]);
  assert.equal(resume.status, 0, resume.stderr);
  assertWorkspaceRecordRefreshed(workspace, resumeStale);

  writeFileSync(modeFile, "fail\n");
  const retryRun = await captureSideRuntimeCli(workspace, [
    "--config", config, "flow", "run", "--plan", "planner", "--execute", "current", "--review", "current", "--decide", "current",
    "--task", "retry records workspace", "--run-id", "retry-records-workspace",
  ]);
  assert.equal(retryRun.status, 0, retryRun.stderr);
  const failedDispatch = await captureSideRuntimeCli(workspace, ["--config", config, "flow", "dispatch", "retry-records-workspace", "--stage", "plan"]);
  assert.equal(failedDispatch.status, 1);
  writeFileSync(modeFile, "pass\n");
  const retryStale = "2026-06-10T00:03:00.000Z";
  resetRecordedAt(workspace, retryStale);
  const retry = await captureSideRuntimeCli(workspace, ["--config", config, "flow", "retry", "retry-records-workspace", "--stage", "plan"]);
  assert.equal(retry.status, 0, retry.stderr);
  assertWorkspaceRecordRefreshed(workspace, retryStale);
}],
  ["continuous review dispatch writes safe provenance then resumes without leaking the provider ID", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reviewer = path.join(workspace, "reviewer-session.sh");
  const workflow = path.join(workspace, "review-only.toml");
  writeFileSync(workflow, [
    "schema_version = 1",
    "workflow_recipe_version = 1",
    "compatible_packet_schema_versions = [2]",
    'name = "Review Only"',
    'stages = ["review"]',
    'description = "Dispatch one review stage."',
    'when_to_use = ["Focused session dispatch test."]',
    'packet_artifacts = ["findings.md"]',
    'quality_gates = ["Review output exists."]',
    "",
  ].join("\n"));
  writeExecutable(
    reviewer,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "session='session-test-123'",
      "if [[ \"$*\" == *\"--resume\"* ]]; then printf 'resume\\n' >> \"$0.resume-marker\"; fi",
      "printf '%s\\n' \\",
      "  \"{\\\"type\\\":\\\"system\\\",\\\"subtype\\\":\\\"init\\\",\\\"session_id\\\":\\\"$session\\\"}\" \\",
      "  \"{\\\"type\\\":\\\"assistant\\\",\\\"session_id\\\":\\\"$session\\\",\\\"message\\\":{\\\"content\\\":[{\\\"type\\\":\\\"text\\\",\\\"text\\\":\\\"review output\\\"}]}}\" \\",
      "  \"{\\\"type\\\":\\\"result\\\",\\\"subtype\\\":\\\"success\\\",\\\"is_error\\\":false,\\\"session_id\\\":\\\"$session\\\",\\\"result\\\":\\\"review output\\\"}\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.reviewer]",
      'adapter = "claude-code-cli"',
      `command = "${reviewer}"`,
      "args = []",
      'model = "claude-sonnet-4-6"',
      'reasoning_effort = "high"',
      'capabilities = ["review"]',
      "",
    ].join("\n"),
  );
  const scope = "amscope_v1:11111111-1111-4111-8111-111111111111";
  for (const runId of ["session-first", "session-second"]) {
    const run = await captureSideRuntimeCli(workspace, [
      "--config", config,
      "flow", "run",
      "--workflow-file", workflow, "--review", "reviewer",
      "--task", "session dispatch",
      "--review-session-mode", "interactive_continuous",
      "--host-kind", "codex", "--conversation-scope", scope,
      "--run-id", runId,
    ]);
    assert.equal(run.status, 0, run.stderr);
    const dispatch = await captureSideRuntimeCli(workspace, ["--config", config, "flow", "dispatch", runId, "--stage", "review"]);
    assert.equal(dispatch.status, 0, dispatch.stderr);
  }
  const first = JSON.parse(readFileSync(path.join(workspace, ".agentmesh", "runs", "session-first", "status.json"), "utf-8"));
  const secondDir = path.join(workspace, ".agentmesh", "runs", "session-second");
  const second = JSON.parse(readFileSync(path.join(secondDir, "status.json"), "utf-8"));
  assert.equal(first.stage_attempts.review[0].session_mode, "fresh");
  assert.equal(first.stage_attempts.review[0].registry_write, true);
  assert.equal(second.stage_attempts.review[0].session_mode, "resumed");
  assert.equal(second.stage_attempts.review[0].hermetic, false);
  assert.equal(second.stage_attempts.review[0].non_hermetic_reason, "session_resume");
  const resumedPrompt = readFileSync(path.join(secondDir, "prompts", "review.md"), "utf-8");
  assert.equal(resumedPrompt.match(/## Since Last Reviewer Session Turn/g)?.length, 1);
  assert.match(resumedPrompt, /- previous_file_line_references_are_stale: true/);
  assert.match(resumedPrompt, /- authoritative_evidence: current packet request\/diff\/verification\/corrections/);
  assert.doesNotMatch(resumedPrompt, /session-test-123/);
  assert.equal(readFileSync(`${reviewer}.resume-marker`, "utf-8"), "resume\n");
  assert.doesNotMatch(readFileSync(`${reviewer}.resume-marker`, "utf-8"), /session-test-123/);
  const packetText = [
    readFileSync(path.join(secondDir, "status.json"), "utf-8"),
    readFileSync(path.join(secondDir, "events.jsonl"), "utf-8"),
    readFileSync(path.join(secondDir, "findings.md"), "utf-8"),
  ].join("\n");
  assert.doesNotMatch(packetText, /session-test-123/);
  assert.doesNotMatch(generatedRunText(secondDir), /session-test-123/);
}],
  ["correction impact controls real continuous dispatch resume without fingerprinting correction text", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reviewer = path.join(workspace, "correction-reviewer.sh");
  const workflow = path.join(workspace, "review-only.toml");
  writeFileSync(workflow, [
    "schema_version = 1", "workflow_recipe_version = 1", "compatible_packet_schema_versions = [2]",
    'name = "Review Only"', 'stages = ["review"]', 'description = "Correction session test."',
    'when_to_use = ["Correction impact."]', 'packet_artifacts = ["findings.md"]', 'quality_gates = ["Review output exists."]', "",
  ].join("\n"));
  writeExecutable(reviewer, [
    "#!/usr/bin/env bash", "set -euo pipefail", "session='session-test-123'",
    "if [[ \"$*\" == *\"--resume\"* ]]; then printf 'resume\\n' >> \"$0.resume-marker\"; fi",
    "printf '%s\\n' \\",
    "  \"{\\\"type\\\":\\\"system\\\",\\\"subtype\\\":\\\"init\\\",\\\"session_id\\\":\\\"$session\\\"}\" \\",
    "  \"{\\\"type\\\":\\\"assistant\\\",\\\"session_id\\\":\\\"$session\\\",\\\"message\\\":{\\\"content\\\":[{\\\"type\\\":\\\"text\\\",\\\"text\\\":\\\"review output\\\"}]}}\" \\",
    "  \"{\\\"type\\\":\\\"result\\\",\\\"subtype\\\":\\\"success\\\",\\\"is_error\\\":false,\\\"session_id\\\":\\\"$session\\\",\\\"result\\\":\\\"review output\\\"}\"",
    "",
  ].join("\n"));
  const config = writeConfig(workspace, [
    "[agents.reviewer]", 'adapter = "claude-code-cli"', `command = "${reviewer}"`, "args = []",
    'model = "claude-sonnet-4-6"', 'reasoning_effort = "high"', 'capabilities = ["review"]', "",
  ].join("\n"));
  const scope = "amscope_v1:44444444-4444-4444-8444-444444444444";
  const run = async (id: string) => {
    const created = await captureSideRuntimeCli(workspace, ["--config", config, "flow", "run", "--workflow-file", workflow, "--review", "reviewer", "--task", "correction impact", "--review-session-mode", "interactive_continuous", "--host-kind", "codex", "--conversation-scope", scope, "--run-id", id]);
    assert.equal(created.status, 0, created.stderr);
    const dispatched = await captureSideRuntimeCli(workspace, ["--config", config, "flow", "dispatch", id, "--stage", "review"]);
    assert.equal(dispatched.status, 0, dispatched.stderr);
    return path.join(workspace, ".agentmesh", "runs", id);
  };

  await run("correction-first");
  addCorrection({ id: "data", scope: "review", statement: "DATA_CORRECTION", sessionImpact: "data" }, workspace);
  const dataRun = await run("correction-data");
  assert.equal(JSON.parse(readFileSync(path.join(dataRun, "status.json"), "utf-8")).stage_attempts.review[0].session_mode, "resumed");
  assert.match(readFileSync(path.join(dataRun, "prompts", "review.md"), "utf-8"), /DATA_CORRECTION/);

  addCorrection({ id: "persona", scope: "review", statement: "PERSONA_TEXT_MUST_NOT_FINGERPRINT", sessionImpact: "persona" }, workspace);
  const personaRun = await run("correction-persona");
  assert.equal(JSON.parse(readFileSync(path.join(personaRun, "status.json"), "utf-8")).stage_attempts.review[0].session_mode, "fresh");
  supersedeCorrection("persona", { id: "persona-v2", statement: "PERSONA_V2_TEXT", sessionImpact: "persona" }, workspace);
  const supersededRun = await run("correction-supersede");
  assert.equal(JSON.parse(readFileSync(path.join(supersededRun, "status.json"), "utf-8")).stage_attempts.review[0].session_mode, "fresh");
  supersedeCorrection("persona-v2", { id: "persona-removed", statement: "ordinary data replacement", sessionImpact: "data" }, workspace);
  const removedRun = await run("correction-removal");
  assert.equal(JSON.parse(readFileSync(path.join(removedRun, "status.json"), "utf-8")).stage_attempts.review[0].session_mode, "fresh");
  addCorrection({ id: "system", scope: "review", statement: "SYSTEM_TEXT_MUST_NOT_FINGERPRINT", sessionImpact: "system" }, workspace);
  const systemRun = await run("correction-system");
  assert.equal(JSON.parse(readFileSync(path.join(systemRun, "status.json"), "utf-8")).stage_attempts.review[0].session_mode, "fresh");
  assert.equal(readFileSync(`${reviewer}.resume-marker`, "utf-8"), "resume\n");
  assert.doesNotMatch(generatedRunText(systemRun), /session-test-123/);
  const userConfig = path.join(workspace, ".home", ".config", "agentmesh", "config.toml");
  writeFileSync(userConfig, `${readFileSync(userConfig, "utf-8")}context_level = "lean"\n`);
  const contextRun = await run("correction-context-level");
  assert.equal(JSON.parse(readFileSync(path.join(contextRun, "status.json"), "utf-8")).stage_attempts.review[0].session_mode, "fresh");
  assert.equal(readFileSync(`${reviewer}.resume-marker`, "utf-8"), "resume\n", "a context-level change never resumes the prior session");
}],
  ["expired continuous reviewer resume recovers once before the existing lane can succeed", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reviewer = path.join(workspace, "reviewer-expired-session.sh");
  const workflow = path.join(workspace, "review-only.toml");
  writeFileSync(workflow, [
    "schema_version = 1",
    "workflow_recipe_version = 1",
    "compatible_packet_schema_versions = [2]",
    'name = "Review Only"',
    'stages = ["review"]',
    'description = "Dispatch one review stage."',
    'when_to_use = ["Focused session failure recovery test."]',
    'packet_artifacts = ["findings.md"]',
    'quality_gates = ["Review output exists."]',
    "",
  ].join("\n"));
  writeExecutable(
    reviewer,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "session='session-test-123'",
      "if [[ \"$*\" == *\"--resume\"* ]]; then",
      "  printf 'resume\\n' >> \"$0.resume-marker\"",
      "  printf 'No conversation found with session ID: %s\\n' \"$session\" >&2",
      "  exit 1",
      "fi",
      "printf '%s\\n' \\",
      "  \"{\\\"type\\\":\\\"system\\\",\\\"subtype\\\":\\\"init\\\",\\\"session_id\\\":\\\"$session\\\"}\" \\",
      "  \"{\\\"type\\\":\\\"assistant\\\",\\\"session_id\\\":\\\"$session\\\",\\\"message\\\":{\\\"content\\\":[{\\\"type\\\":\\\"text\\\",\\\"text\\\":\\\"review output\\\"}]}}\" \\",
      "  \"{\\\"type\\\":\\\"result\\\",\\\"subtype\\\":\\\"success\\\",\\\"is_error\\\":false,\\\"session_id\\\":\\\"$session\\\",\\\"result\\\":\\\"review output\\\"}\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(workspace, [
    "[agents.reviewer]",
    'adapter = "claude-code-cli"',
    `command = "${reviewer}"`,
    "args = []",
    'model = "claude-sonnet-4-6"',
    'reasoning_effort = "high"',
    'capabilities = ["review"]',
    "",
  ].join("\n"));
  const scope = "amscope_v1:22222222-2222-4222-8222-222222222222";
  for (const runId of ["expired-first", "expired-second"]) {
    const run = await captureSideRuntimeCli(workspace, [
      "--config", config,
      "flow", "run",
      "--workflow-file", workflow, "--review", "reviewer",
      "--task", "session expiry recovery",
      "--review-session-mode", "interactive_continuous",
      "--host-kind", "codex", "--conversation-scope", scope,
      "--run-id", runId,
    ]);
    assert.equal(run.status, 0, run.stderr);
    const dispatch = await captureSideRuntimeCli(workspace, ["--config", config, "flow", "dispatch", runId, "--stage", "review"]);
    assert.equal(dispatch.status, 0, dispatch.stderr);
  }
  const secondDir = path.join(workspace, ".agentmesh", "runs", "expired-second");
  const second = JSON.parse(readFileSync(path.join(secondDir, "status.json"), "utf-8"));
  assert.equal(second.stage_attempts.review[0].session_mode, "fallback_fresh");
  assert.equal(second.stage_attempts.review[0].registry_write, true);
  assert.doesNotMatch(readFileSync(path.join(secondDir, "prompts", "review.md"), "utf-8"), /Since Last Reviewer Session Turn/);
  const events = readFileSync(path.join(secondDir, "events.jsonl"), "utf-8");
  assert.match(events, /reviewer_session\.resume_failed/);
  assert.match(events, /reviewer_session\.closed/);
  assert.match(events, /reviewer_session\.rotated/);
  assert.match(events, /reviewer_session\.fallback_fresh/);
  assert.equal(readFileSync(`${reviewer}.resume-marker`, "utf-8"), "resume\n");
  assert.doesNotMatch(readFileSync(`${reviewer}.resume-marker`, "utf-8"), /session-test-123/);
  assert.doesNotMatch([
    readFileSync(path.join(secondDir, "status.json"), "utf-8"),
    events,
    readFileSync(path.join(secondDir, "findings.md"), "utf-8"),
  ].join("\n"), /session-test-123/);
  assert.doesNotMatch(generatedRunText(secondDir), /session-test-123/);
}],
  ["timed-out structured resume keeps timeout provenance and does not fresh recover", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reviewer = path.join(workspace, "reviewer-timeout-session.sh");
  const workflow = path.join(workspace, "review-only.toml");
  writeFileSync(workflow, [
    "schema_version = 1", "workflow_recipe_version = 1", "compatible_packet_schema_versions = [2]",
    'name = "Review Only"', 'stages = ["review"]', 'description = "Timeout test."',
    'when_to_use = ["Timeout provenance."]', 'packet_artifacts = ["findings.md"]', 'quality_gates = ["Review."]', "",
  ].join("\n"));
  writeExecutable(reviewer, [
    "#!/usr/bin/env bash", "set -euo pipefail", "session='session-test-123'",
    "if [[ \"$*\" == *\"--resume\"* ]]; then sleep 2; exit 0; fi",
    "printf '%s\\n' \\",
    "  \"{\\\"type\\\":\\\"system\\\",\\\"subtype\\\":\\\"init\\\",\\\"session_id\\\":\\\"$session\\\"}\" \\",
    "  \"{\\\"type\\\":\\\"assistant\\\",\\\"session_id\\\":\\\"$session\\\",\\\"message\\\":{\\\"content\\\":[{\\\"type\\\":\\\"text\\\",\\\"text\\\":\\\"review output\\\"}]}}\" \\",
    "  \"{\\\"type\\\":\\\"result\\\",\\\"subtype\\\":\\\"success\\\",\\\"is_error\\\":false,\\\"session_id\\\":\\\"$session\\\",\\\"result\\\":\\\"review output\\\"}\"",
    "",
  ].join("\n"));
  const config = writeConfig(workspace, [
    "[agents.reviewer]", 'adapter = "claude-code-cli"', `command = "${reviewer}"`, "args = []",
    'model = "claude-sonnet-4-6"', 'reasoning_effort = "high"', 'capabilities = ["review"]', "",
  ].join("\n"));
  const scope = "amscope_v1:33333333-3333-4333-8333-333333333333";
  const run = async (runId: string) => await captureSideRuntimeCli(workspace, ["--config", config, "flow", "run", "--workflow-file", workflow, "--review", "reviewer", "--task", "timeout", "--review-session-mode", "interactive_continuous", "--host-kind", "codex", "--conversation-scope", scope, "--run-id", runId]);
  const firstRun = await run("timeout-first");
  assert.equal(firstRun.status, 0, firstRun.stderr);
  const firstDispatch = await captureSideRuntimeCli(workspace, ["--config", config, "flow", "dispatch", "timeout-first", "--stage", "review", "--timeout-secs", "5"]);
  assert.equal(firstDispatch.status, 0, firstDispatch.stderr);
  assert.equal((await run("timeout-second")).status, 0);
  const dispatch = await captureSideRuntimeCli(workspace, ["--config", config, "flow", "dispatch", "timeout-second", "--stage", "review", "--timeout-secs", "1"]);
  assert.notEqual(dispatch.status, 0);
  const status = JSON.parse(readFileSync(path.join(workspace, ".agentmesh", "runs", "timeout-second", "status.json"), "utf-8"));
  const attempt = status.stage_attempts.review[0];
  assert.equal(attempt.status, "timed_out");
  assert.equal(attempt.error_kind, "timeout");
  assert.equal(attempt.session_mode, "resumed");
  assert.equal(attempt.registry_write, false);
}],
  ["plan fanout writes isolated outputs and synthesizes canonical plan", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const planner = path.join(workspace, "planner.sh");
  writeExecutable(
    planner,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "prompt_file=''",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --prompt-file) prompt_file=\"$2\"; shift 2 ;;",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "agent_name=$(basename \"$output_file\" .md)",
      "if [[ \"$output_file\" == */plan.md ]]; then",
      "  grep -q \"## Fanout Outputs\" \"$prompt_file\"",
      "  grep -q \"planner_a candidate\" \"$prompt_file\"",
      "  grep -q \"planner_b candidate\" \"$prompt_file\"",
      "  printf '# Plan\\n\\nSynthesized from planner_a and planner_b.\\n\\n```agentmesh-stage-summary\\n{\"task\":\"制定计划\",\"outcome\":\"合并两位候选计划\",\"process\":\"综合候选\"}\\n```\\n' > \"$output_file\"",
      "else",
      "  grep -q \"Agent: ${agent_name}\" \"$prompt_file\"",
      "  printf '# Plan\\n\\n%s candidate.\\n\\n```agentmesh-stage-summary\\n{\"task\":\"制定计划\",\"outcome\":\"%s 候选计划\",\"process\":\"独立规划\"}\\n```\\n' \"$agent_name\" \"$agent_name\" > \"$output_file\"",
      "fi",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.planner_a]",
      'label = "Planner A"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
      "[agents.planner_b]",
      'label = "Planner B"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--plan",
    "planner_a",
    "--plan",
    "planner_b",
    "--execute",
    "current",
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "plan fanout",
    "--run-id",
    "plan-fanout-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  await dispatchFlowStage(
    "plan-fanout-flow",
    "plan",
    {
      configPath: path.join(workspace, ".home", ".config", "agentmesh", "config.toml"),
    },
    workspace,
  );

  const runDir = path.join(workspace, ".agentmesh", "runs", "plan-fanout-flow");
  assert.match(readFileSync(path.join(runDir, "outputs", "plan", "planner_a.md"), "utf-8"), /planner_a candidate/);
  assert.match(readFileSync(path.join(runDir, "outputs", "plan", "planner_b.md"), "utf-8"), /planner_b candidate/);
  assert.match(readFileSync(path.join(runDir, "plan.md"), "utf-8"), /Synthesized from planner_a and planner_b/);

  const artifacts = loadArtifacts(runDir);
  assert.equal(artifacts.output_plan_planner_a.path, "outputs/plan/planner_a.md");
  assert.equal(artifacts.output_plan_planner_b.path, "outputs/plan/planner_b.md");
  assert.equal(artifacts.plan.path, "plan.md");
  assert.equal(artifacts.prompt_plan_synthesis.path, "prompts/plan/synthesis.md");

  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.equal(status.context_bytes, 0);
  assert.equal(status.prompt_bytes.prompt_plan_planner_a.path, "prompts/plan/planner_a.md");
  assert.equal(status.prompt_bytes.prompt_plan_planner_a.stage, "plan");
  assert.equal(status.prompt_bytes.prompt_plan_planner_a.agent, "planner_a");
  assert.ok(status.prompt_bytes.prompt_plan_planner_a.bytes > 0);
  assert.equal(status.prompt_bytes.prompt_plan_planner_b.path, "prompts/plan/planner_b.md");
  assert.equal(status.prompt_bytes.prompt_plan_synthesis.path, "prompts/plan/synthesis.md");
  assert.equal(status.prompt_bytes.prompt_plan_synthesis.kind, "synthesis");
  assert.ok(status.prompt_bytes.prompt_plan_synthesis.bytes > status.prompt_bytes.prompt_plan_planner_a.bytes);

  const statusJson = await captureSideRuntimeCli(workspace, ["flow", "status", "plan-fanout-flow", "--json"]);
  assert.equal(statusJson.status, 0, statusJson.stderr);
  assert.equal(JSON.parse(statusJson.stdout).prompt_bytes.prompt_plan_synthesis.bytes, status.prompt_bytes.prompt_plan_synthesis.bytes);

  const synthesisPrompt = readFileSync(path.join(runDir, "prompts", "plan", "synthesis.md"), "utf-8");
  assert.match(synthesisPrompt, /Packet Directory: \.agentmesh\/runs\/plan-fanout-flow/);
  assert.ok(synthesisPrompt.indexOf("### planner_a") < synthesisPrompt.indexOf("### planner_b"));
  assert.match(readFileSync(path.join(runDir, "prompts", "plan", "planner_a.md"), "utf-8"), /## Stage Summary Contract/);
  assert.equal(status.stage_summaries.plan.length, 2);
  assert.deepEqual(status.stage_summaries.plan.map((summary: Record<string, unknown>) => ({
    agent_id: summary.agent_id,
    outcome: summary.outcome,
    origin: summary.origin,
    status: summary.status,
    lane_id: summary.lane_id,
    attempt: summary.attempt,
    source_ref: summary.source_ref,
  })), [
    { agent_id: "planner_a", outcome: "planner_a 候选计划", origin: "producer", status: "completed", lane_id: "plan:planner_a", attempt: 1, source_ref: "outputs/plan/planner_a.md" },
    { agent_id: "planner_b", outcome: "planner_b 候选计划", origin: "producer", status: "completed", lane_id: "plan:planner_b", attempt: 1, source_ref: "outputs/plan/planner_b.md" },
  ]);
  assert.equal(status.stage_results.plan.origin, "aggregator");
  assert.equal(status.stage_results.plan.status, "completed");
  assert.equal(status.stage_results.plan.outcome, "合并两位候选计划");
  assert.equal(status.stage_results.plan.agent_id, "planner_a");
  assert.equal(status.stage_results.plan.source_ref, "plan.md");
  assert.equal(status.stage_results.plan.lane_id, "plan:synthesis");
  assert.equal(status.stage_results.plan.attempt, 2);
  assert.equal(status.stage_summary_warnings?.plan, undefined);
}],
  ["plan fanout failure preserves successful member summary and retry replaces partial results", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const planner = path.join(workspace, "partial-planner.sh");
  const stateDir = path.join(workspace, "plan-state");
  writeExecutable(
    planner,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      `state_dir=${bashString(stateDir)}`,
      "mkdir -p \"$state_dir\"",
      "agent_name=$(basename \"$output_file\" .md)",
      "if [[ \"$output_file\" == */plan.md ]]; then",
      "  printf '# Plan\\n\\nSynthesized after retry.\\n\\n```agentmesh-stage-summary\\n{\"task\":\"制定计划\",\"outcome\":\"合并两位候选计划\",\"process\":\"综合候选\"}\\n```\\n' > \"$output_file\"",
      "  exit 0",
      "fi",
      "if [[ \"$agent_name\" == \"planner_b\" && ! -f \"$state_dir/allow-b\" ]]; then",
      "  echo 'planner_b failed' >&2",
      "  exit 7",
      "fi",
      "printf '# Plan\\n\\n%s candidate.\\n\\n```agentmesh-stage-summary\\n{\"task\":\"制定计划\",\"outcome\":\"%s 候选计划\",\"process\":\"独立规划\"}\\n```\\n' \"$agent_name\" \"$agent_name\" > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.planner_a]",
      'label = "Planner A"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'output_file_arg = "--output-file"',
      "",
      "[agents.planner_b]",
      'label = "Planner B"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--plan",
    "planner_a",
    "--plan",
    "planner_b",
    "--execute",
    "current",
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "partial plan fanout",
    "--run-id",
    "partial-plan-fanout-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "partial-plan-fanout-flow",
    "--stage",
    "plan",
  ]);
  assert.notEqual(dispatch.status, 0);
  const runDir = path.join(workspace, ".agentmesh", "runs", "partial-plan-fanout-flow");
  const between = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.equal(between.stage_status.plan, "failed");
  assert.equal(between.stage_summaries.plan.length, 2);
  const betweenByAgent = Object.fromEntries(between.stage_summaries.plan.map((summary: Record<string, unknown>) => [summary.agent_id, summary]));
  assert.equal(betweenByAgent.planner_a.origin, "producer");
  assert.equal(betweenByAgent.planner_a.status, "completed");
  assert.equal(betweenByAgent.planner_a.lane_id, "plan:planner_a");
  assert.equal(betweenByAgent.planner_a.source_ref, "outputs/plan/planner_a.md");
  assert.equal(betweenByAgent.planner_b.origin, "runtime");
  assert.equal(betweenByAgent.planner_b.status, "failed");
  assert.equal(betweenByAgent.planner_b.outcome, "未产出：退出码 7");
  assert.equal(betweenByAgent.planner_b.lane_id, "plan:planner_b");
  assert.equal(betweenByAgent.planner_b.attempt, 1);
  assert.equal(between.stage_results.plan.origin, "runtime");
  assert.equal(between.stage_results.plan.status, "partial");
  assert.match(between.stage_results.plan.outcome, /部分成员失败：成功 1 个，失败 1 个（planner_b 退出码 7）/);
  assert.equal(between.stage_summary_warnings?.plan, undefined);

  writeFileSync(path.join(stateDir, "allow-b"), "true\n");
  const retried = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "retry",
    "partial-plan-fanout-flow",
    "--stage",
    "plan",
  ]);
  assert.equal(retried.status, 0, retried.stderr);
  const after = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.equal(after.stage_status.plan, "completed");
  assert.equal(after.stage_summaries.plan.length, 2);
  assert.deepEqual(after.stage_summaries.plan.map((summary: Record<string, unknown>) => ({
    agent_id: summary.agent_id,
    origin: summary.origin,
    status: summary.status,
    lane_id: summary.lane_id,
    attempt: summary.attempt,
  })), [
    { agent_id: "planner_a", origin: "producer", status: "completed", lane_id: "plan:planner_a", attempt: 1 },
    { agent_id: "planner_b", origin: "producer", status: "completed", lane_id: "plan:planner_b", attempt: 2 },
  ]);
  assert.equal(after.stage_results.plan.origin, "aggregator");
  assert.equal(after.stage_results.plan.status, "completed");
  assert.equal(after.stage_results.plan.lane_id, "plan:synthesis");
  assert.equal(after.stage_results.plan.attempt, 2);
  assert.equal(after.stage_summary_warnings?.plan, undefined);
}],
  ["plan fanout serializes potential writers in the same workspace", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const planner = path.join(workspace, "concurrent-planner.sh");
  const markerDir = path.join(workspace, "plan-markers");
  writeExecutable(
    planner,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "prompt_file=''",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --prompt-file) prompt_file=\"$2\"; shift 2 ;;",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      `marker_dir=${bashString(markerDir)}`,
      "mkdir -p \"$marker_dir\"",
      "agent_name=$(basename \"$output_file\" .md)",
      "if [[ \"$output_file\" == */plan.md ]]; then",
      "  grep -q \"planner_a concurrent candidate\" \"$prompt_file\"",
      "  grep -q \"planner_b concurrent candidate\" \"$prompt_file\"",
      "  printf '# Plan\\n\\nSynthesized concurrent candidates.\\n' > \"$output_file\"",
      "  exit 0",
      "fi",
      "case \"$agent_name\" in",
      "  planner_a) other_agent='planner_b' ;;",
      "  planner_b) other_agent='planner_a' ;;",
      "  *) echo \"unexpected planner: $agent_name\" >&2; exit 8 ;;",
      "esac",
      "run_dir=$(dirname \"$(dirname \"$(dirname \"$output_file\")\")\")",
      "grep -q \"Agent: ${agent_name}\" \"$prompt_file\"",
      "test -f \"$run_dir/prompts/plan/planner_a.md\"",
      "test -f \"$run_dir/prompts/plan/planner_b.md\"",
      "touch \"$marker_dir/${agent_name}.started\"",
      "mkdir \"$marker_dir/active-writer\"",
      "trap 'rmdir \"$marker_dir/active-writer\"' EXIT",
      "sleep 0.1",
      "printf '# Plan\\n\\n%s concurrent candidate.\\n' \"$agent_name\" > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.planner_a]",
      'label = "Planner A"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
      "[agents.planner_b]",
      'label = "Planner B"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--plan",
    "planner_a",
    "--plan",
    "planner_b",
    "--execute",
    "current",
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "concurrent plan fanout",
    "--run-id",
    "concurrent-plan-fanout-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "concurrent-plan-fanout-flow",
    "--stage",
    "plan",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);

  const runDir = path.join(workspace, ".agentmesh", "runs", "concurrent-plan-fanout-flow");
  assert.match(readFileSync(path.join(runDir, "plan.md"), "utf-8"), /Synthesized concurrent candidates/);
  const events = readFileSync(path.join(runDir, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const admissions = events.filter(event => ["stage.agent_started", "stage.agent_completed"].includes(event.event));
  assert.deepEqual(admissions.map(event => event.event), ["stage.agent_started", "stage.agent_completed", "stage.agent_started", "stage.agent_completed"]);
}],
  ["plan fanout prompts reference context without replaying it", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const planner = path.join(workspace, "context-aware-planner.sh");
  writeExecutable(
    planner,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "prompt_file=''",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --prompt-file) prompt_file=\"$2\"; shift 2 ;;",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "agent_name=$(basename \"$output_file\" .md)",
      "if [[ \"$output_file\" == */plan.md ]]; then",
      "  grep -q \"## Fanout Outputs\" \"$prompt_file\"",
      "  grep -q \"planner_a candidate\" \"$prompt_file\"",
      "  grep -q \"planner_b candidate\" \"$prompt_file\"",
      "  printf '# Plan\\n\\nSynthesized without replaying context.\\n' > \"$output_file\"",
      "else",
      "  grep -q \"Context artifact: context.md\" \"$prompt_file\"",
      "  ! grep -q \"CONTEXT_SENTINEL\" \"$prompt_file\"",
      "  printf '# Plan\\n\\n%s candidate.\\n' \"$agent_name\" > \"$output_file\"",
      "fi",
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(workspace, "large-context.md"),
    ["CONTEXT_SENTINEL", "x".repeat(8_000), ""].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.planner_a]",
      'label = "Planner A"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
      "[agents.planner_b]",
      'label = "Planner B"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--plan",
    "planner_a",
    "--plan",
    "planner_b",
    "--execute",
    "current",
    "--review",
    "current",
    "--decide",
    "current",
    "--context-file",
    "large-context.md",
    "--task",
    "plan fanout with large context",
    "--run-id",
    "plan-fanout-context-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "plan-fanout-context-flow",
    "--stage",
    "plan",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);

  const runDir = path.join(workspace, ".agentmesh", "runs", "plan-fanout-context-flow");
  const candidatePrompt = readFileSync(path.join(runDir, "prompts", "plan", "planner_a.md"), "utf-8");
  const synthesisPrompt = readFileSync(path.join(runDir, "prompts", "plan", "synthesis.md"), "utf-8");
  assert.match(candidatePrompt, /Context artifact: context\.md/);
  assert.match(candidatePrompt, /Context path: \.agentmesh\/runs\/plan-fanout-context-flow\/context\.md/);
  assert.doesNotMatch(candidatePrompt, /CONTEXT_SENTINEL/);
  assert.match(synthesisPrompt, /Packet Directory: \.agentmesh\/runs\/plan-fanout-context-flow/);
  assert.match(synthesisPrompt, /Context artifact: context\.md/);
  assert.match(synthesisPrompt, /Context path: \.agentmesh\/runs\/plan-fanout-context-flow\/context\.md/);
  assert.match(synthesisPrompt, /Context bytes: [0-9]+/);
  assert.doesNotMatch(synthesisPrompt, /was already provided to the candidate fanout prompts/);
  assert.doesNotMatch(synthesisPrompt, /CONTEXT_SENTINEL/);
  assert.match(synthesisPrompt, /context\.md/);

  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.ok(status.prompt_bytes.prompt_plan_planner_a.bytes < status.context_bytes);
  assert.ok(
    status.prompt_bytes.prompt_plan_synthesis.bytes < status.context_bytes,
    "synthesis prompt should avoid replaying full context",
  );
}],
  ["plan fanout synthesis prompt bounds long candidate outputs", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const planner = path.join(workspace, "long-output-planner.sh");
  writeExecutable(
    planner,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "prompt_file=''",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --prompt-file) prompt_file=\"$2\"; shift 2 ;;",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "agent_name=$(basename \"$output_file\" .md)",
      "if [[ \"$output_file\" == */plan.md ]]; then",
      "  grep -q \"## Fanout Outputs\" \"$prompt_file\"",
      "  grep -q \"LONG_OUTPUT_PREFIX\" \"$prompt_file\"",
      "  grep -q \"LONG_OUTPUT_TAIL_SHOULD_NOT_REPLAY\" \"$prompt_file\"",
      "  grep -q \"AgentMesh synthesis prompt truncated fanout output\" \"$prompt_file\"",
      "  grep -q \"RELEASE_SUMMARY_PREFIX\" \"$prompt_file\"",
      "  grep -q \"RELEASE_SUMMARY_TAIL_SHOULD_NOT_REPLAY\" \"$prompt_file\"",
      "  grep -q \"AgentMesh prompt assembly truncated release-summary.md\" \"$prompt_file\"",
      "  printf '# Plan\\n\\nSynthesized bounded candidate outputs.\\n' > \"$output_file\"",
      "else",
      "  printf '# Plan\\n\\nLONG_OUTPUT_PREFIX %s\\n' \"$agent_name\" > \"$output_file\"",
      "  head -c 12000 /dev/zero | tr '\\0' x >> \"$output_file\"",
      "  printf '\\nLONG_OUTPUT_TAIL_SHOULD_NOT_REPLAY\\n' >> \"$output_file\"",
      "fi",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.planner_a]",
      'label = "Planner A"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
      "[agents.planner_b]",
      'label = "Planner B"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--plan",
    "planner_a",
    "--plan",
    "planner_b",
    "--execute",
    "current",
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "plan fanout with long candidate outputs",
    "--run-id",
    "plan-fanout-long-output-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);
  const runDir = path.join(workspace, ".agentmesh", "runs", "plan-fanout-long-output-flow");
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

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "plan-fanout-long-output-flow",
    "--stage",
    "plan",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);

  const synthesisPrompt = readFileSync(path.join(runDir, "prompts", "plan", "synthesis.md"), "utf-8");
  assert.match(synthesisPrompt, /LONG_OUTPUT_PREFIX/);
  assert.match(synthesisPrompt, /LONG_OUTPUT_TAIL_SHOULD_NOT_REPLAY/);
  assert.match(synthesisPrompt, /AgentMesh synthesis prompt truncated fanout output/);
  assert.match(synthesisPrompt, /RELEASE_SUMMARY_PREFIX/);
  assert.match(synthesisPrompt, /RELEASE_SUMMARY_TAIL_SHOULD_NOT_REPLAY/);
  assert.match(synthesisPrompt, /AgentMesh prompt assembly truncated release-summary\.md/);

  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.ok(status.prompt_bytes.prompt_plan_synthesis.bytes < 45_000);
}],
  ["fanout concurrency limit runs candidate agents without overlap", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const planner = path.join(workspace, "limited-planner.sh");
  const stateDir = path.join(workspace, "limited-state");
  writeExecutable(
    planner,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      `state_dir=${bashString(stateDir)}`,
      "mkdir -p \"$state_dir\"",
      "agent_name=$(basename \"$output_file\" .md)",
      "if [[ \"$output_file\" == */plan.md ]]; then",
      "  printf '# Plan\\n\\nSynthesized after limited fanout.\\n' > \"$output_file\"",
      "  exit 0",
      "fi",
      "if ! mkdir \"$state_dir/active\"; then",
      "  echo \"overlap detected for ${agent_name}\" >&2",
      "  exit 11",
      "fi",
      "trap 'rmdir \"$state_dir/active\"' EXIT",
      "sleep 0.2",
      "printf '# Plan\\n\\n%s limited candidate.\\n' \"$agent_name\" > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.planner_a]",
      'label = "Planner A"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'output_file_arg = "--output-file"',
      "",
      "[agents.planner_b]",
      'label = "Planner B"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'output_file_arg = "--output-file"',
      "",
      "[execution_policy]",
      "max_fanout_concurrency = 1",
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--plan",
    "planner_a",
    "--plan",
    "planner_b",
    "--execute",
    "current",
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "limited plan fanout",
    "--run-id",
    "limited-plan-fanout-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "limited-plan-fanout-flow",
    "--stage",
    "plan",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);

  const runDir = path.join(workspace, ".agentmesh", "runs", "limited-plan-fanout-flow");
  assert.match(readFileSync(path.join(runDir, "plan.md"), "utf-8"), /Synthesized after limited fanout/);
}],
  ["dispatch records run, stage, and agent timing in status", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const planner = path.join(workspace, "planner.sh");
  writeExecutable(
    planner,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "printf '# Plan\\n\\nTimed plan.\\n' > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.planner]",
      'label = "Planner"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--plan",
    "planner",
    "--execute",
    "current",
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "record timing",
    "--run-id",
    "timed-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "timed-flow",
    "--stage",
    "plan",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);

  const status = JSON.parse(
    readFileSync(path.join(workspace, ".agentmesh", "runs", "timed-flow", "status.json"), "utf-8"),
  );
  assert.match(status.created_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(status.updated_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(status.stage_timing.plan.attempt_count, 1);
  assert.match(status.stage_timing.plan.started_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(status.stage_timing.plan.completed_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(status.stage_timing.plan.failed_at, undefined);
  assert.equal(typeof status.stage_timing.plan.duration_ms, "number");
  assert.equal(status.stage_timing.execute.attempt_count, 0);
  assert.equal(typeof status.runtime_timing.config_load_ms, "number");
  assert.equal(typeof status.runtime_timing.total_ms, "number");
  assert.equal(status.agent_timing.plan.planner.attempt_count, 1);
  assert.match(status.agent_timing.plan.planner.started_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(status.agent_timing.plan.planner.completed_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(typeof status.agent_timing.plan.planner.duration_ms, "number");
  assert.equal(typeof status.agent_timing.plan.planner.config_load_ms, "number");
  assert.equal(typeof status.agent_timing.plan.planner.adapter_spawn_ms, "number");
  assert.equal(typeof status.agent_timing.plan.planner.agent_total_ms, "number");
  assert.equal(typeof status.agent_timing.plan.planner.total_ms, "number");
  assert.equal(status.agent_timing.plan.planner.first_output_ms, undefined);

  const statusJson = await captureSideRuntimeCli(workspace, ["flow", "status", "timed-flow", "--json"]);
  assert.equal(statusJson.status, 0, statusJson.stderr);
  const statusPayload = JSON.parse(statusJson.stdout);
  assert.equal(typeof statusPayload.runtime_timing.total_ms, "number");
  assert.equal(typeof statusPayload.agent_timing.plan.planner.adapter_spawn_ms, "number");
}],
  ["dispatch rejects out-of-range timeout overrides", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const planner = path.join(workspace, "planner.sh");
  writeExecutable(
    planner,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "printf '# Plan\\n\\nPolicy run.\\n' > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.planner]",
      'label = "Planner"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--plan",
    "planner",
    "--execute",
    "current",
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "timeout policy",
    "--run-id",
    "timeout-policy-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "timeout-policy-flow",
    "--stage",
    "plan",
    "--timeout-secs",
    "9999",
  ]);
  assert.equal(dispatch.status, 1);
  assert.match(dispatch.stderr, /--timeout-secs must be between 1 and 3600/);
}],
  ["run_defaults adapter timeout is used as the fallback default and agent timeout takes precedence", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const planner = path.join(workspace, "planner.sh");
  writeExecutable(
    planner,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "printf '# Plan\\n\\nDefault timeout.\\n' > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.planner]",
      'label = "Planner"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'output_file_arg = "--output-file"',
      "",
      "[agents.timed_planner]",
      'label = "Timed Planner"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'output_file_arg = "--output-file"',
      "timeout_seconds = 45",
      "",
      "[run_defaults]",
      "adapter_timeout_secs = 120",
      "",
    ].join("\n"),
  );
  const first = await captureSideRuntimeCli(workspace, [
    "--config", config, "flow", "run",
    "--workflow", "w-4963ede2",
    "--plan", "planner", "--decide", "current",
    "--task", "default timeout", "--run-id", "run-default-timeout",
  ]);
  assert.equal(first.status, 0, first.stderr);
  const firstStatus = JSON.parse(readFileSync(path.join(workspace, ".agentmesh", "runs", "run-default-timeout", "status.json"), "utf-8"));
  assert.equal(firstStatus.stage_invocations.plan[0].timeout_seconds, 120);
  assert.equal(firstStatus.timeout_provenance.plan["plan:planner"], "run_default");

  const second = await captureSideRuntimeCli(workspace, [
    "--config", config, "flow", "run",
    "--workflow", "w-4963ede2",
    "--plan", "timed_planner", "--decide", "current",
    "--task", "agent timeout", "--run-id", "agent-timeout-override",
  ]);
  assert.equal(second.status, 0, second.stderr);
  const secondStatus = JSON.parse(readFileSync(path.join(workspace, ".agentmesh", "runs", "agent-timeout-override", "status.json"), "utf-8"));
  assert.equal(secondStatus.stage_invocations.plan[0].timeout_seconds, 45);
  assert.equal(secondStatus.timeout_provenance.plan["plan:timed_planner"], "agent");
}],
  ["dispatch records timed out attempts without fallback on terminal policy", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const sleepy = path.join(workspace, "sleepy.sh");
  writeExecutable(
    sleepy,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "sleep 2",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.sleepy]",
      'label = "Sleepy"',
      'adapter = "command"',
      `command = "${sleepy}"`,
      "args = []",
      'capabilities = ["plan"]',
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(workspace, "terminal-plan.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["plan", "decide"]',
      'description = "Terminal plan timeout."',
      'when_to_use = ["A terminal timeout is tested."]',
      'packet_artifacts = ["request.md", "plan.md", "decision.md"]',
      'quality_gates = ["Timeout attempts are recorded."]',
      "",
      "[failure_policy.stage_types.plan]",
      'mode = "terminal"',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow-file",
    "terminal-plan.toml",
    "--plan",
    "sleepy",
    "--decide",
    "current",
    "--task",
    "timeout attempt",
    "--run-id",
    "timeout-attempt-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "timeout-attempt-flow",
    "--stage",
    "plan",
    "--timeout-secs",
    "1",
  ]);
  assert.equal(dispatch.status, 1);
  assert.match(dispatch.stderr, /timed out/);

  const status = JSON.parse(
    readFileSync(path.join(workspace, ".agentmesh", "runs", "timeout-attempt-flow", "status.json"), "utf-8"),
  );
  assert.equal(status.current_stage, "plan");
  assert.equal(status.stage_attempts.plan.length, 1);
  assert.equal(status.stage_attempts.plan[0].lane_id, "plan:sleepy");
  assert.equal(status.stage_attempts.plan[0].status, "timed_out");
  assert.equal(status.stage_attempts.plan[0].timeout_seconds, 1);
  assert.equal(status.stage_attempts.plan[0].error_kind, "timeout");
}],
  ["dispatch rejects automatic agent invocation when policy disallows it", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const planner = path.join(workspace, "planner.sh");
  writeExecutable(
    planner,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "printf '# Plan\\n\\nShould not run.\\n' > \"$2\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.planner]",
      'label = "Planner"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'output_file_arg = "--output-file"',
      "",
      "[execution_policy]",
      "allow_auto_dispatch = false",
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--plan",
    "planner",
    "--execute",
    "current",
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "manual dispatch policy",
    "--run-id",
    "manual-dispatch-policy-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "manual-dispatch-policy-flow",
    "--stage",
    "plan",
  ]);
  assert.equal(dispatch.status, 1);
  assert.match(dispatch.stderr, /execution_policy allow_auto_dispatch is false/);
  assert.equal(
    existsSync(path.join(workspace, ".agentmesh", "runs", "manual-dispatch-policy-flow", "plan.md")),
    false,
  );
}],
  ["retry enforces resolved max retry attempts from packet status", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const planner = path.join(workspace, "planner.sh");
  writeExecutable(
    planner,
    [
      "#!/usr/bin/env bash",
      "exit 7",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.planner]",
      'label = "Planner"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      "",
      "[execution_policy]",
      "max_retry_attempts = 0",
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--plan",
    "planner",
    "--execute",
    "current",
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "retry policy",
    "--run-id",
    "retry-policy-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "retry-policy-flow",
    "--stage",
    "plan",
  ]);
  assert.equal(dispatch.status, 1);
  assert.match(dispatch.stderr, /stage 'plan' failed for agent 'planner' with exit code 7/);
  const status = JSON.parse(
    readFileSync(path.join(workspace, ".agentmesh", "runs", "retry-policy-flow", "status.json"), "utf-8"),
  );
  assert.match(status.stage_timing.plan.failed_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(typeof status.stage_timing.plan.duration_ms, "number");
  assert.match(status.agent_timing.plan.planner.failed_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(typeof status.agent_timing.plan.planner.adapter_spawn_ms, "number");
  assert.equal(typeof status.agent_timing.plan.planner.agent_total_ms, "number");

  const retry = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "retry",
    "retry-policy-flow",
  ]);
  assert.equal(retry.status, 1);
  assert.match(retry.stderr, /execution_policy max_retry_attempts exceeded for stage plan: 0 >= 0/);

  const resume = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "resume",
    "retry-policy-flow",
  ]);
  assert.equal(resume.status, 1);
  assert.match(resume.stderr, /execution_policy max_retry_attempts exceeded for stage plan: 0 >= 0/);

  const redispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "retry-policy-flow",
    "--stage",
    "plan",
  ]);
  assert.equal(redispatch.status, 1);
  assert.match(redispatch.stderr, /execution_policy max_retry_attempts exceeded for stage plan: 0 >= 0/);
}],
  ["run creation rejects execute multi-agent fanout", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const worker = path.join(workspace, "worker.sh");
  writeExecutable(
    worker,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "printf '# Handoff\\n\\nDone.\\n' > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.worker_a]",
      'label = "Worker A"',
      'adapter = "command"',
      `command = "${worker}"`,
      "args = []",
      'capabilities = ["plan", "execute", "review", "decide"]',
      'output_file_arg = "--output-file"',
      "",
      "[agents.worker_b]",
      'label = "Worker B"',
      'adapter = "command"',
      `command = "${worker}"`,
      "args = []",
      'capabilities = ["execute"]',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--plan",
    "current",
    "--execute",
    "worker_a",
    "--execute",
    "worker_b",
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "defer execute fanout",
    "--run-id",
    "deferred-execute-fanout-flow",
  ]);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /stage_assignments\.execute must contain exactly one agent/);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "deferred-execute-fanout-flow")), false);
}],
  ["decide fanout writes isolated outputs and synthesizes canonical decision", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const decider = path.join(workspace, "decider.sh");
  writeExecutable(
    decider,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "prompt_file=''",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --prompt-file) prompt_file=\"$2\"; shift 2 ;;",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "agent_name=$(basename \"$output_file\" .md)",
      "if [[ \"$output_file\" == */decision.md ]]; then",
      "  grep -q \"## Fanout Outputs\" \"$prompt_file\"",
      "  grep -q \"decider_a recommendation\" \"$prompt_file\"",
      "  grep -q \"decider_b recommendation\" \"$prompt_file\"",
      "  printf '# Decision\\n\\nFinal decision synthesized from decider_a and decider_b.\\n\\n```agentmesh-summary\\n{\"task\":\"decide fanout\",\"outcome\":\"Final decision synthesized\",\"process\":\"综合两位建议\"}\\n```\\n' > \"$output_file\"",
      "else",
      "  grep -q \"Agent: ${agent_name}\" \"$prompt_file\"",
      "  printf '# Decision\\n\\n%s recommendation.\\n\\n```agentmesh-summary\\n{\"task\":\"decide fanout\",\"outcome\":\"%s recommendation\",\"process\":\"独立建议\"}\\n```\\n' \"$agent_name\" \"$agent_name\" > \"$output_file\"",
      "fi",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.decider_a]",
      'label = "Decider A"',
      'adapter = "command"',
      `command = "${decider}"`,
      "args = []",
      'capabilities = ["decide"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
      "[agents.decider_b]",
      'label = "Decider B"',
      'adapter = "command"',
      `command = "${decider}"`,
      "args = []",
      'capabilities = ["decide"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow",
    "w-4963ede2",
    "--plan",
    "current",
    "--decide",
    "decider_a",
    "--decide",
    "decider_b",
    "--task",
    "decide fanout",
    "--run-id",
    "decide-fanout-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const attachPlan = await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "decide-fanout-flow",
    "--stage",
    "plan",
    "--text",
    "# Plan\n\nAttached plan.",
  ]);
  assert.equal(attachPlan.status, 0, attachPlan.stderr);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "decide-fanout-flow",
    "--stage",
    "decide",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);

  const runDir = path.join(workspace, ".agentmesh", "runs", "decide-fanout-flow");
  assert.match(readFileSync(path.join(runDir, "outputs", "decide", "decider_a.md"), "utf-8"), /decider_a recommendation/);
  assert.match(readFileSync(path.join(runDir, "outputs", "decide", "decider_b.md"), "utf-8"), /decider_b recommendation/);
  assert.match(readFileSync(path.join(runDir, "decision.md"), "utf-8"), /Final decision synthesized/);

  const artifacts = loadArtifacts(runDir);
  assert.equal(artifacts.output_decide_decider_a.path, "outputs/decide/decider_a.md");
  assert.equal(artifacts.output_decide_decider_b.path, "outputs/decide/decider_b.md");
  assert.equal(artifacts.decision.path, "decision.md");
  assert.equal(artifacts.prompt_decide_synthesis.path, "prompts/decide/synthesis.md");

  const synthesisPrompt = readFileSync(path.join(runDir, "prompts", "decide", "synthesis.md"), "utf-8");
  assert.ok(synthesisPrompt.indexOf("### decider_a") < synthesisPrompt.indexOf("### decider_b"));
  assert.match(synthesisPrompt, /## Decision Summary Contract/);
  assert.match(synthesisPrompt, /agentmesh-summary/);
  const memberPrompt = readFileSync(path.join(runDir, "prompts", "decide", "decider_a.md"), "utf-8");
  assert.match(memberPrompt, /## Decision Summary Contract/);
  assert.match(memberPrompt, /this decision lane/);
  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.equal(status.stage_summaries.decide.length, 2);
  assert.deepEqual(status.stage_summaries.decide.map((summary: Record<string, unknown>) => ({
    agent_id: summary.agent_id,
    outcome: summary.outcome,
    origin: summary.origin,
    status: summary.status,
    lane_id: summary.lane_id,
    attempt: summary.attempt,
    source_ref: summary.source_ref,
  })), [
    { agent_id: "decider_a", outcome: "decider_a recommendation", origin: "producer", status: "completed", lane_id: "decide:decider_a", attempt: 1, source_ref: "outputs/decide/decider_a.md" },
    { agent_id: "decider_b", outcome: "decider_b recommendation", origin: "producer", status: "completed", lane_id: "decide:decider_b", attempt: 1, source_ref: "outputs/decide/decider_b.md" },
  ]);
  assert.equal(status.stage_results.decide.origin, "aggregator");
  assert.equal(status.stage_results.decide.status, "completed");
  assert.equal(status.stage_results.decide.outcome, "Final decision synthesized");
  assert.equal(status.stage_results.decide.agent_id, "decider_a");
  assert.equal(status.stage_results.decide.source_ref, "decision.md");
  assert.equal(status.stage_results.decide.lane_id, "decide:synthesis");
  assert.equal(status.stage_results.decide.attempt, 2);
  assert.equal(status.summary.outcome, "Final decision synthesized");
  assert.equal(status.stage_summary_warnings?.decide, undefined);
}],
  ["final decide completion stores the trailing summary from decision_2.md", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  writeFileSync(
    path.join(workspace, "repeat-decide-summary.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["plan", "execute", "review", "decide", "execute", "review", "decide"]',
      'description = "Repeat decide for summary coverage."',
      'when_to_use = ["Only the final decide writes the run summary."]',
      'packet_artifacts = ["request.md", "assignment.toml", "plan.md", "handoff.md", "findings.md", "decision.md", "handoff_2.md", "findings_2.md", "decision_2.md"]',
      'quality_gates = ["The final decide summary is persisted."]',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "flow", "run", "--workflow-file", "repeat-decide-summary.toml",
    "--plan", "current", "--execute", "current", "--review", "current", "--decide", "current",
    "--task", "summary repeated decide", "--run-id", "summary-repeated-decide",
  ]);
  assert.equal(run.status, 0, run.stderr);
  for (const [stage, text] of [
    ["plan", "# Plan\n\nReady."],
    ["execute", "# Handoff\n\nFirst execute."],
    ["review", "# Findings\n\nFirst review."],
    ["decide", "# Decision\n\nFirst checkpoint."],
  ] as const) {
    const attached = await captureSideRuntimeCli(workspace, [
      "flow", "attach", "summary-repeated-decide", "--stage", stage, "--text", text,
    ]);
    assert.equal(attached.status, 0, attached.stderr);
  }
  const runDir = path.join(workspace, ".agentmesh", "runs", "summary-repeated-decide");
  const between = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.equal(between.stage_status.decide, "completed");
  assert.equal(between.summary, undefined, "an earlier decide node does not own the final summary");
  assert.equal(between.summary_warning, undefined);
  for (const [stage, text] of [
    ["execute_2", "# Handoff\n\nSecond execute."],
    ["review_2", "# Findings\n\nSecond review."],
  ] as const) {
    const attached = await captureSideRuntimeCli(workspace, [
      "flow", "attach", "summary-repeated-decide", "--stage", stage, "--text", text,
    ]);
    assert.equal(attached.status, 0, attached.stderr);
  }

  const finalDecision = [
    "# Decision",
    "",
    "Ship the release.",
    "",
    "```agentmesh-summary",
    '{"task":"补齐运行概览","outcome":"可以发布","process":"完成计划与两次决策"}',
    "```",
    "",
  ].join("\n");
  const final = await captureSideRuntimeCli(workspace, [
    "flow", "attach", "summary-repeated-decide", "--stage", "decide_2", "--text", finalDecision,
  ]);
  assert.equal(final.status, 0, final.stderr);
  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.equal(status.run_status, "completed");
  assert.equal(status.summary_warning, undefined);
  assert.deepEqual({ ...status.summary, generated_at: "<time>" }, {
    version: 1,
    task: "补齐运行概览",
    outcome: "可以发布",
    process: "完成计划与两次决策",
    source: "decider",
    origin: "producer",
    status: "completed",
    generated_at: "<time>",
    source_ref: "decision_2.md",
    node_id: "decide_2",
    agent_id: "current",
  });
  assert.match(status.summary.generated_at, /^\d{4}-\d{2}-\d{2}T/);
  const artifacts = loadArtifacts(runDir);
  assert.equal(Object.keys(artifacts).some((key) => /summary/i.test(key)), false, "summary is not registered as an artifact");
}],
  ["a decide artifact without a summary block completes with a warning", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const run = await captureSideRuntimeCli(workspace, [
    "flow", "run", "--workflow", "w-4963ede2",
    "--plan", "current", "--decide", "current",
    "--task", "summary missing block", "--run-id", "summary-missing-block",
  ]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal((await captureSideRuntimeCli(workspace, [
    "flow", "attach", "summary-missing-block", "--stage", "plan", "--text", "# Plan\n\nReady.",
  ])).status, 0);
  const attach = await captureSideRuntimeCli(workspace, [
    "flow", "attach", "summary-missing-block", "--stage", "decide", "--text", "# Decision\n\nShip without a summary block.",
  ]);
  assert.equal(attach.status, 0, attach.stderr);
  const status = JSON.parse(readFileSync(path.join(workspace, ".agentmesh", "runs", "summary-missing-block", "status.json"), "utf-8"));
  assert.equal(status.run_status, "completed", "summary is optional and never blocks stage completion");
  assert.equal(status.summary.source, "runtime");
  assert.equal(status.summary.origin, "runtime");
  assert.equal(status.summary.status, "completed");
  assert.equal(status.summary.source_ref, null);
  assert.equal(status.summary.outcome, "已完成，详见决策产物");
  assert.match(status.summary.process, /最终 decide 阶段已完成/);
  assert.match(status.summary_warning ?? "", /missing an `agentmesh-summary` block/);
  assert.equal(status.stage_summaries.decide[0].origin, "runtime");
  assert.equal(status.stage_summaries.decide[0].status, "completed");
  assert.equal(status.stage_summaries.decide[0].outcome, "已完成，详见产物");
  assert.equal(status.stage_summaries.decide[0].source_ref, null);
}],
  ["attach extracts stage summaries for each node while decide keeps the run summary", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const run = await captureSideRuntimeCli(workspace, [
    "flow", "run", "--workflow", "w-4963ede2",
    "--plan", "current", "--decide", "current",
    "--task", "stage summary attach", "--run-id", "stage-summary-attach",
  ]);
  assert.equal(run.status, 0, run.stderr);
  const plan = "# Plan\n\nReady.\n\n```agentmesh-stage-summary\n{\"task\":\"制定计划\",\"outcome\":\"计划完成\",\"process\":\"核对范围\"}\n```\n";
  assert.equal((await captureSideRuntimeCli(workspace, ["flow", "attach", "stage-summary-attach", "--stage", "plan", "--text", plan])).status, 0);
  const decision = "# Decision\n\nShip.\n\n```agentmesh-summary\n{\"task\":\"决定是否发布\",\"outcome\":\"可以发布\",\"process\":\"核对门禁\"}\n```\n";
  assert.equal((await captureSideRuntimeCli(workspace, ["flow", "attach", "stage-summary-attach", "--stage", "decide", "--text", decision])).status, 0);
  const runDir = path.join(workspace, ".agentmesh", "runs", "stage-summary-attach");
  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  const planSummary = status.stage_summaries.plan[0];
  assert.match(planSummary.generated_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual({ ...planSummary, generated_at: "<time>" }, {
    version: 1,
    task: "制定计划",
    outcome: "计划完成",
    process: "核对范围",
    source: "stage",
    origin: "producer",
    status: "completed",
    generated_at: "<time>",
    source_ref: "plan.md",
    node_id: "plan",
    agent_id: "current",
  });
  const decideSummary = status.stage_summaries.decide[0];
  assert.deepEqual({ ...decideSummary, generated_at: "<time>" }, {
    version: 1,
    task: "决定是否发布",
    outcome: "可以发布",
    process: "核对门禁",
    source: "stage",
    origin: "producer",
    status: "completed",
    generated_at: "<time>",
    source_ref: "decision.md",
    node_id: "decide",
    agent_id: "current",
  });
  assert.equal(status.summary.source, "decider");
  assert.equal(status.summary.outcome, "可以发布");
  assert.equal(status.stage_summary_warnings?.plan, undefined);
  assert.equal(status.stage_summary_warnings?.decide, undefined);
}],
  ["missing or invalid stage summary blocks complete nodes with warnings and runtime fallbacks", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const run = await captureSideRuntimeCli(workspace, [
    "flow", "run", "--workflow", "w-4963ede2",
    "--plan", "current", "--decide", "current",
    "--task", "stage summary warnings", "--run-id", "stage-summary-warnings",
  ]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal((await captureSideRuntimeCli(workspace, [
    "flow", "attach", "stage-summary-warnings", "--stage", "plan", "--text", "# Plan\n\nReady.",
  ])).status, 0);
  const decide = await captureSideRuntimeCli(workspace, [
    "flow", "attach", "stage-summary-warnings", "--stage", "decide", "--text",
    "# Decision\n\nShip.\n\n```agentmesh-summary\nnot json\n```\n",
  ]);
  assert.equal(decide.status, 0, decide.stderr);
  const status = JSON.parse(readFileSync(path.join(workspace, ".agentmesh", "runs", "stage-summary-warnings", "status.json"), "utf-8"));
  assert.equal(status.run_status, "completed");
  assert.equal(status.summary.origin, "runtime");
  assert.equal(status.summary.status, "completed");
  assert.equal(status.summary.outcome, "已完成，详见决策产物");
  assert.match(status.summary_warning ?? "", /not valid JSON/);
  assert.equal(status.stage_summaries.plan.length, 1);
  assert.equal(status.stage_summaries.plan[0].origin, "runtime");
  assert.equal(status.stage_summaries.plan[0].status, "completed");
  assert.equal(status.stage_summaries.plan[0].source_ref, null);
  assert.equal(status.stage_summaries.plan[0].outcome, "已完成，详见产物");
  assert.equal(status.stage_summaries.decide.length, 1);
  assert.equal(status.stage_summaries.decide[0].origin, "runtime");
  assert.equal(status.stage_summaries.decide[0].outcome, "已完成，详见产物");
  assert.match(status.stage_summary_warnings.plan, /missing an `agentmesh-stage-summary` block/);
  assert.match(status.stage_summary_warnings.decide, /not valid JSON/);
}],
  ["retrying a failed stage stores the final successful stage summary", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const planner = path.join(workspace, "summary-retry-planner.sh");
  const modeFile = path.join(workspace, "summary-retry-mode.txt");
  writeFileSync(modeFile, "fail\n");
  writeOutputAgent(
    planner,
    [
      `mode_file=${bashString(modeFile)}`,
      "if grep -q fail \"$mode_file\"; then",
      "  echo 'planned failure' >&2",
      "  exit 7",
      "fi",
      "cat > \"$output_file\" <<'EOF'",
      "# Plan",
      "",
      "Retried plan.",
      "",
      "```agentmesh-stage-summary",
      '{"task":"重试计划","outcome":"第二次成功","process":"首次失败后重试"}',
      "```",
      "EOF",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.planner]",
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config", config,
    "flow", "run", "--workflow", "w-4963ede2",
    "--plan", "planner", "--decide", "current",
    "--task", "retry stage summary", "--run-id", "stage-summary-retry",
  ]);
  assert.equal(run.status, 0, run.stderr);
  const failed = await captureSideRuntimeCli(workspace, [
    "--config", config, "flow", "dispatch", "stage-summary-retry", "--stage", "plan",
  ]);
  assert.equal(failed.status, 1);
  const runDir = path.join(workspace, ".agentmesh", "runs", "stage-summary-retry");
  const between = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.equal(between.stage_summaries.plan.length, 1);
  assert.equal(between.stage_summaries.plan[0].origin, "runtime");
  assert.match(between.stage_summaries.plan[0].task, /制定计划.*planner/);
  assert.equal(between.stage_summaries.plan[0].outcome, "未产出：退出码 7");
  assert.match(between.stage_summaries.plan[0].process, /失败尝试 1 次/);
  assert.equal(between.stage_summaries.plan[0].source_ref, null);
  assert.equal(between.stage_summaries.plan[0].agent_id, "planner");
  assert.equal(between.stage_summaries.plan[0].status, "failed");
  assert.equal(between.stage_summaries.plan[0].lane_id, "plan:planner");
  assert.equal(between.stage_summaries.plan[0].attempt, 1);
  assert.equal(between.stage_summary_warnings?.plan, undefined);
  assert.equal(between.stage_results.plan.origin, "runtime");
  assert.equal(between.stage_results.plan.status, "failed");
  assert.equal(between.stage_results.plan.outcome, "未产出：退出码 7");
  assert.match(between.stage_results.plan.process, /尝试 1 次/);
  assert.equal(between.summary.source, "runtime");
  assert.equal(between.summary.origin, "runtime");
  assert.equal(between.summary.status, "failed");
  assert.equal(between.summary.source_ref, null);
  assert.match(between.summary.outcome, /运行失败：plan 阶段未完成（退出码 7）/);
  assert.equal(between.summary.node_id, "plan");
  assert.equal(between.summary.agent_id, "planner");
  writeFileSync(modeFile, "pass\n");
  const retry = await captureSideRuntimeCli(workspace, [
    "--config", config, "flow", "retry", "stage-summary-retry", "--stage", "plan",
  ]);
  assert.equal(retry.status, 0, retry.stderr);
  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.equal(status.summary, undefined, "a successful retry clears the runtime run fallback");
  assert.equal(status.stage_summaries.plan.length, 1);
  assert.equal(status.stage_summaries.plan[0].origin, "producer");
  assert.equal(status.stage_summaries.plan[0].status, "completed");
  assert.equal(status.stage_summaries.plan[0].lane_id, "plan:planner");
  assert.equal(status.stage_summaries.plan[0].attempt, 2);
  assert.equal(status.stage_results?.plan, undefined);
  assert.deepEqual(
    { ...status.stage_summaries.plan[0], generated_at: "<time>" },
    {
      version: 1,
      task: "重试计划",
      outcome: "第二次成功",
      process: "首次失败后重试",
      source: "stage",
      origin: "producer",
      status: "completed",
      lane_id: "plan:planner",
      attempt: 2,
      generated_at: "<time>",
      source_ref: "plan.md",
      node_id: "plan",
      agent_id: "planner",
    },
  );
  assert.equal(status.stage_summary_warnings?.plan, undefined);
}],
  ["review fanout stores one stage summary per reviewer lane in assignment order", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reviewer = path.join(workspace, "summary-reviewer.sh");
  writeExecutable(
    reviewer,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "agent_name=$(basename \"$output_file\" .md)",
      "if [[ \"$agent_name\" == \"stage-summary\" ]]; then",
      "  printf '# Review Summary\\n\\nCombined reviewer result.\\n\\n```agentmesh-stage-summary\\n{\"task\":\"审查 %s\",\"outcome\":\"%s 无阻塞问题\",\"process\":\"核对 diff\"}\\n```\\n\\n补充说明：运行环境限制，未能写入指定文件。\\n' \"$agent_name\" \"$agent_name\" > \"$output_file\"",
      "else",
      "  printf '# Review\\n\\n%s output.\\n\\n```agentmesh-stage-summary\\n{\"task\":\"审查 %s\",\"outcome\":\"%s 无阻塞问题\",\"process\":\"核对 diff\"}\\n```\\n' \"$agent_name\" \"$agent_name\" \"$agent_name\" > \"$output_file\"",
      "fi",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.reviewer_a]",
      'adapter = "command"',
      `command = "${reviewer}"`,
      "args = []",
      'capabilities = ["review"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
      "[agents.reviewer_b]",
      'adapter = "command"',
      `command = "${reviewer}"`,
      "args = []",
      'capabilities = ["review"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config", config,
    "flow", "run",
    "--plan", "current", "--execute", "current",
    "--review", "reviewer_a", "--review", "reviewer_b",
    "--decide", "current",
    "--task", "review fanout stage summary", "--run-id", "review-fanout-stage-summary",
  ]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal((await captureSideRuntimeCli(workspace, ["flow", "attach", "review-fanout-stage-summary", "--stage", "plan", "--text", "# Plan\n\nReady."])).status, 0);
  assert.equal((await captureSideRuntimeCli(workspace, ["flow", "attach", "review-fanout-stage-summary", "--stage", "execute", "--text", "# Handoff\n\nReady."])).status, 0);
  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config", config, "flow", "dispatch", "review-fanout-stage-summary", "--stage", "review",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);
  const runDir = path.join(workspace, ".agentmesh", "runs", "review-fanout-stage-summary");
  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.equal(status.stage_summaries.review.length, 2);
  assert.deepEqual(
    status.stage_summaries.review.map((summary: Record<string, unknown>) => ({
      task: summary.task,
      outcome: summary.outcome,
      process: summary.process,
      source: summary.source,
      source_ref: summary.source_ref,
      node_id: summary.node_id,
      agent_id: summary.agent_id,
    })),
    [
      { task: "审查 reviewer_a", outcome: "reviewer_a 无阻塞问题", process: "核对 diff", source: "stage", source_ref: "reviews/reviewer_a.md", node_id: "review", agent_id: "reviewer_a" },
      { task: "审查 reviewer_b", outcome: "reviewer_b 无阻塞问题", process: "核对 diff", source: "stage", source_ref: "reviews/reviewer_b.md", node_id: "review", agent_id: "reviewer_b" },
    ],
  );
  assert.equal(status.stage_summary_warnings?.review, undefined);
  assert.equal(status.stage_results.review.source, "stage");
  assert.equal(status.stage_results.review.node_id, "review");
  assert.equal(status.stage_results.review.agent_id, undefined);
  assert.equal(status.stage_results.review.source_ref, "outputs/review/stage-summary.md");
  assert.equal(status.stage_results.review.outcome, "reviewer_a: reviewer_a 无阻塞问题；reviewer_b: reviewer_b 无阻塞问题");
  assert.equal(status.stage_results.review.process, "reviewer_a: 核对 diff；reviewer_b: 核对 diff");
  assert.equal(existsSync(path.join(runDir, "prompts", "review", "stage-summary.md")), false);
  assert.equal(status.stage_attempts.review.some((attempt: any) => attempt.lane_id === "review:stage-summary"), false);
  assert.match(readFileSync(path.join(runDir, "outputs", "review", "stage-summary.md"), "utf-8"), /# Stage Summary[\s\S]*reviewer_a 无阻塞问题/);
  const prompt = readFileSync(path.join(runDir, "prompts", "review", "reviewer_a.md"), "utf-8");
  assert.match(prompt, /## Stage Summary Contract/);
  assert.match(prompt, /reviews\/reviewer_a\.md/);
}],
  ["review aggregate summary failure completes with a runtime stage result fallback", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reviewer = path.join(workspace, "aggregate-fallback-reviewer.sh");
  writeExecutable(
    reviewer,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "agent_name=$(basename \"$output_file\" .md)",
      "if [[ \"$output_file\" == */stage-summary.md ]]; then",
      "  echo 'stage summary boom' >&2",
      "  exit 9",
      "fi",
      "printf '# Review\\n\\n%s output without a structured summary.\\n' \"$agent_name\" > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(workspace, [
    "[agents.reviewer_a]",
    'label = "Reviewer A"',
    'adapter = "command"',
    `command = "${reviewer}"`,
    "args = []",
    'capabilities = ["review"]',
    'output_file_arg = "--output-file"',
    "",
    "[agents.reviewer_b]",
    'label = "Reviewer B"',
    'adapter = "command"',
    `command = "${reviewer}"`,
    "args = []",
    'capabilities = ["review"]',
    'output_file_arg = "--output-file"',
    "",
  ].join("\n"));
  const runId = "review-aggregate-fallback";
  const run = await captureSideRuntimeCli(workspace, [
    "--config", config, "flow", "run",
    "--plan", "current", "--execute", "current",
    "--review", "reviewer_a", "--review", "reviewer_b", "--decide", "current",
    "--task", "review aggregate fallback", "--run-id", runId,
  ]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal((await captureSideRuntimeCli(workspace, ["flow", "attach", runId, "--stage", "plan", "--text", "# Plan\n\nReady."])).status, 0);
  assert.equal((await captureSideRuntimeCli(workspace, ["flow", "attach", runId, "--stage", "execute", "--text", "# Handoff\n\nReady."])).status, 0);
  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config", config, "flow", "dispatch", runId, "--stage", "review",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);
  const status = JSON.parse(readFileSync(path.join(workspace, ".agentmesh", "runs", runId, "status.json"), "utf-8"));
  assert.equal(status.stage_status.review, "completed");
  assert.equal(status.stage_summaries.review.length, 2);
  assert.deepEqual(status.stage_summaries.review.map((summary: Record<string, unknown>) => summary.origin), ["runtime", "runtime"]);
  assert.match(status.stage_summary_warnings.review, /stage summary failed for agent 'reviewer_a' with exit code 9/);
  assert.equal(status.stage_results.review.origin, "runtime");
  assert.equal(status.stage_results.review.status, "completed");
  assert.equal(status.stage_results.review.agent_id, "reviewer_a");
  assert.equal(status.stage_results.review.source_ref, null);
  assert.equal(status.stage_results.review.lane_id, "review:stage-summary");
  assert.equal(status.stage_results.review.attempt, 2);
  assert.equal(status.stage_results.review.outcome, "已完成，详见阶段产物");
  assert.match(status.stage_results.review.process, /共 2 个成员完成/);
}],
  ["partial review fanout failure keeps successful summaries and runtime fallback for failed lanes", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reviewer = path.join(workspace, "partial-summary-reviewer.sh");
  const modeFile = path.join(workspace, "partial-summary-mode.txt");
  writeFileSync(modeFile, "fail\n");
  writeExecutable(
    reviewer,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "agent_name=$(basename \"$output_file\" .md)",
      `mode_file=${bashString(modeFile)}`,
      "if [[ \"$agent_name\" == \"reviewer_b\" && \"$(cat \"$mode_file\")\" == \"fail\" ]]; then",
      "  echo 'reviewer_b failed' >&2",
      "  exit 7",
      "fi",
      "printf '# Review\\n\\n%s output.\\n\\n```agentmesh-stage-summary\\n{\"task\":\"审查 %s\",\"outcome\":\"%s 无阻塞问题\",\"process\":\"核对 diff\"}\\n```\\n' \"$agent_name\" \"$agent_name\" \"$agent_name\" > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.reviewer_a]",
      'adapter = "command"',
      `command = "${reviewer}"`,
      "args = []",
      'capabilities = ["review"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
      "[agents.reviewer_b]",
      'adapter = "command"',
      `command = "${reviewer}"`,
      "args = []",
      'capabilities = ["review"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  const runId = "partial-review-fanout-summary";
  const run = await captureSideRuntimeCli(workspace, [
    "--config", config,
    "flow", "run",
    "--plan", "current", "--execute", "current",
    "--review", "reviewer_a", "--review", "reviewer_b",
    "--decide", "current",
    "--task", "partial review fanout summary", "--run-id", runId,
  ]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal((await captureSideRuntimeCli(workspace, ["flow", "attach", runId, "--stage", "plan", "--text", "# Plan\n\nReady."])).status, 0);
  assert.equal((await captureSideRuntimeCli(workspace, ["flow", "attach", runId, "--stage", "execute", "--text", "# Handoff\n\nReady."])).status, 0);
  const failed = await captureSideRuntimeCli(workspace, [
    "--config", config, "flow", "dispatch", runId, "--stage", "review",
  ]);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /stage 'review' failed for agent 'reviewer_b' with exit code 7/);
  const runDir = path.join(workspace, ".agentmesh", "runs", runId);
  const between = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.equal(between.stage_status.review, "failed");
  assert.equal(between.run_status, "failed");
  assert.equal(between.summary.source, "runtime");
  assert.equal(between.summary.origin, "runtime");
  assert.equal(between.summary.status, "failed");
  assert.equal(between.summary.source_ref, null);
  assert.match(between.summary.outcome, /运行失败：review 阶段未完成（退出码 7）/);
  assert.equal(between.summary.node_id, "review");
  assert.equal(between.summary.agent_id, "reviewer_b");
  assert.equal(between.stage_summaries.review.length, 2);
  const byAgent = Object.fromEntries(between.stage_summaries.review.map((summary: Record<string, unknown>) => [summary.agent_id, summary]));
  assert.equal(byAgent.reviewer_a.origin, "producer");
  assert.equal(byAgent.reviewer_a.status, "completed");
  assert.equal(byAgent.reviewer_a.lane_id, "review:reviewer_a");
  assert.equal(byAgent.reviewer_a.attempt, 1);
  assert.equal(byAgent.reviewer_a.outcome, "reviewer_a 无阻塞问题");
  assert.equal(byAgent.reviewer_a.source_ref, "reviews/reviewer_a.md");
  assert.equal(byAgent.reviewer_b.origin, "runtime");
  assert.equal(byAgent.reviewer_b.status, "failed");
  assert.equal(byAgent.reviewer_b.lane_id, "review:reviewer_b");
  assert.equal(byAgent.reviewer_b.attempt, 1);
  assert.equal(byAgent.reviewer_b.outcome, "未产出：退出码 7");
  assert.equal(byAgent.reviewer_b.source_ref, null);
  assert.match(byAgent.reviewer_b.task, /审查产物.*reviewer_b/);
  assert.equal(between.stage_summary_warnings?.review, undefined);
  assert.equal(between.stage_results.review.origin, "runtime");
  assert.equal(between.stage_results.review.status, "partial");
  assert.match(between.stage_results.review.outcome, /部分成员失败：成功 1 个，失败 1 个.*reviewer_b 退出码 7/);
  assert.match(between.stage_results.review.process, /共 2 个成员，成功 1 个，失败 1 个/);
  assert.deepEqual(
    between.stage_attempts.review.map((attempt: Record<string, unknown>) => [attempt.actual_agent, attempt.status]),
    [["reviewer_a", "completed"], ["reviewer_b", "failed"]],
  );
  assert.match(readFileSync(path.join(runDir, "reviews", "reviewer_a.md"), "utf-8"), /reviewer_a output/);

  writeFileSync(modeFile, "pass\n");
  const retry = await captureSideRuntimeCli(workspace, [
    "--config", config, "flow", "retry", runId, "--stage", "review",
  ]);
  assert.equal(retry.status, 0, retry.stderr);
  const after = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.equal(after.stage_status.review, "completed");
  assert.equal(after.stage_summaries.review.length, 2);
  assert.deepEqual(after.stage_summaries.review.map((summary: Record<string, unknown>) => summary.origin), ["producer", "producer"]);
  assert.deepEqual(after.stage_summaries.review.map((summary: Record<string, unknown>) => summary.status), ["completed", "completed"]);
  assert.deepEqual(after.stage_summaries.review.map((summary: Record<string, unknown>) => summary.lane_id), ["review:reviewer_a", "review:reviewer_b"]);
  assert.deepEqual(after.stage_summaries.review.map((summary: Record<string, unknown>) => summary.attempt), [1, 2]);
  assert.equal(after.stage_results.review.origin, "aggregator");
  assert.equal(after.stage_results.review.status, "completed");
  assert.equal(after.stage_results.review.lane_id, undefined);
  assert.equal(after.stage_results.review.attempt, undefined);
  assert.equal(after.stage_results.review.outcome, "reviewer_a: reviewer_a 无阻塞问题；reviewer_b: reviewer_b 无阻塞问题");
  assert.equal(after.stage_summary_warnings?.review, undefined);
}],
  ["verify fanout stores one stage summary per verifier lane", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const verifier = path.join(workspace, "summary-verifier.sh");
  writeExecutable(
    verifier,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "agent_name=$(basename \"$output_file\" .md)",
      "printf '# Verification\\n\\n%s evidence.\\n\\n```agentmesh-stage-summary\\n{\"task\":\"验证 %s\",\"outcome\":\"%s 通过\",\"process\":\"运行测试\"}\\n```\\n' \"$agent_name\" \"$agent_name\" \"$agent_name\" > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.verifier_a]",
      'adapter = "command"',
      `command = "${verifier}"`,
      "args = []",
      'capabilities = ["verify"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
      "[agents.verifier_b]",
      'adapter = "command"',
      `command = "${verifier}"`,
      "args = []",
      'capabilities = ["verify"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(workspace, "verify-summary.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["verify", "decide"]',
      'description = "Exercise verify fanout summaries."',
      'when_to_use = ["A workflow tries multi-agent verification."]',
      'packet_artifacts = ["request.md", "verification.md", "decision.md"]',
      'quality_gates = ["Verify fanout evidence is aggregated."]',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config", config,
    "flow", "run", "--workflow-file", "verify-summary.toml",
    "--verify", "verifier_a", "--verify", "verifier_b", "--decide", "current",
    "--task", "verify fanout stage summary", "--run-id", "verify-fanout-stage-summary",
  ]);
  assert.equal(run.status, 0, run.stderr);
  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config", config, "flow", "dispatch", "verify-fanout-stage-summary", "--stage", "verify",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);
  const runDir = path.join(workspace, ".agentmesh", "runs", "verify-fanout-stage-summary");
  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.equal(status.stage_summaries.verify.length, 2);
  assert.deepEqual(
    status.stage_summaries.verify.map((summary: Record<string, unknown>) => ({
      task: summary.task,
      outcome: summary.outcome,
      source_ref: summary.source_ref,
      node_id: summary.node_id,
      agent_id: summary.agent_id,
    })),
    [
      { task: "验证 verifier_a", outcome: "verifier_a 通过", source_ref: "outputs/verify/verifier_a.md", node_id: "verify", agent_id: "verifier_a" },
      { task: "验证 verifier_b", outcome: "verifier_b 通过", source_ref: "outputs/verify/verifier_b.md", node_id: "verify", agent_id: "verifier_b" },
    ],
  );
  assert.equal(status.stage_summary_warnings?.verify, undefined);
  assert.equal(status.stage_results.verify.agent_id, undefined);
  assert.equal(status.stage_results.verify.source_ref, "outputs/verify/stage-summary.md");
  assert.equal(status.stage_results.verify.outcome, "verifier_a: verifier_a 通过；verifier_b: verifier_b 通过");
  const prompt = readFileSync(path.join(runDir, "prompts", "verify", "verifier_a.md"), "utf-8");
  assert.match(prompt, /## Stage Summary Contract/);
  assert.match(prompt, /outputs\/verify\/verifier_a\.md/);
}],
  ["decide fanout serializes potential writers in the same workspace", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const decider = path.join(workspace, "concurrent-decider.sh");
  const markerDir = path.join(workspace, "decide-markers");
  writeExecutable(
    decider,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "prompt_file=''",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --prompt-file) prompt_file=\"$2\"; shift 2 ;;",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      `marker_dir=${bashString(markerDir)}`,
      "mkdir -p \"$marker_dir\"",
      "agent_name=$(basename \"$output_file\" .md)",
      "if [[ \"$output_file\" == */decision.md ]]; then",
      "  grep -q \"decider_a concurrent recommendation\" \"$prompt_file\"",
      "  grep -q \"decider_b concurrent recommendation\" \"$prompt_file\"",
      "  printf '# Decision\\n\\nSynthesized concurrent recommendations.\\n' > \"$output_file\"",
      "  exit 0",
      "fi",
      "case \"$agent_name\" in",
      "  decider_a) other_agent='decider_b' ;;",
      "  decider_b) other_agent='decider_a' ;;",
      "  *) echo \"unexpected decider: $agent_name\" >&2; exit 8 ;;",
      "esac",
      "run_dir=$(dirname \"$(dirname \"$(dirname \"$output_file\")\")\")",
      "grep -q \"Agent: ${agent_name}\" \"$prompt_file\"",
      "test -f \"$run_dir/prompts/decide/decider_a.md\"",
      "test -f \"$run_dir/prompts/decide/decider_b.md\"",
      "touch \"$marker_dir/${agent_name}.started\"",
      "mkdir \"$marker_dir/active-writer\"",
      "trap 'rmdir \"$marker_dir/active-writer\"' EXIT",
      "sleep 0.1",
      "printf '# Decision\\n\\n%s concurrent recommendation.\\n' \"$agent_name\" > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.decider_a]",
      'label = "Decider A"',
      'adapter = "command"',
      `command = "${decider}"`,
      "args = []",
      'capabilities = ["decide"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
      "[agents.decider_b]",
      'label = "Decider B"',
      'adapter = "command"',
      `command = "${decider}"`,
      "args = []",
      'capabilities = ["decide"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow",
    "w-4963ede2",
    "--plan",
    "current",
    "--decide",
    "decider_a",
    "--decide",
    "decider_b",
    "--task",
    "concurrent decide fanout",
    "--run-id",
    "concurrent-decide-fanout-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal((await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "concurrent-decide-fanout-flow",
    "--stage",
    "plan",
    "--text",
    "# Plan\n\nReady for concurrent decide fanout.",
  ])).status, 0);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "concurrent-decide-fanout-flow",
    "--stage",
    "decide",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);

  const runDir = path.join(workspace, ".agentmesh", "runs", "concurrent-decide-fanout-flow");
  assert.match(readFileSync(path.join(runDir, "decision.md"), "utf-8"), /Synthesized concurrent recommendations/);
}],
  ["plan fanout retry preserves completed agent outputs", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const planner = path.join(workspace, "retry-planner.sh");
  writeExecutable(
    planner,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "prompt_file=''",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --prompt-file) prompt_file=\"$2\"; shift 2 ;;",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "agent_name=$(basename \"$output_file\" .md)",
      "state_dir=$(dirname \"$0\")",
      "if [[ \"$output_file\" == */plan.md ]]; then",
      "  printf '# Plan\\n\\nSynthesized after retry.\\n' > \"$output_file\"",
      "  exit 0",
      "fi",
      "count_file=\"$state_dir/${agent_name}.count\"",
      "count=0",
      "if [[ -f \"$count_file\" ]]; then count=$(cat \"$count_file\"); fi",
      "count=$((count + 1))",
      "printf '%s' \"$count\" > \"$count_file\"",
      "if [[ \"$agent_name\" == \"planner_b\" && ! -f \"$state_dir/planner_b.failed\" ]]; then",
      "  printf '# Plan\\n\\npartial failed output.\\n' > \"$output_file\"",
      "  touch \"$state_dir/planner_b.failed\"",
      "  exit 7",
      "fi",
      "grep -q \"Agent: ${agent_name}\" \"$prompt_file\"",
      "printf '# Plan\\n\\n%s attempt %s.\\n' \"$agent_name\" \"$count\" > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.planner_a]",
      'label = "Planner A"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
      "[agents.planner_b]",
      'label = "Planner B"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow",
    "w-4963ede2",
    "--plan",
    "planner_a",
    "--plan",
    "planner_b",
    "--decide",
    "current",
    "--task",
    "retry plan fanout",
    "--run-id",
    "retry-plan-fanout-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const firstDispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "retry-plan-fanout-flow",
    "--stage",
    "plan",
  ]);
  assert.equal(firstDispatch.status, 1);
  assert.match(firstDispatch.stderr, /stage 'plan' failed for agent 'planner_b' with exit code 7/);

  const runDir = path.join(workspace, ".agentmesh", "runs", "retry-plan-fanout-flow");
  assert.equal(existsSync(path.join(runDir, "plan.md")), false);
  assert.equal(existsSync(path.join(runDir, "prompts", "plan", "synthesis.md")), false);
  assert.match(readFileSync(path.join(runDir, "outputs", "plan", "planner_a.md"), "utf-8"), /planner_a attempt 1/);

  const retry = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "retry",
    "retry-plan-fanout-flow",
    "--stage",
    "plan",
  ]);
  assert.equal(retry.status, 0, retry.stderr);

  assert.match(readFileSync(path.join(runDir, "outputs", "plan", "planner_a.md"), "utf-8"), /planner_a attempt 1/);
  assert.match(readFileSync(path.join(runDir, "outputs", "plan", "planner_b.md"), "utf-8"), /planner_b attempt 2/);
  assert.equal(readFileSync(path.join(workspace, "planner_a.count"), "utf-8"), "1");
  assert.equal(readFileSync(path.join(workspace, "planner_b.count"), "utf-8"), "2");
  assert.match(readFileSync(path.join(runDir, "plan.md"), "utf-8"), /Synthesized after retry/);
}],
  ["plan fanout synthesis retry reuses completed candidate outputs", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const planner = path.join(workspace, "retry-synthesis-planner.sh");
  const stateDir = path.join(workspace, "synthesis-state");
  writeExecutable(
    planner,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      `state_dir=${bashString(stateDir)}`,
      "mkdir -p \"$state_dir\"",
      "agent_name=$(basename \"$output_file\" .md)",
      "if [[ \"$output_file\" == */plan.md ]]; then",
      "  count_file=\"$state_dir/synthesis.count\"",
      "  count=0",
      "  if [[ -f \"$count_file\" ]]; then count=$(cat \"$count_file\"); fi",
      "  count=$((count + 1))",
      "  printf '%s' \"$count\" > \"$count_file\"",
      "  if [[ ! -f \"$state_dir/allow-synthesis\" ]]; then",
      "    exit 9",
      "  fi",
      "  printf '# Plan\\n\\nSynthesized on retry.\\n\\n```agentmesh-stage-summary\\n{\"task\":\"制定计划\",\"outcome\":\"重试合成计划\",\"process\":\"综合候选\"}\\n```\\n' > \"$output_file\"",
      "  exit 0",
      "fi",
      "count_file=\"$state_dir/${agent_name}.count\"",
      "count=0",
      "if [[ -f \"$count_file\" ]]; then count=$(cat \"$count_file\"); fi",
      "count=$((count + 1))",
      "printf '%s' \"$count\" > \"$count_file\"",
      "printf '# Plan\\n\\n%s candidate run %s.\\n\\n```agentmesh-stage-summary\\n{\"task\":\"制定计划\",\"outcome\":\"%s 候选计划\",\"process\":\"独立规划\"}\\n```\\n' \"$agent_name\" \"$count\" \"$agent_name\" > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.planner_a]",
      'label = "Planner A"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'output_file_arg = "--output-file"',
      "",
      "[agents.planner_b]",
      'label = "Planner B"',
      'adapter = "command"',
      `command = "${planner}"`,
      "args = []",
      'capabilities = ["plan"]',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow",
    "w-4963ede2",
    "--plan",
    "planner_a",
    "--plan",
    "planner_b",
    "--decide",
    "current",
    "--task",
    "retry synthesis only",
    "--run-id",
    "retry-synthesis-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const failed = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "retry-synthesis-flow",
    "--stage",
    "plan",
  ]);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /stage 'plan' synthesis failed for agent 'planner_a' with exit code 9/);
  assert.equal(readFileSync(path.join(stateDir, "planner_a.count"), "utf-8"), "1");
  assert.equal(readFileSync(path.join(stateDir, "planner_b.count"), "utf-8"), "1");
  assert.equal(readFileSync(path.join(stateDir, "synthesis.count"), "utf-8"), "1");
  const failedStatus = JSON.parse(readFileSync(path.join(workspace, ".agentmesh", "runs", "retry-synthesis-flow", "status.json"), "utf-8"));
  assert.equal(failedStatus.current_stage, "plan");
  assert.deepEqual(Object.entries(failedStatus.stage_status).filter(([, value]) => value === "completed").map(([stage]) => stage), []);
  assert.equal(failedStatus.stage_status.plan, "failed");
  assert.equal(failedStatus.stage_summaries.plan.length, 2);
  assert.deepEqual(failedStatus.stage_summaries.plan.map((summary: Record<string, unknown>) => ({
    agent_id: summary.agent_id,
    origin: summary.origin,
    status: summary.status,
    lane_id: summary.lane_id,
    attempt: summary.attempt,
  })), [
    { agent_id: "planner_a", origin: "producer", status: "completed", lane_id: "plan:planner_a", attempt: 1 },
    { agent_id: "planner_b", origin: "producer", status: "completed", lane_id: "plan:planner_b", attempt: 1 },
  ]);
  assert.equal(failedStatus.stage_results.plan.origin, "runtime");
  assert.equal(failedStatus.stage_results.plan.status, "failed");
  assert.equal(failedStatus.stage_results.plan.agent_id, "planner_a");
  assert.equal(failedStatus.stage_results.plan.source_ref, null);
  assert.match(failedStatus.stage_results.plan.outcome, /阶段合成失败（退出码 9）/);
  assert.match(failedStatus.stage_results.plan.process, /共 2 个成员完成.*合成尝试 1 次/);
  assert.equal(failedStatus.summary.origin, "runtime");
  assert.equal(failedStatus.summary.status, "failed");
  assert.match(failedStatus.summary.outcome, /运行失败：plan 阶段未完成（阶段合成失败（退出码 9））/);
  assert.equal(failedStatus.summary.agent_id, "planner_a");

  writeFileSync(path.join(stateDir, "allow-synthesis"), "true\n");
  const retried = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "retry",
    "retry-synthesis-flow",
    "--stage",
    "plan",
  ]);
  assert.equal(retried.status, 0, retried.stderr);

  assert.equal(readFileSync(path.join(stateDir, "planner_a.count"), "utf-8"), "1");
  assert.equal(readFileSync(path.join(stateDir, "planner_b.count"), "utf-8"), "1");
  assert.equal(readFileSync(path.join(stateDir, "synthesis.count"), "utf-8"), "2");
  const runDir = path.join(workspace, ".agentmesh", "runs", "retry-synthesis-flow");
  assert.match(readFileSync(path.join(runDir, "plan.md"), "utf-8"), /Synthesized on retry/);
  const after = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.equal(after.stage_status.plan, "completed");
  assert.equal(after.summary, undefined, "a successful retry clears the runtime run fallback");
  assert.equal(after.stage_results.plan.origin, "aggregator");
  assert.equal(after.stage_results.plan.outcome, "重试合成计划");
  assert.equal(after.stage_results.plan.lane_id, "plan:synthesis");
  assert.equal(after.stage_results.plan.attempt, 3);
  assert.equal(after.stage_summary_warnings?.plan, undefined);
}],
  ["dispatch rejects current stages while prompt and attach remain supported", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const run = await captureSideRuntimeCli(workspace, [
    "flow",
    "run",
    "--plan",
    "current",
    "--execute",
    "current",
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "host-only current",
    "--run-id",
    "current-host-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const attachPlan = await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "current-host-flow",
    "--stage",
    "plan",
    "--text",
    "# Plan\n\nReady for current execute.",
  ]);
  assert.equal(attachPlan.status, 0, attachPlan.stderr);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "flow",
    "dispatch",
    "current-host-flow",
    "--stage",
    "execute",
  ]);
  assert.equal(dispatch.status, 1);
  assert.match(dispatch.stderr, /current is host-only/);
  assert.match(dispatch.stderr, /flow prompt/);
  assert.match(dispatch.stderr, /flow attach/);

  const prompt = await captureSideRuntimeCli(workspace, ["flow", "prompt", "current-host-flow", "--stage", "execute"]);
  assert.equal(prompt.status, 0, prompt.stderr);
  assert.match(prompt.stdout, /host-only current/);

  const attach = await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "current-host-flow",
    "--stage",
    "execute",
    "--text",
    "# Execution\n\nDone by current.",
  ]);
  assert.equal(attach.status, 0, attach.stderr);

  const status = JSON.parse(
    readFileSync(path.join(workspace, ".agentmesh", "runs", "current-host-flow", "status.json"), "utf-8"),
  );
  assert.deepEqual(Object.entries(status.stage_status).filter(([, value]) => value === "completed").map(([stage]) => stage), ["plan", "execute"]);
  assert.deepEqual(status.stage_attempts.plan, []);
  assert.deepEqual(status.stage_attempts.execute, []);
}],
  ["run mutation lock rejects dispatch attach and retry with an active lease", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const run = await captureSideRuntimeCli(workspace, [
    "flow",
    "run",
    "--workflow",
    "w-4963ede2",
    "--plan",
    "current",
    "--decide",
    "current",
    "--task",
    "exercise lock",
    "--run-id",
    "locked-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);
  const runDir = path.join(workspace, ".agentmesh", "runs", "locked-flow");
  writeRunMutationLock(runDir, "external-test", new Date(Date.now() + 60_000));

  const dispatch = await captureSideRuntimeCli(workspace, ["flow", "dispatch", "locked-flow", "--stage", "plan"]);
  assert.equal(dispatch.status, 1);
  assert.match(dispatch.stderr, /run is locked/);
  assert.match(dispatch.stderr, /external-test/);
  assert.match(dispatch.stderr, /entrypoint unknown/);
  assert.match(dispatch.stderr, /runtime unknown/);
  assert.match(dispatch.stderr, /operation_id unknown/);

  const attach = await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "locked-flow",
    "--stage",
    "plan",
    "--text",
    "# Plan\n\nLocked.",
  ]);
  assert.equal(attach.status, 1);
  assert.match(attach.stderr, /run is locked/);

  const retry = await captureSideRuntimeCli(workspace, ["flow", "retry", "locked-flow", "--stage", "plan"]);
  assert.equal(retry.status, 1);
  assert.match(retry.stderr, /run is locked/);
}],
  ["run mutation lock writes owner metadata and refreshes heartbeat", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const run = await captureSideRuntimeCli(workspace, [
    "flow",
    "run",
    "--workflow",
    "w-4963ede2",
    "--plan",
    "current",
    "--decide",
    "current",
    "--task",
    "exercise owner lock",
    "--run-id",
    "owner-lock-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);
  const runDir = path.join(workspace, ".agentmesh", "runs", "owner-lock-flow");
  const leasePath = path.join(runDir, ".agentmesh.lock", "lease.json");

  await withRunMutationLockAsync(
    runDir,
    "owner-metadata",
    async () => {
      const firstLease = JSON.parse(readFileSync(leasePath, "utf-8"));
      assert.equal(firstLease.schema_version, 1);
      assert.equal(firstLease.workspace, workspace);
      assert.equal(firstLease.scope, "run:owner-lock-flow");
      assert.equal(firstLease.entrypoint, "desktop");
      assert.equal(firstLease.runtime_version, PROJECT_VERSION);
      assert.equal(firstLease.operation, "owner-metadata");
      assert.equal(firstLease.operation_id, "operation-123");
      assert.equal(firstLease.command, "flow.dispatch:plan");
      assert.match(firstLease.lock_id, /^lock-/);
      assert.match(firstLease.created_at, /^\d{4}-\d{2}-\d{2}T/);
      assert.equal(firstLease.heartbeat_at, firstLease.created_at);
      assert.match(firstLease.expires_at, /^\d{4}-\d{2}-\d{2}T/);

      const attach = await captureSideRuntimeCli(workspace, [
        "flow",
        "attach",
        "owner-lock-flow",
        "--stage",
        "plan",
        "--text",
        "# Plan\n\nShould be locked.",
      ]);
      assert.equal(attach.status, 1);
      assert.match(attach.stderr, /entrypoint desktop/);
      assert.match(attach.stderr, new RegExp(`runtime ${PROJECT_VERSION.replace(/\./g, "\\.")}`));
      assert.match(attach.stderr, /operation_id operation-123/);
      assert.match(attach.stderr, /command flow\.dispatch:plan/);

      await new Promise((resolve) => setTimeout(resolve, 30));
      const refreshedLease = JSON.parse(readFileSync(leasePath, "utf-8"));
      assert.notEqual(refreshedLease.heartbeat_at, firstLease.heartbeat_at);
      assert.equal(refreshedLease.lock_id, firstLease.lock_id);
    },
    {
      entrypoint: "desktop",
      runtimeVersion: PROJECT_VERSION,
      operationId: "operation-123",
      command: "flow.dispatch:plan",
      heartbeatIntervalMs: 5,
    },
  );

  assert.equal(existsSync(path.dirname(leasePath)), false);
}],
  ["run mutation lock reclaims expired leases", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const run = await captureSideRuntimeCli(workspace, [
    "flow",
    "run",
    "--workflow",
    "w-4963ede2",
    "--plan",
    "current",
    "--decide",
    "current",
    "--task",
    "exercise expired lock",
    "--run-id",
    "expired-lock-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);
  const runDir = path.join(workspace, ".agentmesh", "runs", "expired-lock-flow");
  const lockDir = writeRunMutationLock(
    runDir,
    "stale-test",
    new Date(Date.now() - 60_000),
  );

  const attach = await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "expired-lock-flow",
    "--stage",
    "plan",
    "--text",
    "# Plan\n\nExpired lock reclaimed.",
  ]);
  assert.equal(attach.status, 0, attach.stderr);
  assert.equal(existsSync(lockDir), false);
  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.deepEqual(Object.entries(status.stage_status).filter(([, value]) => value === "completed").map(([stage]) => stage), ["plan"]);
}],
  ["async run mutation lock releases after awaited success and failure", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const run = await captureSideRuntimeCli(workspace, [
    "flow",
    "run",
    "--workflow",
    "w-4963ede2",
    "--plan",
    "current",
    "--decide",
    "current",
    "--task",
    "exercise async lock",
    "--run-id",
    "async-lock-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);
  const runDir = path.join(workspace, ".agentmesh", "runs", "async-lock-flow");
  const lockDir = path.join(runDir, ".agentmesh.lock");

  const result = await withRunMutationLockAsync(runDir, "async-success", async () => {
    assert.equal(existsSync(lockDir), true);
    await new Promise((resolve) => setTimeout(resolve, 1));
    assert.equal(existsSync(lockDir), true);
    return "released";
  });
  assert.equal(result, "released");
  assert.equal(existsSync(lockDir), false);

  await assert.rejects(
    () =>
      withRunMutationLockAsync(runDir, "async-failure", async () => {
        assert.equal(existsSync(lockDir), true);
        await new Promise((resolve) => setTimeout(resolve, 1));
        throw new Error("async lock failure");
      }),
    /async lock failure/,
  );
  assert.equal(existsSync(lockDir), false);
}],
  ["run creation treats a compatible agent as eligible for every stage", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const fake = path.join(workspace, "plan-only.sh");
  writeExecutable(
    fake,
    [
      "#!/usr/bin/env bash",
      "printf '# Output\\n\\nDone.\\n'",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.planner]",
      'label = "Planner"',
      'adapter = "command"',
      `command = "${fake}"`,
      "args = []",
      'capabilities = ["plan"]',
      "stdin = true",
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--plan",
    "planner",
    "--execute",
    "planner",
    "--review",
    "planner",
    "--decide",
    "planner",
    "--task",
    "exercise capability gate",
    "--run-id",
    "capability-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "capability-flow")), true);
}],
  ["verify dispatch writes canonical verification artifact and timing", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const verifier = path.join(workspace, "verifier.sh");
  writeExecutable(
    verifier,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "prompt_file=''",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --prompt-file) prompt_file=\"$2\"; shift 2 ;;",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "grep -q 'Stage Type: verify' \"$prompt_file\"",
      "grep -q 'Prior Output: plan (Current Plan)' \"$prompt_file\"",
      "grep -q 'Prior Output: execute (Handoff)' \"$prompt_file\"",
      "grep -q '## Verify Contract' \"$prompt_file\"",
      "printf '# Verification\\n\\nVerified by verifier.\\n' > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.verifier]",
      'label = "Verifier"',
      'adapter = "command"',
      `command = "${verifier}"`,
      "args = []",
      'capabilities = ["verify"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(workspace, "verify-flow.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["plan", "execute", "verify", "decide"]',
      'description = "Exercise verify dispatch."',
      'when_to_use = ["A workflow needs a verification artifact."]',
      'packet_artifacts = ["request.md", "plan.md", "handoff.md", "verification.md", "decision.md"]',
      'quality_gates = ["Verification evidence is recorded."]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow-file",
    "verify-flow.toml",
    "--plan",
    "current",
    "--execute",
    "current",
    "--verify",
    "verifier",
    "--decide",
    "current",
    "--task",
    "verify dispatch",
    "--run-id",
    "verify-dispatch-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const attachPlan = await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "verify-dispatch-flow",
    "--stage",
    "plan",
    "--text",
    "# Plan\n\nReady for verification.",
  ]);
  assert.equal(attachPlan.status, 0, attachPlan.stderr);

  const attachExecute = await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "verify-dispatch-flow",
    "--stage",
    "execute",
    "--text",
    "# Handoff\n\nImplementation ready.",
  ]);
  assert.equal(attachExecute.status, 0, attachExecute.stderr);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "verify-dispatch-flow",
    "--stage",
    "verify",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);

  const runDir = path.join(workspace, ".agentmesh", "runs", "verify-dispatch-flow");
  assert.match(readFileSync(path.join(runDir, "verification.md"), "utf-8"), /Verified by verifier/);

  const artifacts = loadArtifacts(runDir);
  assert.equal(artifacts.verification.path, "verification.md");
  assert.equal(artifacts.verification.kind, "markdown");
  assert.equal(artifacts.verification.stage, "verify");
  assert.equal(artifacts.verification.agent, "verifier");

  const events = readFileSync(path.join(runDir, "events.jsonl"), "utf-8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(
    events.some((event) =>
      event.event === "artifact.written" &&
      event.artifact === "verification" &&
      event.path === "verification.md" &&
      event.stage === "verify" &&
      event.stage_type === "verify"
    ),
    true,
  );

  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.deepEqual(Object.entries(status.stage_status).filter(([, value]) => value === "completed").map(([stage]) => stage), ["plan", "execute", "verify"]);
  assert.equal(status.stage_timing.verify.attempt_count, 1);
  assert.match(status.stage_timing.verify.completed_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(status.agent_timing.verify.verifier.attempt_count, 1);
  assert.match(status.agent_timing.verify.verifier.completed_at, /^\d{4}-\d{2}-\d{2}T/);
}],
  ["dispatch all writes repeated verify artifacts without collisions", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const verifier = path.join(workspace, "repeated-verifier.sh");
  writeExecutable(
    verifier,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "prompt_file=''",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --prompt-file) prompt_file=\"$2\"; shift 2 ;;",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "case \"$output_file\" in",
      "  */verification.md)",
      "    grep -q 'Artifact: handoff.md' \"$prompt_file\"",
      "    printf '# Verification\\n\\nFirst verification output.\\n' > \"$output_file\" ;;",
      "  */verification_2.md)",
      "    grep -q 'Artifact: verification.md' \"$prompt_file\"",
      "    printf '# Verification\\n\\nSecond verification output.\\n' > \"$output_file\" ;;",
      "  *)",
      "    echo \"unexpected output path: $output_file\" >&2",
      "    exit 8 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.verifier]",
      'label = "Verifier"',
      'adapter = "command"',
      `command = "${verifier}"`,
      "args = []",
      'capabilities = ["verify"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(workspace, "repeated-verify.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["plan", "execute", "verify", "verify", "decide"]',
      'description = "Exercise repeated verify dispatch."',
      'when_to_use = ["A workflow needs repeated verification."]',
      'packet_artifacts = ["request.md", "plan.md", "handoff.md", "verification.md", "verification_2.md", "decision.md"]',
      'quality_gates = ["Repeated verify nodes use unique artifacts."]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow-file",
    "repeated-verify.toml",
    "--plan",
    "current",
    "--execute",
    "current",
    "--verify",
    "verifier",
    "--decide",
    "current",
    "--task",
    "repeated verify dispatch",
    "--run-id",
    "repeated-verify-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  assert.equal((await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "repeated-verify-flow",
    "--stage",
    "plan",
    "--text",
    "# Plan\n\nReady.",
  ])).status, 0);
  assert.equal((await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "repeated-verify-flow",
    "--stage",
    "execute",
    "--text",
    "# Handoff\n\nReady.",
  ])).status, 0);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "repeated-verify-flow",
    "--stage",
    "all",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);
  assert.match(dispatch.stdout, /Dispatched: verify, verify_2/);
  assert.match(dispatch.stdout, /Awaiting current: decide/);

  const runDir = path.join(workspace, ".agentmesh", "runs", "repeated-verify-flow");
  assert.match(readFileSync(path.join(runDir, "verification.md"), "utf-8"), /First verification output/);
  assert.match(readFileSync(path.join(runDir, "verification_2.md"), "utf-8"), /Second verification output/);

  const artifacts = loadArtifacts(runDir);
  assert.equal(artifacts.verification.path, "verification.md");
  assert.equal(artifacts.verification_2.path, "verification_2.md");

  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.deepEqual(Object.entries(status.stage_status).filter(([, value]) => value === "completed").map(([stage]) => stage), ["plan", "execute", "verify", "verify_2"]);
  assert.equal(status.stage_timing.verify.attempt_count, 1);
  assert.equal(status.stage_timing.verify_2.attempt_count, 1);
}],
  ["run creation treats an agent as eligible for verify", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const worker = path.join(workspace, "worker.sh");
  writeExecutable(
    worker,
    [
      "#!/usr/bin/env bash",
      "printf '# Verification\\n\\nShould not run.\\n' > \"$2\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.worker]",
      'label = "Worker"',
      'adapter = "command"',
      `command = "${worker}"`,
      "args = []",
      'capabilities = ["execute"]',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(workspace, "verify-only.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["verify", "decide"]',
      'description = "Exercise verify capability gate."',
      'when_to_use = ["A workflow starts with verification."]',
      'packet_artifacts = ["request.md", "verification.md", "decision.md"]',
      'quality_gates = ["Verifier must support verify."]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow-file",
    "verify-only.toml",
    "--verify",
    "worker",
    "--decide",
    "current",
    "--task",
    "verify capability gate",
    "--run-id",
    "verify-capability-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "verify-capability-flow")), true);
}],
  ["verify fanout serializes potential writers and writes aggregate evidence", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const verifier = path.join(workspace, "verifier.sh");
  const markerDir = path.join(workspace, "verify-markers");
  writeExecutable(
    verifier,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "prompt_file=''",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --prompt-file) prompt_file=\"$2\"; shift 2 ;;",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      `marker_dir=${bashString(markerDir)}`,
      "mkdir -p \"$marker_dir\"",
      "agent_name=$(basename \"$output_file\" .md)",
      "if [[ \"$agent_name\" == \"stage-summary\" ]]; then",
      "  printf '# Stage Summary\\n\\n```agentmesh-stage-summary\\n{\"task\":\"汇总验证\",\"outcome\":\"两位验证均通过\",\"process\":\"综合结果\"}\\n```\\n' > \"$output_file\"",
      "  exit 0",
      "fi",
      "case \"$agent_name\" in",
      "  verifier_a) other_agent='verifier_b' ;;",
      "  verifier_b) other_agent='verifier_a' ;;",
      "  *) echo \"unexpected verifier: $agent_name\" >&2; exit 8 ;;",
      "esac",
      "grep -q \"Agent: ${agent_name}\" \"$prompt_file\"",
      "test -f \"$(dirname \"$(dirname \"$(dirname \"$output_file\")\")\")/prompts/verify/verifier_a.md\"",
      "test -f \"$(dirname \"$(dirname \"$(dirname \"$output_file\")\")\")/prompts/verify/verifier_b.md\"",
      "touch \"$marker_dir/${agent_name}.started\"",
      "mkdir \"$marker_dir/active-writer\"",
      "trap 'rmdir \"$marker_dir/active-writer\"' EXIT",
      "sleep 0.1",
      "printf '# Verification\\n\\n%s concurrent evidence.\\n' \"$agent_name\" > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.verifier_a]",
      'label = "Verifier A"',
      'adapter = "command"',
      `command = "${verifier}"`,
      "args = []",
      'capabilities = ["verify"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
      "[agents.verifier_b]",
      'label = "Verifier B"',
      'adapter = "command"',
      `command = "${verifier}"`,
      "args = []",
      'capabilities = ["verify"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(workspace, "verify-fanout.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["verify", "decide"]',
      'description = "Exercise verify fanout."',
      'when_to_use = ["A workflow tries multi-agent verification."]',
      'packet_artifacts = ["request.md", "verification.md", "decision.md"]',
      'quality_gates = ["Verify fanout evidence is aggregated."]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow-file",
    "verify-fanout.toml",
    "--verify",
    "verifier_a",
    "--verify",
    "verifier_b",
    "--decide",
    "current",
    "--task",
    "verify fanout",
    "--run-id",
    "verify-fanout-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "verify-fanout-flow",
    "--stage",
    "verify",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);

  const runDir = path.join(workspace, ".agentmesh", "runs", "verify-fanout-flow");
  assert.match(
    readFileSync(path.join(runDir, "outputs", "verify", "verifier_a.md"), "utf-8"),
    /verifier_a concurrent evidence/,
  );
  assert.match(
    readFileSync(path.join(runDir, "outputs", "verify", "verifier_b.md"), "utf-8"),
    /verifier_b concurrent evidence/,
  );
  const verification = readFileSync(path.join(runDir, "verification.md"), "utf-8");
  assert.match(verification, /verifier_a: completed/);
  assert.match(verification, /verifier_b: completed/);
  assert.match(verification, /verifier_a concurrent evidence/);
  assert.match(verification, /verifier_b concurrent evidence/);
  const artifacts = loadArtifacts(runDir);
  assert.equal(artifacts.output_verify_verifier_a.path, "outputs/verify/verifier_a.md");
  assert.equal(artifacts.output_verify_verifier_b.path, "outputs/verify/verifier_b.md");
  assert.equal(artifacts.verification.path, "verification.md");

  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.deepEqual(Object.entries(status.stage_status).filter(([, value]) => value === "completed").map(([stage]) => stage), ["verify"]);
  assert.equal(status.stage_timing.verify.attempt_count, 1);
  assert.equal(status.agent_timing.verify.verifier_a.attempt_count, 1);
  assert.equal(status.agent_timing.verify.verifier_b.attempt_count, 1);
  assert.equal(status.stage_results.verify.outcome, "两位验证均通过");
  assert.equal(status.stage_results.verify.source_ref, "outputs/verify/stage-summary.md");
}],
  ["verify fanout preserves partial evidence and retry reuses completed outputs", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const verifier = path.join(workspace, "partial-verifier.sh");
  const stateDir = path.join(workspace, "verify-state");
  writeExecutable(
    verifier,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      `state_dir=${bashString(stateDir)}`,
      "mkdir -p \"$state_dir\"",
      "agent_name=$(basename \"$output_file\" .md)",
      "count_file=\"$state_dir/${agent_name}.count\"",
      "count=0",
      "if [[ -f \"$count_file\" ]]; then count=$(cat \"$count_file\"); fi",
      "count=$((count + 1))",
      "printf '%s' \"$count\" > \"$count_file\"",
      "if [[ \"$agent_name\" == \"verifier_b\" && ! -f \"$state_dir/allow-b\" ]]; then",
      "  exit 7",
      "fi",
      "printf '# Verification\\n\\n%s evidence run %s.\\n' \"$agent_name\" \"$count\" > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.verifier_a]",
      'label = "Verifier A"',
      'adapter = "command"',
      `command = "${verifier}"`,
      "args = []",
      'capabilities = ["verify"]',
      'output_file_arg = "--output-file"',
      "",
      "[agents.verifier_b]",
      'label = "Verifier B"',
      'adapter = "command"',
      `command = "${verifier}"`,
      "args = []",
      'capabilities = ["verify"]',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(workspace, "verify-retry.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["verify", "decide"]',
      'description = "Exercise verify fanout retry."',
      'when_to_use = ["A workflow retries partial verification."]',
      'packet_artifacts = ["request.md", "verification.md", "decision.md"]',
      'quality_gates = ["Verify retry reuses completed evidence."]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow-file",
    "verify-retry.toml",
    "--verify",
    "verifier_a",
    "--verify",
    "verifier_b",
    "--decide",
    "current",
    "--task",
    "verify fanout retry",
    "--run-id",
    "verify-retry-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const failed = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "verify-retry-flow",
    "--stage",
    "verify",
  ]);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /stage 'verify' failed for agent 'verifier_b' with exit code 7/);

  const runDir = path.join(workspace, ".agentmesh", "runs", "verify-retry-flow");
  assert.match(
    readFileSync(path.join(runDir, "outputs", "verify", "verifier_a.md"), "utf-8"),
    /verifier_a evidence run 1/,
  );
  const partialVerification = readFileSync(path.join(runDir, "verification.md"), "utf-8");
  assert.match(partialVerification, /verifier_a: completed/);
  assert.match(partialVerification, /verifier_b: failed \(exit 7\)/);
  assert.equal(readFileSync(path.join(stateDir, "verifier_a.count"), "utf-8"), "1");

  writeFileSync(path.join(stateDir, "allow-b"), "true\n");
  const retried = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "retry",
    "verify-retry-flow",
    "--stage",
    "verify",
  ]);
  assert.equal(retried.status, 0, retried.stderr);

  assert.equal(readFileSync(path.join(stateDir, "verifier_a.count"), "utf-8"), "1");
  assert.equal(readFileSync(path.join(stateDir, "verifier_b.count"), "utf-8"), "2");
  const verification = readFileSync(path.join(runDir, "verification.md"), "utf-8");
  assert.match(verification, /verifier_a: completed/);
  assert.match(verification, /verifier_b: completed/);
  assert.doesNotMatch(verification, /failed \(exit 7\)/);

  const events = readFileSync(path.join(runDir, "events.jsonl"), "utf-8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const reused = events.find((event) =>
    event.event === "stage.agent_reused" && event.agent === "verifier_a"
  );
  assert.equal(reused.stage, "verify");
  assert.equal(reused.path, "outputs/verify/verifier_a.md");
  assert.equal(reused.exit_code, 0);
  assert.equal(reused.timed_out, false);
  assert.equal(reused.duration_ms, 0);

  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.deepEqual(Object.entries(status.stage_status).filter(([, value]) => value === "completed").map(([stage]) => stage), ["verify"]);
  assert.equal(status.current_stage, "decide");
  assert.equal(status.run_status, "awaiting_current");
}],
  ["dispatch all runs repeated workflow nodes in order without artifact collisions", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runner = path.join(workspace, "runner.sh");
  writeExecutable(
    runner,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "prompt_file=''",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --prompt-file) prompt_file=\"$2\"; shift 2 ;;",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "stage=$(awk -F': ' '/^Stage: / { print $2; exit }' \"$prompt_file\")",
      "case \"$output_file\" in",
      "  */plan.md)",
      "    printf '# Plan\\n\\nPlan output for %s.\\n' \"$stage\" > \"$output_file\" ;;",
      "  */handoff.md)",
      "    printf '# Handoff\\n\\nFirst execute output.\\n' > \"$output_file\" ;;",
      "  */handoff_2.md)",
      "    grep -q 'decision.md' \"$prompt_file\"",
      "    printf '# Handoff\\n\\nSecond execute output.\\n' > \"$output_file\" ;;",
      "  */reviews/review_2/runner.md)",
      "    grep -q 'handoff_2.md' \"$prompt_file\"",
      "    printf '# Review\\n\\nSecond review output.\\n' > \"$output_file\" ;;",
      "  */reviews/runner.md)",
      "    printf '# Review\\n\\nFirst review output.\\n' > \"$output_file\" ;;",
      "  */decision.md)",
      "    grep -q 'findings.md' \"$prompt_file\"",
      "    printf '# Decision\\n\\nFirst checkpoint decision.\\n' > \"$output_file\" ;;",
      "  */decision_2.md)",
      "    grep -q 'findings_2.md' \"$prompt_file\"",
      "    grep -q 'decision.md' \"$prompt_file\"",
      "    printf '# Decision\\n\\nDecision output.\\n' > \"$output_file\" ;;",
      "  *)",
      "    echo \"unexpected output path: $output_file\" >&2",
      "    exit 8 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.runner]",
      'label = "Runner"',
      'adapter = "command"',
      `command = "${runner}"`,
      "args = []",
      'capabilities = ["plan", "execute", "review", "decide"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(workspace, "repeated.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["plan", "execute", "review", "decide", "execute", "review", "decide"]',
      'description = "Exercise repeated dispatch."',
      'when_to_use = ["A delivery needs a second execution round."]',
      'packet_artifacts = ["request.md", "plan.md", "handoff.md", "findings.md", "decision.md", "handoff_2.md", "findings_2.md", "decision_2.md"]',
      'quality_gates = ["Repeated nodes use unique ids."]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow-file",
    "repeated.toml",
    "--plan",
    "runner",
    "--execute",
    "runner",
    "--review",
    "runner",
    "--decide",
    "runner",
    "--task",
    "repeated dispatch",
    "--run-id",
    "repeated-dispatch-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const humanStatus = await captureSideRuntimeCli(workspace, ["flow", "status", "repeated-dispatch-flow"]);
  assert.equal(humanStatus.status, 0, humanStatus.stderr);
  assert.match(
    humanStatus.stdout,
    /Nodes: plan, execute, review, decide, execute_2, review_2, decide_2/,
  );

  const outOfOrder = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "repeated-dispatch-flow",
    "--stage",
    "execute_2",
  ]);
  assert.equal(outOfOrder.status, 1);
  assert.match(outOfOrder.stderr, /cannot dispatch execute_2 before predecessor stage 'plan' is completed/);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "repeated-dispatch-flow",
    "--stage",
    "all",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);
  assert.match(dispatch.stdout, /Dispatched: plan, execute, review, decide, execute_2, review_2, decide_2/);

  const runDir = path.join(workspace, ".agentmesh", "runs", "repeated-dispatch-flow");
  assert.match(readFileSync(path.join(runDir, "handoff.md"), "utf-8"), /First execute output/);
  assert.match(readFileSync(path.join(runDir, "handoff_2.md"), "utf-8"), /Second execute output/);
  assert.match(readFileSync(path.join(runDir, "reviews", "runner.md"), "utf-8"), /First review output/);
  assert.match(readFileSync(path.join(runDir, "reviews", "review_2", "runner.md"), "utf-8"), /Second review output/);
  assert.match(readFileSync(path.join(runDir, "findings.md"), "utf-8"), /First review output/);
  assert.match(readFileSync(path.join(runDir, "findings_2.md"), "utf-8"), /Second review output/);
  assert.match(readFileSync(path.join(runDir, "decision.md"), "utf-8"), /First checkpoint decision/);
  assert.match(readFileSync(path.join(runDir, "decision_2.md"), "utf-8"), /Decision output/);

  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.deepEqual(Object.entries(status.stage_status).filter(([, value]) => value === "completed").map(([stage]) => stage), [
    "plan",
    "execute",
    "review",
    "decide",
    "execute_2",
    "review_2",
    "decide_2",
  ]);
  assert.equal(status.run_status, "completed");

  const artifacts = loadArtifacts(runDir);
  assert.equal(artifacts.handoff.path, "handoff.md");
  assert.equal(artifacts.handoff_2.path, "handoff_2.md");
  assert.equal(artifacts.review_runner.path, "reviews/runner.md");
  assert.equal(artifacts.review_2_runner.path, "reviews/review_2/runner.md");
  assert.equal(artifacts.findings.path, "findings.md");
  assert.equal(artifacts.findings_2.path, "findings_2.md");
  assert.equal(artifacts.decision.path, "decision.md");
  assert.equal(artifacts.decision_2.path, "decision_2.md");

  const events = readFileSync(path.join(runDir, "events.jsonl"), "utf-8");
  assert.match(events, /"stage":"execute_2"/);
  assert.match(events, /"node_id":"execute_2"/);
  assert.match(events, /"stage_type":"execute"/);
}],
  ["flow attach rejects repeated successor nodes until predecessors complete", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  writeFileSync(
    path.join(workspace, "repeated-current.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["plan", "execute", "review", "execute", "review", "decide"]',
      'description = "Exercise current-owned repeated nodes."',
      'when_to_use = ["A current host owns every stage."]',
      'packet_artifacts = ["request.md", "assignment.toml", "plan.md", "handoff.md", "findings.md", "handoff_2.md", "findings_2.md", "decision.md"]',
      'quality_gates = ["Later current attachments require prior evidence."]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "flow",
    "run",
    "--workflow-file",
    "repeated-current.toml",
    "--plan",
    "current",
    "--execute",
    "current",
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "attach repeated successor",
    "--run-id",
    "attach-repeated-successor-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const attach = await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "attach-repeated-successor-flow",
    "--stage",
    "execute_2",
    "--text",
    "# Handoff\n\nSecond execute before predecessors.",
  ]);
  assert.equal(attach.status, 1);
  assert.match(
    attach.stderr,
    /cannot attach execute_2 before predecessor stage 'plan' is completed/,
  );

  const runDir = path.join(workspace, ".agentmesh", "runs", "attach-repeated-successor-flow");
  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.deepEqual(Object.entries(status.stage_status).filter(([, value]) => value === "completed").map(([stage]) => stage), []);
  assert.equal(existsSync(path.join(runDir, "handoff_2.md")), false);
}],
  ["review fanout writes all prompts then serializes potential writers", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reviewer = path.join(workspace, "concurrent-reviewer.sh");
  const markerDir = path.join(workspace, "review-markers");
  writeExecutable(
    reviewer,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "prompt_file=''",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --prompt-file) prompt_file=\"$2\"; shift 2 ;;",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      `marker_dir=${bashString(markerDir)}`,
      "mkdir -p \"$marker_dir\"",
      "agent_name=$(basename \"$output_file\" .md)",
      "case \"$agent_name\" in",
      "  reviewer_a) other_agent='reviewer_b' ;;",
      "  reviewer_b) other_agent='reviewer_a' ;;",
      "  *) echo \"unexpected reviewer: $agent_name\" >&2; exit 8 ;;",
      "esac",
      "run_dir=$(dirname \"$(dirname \"$output_file\")\")",
      "grep -q \"Agent: ${agent_name}\" \"$prompt_file\"",
      "test -f \"$run_dir/prompts/review/reviewer_a.md\"",
      "test -f \"$run_dir/prompts/review/reviewer_b.md\"",
      "touch \"$marker_dir/${agent_name}.started\"",
      "mkdir \"$marker_dir/active-writer\"",
      "trap 'rmdir \"$marker_dir/active-writer\"' EXIT",
      "sleep 0.1",
      "printf '# Review\\n\\n%s concurrent output.\\n' \"$agent_name\" > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.reviewer_a]",
      'label = "Reviewer A"',
      'adapter = "command"',
      `command = "${reviewer}"`,
      "args = []",
      'capabilities = ["review"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
      "[agents.reviewer_b]",
      'label = "Reviewer B"',
      'adapter = "command"',
      `command = "${reviewer}"`,
      "args = []",
      'capabilities = ["review"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--plan",
    "current",
    "--execute",
    "current",
    "--review",
    "reviewer_a",
    "--review",
    "reviewer_b",
    "--decide",
    "current",
    "--task",
    "exercise concurrent review fanout",
    "--run-id",
    "concurrent-review-fanout-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  assert.equal((await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "concurrent-review-fanout-flow",
    "--stage",
    "plan",
    "--text",
    "# Plan\n\nReady for concurrent review fanout.",
  ])).status, 0);
  assert.equal((await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "concurrent-review-fanout-flow",
    "--stage",
    "execute",
    "--text",
    "# Handoff\n\nReady for concurrent review fanout.",
  ])).status, 0);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "concurrent-review-fanout-flow",
    "--stage",
    "review",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);

  const runDir = path.join(workspace, ".agentmesh", "runs", "concurrent-review-fanout-flow");
  assert.match(readFileSync(path.join(runDir, "reviews", "reviewer_a.md"), "utf-8"), /reviewer_a concurrent output/);
  assert.match(readFileSync(path.join(runDir, "reviews", "reviewer_b.md"), "utf-8"), /reviewer_b concurrent output/);
  const findings = readFileSync(path.join(runDir, "findings.md"), "utf-8");
  assert.match(findings, /reviewer_a concurrent output/);
  assert.match(findings, /reviewer_b concurrent output/);
  assert.match(findings, /### reviewer_a/);
  assert.match(findings, /### reviewer_b/);
  const artifacts = loadArtifacts(runDir);
  assert.equal(artifacts.prompt_review_reviewer_a.path, "prompts/review/reviewer_a.md");
  assert.equal(artifacts.prompt_review_reviewer_b.path, "prompts/review/reviewer_b.md");
  assert.equal(artifacts.review_reviewer_a.path, "reviews/reviewer_a.md");
  assert.equal(artifacts.review_reviewer_b.path, "reviews/reviewer_b.md");
}],
  ["fanout records per-agent events and logs without stream interleaving", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reviewer = path.join(workspace, "logged-reviewer.sh");
  writeExecutable(
    reviewer,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "agent_name=$(basename \"$output_file\" .md)",
      "printf 'stdout %s one\\nstdout %s two\\n' \"$agent_name\" \"$agent_name\"",
      "printf 'stderr %s one\\nstderr %s two\\n' \"$agent_name\" \"$agent_name\" >&2",
      "printf '# Review\\n\\n%s logged output.\\n' \"$agent_name\" > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.reviewer_a]",
      'label = "Reviewer A"',
      'adapter = "command"',
      `command = "${reviewer}"`,
      "args = []",
      'capabilities = ["review"]',
      'output_file_arg = "--output-file"',
      "",
      "[agents.reviewer_b]",
      'label = "Reviewer B"',
      'adapter = "command"',
      `command = "${reviewer}"`,
      "args = []",
      'capabilities = ["review"]',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--plan",
    "current",
    "--execute",
    "current",
    "--review",
    "reviewer_a",
    "--review",
    "reviewer_b",
    "--decide",
    "current",
    "--task",
    "logged review fanout",
    "--run-id",
    "logged-review-fanout-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal((await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "logged-review-fanout-flow",
    "--stage",
    "plan",
    "--text",
    "# Plan\n\nReady.",
  ])).status, 0);
  assert.equal((await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "logged-review-fanout-flow",
    "--stage",
    "execute",
    "--text",
    "# Handoff\n\nReady.",
  ])).status, 0);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "logged-review-fanout-flow",
    "--stage",
    "review",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);

  const runDir = path.join(workspace, ".agentmesh", "runs", "logged-review-fanout-flow");
  const events = readFileSync(path.join(runDir, "events.jsonl"), "utf-8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const started = events.filter((event) => event.event === "stage.agent_started");
  const completed = events.filter((event) => event.event === "stage.agent_completed");
  assert.equal(started.length, 2);
  assert.equal(completed.length, 2);
  for (const event of [...started, ...completed]) {
    assert.equal(event.stage, "review");
    assert.match(event.agent, /^reviewer_[ab]$/);
    assert.match(event.path, /^reviews\/reviewer_[ab]\.md$/);
    assert.equal(event.timed_out, false);
  }
  for (const event of completed) {
    assert.equal(event.exit_code, 0);
    assert.equal(typeof event.duration_ms, "number");
  }

  const reviewerAStdout = readFileSync(path.join(runDir, "logs", "review", "reviewer_a.stdout.log"), "utf-8");
  const reviewerAStderr = readFileSync(path.join(runDir, "logs", "review", "reviewer_a.stderr.log"), "utf-8");
  const reviewerBStdout = readFileSync(path.join(runDir, "logs", "review", "reviewer_b.stdout.log"), "utf-8");
  const reviewerBStderr = readFileSync(path.join(runDir, "logs", "review", "reviewer_b.stderr.log"), "utf-8");
  assert.match(reviewerAStdout, /stdout reviewer_a one/);
  assert.doesNotMatch(reviewerAStdout, /reviewer_b/);
  assert.match(reviewerAStderr, /stderr reviewer_a one/);
  assert.doesNotMatch(reviewerAStderr, /reviewer_b/);
  assert.match(reviewerBStdout, /stdout reviewer_b one/);
  assert.doesNotMatch(reviewerBStdout, /reviewer_a/);
  assert.match(reviewerBStderr, /stderr reviewer_b one/);
  assert.doesNotMatch(reviewerBStderr, /reviewer_a/);
}],
  ["review fanout failure preserves partial evidence for the decider", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reviewer = path.join(workspace, "partial-reviewer.sh");
  writeExecutable(
    reviewer,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "prompt_file=''",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --prompt-file) prompt_file=\"$2\"; shift 2 ;;",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "agent_name=$(basename \"$output_file\" .md)",
      "grep -q \"Agent: ${agent_name}\" \"$prompt_file\"",
      "if [[ \"$agent_name\" == \"reviewer_b\" ]]; then",
      "  echo 'reviewer_b failed stderr' >&2",
      "  exit 7",
      "fi",
      "printf '# Review\\n\\n%s output before partial failure.\\n' \"$agent_name\" > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.reviewer_a]",
      'label = "Reviewer A"',
      'adapter = "command"',
      `command = "${reviewer}"`,
      "args = []",
      'capabilities = ["review"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
      "[agents.reviewer_b]",
      'label = "Reviewer B"',
      'adapter = "command"',
      `command = "${reviewer}"`,
      "args = []",
      'capabilities = ["review"]',
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--plan",
    "current",
    "--execute",
    "current",
    "--review",
    "reviewer_a",
    "--review",
    "reviewer_b",
    "--decide",
    "current",
    "--task",
    "exercise partial review fanout",
    "--run-id",
    "partial-review-fanout-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const attachPlan = await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "partial-review-fanout-flow",
    "--stage",
    "plan",
    "--text",
    "# Plan\n\nReady for partial review fanout.",
  ]);
  assert.equal(attachPlan.status, 0, attachPlan.stderr);
  const attachExecute = await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "partial-review-fanout-flow",
    "--stage",
    "execute",
    "--text",
    "# Handoff\n\nReady for partial review fanout.",
  ]);
  assert.equal(attachExecute.status, 0, attachExecute.stderr);

  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "dispatch",
    "partial-review-fanout-flow",
    "--stage",
    "review",
  ]);
  assert.equal(dispatch.status, 1);
  assert.match(dispatch.stderr, /stage 'review' failed for agent 'reviewer_b' with exit code 7/);

  const runDir = path.join(workspace, ".agentmesh", "runs", "partial-review-fanout-flow");
  assert.match(
    readFileSync(path.join(runDir, "reviews", "reviewer_a.md"), "utf-8"),
    /reviewer_a output before partial failure/,
  );
  assert.equal(existsSync(path.join(runDir, "reviews", "reviewer_b.md")), false);

  const findings = readFileSync(path.join(runDir, "findings.md"), "utf-8");
  assert.match(findings, /Reviewer reviewer_b failed during review dispatch \(exit 7\)/);
  assert.match(findings, /reviewer_a output before partial failure/);
  assert.match(
    readFileSync(path.join(runDir, "logs", "review", "reviewer_b.stderr.log"), "utf-8"),
    /reviewer_b failed stderr/,
  );

  const decidePrompt = await captureSideRuntimeCli(workspace, [
    "flow",
    "prompt",
    "partial-review-fanout-flow",
    "--stage",
    "decide",
  ]);
  assert.equal(decidePrompt.status, 0, decidePrompt.stderr);
  assert.match(decidePrompt.stdout, /Reviewer reviewer_b failed during review dispatch \(exit 7\)/);
  assert.match(decidePrompt.stdout, /reviewer_a output before partial failure/);

  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.equal(status.current_stage, "review");
  assert.deepEqual(Object.entries(status.stage_status).filter(([, value]) => value === "completed").map(([stage]) => stage), ["plan", "execute"]);
  const events = readFileSync(path.join(runDir, "events.jsonl"), "utf-8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const failedEvent = events.find((event) =>
    event.event === "stage.agent_failed" && event.agent === "reviewer_b"
  );
  assert.equal(failedEvent.stage, "review");
  assert.equal(failedEvent.path, "reviews/reviewer_b.md");
  assert.equal(failedEvent.exit_code, 7);
  assert.equal(failedEvent.timed_out, false);
  assert.equal(typeof failedEvent.duration_ms, "number");
}],
  ["decide fallback records the successful agent in run and stage summaries", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const primary = path.join(workspace, "primary-fail.sh");
  const backup = path.join(workspace, "backup-ok.sh");
  writeExecutable(primary, "#!/usr/bin/env bash\nexit 7\n");
  writeExecutable(backup, [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "out=''",
    "while [[ $# -gt 0 ]]; do",
    '  case "$1" in',
    '    --output-file) out="$2"; shift 2 ;;',
    "    *) shift ;;",
    "  esac",
    "done",
    'printf \'# Decision\\n\\nReady.\\n\\n```agentmesh-summary\\n{\"task\":\"决定\",\"outcome\":\"通过\"}\\n```\\n\' > "$out"',
    "",
  ].join("\n"));
  const config = writeConfig(workspace, [
    "[agents.primary]",
    'adapter = "command"',
    `command = ${JSON.stringify(primary)}`,
    "args = []",
    'capabilities = ["decide"]',
    'prompt_file_arg = "--prompt-file"',
    'output_file_arg = "--output-file"',
    "",
    "[agents.backup]",
    'adapter = "command"',
    `command = ${JSON.stringify(backup)}`,
    "args = []",
    'capabilities = ["decide"]',
    'prompt_file_arg = "--prompt-file"',
    'output_file_arg = "--output-file"',
    "",
  ].join("\n"));
  const workflow = path.join(workspace, "fallback-decide.toml");
  writeFileSync(workflow, [
    "schema_version = 1",
    "workflow_recipe_version = 1",
    "compatible_packet_schema_versions = [2]",
    'stages = ["plan", "decide"]',
    'description = "Decide fallback summary."',
    'when_to_use = ["Testing fallback decide summaries."]',
    'packet_artifacts = ["request.md", "plan.md", "decision.md"]',
    'quality_gates = ["decision written"]',
    "",
    "[fallback]",
    'agents = ["backup"]',
    "",
    "[failure_policy.stage_types.decide]",
    'mode = "allow"',
    "",
  ].join("\n"));
  const created = await captureSideRuntimeCli(workspace, [
    "--config", config, "flow", "run", "--workflow-file", workflow,
    "--plan", "current", "--decide", "primary", "--task", "decide fallback", "--run-id", "fallback-decide-summary",
  ]);
  assert.equal(created.status, 0, created.stderr);
  const plan = "# Plan\n\nReady.\n\n```agentmesh-stage-summary\n{\"task\":\"计划\",\"outcome\":\"就绪\"}\n```\n";
  const attached = await captureSideRuntimeCli(workspace, ["--config", config, "flow", "attach", "fallback-decide-summary", "--stage", "plan", "--text", plan]);
  assert.equal(attached.status, 0, attached.stderr);
  const dispatched = await captureSideRuntimeCli(workspace, ["--config", config, "flow", "dispatch", "fallback-decide-summary", "--stage", "decide"]);
  assert.equal(dispatched.status, 0, dispatched.stderr);
  const status = JSON.parse(readFileSync(path.join(workspace, ".agentmesh", "runs", "fallback-decide-summary", "status.json"), "utf-8"));
  assert.deepEqual(status.stage_attempts.decide.map((attempt: { actual_agent?: string; status?: string }) => [attempt.actual_agent, attempt.status]), [
    ["primary", "failed"],
    ["backup", "completed"],
  ]);
  assert.equal(status.summary.agent_id, "backup");
  assert.equal(status.stage_summaries.decide.length, 1);
  assert.equal(status.stage_summaries.decide[0].agent_id, "backup");
}],
  ["a run without a trailing decide receives a run-level fallback summary", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  writeFileSync(
    path.join(workspace, "plan-only.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["plan"]',
      'description = "Plan only for run fallback summary."',
      'when_to_use = ["Runs without a trailing decide still need a run summary."]',
      'packet_artifacts = ["request.md", "plan.md"]',
      'quality_gates = ["plan written"]',
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "flow", "run", "--workflow-file", "plan-only.toml",
    "--plan", "current", "--task", "无决策运行的兜底摘要", "--run-id", "run-without-decide-fallback",
  ]);
  assert.equal(run.status, 0, run.stderr);
  const longProcess = "p".repeat(220);
  const plan = `# Plan\n\nReady.\n\n\`\`\`agentmesh-stage-summary\n${JSON.stringify({ task: "制定计划", outcome: "计划已完成", process: longProcess, extra: "ignored" })}\n\`\`\`\n`;
  const attached = await captureSideRuntimeCli(workspace, [
    "flow", "attach", "run-without-decide-fallback", "--stage", "plan", "--text", plan,
  ]);
  assert.equal(attached.status, 0, attached.stderr);
  const status = JSON.parse(readFileSync(path.join(workspace, ".agentmesh", "runs", "run-without-decide-fallback", "status.json"), "utf-8"));
  assert.equal(status.run_status, "completed");
  assert.equal(status.summary.origin, "runtime");
  assert.equal(status.summary.status, "completed");
  assert.match(status.summary.task, /无决策运行的兜底摘要/);
  assert.equal(status.summary.outcome, "计划已完成");
  assert.equal(status.summary.process, "完成 1/1 个阶段");
  assert.equal(status.stage_summaries.plan[0].source, "stage");
  assert.equal(status.stage_summaries.plan[0].outcome, "计划已完成");
  assert.equal(status.stage_summaries.plan[0].process.length, 200);
  assert.ok(status.stage_summaries.plan[0].process.endsWith("…"));
  assert.equal(status.stage_summary_warnings, undefined);
}],
  ["review stage summary follows the dispatch timeout policy without an explicit timeout flag", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reviewer = path.join(workspace, "timeout-summary-reviewer.sh");
  writeExecutable(
    reviewer,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "agent_name=$(basename \"$output_file\" .md)",
      "if [[ \"$agent_name\" == \"stage-summary\" ]]; then",
      "  sleep 5",
      "  exit 0",
      "fi",
      "printf '# Review\\n\\n%s output without a structured summary.\\n' \"$agent_name\" > \"$output_file\"",
      "",
    ].join("\n"),
  );
  const config = writeConfig(
    workspace,
    [
      "[agents.reviewer_a]",
      'adapter = "command"',
      `command = "${reviewer}"`,
      "args = []",
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
      "[agents.reviewer_b]",
      'adapter = "command"',
      `command = "${reviewer}"`,
      "args = []",
      'prompt_file_arg = "--prompt-file"',
      'output_file_arg = "--output-file"',
      "",
      "[run_defaults]",
      "adapter_timeout_secs = 1",
      "",
    ].join("\n"),
  );
  const run = await captureSideRuntimeCli(workspace, [
    "--config", config,
    "flow", "run",
    "--plan", "current", "--execute", "current",
    "--review", "reviewer_a", "--review", "reviewer_b",
    "--decide", "current",
    "--task", "summary timeout policy", "--run-id", "summary-timeout-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal((await captureSideRuntimeCli(workspace, ["flow", "attach", "summary-timeout-flow", "--stage", "plan", "--text", "# Plan\n\nReady."])).status, 0);
  assert.equal((await captureSideRuntimeCli(workspace, ["flow", "attach", "summary-timeout-flow", "--stage", "execute", "--text", "# Handoff\n\nReady."])).status, 0);
  const dispatch = await captureSideRuntimeCli(workspace, [
    "--config", config, "flow", "dispatch", "summary-timeout-flow", "--stage", "review",
  ]);
  assert.equal(dispatch.status, 0, dispatch.stderr);
  const runDir = path.join(workspace, ".agentmesh", "runs", "summary-timeout-flow");
  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  const summaryAttempt = status.stage_attempts.review.find((attempt: any) => attempt.lane_id === "review:stage-summary");
  assert.equal(summaryAttempt?.status, "timed_out");
  assert.equal(summaryAttempt?.timeout_seconds, 1);
  assert.match(status.stage_summary_warnings?.review ?? "", /stage summary failed/);
}],
]));
