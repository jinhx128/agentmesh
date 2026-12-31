import { PROJECT_VERSION } from "./helpers/project-version.js";
import assert from "node:assert/strict";
import { existsSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { BUILTIN_WORKFLOW_IDS } from "@agentmesh/core";
import { createFlowRun } from "../packages/runtime/src/flow/index.js";
import { setStageStatus } from "../packages/runtime/src/flow/state.js";
import { loadStatus, saveStatus } from "../packages/runtime/src/packet/io.js";
import {
  readWorkspaceCompatibilityMetadata,
  workspaceCompatibilityDiagnostics,
  writeWorkspaceCompatibilityMetadata,
} from "../packages/runtime/src/packet/compatibility.js";
import { listRegisteredWorkspaces } from "../packages/runtime/src/workspaces/registry.js";
import { captureSideRuntimeCli } from "./helpers/cli-in-process.js";
import { makeWorkspace, runCli, workflowHash, writeConfig } from "./helpers/write-side-runtime.js";
import { groupedScenarios } from "./helpers/grouped-tests.js";

function workspaceRegistry(workspace: string): string {
  return path.join(workspace, ".home", ".config", "agentmesh", "workspaces.json");
}

test("flow run scenarios", groupedScenarios([
  ["workflow run accepts a temporary workflow file with packet provenance", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const workflowPath = path.join(workspace, "one-off-release.toml");
  writeFileSync(
    workflowPath,
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'name = "One Off Release"',
      'stages = ["review", "decide"]',
      'description = "Run one release review and decision."',
      'when_to_use = ["A one-off release needs a custom gate."]',
      'packet_artifacts = ["request.md", "findings.md", "decision.md"]',
      'quality_gates = ["The decider records a release verdict."]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "flow",
    "run",
    "--workflow-file",
    "one-off-release.toml",
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "temporary workflow release gate",
    "--run-id",
    "temporary-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const status = JSON.parse(
    readFileSync(path.join(workspace, ".agentmesh", "runs", "temporary-flow", "status.json"), "utf-8"),
  );
  assert.equal(status.title, `${path.basename(workspace)}-temporary workflow release gate`);
  assert.equal(status.workflow, "one-off-release");
  assert.equal(Object.hasOwn(status, "workflow_status"), false);
  assert.deepEqual(status.stages, ["review", "decide"]);
  assert.deepEqual(status.workflow_source, {
    source: "temporary",
    path: realpathSync(workflowPath),
    hash: workflowHash(workflowPath),
    schema_version: 1,
    workflow_recipe_version: 1,
    compatible_packet_schema_versions: [2],
  });
  const assignment = readFileSync(
    path.join(workspace, ".agentmesh", "runs", "temporary-flow", "assignment.toml"),
    "utf-8",
  );
  assert.doesNotMatch(assignment, /workflow_status/);

  const runDir = path.join(workspace, ".agentmesh", "runs", "temporary-flow");
  const reloadedStatus = loadStatus(runDir);
  reloadedStatus.run_status = "running";
  reloadedStatus.current_stage = "review";
  setStageStatus(reloadedStatus, "review", "running");
  saveStatus(runDir, reloadedStatus);
  assert.equal(loadStatus(runDir).title, status.title);

  const list = await captureSideRuntimeCli(workspace, ["workflows", "list", "--json"]);
  assert.equal(list.status, 0, list.stderr);
  assert.equal(
    JSON.parse(list.stdout).some((workflow: { workflowId: string }) => workflow.workflowId === "one-off-release"),
    false,
  );
}],
  ["workflow run writes workspace compatibility metadata", async () => {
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
    "compatibility metadata",
    "--run-id",
    "compatibility-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const metadata = readWorkspaceCompatibilityMetadata(workspace);
  assert.equal(metadata.schema_version, 1);
  assert.equal(metadata.packet_schema_version, 2);
  assert.equal(metadata.min_read_runtime_version, PROJECT_VERSION);
  assert.equal(metadata.min_write_runtime_version, PROJECT_VERSION);
  assert.equal(metadata.last_writer_runtime_version, PROJECT_VERSION);
  assert.equal(metadata.last_writer_entrypoint, "cli");
  assert.match(metadata.updated_at, /^\d{4}-\d{2}-\d{2}T/);

  const diagnostics = workspaceCompatibilityDiagnostics(workspace, { entrypoint: "cli" });
  assert.equal(diagnostics.decision, "read_write");
  assert.equal(diagnostics.current_runtime_version, PROJECT_VERSION);
  assert.equal(diagnostics.current_entrypoint, "cli");
  const entries = listRegisteredWorkspaces({ registryPath: workspaceRegistry(workspace) });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].path, realpathSync(workspace));
  assert.equal(entries[0].enabled, true);
  assert.match(entries[0].last_recorded_at ?? "", /^\d{4}-\d{2}-\d{2}T/);
}],
  ["workflow run freezes reviewer session policy and safe propagated host scope metadata", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const scopeToken = "amscope_v1:11111111-1111-4111-8111-111111111111";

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
    "freeze reviewer session policy",
    "--review-session-mode",
    "independent",
    "--host-kind",
    "codex",
    "--conversation-scope",
    scopeToken,
    "--run-id",
    "reviewer-session-policy",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const runDir = path.join(workspace, ".agentmesh", "runs", "reviewer-session-policy");
  const statusText = readFileSync(path.join(runDir, "status.json"), "utf-8");
  const eventsText = readFileSync(path.join(runDir, "events.jsonl"), "utf-8");
  const status = JSON.parse(statusText);
  assert.deepEqual(status.resolved_reviewer_session_policy, {
    requested_mode: "independent",
    effective_mode: "independent",
    source: "cli",
  });
  assert.deepEqual(status.host_scope_input, {
    host_kind: "codex",
    scope_source: "propagated",
    propagated_scope_token_present: true,
  });
  assert.doesNotMatch(`${statusText}\n${eventsText}\n${run.stdout}\n${run.stderr}`, new RegExp(scopeToken));
}],
  ["independent run creation does not touch the reviewer scope-key path", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const hmacKeyPath = path.join(workspace, ".scope-key-trap", "nested", "reviewer-session-scope.key");
  const runDir = await createFlowRun({
    plan: null,
    execute: null,
    review: [],
    decide: null,
    stageAssignments: {
      plan: ["current"],
      execute: ["current"],
      review: ["current"],
      decide: ["current"],
    },
    task: "independent scope key trap", runId: "independent-scope-key-trap", workflow: "w-f43236a0", releaseGate: false, stages: ["plan", "execute", "review", "decide"],
    reviewerSessionPolicy: {
      requested_mode: "independent",
      effective_mode: "independent",
      source: "cli",
    },
    hostScopeInput: {
      hostKind: "codex",
      nativeConversationId: "native-id-must-stay-in-memory",
    },
    hostScopeOptions: { hmacKeyPath },
  }, workspace);

  assert.equal(existsSync(path.dirname(hmacKeyPath)), false);
  const status = loadStatus(runDir);
  assert.equal(status.resolved_host_scope, undefined);
  assert.deepEqual(status.host_scope_input, {
    host_kind: "codex",
    scope_source: "native",
  });
}],
  ["flow creation never persists a native conversation identifier", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const nativeConversationId = "native-conversation-7b2633a8-6c7f-4d6d-a31f-907f0514c807";

  const flowInput = {
    workflow: "w-f43236a0", releaseGate: false, stages: ["plan", "execute", "review", "decide"],
    plan: null,
    execute: null,
    review: [],
    decide: null,
    stageAssignments: {
      plan: ["current"],
      execute: ["current"],
      review: ["current"],
      decide: ["current"],
    },
    task: "create safe host scope metadata",
    runId: "native-host-scope",
    reviewerSessionPolicy: {
      requested_mode: "interactive_continuous",
      effective_mode: "interactive_continuous",
      source: "cli",
    },
    hostScopeInput: {
      hostKind: "codex",
      nativeConversationId,
      propagatedScopeToken: "amscope_v1:11111111-1111-4111-8111-111111111111",
    },
    hostScopeOptions: { hmacKeyPath: path.join(workspace, ".home", "scope.key") },
  } as Parameters<typeof createFlowRun>[0] & { hostScopeOptions: { hmacKeyPath: string } };
  const runDir = await createFlowRun(flowInput, workspace);

  const statusText = readFileSync(path.join(runDir, "status.json"), "utf-8");
  const eventsText = readFileSync(path.join(runDir, "events.jsonl"), "utf-8");
  const status = JSON.parse(statusText);
  assert.deepEqual(status.host_scope_input, {
    host_kind: "codex",
    scope_source: "native",
    propagated_scope_token_present: true,
  });
  assert.deepEqual(status.resolved_host_scope, {
    host_kind: "codex",
    conversation_scope_ref: status.resolved_host_scope.conversation_scope_ref,
    workspace_id: status.resolved_host_scope.workspace_id,
    worktree_id: status.resolved_host_scope.worktree_id,
    scope_source: "native",
  });
  assert.match(status.resolved_host_scope.conversation_scope_ref, /^cs-[a-f0-9]{16}$/);
  assert.doesNotMatch(`${statusText}\n${eventsText}`, new RegExp(nativeConversationId));
  assert.doesNotMatch(`${statusText}\n${eventsText}`, /amscope_v1:11111111-1111-4111-8111-111111111111/);
}],
  ["workflow auto policy remains compatible without reviewer session flags", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));

  const run = await captureSideRuntimeCli(workspace, [
    "flow",
    "run",
    "--workflow",
    BUILTIN_WORKFLOW_IDS.IMPLEMENTATION_PLAN,
    "--plan",
    "current",
    "--decide",
    "current",
    "--task",
    "freeze auto policy",
    "--run-id",
    "reviewer-session-auto",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const status = JSON.parse(readFileSync(
    path.join(workspace, ".agentmesh", "runs", "reviewer-session-auto", "status.json"),
    "utf-8",
  ));
  assert.deepEqual(status.resolved_reviewer_session_policy, {
    requested_mode: "auto",
    effective_mode: "interactive_continuous",
    source: "workflow",
  });
  assert.equal(status.host_scope_input, undefined);
}],
  ["workflow run records a missing scope for a non-Codex host kind", async () => {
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
    "record missing opencode scope",
    "--host-kind",
    "opencode",
    "--run-id",
    "reviewer-session-missing-scope",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const status = JSON.parse(readFileSync(
    path.join(workspace, ".agentmesh", "runs", "reviewer-session-missing-scope", "status.json"),
    "utf-8",
  ));
  assert.deepEqual(status.host_scope_input, {
    host_kind: "opencode",
    scope_source: "missing",
  });
}],
  ["independent workflow policy cannot be weakened by a continuous CLI request", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));

  const run = await captureSideRuntimeCli(workspace, [
    "flow",
    "run",
    "--workflow",
    BUILTIN_WORKFLOW_IDS.RELEASE_CHECK,
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "keep release review independent",
    "--review-session-mode",
    "interactive_continuous",
    "--run-id",
    "release-check-independent",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const status = JSON.parse(readFileSync(
    path.join(workspace, ".agentmesh", "runs", "release-check-independent", "status.json"),
    "utf-8",
  ));
  assert.deepEqual(status.resolved_reviewer_session_policy, {
    requested_mode: "interactive_continuous",
    effective_mode: "independent",
    source: "workflow",
  });
}],
  ["workflow run default id uses workflow timestamp prefix", async () => {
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
    "generate workflow id",
  ]);

  assert.equal(run.status, 0, run.stderr);
  const match = /^Run: (workflow-\d{14})$/m.exec(run.stdout);
  assert.ok(match, run.stdout);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", match[1])), true);
}],
  ["legacy workspace stays readable and first successful mutation backfills compatibility metadata", async () => {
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
    "legacy workspace",
    "--run-id",
    "legacy-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);
  rmSync(path.join(workspace, ".agentmesh", "compatibility.json"));

  const readable = await captureSideRuntimeCli(workspace, ["flow", "status", "legacy-flow", "--json"]);
  assert.equal(readable.status, 0, readable.stderr);
  assert.equal(workspaceCompatibilityDiagnostics(workspace).metadata_state, "missing_legacy");

  const failed = await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "legacy-flow",
    "--stage",
    "missing",
    "--text",
    "should not backfill",
  ]);
  assert.equal(failed.status, 1);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "compatibility.json")), false);

  const attached = await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "legacy-flow",
    "--stage",
    "plan",
    "--text",
    "backfill after success",
  ]);
  assert.equal(attached.status, 0, attached.stderr);
  const metadata = readWorkspaceCompatibilityMetadata(workspace);
  assert.equal(metadata.last_writer_entrypoint, "cli");
  assert.equal(metadata.last_writer_runtime_version, PROJECT_VERSION);
}],
  ["workspace compatibility diagnostics refuse unsupported reads and newer write runtimes", async () => {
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
    "compatibility gates",
    "--run-id",
    "gated-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  writeWorkspaceCompatibilityMetadata(workspace, {
    schema_version: 1,
    packet_schema_version: 99,
    min_read_runtime_version: "0.1.8",
    min_write_runtime_version: "0.1.8",
    last_writer_runtime_version: "0.1.8",
    last_writer_entrypoint: "desktop",
    updated_at: "2026-05-17T00:00:00.000Z",
  });
  const refused = await captureSideRuntimeCli(workspace, ["flow", "status", "gated-flow", "--json"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /workspace compatibility refused read/);
  assert.equal(workspaceCompatibilityDiagnostics(workspace).decision, "refused");

  writeWorkspaceCompatibilityMetadata(workspace, {
    schema_version: 1,
    packet_schema_version: 2,
    min_read_runtime_version: "0.1.8",
    min_write_runtime_version: "99.0.0",
    last_writer_runtime_version: "99.0.0",
    last_writer_entrypoint: "desktop",
    updated_at: "2026-05-17T00:00:00.000Z",
  });
  const readOnly = workspaceCompatibilityDiagnostics(workspace);
  assert.equal(readOnly.decision, "read_only");
  assert.match(readOnly.reasons.join("\n"), /min_write_runtime_version 99\.0\.0/);

  const cliDiagnostics = await captureSideRuntimeCli(workspace, ["run", "validate", "--workspace", "--json"]);
  assert.equal(cliDiagnostics.status, 0, cliDiagnostics.stderr);
  const cliCompatibility = JSON.parse(cliDiagnostics.stdout);
  assert.equal(cliCompatibility.decision, "read_only");
  assert.equal(cliCompatibility.current_runtime_version, PROJECT_VERSION);
  assert.equal(cliCompatibility.current_entrypoint, "cli");
  assert.equal(cliCompatibility.metadata.last_writer_entrypoint, "desktop");

  const attach = await captureSideRuntimeCli(workspace, [
    "flow",
    "attach",
    "gated-flow",
    "--stage",
    "plan",
    "--text",
    "must be refused",
  ]);
  assert.equal(attach.status, 1);
  assert.match(attach.stderr, /workspace compatibility is read-only/);
  assert.equal(readWorkspaceCompatibilityMetadata(workspace).last_writer_entrypoint, "desktop");
}],
  ["workflow run rejects inline task and task file together", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  writeFileSync(path.join(workspace, "task.md"), "task from file\n");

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
    "inline task",
    "--task-file",
    "task.md",
    "--run-id",
    "task-conflict-flow",
  ]);

  assert.equal(run.status, 2);
  assert.match(run.stderr, /--task and --task-file are mutually exclusive/);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "task-conflict-flow")), false);
}],
  ["workflow run creation rejects incompatible workflow versions before writing packets", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));

  await assert.rejects(
    () =>
      createFlowRun(
        {
          plan: "current",
          execute: null,
          review: [],
          decide: "current",
          stageAssignments: { plan: ["current"], decide: ["current"] },
          task: "future workflow",
          runId: "future-workflow",
          workflow: "future-workflow", releaseGate: false,
          workflowCompatibility: {
            source: "unit-test",
            schemaVersion: 2,
            workflowRecipeVersion: 1,
            compatiblePacketSchemaVersions: [1],
          },
          stages: ["plan", "decide"],
        },
        workspace,
      ),
    /workflow unit-test schema_version 2 is newer than supported workflow schema_version 1/,
  );
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "future-workflow")), false);

  await assert.rejects(
    () =>
      createFlowRun(
        {
          plan: "current",
          execute: null,
          review: [],
          decide: "current",
          stageAssignments: { plan: ["current"], decide: ["current"] },
          task: "incompatible workflow",
          runId: "incompatible-workflow",
          workflow: "incompatible-workflow", releaseGate: false,
          workflowCompatibility: {
            source: "unit-test",
            schemaVersion: 1,
            workflowRecipeVersion: 1,
            compatiblePacketSchemaVersions: [99],
          },
          stages: ["plan", "decide"],
        },
        workspace,
      ),
    /workflow unit-test compatible_packet_schema_versions must equal \[2\]/,
  );
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "incompatible-workflow")), false);
}],
  ["workflow run expands CLI role flags across repeated stage node ids", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  writeFileSync(
    path.join(workspace, "repeated-review.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["review", "decide", "review", "decide"]',
      'description = "Repeated review checkpoints."',
      'when_to_use = ["A repeated review workflow is tested."]',
      'packet_artifacts = ["findings.md", "decision.md"]',
      'quality_gates = ["Every checkpoint is explicit."]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "flow",
    "run",
    "--workflow-file",
    "repeated-review.toml",
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "repeat role flags",
    "--run-id",
    "repeated-role-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const status = JSON.parse(
    readFileSync(path.join(workspace, ".agentmesh", "runs", "repeated-role-flow", "status.json"), "utf-8"),
  );
  assert.deepEqual(status.stage_assignments, {
    review: ["current"],
    decide: ["current"],
    review_2: ["current"],
    decide_2: ["current"],
  });
  assert.deepEqual(status.assignment_provenance, {
    review: "instance",
    decide: "instance",
    review_2: "instance",
    decide_2: "instance",
  });
}],
  ["workflow run rejects required fallback on pure current nodes", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  writeFileSync(
    path.join(workspace, "current-required.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["review", "decide"]',
      'description = "Current required fallback is invalid."',
      'when_to_use = ["A current fallback policy is tested."]',
      'packet_artifacts = ["findings.md", "decision.md"]',
      'quality_gates = ["Current fallback is rejected."]',
      "",
      "[failure_policy.nodes.decide]",
      'mode = "required"',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "flow",
    "run",
    "--workflow-file",
    "current-required.toml",
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "reject current required",
    "--run-id",
    "current-required-flow",
  ]);

  assert.equal(run.status, 2);
  assert.match(run.stderr, /stage_failure_policies\.decide requires fallback agents but decide is assigned to current/);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "current-required-flow")), false);
}],
  ["workflow run resolves review policy profiles into reviewer assignments", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config = writeConfig(
    workspace,
    [
      "[agents.security_reviewer]",
      'label = "Security Reviewer"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["review", "reviewer.security"]',
      "stdin = true",
      "",
      "[agents.decider]",
      'label = "Decider"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["decide"]',
      "stdin = true",
      "",
      "[capability_profiles.\"reviewer.security\"]",
      'stage = "review"',
      "min_count = 1",
      "",
      "[capability_profile_preferences.\"reviewer.security\"]",
      'agents = ["security_reviewer"]',
      "",
      "[review_policy.w-67ef1b1f]",
      'required_review_profiles = ["reviewer.security"]',
      "",
      "[release_policy.w-67ef1b1f]",
      'required_evidence = ["tests", "diff-check"]',
      'needs_decision_risks = ["security"]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow",
    "w-67ef1b1f",
    "--decide",
    "decider",
    "--task",
    "release with policy reviewer",
    "--run-id",
    "policy-review-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const runDir = path.join(workspace, ".agentmesh", "runs", "policy-review-flow");
  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.deepEqual(status.stage_assignments.review, ["security_reviewer"]);
  assert.deepEqual(status.resolved_review_release_policy.required_review_profiles, [
    "reviewer.security",
  ]);
  assert.deepEqual(status.resolved_review_release_policy.resolved_reviewers, [
    { profile: "reviewer.security", agent_ids: ["security_reviewer"] },
  ]);
  assert.deepEqual(status.resolved_review_release_policy.required_evidence, [
    "tests",
    "diff-check",
  ]);
  assert.deepEqual(status.resolved_review_release_policy.needs_decision_risks, ["security"]);
  assert.equal(status.resolved_review_release_policy.source_layers[0].source, "explicit");
}],
  ["workflow run resolves declared capability profile preferences", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config = writeConfig(
    workspace,
    [
      "[agents.fast_reviewer]",
      'label = "Fast Reviewer"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["review", "long_context"]',
      "stdin = true",
      "",
      "[agents.deep_reviewer]",
      'label = "Deep Reviewer"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["review", "long_context"]',
      "stdin = true",
      "",
      "[agents.decider]",
      'label = "Decider"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["decide"]',
      "stdin = true",
      "",
      "[capability_profiles.\"reviewer.long_context\"]",
      'stage = "review"',
      'required_capabilities = ["review", "long_context"]',
      "min_count = 1",
      "",
      "[capability_profile_preferences.\"reviewer.long_context\"]",
      'agents = ["deep_reviewer"]',
      "",
      "[review_policy.w-67ef1b1f]",
      'required_review_profiles = ["reviewer.long_context"]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow",
    "w-67ef1b1f",
    "--decide",
    "decider",
    "--task",
    "release with profile preference",
    "--run-id",
    "profile-preference-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const status = JSON.parse(
    readFileSync(path.join(workspace, ".agentmesh", "runs", "profile-preference-flow", "status.json"), "utf-8"),
  );
  assert.deepEqual(status.stage_assignments.review, ["deep_reviewer"]);
  assert.deepEqual(status.resolved_review_release_policy.resolved_reviewers, [
    { profile: "reviewer.long_context", agent_ids: ["deep_reviewer"] },
  ]);
}],
  ["an unpinned review profile is ambiguous when every configured agent is eligible", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config = writeConfig(
    workspace,
    [
      "[agents.deep_reviewer]",
      'label = "Deep Reviewer"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["review", "long_context"]',
      "stdin = true",
      "",
      "[agents.decider]",
      'label = "Decider"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["decide"]',
      "stdin = true",
      "",
      "[capability_profiles.\"reviewer.long_context\"]",
      'stage = "review"',
      'required_capabilities = ["review", "long_context"]',
      "min_count = 1",
      "",
      "[review_policy.w-67ef1b1f]",
      'required_review_profiles = ["reviewer.long_context"]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow",
    "w-67ef1b1f",
    "--decide",
    "decider",
    "--task",
    "release with multiple eligible reviewers",
    "--run-id",
    "profile-ambiguous-flow",
  ]);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /reviewer\.long_context is ambiguous; candidates: decider, deep_reviewer/);
}],
  ["capability labels no longer exclude an otherwise configured reviewer", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config = writeConfig(
    workspace,
    [
      "[agents.decider]",
      'label = "Decider"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["decide"]',
      "stdin = true",
      "",
      "[capability_profiles.\"reviewer.long_context\"]",
      'stage = "review"',
      'required_capabilities = ["review", "long_context"]',
      "min_count = 1",
      "",
      "[review_policy.w-67ef1b1f]",
      'required_review_profiles = ["reviewer.long_context"]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow",
    "w-67ef1b1f",
    "--decide",
    "decider",
    "--task",
    "release with universally capable agents",
    "--run-id",
    "profile-universal-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);
  const status = JSON.parse(readFileSync(path.join(workspace, ".agentmesh", "runs", "profile-universal-flow", "status.json"), "utf-8"));
  assert.deepEqual(status.stage_assignments.review, ["decider"]);
}],
  ["an undeclared review profile fails fast instead of widening to every configured agent", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config = writeConfig(
    workspace,
    [
      "[agents.decider]",
      'label = "Decider"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["decide"]',
      "stdin = true",
      "",
      "[review_policy.w-67ef1b1f]",
      'required_review_profiles = ["reviewer.security"]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow",
    "w-67ef1b1f",
    "--decide",
    "decider",
    "--task",
    "release with missing policy reviewer",
    "--run-id",
    "missing-policy-review-flow",
  ]);

  assert.equal(run.status, 1);
  assert.match(run.stderr, /review_policy requires undeclared capability profile: reviewer\.security/);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "missing-policy-review-flow")), false);
}],
  ["a legacy disabled agent cannot satisfy a review profile", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config = writeConfig(
    workspace,
    [
      "[agents.disabled_reviewer]",
      'label = "Disabled Reviewer"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      "disabled = true",
      "stdin = true",
      "",
      "[capability_profiles.\"reviewer.security\"]",
      'stage = "review"',
      "min_count = 1",
      "",
      "[capability_profile_preferences.\"reviewer.security\"]",
      'agents = ["disabled_reviewer"]',
      "",
      "[review_policy.w-67ef1b1f]",
      'required_review_profiles = ["reviewer.security"]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow",
    "w-67ef1b1f",
    "--decide",
    "current",
    "--task",
    "release with disabled reviewer",
    "--run-id",
    "disabled-reviewer-flow",
  ]);

  assert.equal(run.status, 1);
  assert.match(run.stderr, /capability_profile_preferences\.reviewer\.security references disabled agent: disabled_reviewer/);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "disabled-reviewer-flow")), false);
}],
  ["a legacy disabled agent cannot be assigned or used as fallback", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config = writeConfig(
    workspace,
    [
      "[agents.disabled_worker]",
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      "stdin = true",
      "disabled = true",
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow",
    "w-9d94d0db",
    "--review",
    "disabled_worker",
    "--decide",
    "current",
    "--task",
    "review with disabled worker",
    "--run-id",
    "disabled-assignment-flow",
  ]);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /stage_assignments\.review references disabled agent: disabled_worker/);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "disabled-assignment-flow")), false);

  await assert.rejects(createFlowRun({
    plan: null, execute: null, review: [], decide: null,
    stages: ["review"], stageAssignments: { review: ["reviewer"] },
    task: "fallback to disabled worker", runId: "disabled-fallback-flow",
    workflow: "w-9d94d0db",
    workflowFallback: { agents: ["disabled_worker"], stage_types: {} },
    configuredAgentIds: new Set(["reviewer", "disabled_worker"]),
    disabledAgentIds: new Set(["disabled_worker"]),
  }, workspace), /stage_fallbacks\.review\.agents references disabled agent: disabled_worker/);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "disabled-fallback-flow")), false);
}],
  ["workflow run records resolved execution policy and config provenance", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config = writeConfig(
    workspace,
    [
      "[run_defaults]",
      "adapter_timeout_secs = 20",
      "retry_attempts = 2",
      "",
      "[execution_policy]",
      "max_adapter_timeout_secs = 10",
      "max_retry_attempts = 1",
      "require_user_gate = true",
      "allow_auto_dispatch = true",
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
    "current",
    "--decide",
    "current",
    "--task",
    "execution policy packet",
    "--run-id",
    "execution-policy-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const status = JSON.parse(
    readFileSync(path.join(workspace, ".agentmesh", "runs", "execution-policy-flow", "status.json"), "utf-8"),
  );
  assert.equal(status.user_gate, true);
  assert.equal(status.resolved_execution_policy.adapter_timeout_secs, 10);
  assert.equal(status.resolved_execution_policy.retry_attempts, 1);
  assert.equal(status.resolved_execution_policy.max_adapter_timeout_secs, 10);
  assert.equal(status.resolved_execution_policy.max_retry_attempts, 1);
  assert.equal(status.resolved_execution_policy.require_user_gate, true);
  assert.equal(status.resolved_execution_policy.allow_auto_dispatch, true);
  assert.equal(status.resolved_execution_policy.source_layers[0].source, "explicit");
  assert.equal(status.config_provenance.schema_version, 1);
  assert.match(status.config_provenance.layers[0].sha256, /^sha256:[a-f0-9]{64}$/);
}],
  ["workflow run writes resolved multi-agent stage assignments", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config = writeConfig(
    workspace,
    [
      "[agents.planner_a]",
      'label = "Planner A"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["plan"]',
      "stdin = true",
      "",
      "[agents.planner_b]",
      'label = "Planner B"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["plan"]',
      "stdin = true",
      "",
      "[agents.worker]",
      'label = "Worker"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["execute"]',
      "stdin = true",
      "",
      "[agents.reviewer]",
      'label = "Reviewer"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["review"]',
      "stdin = true",
      "",
      "[agents.decider_a]",
      'label = "Decider A"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["decide"]',
      "stdin = true",
      "",
      "[agents.decider_b]",
      'label = "Decider B"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["decide"]',
      "stdin = true",
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(workspace, "multi.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["plan", "execute", "review", "decide"]',
      'description = "Exercise multi-agent assignment shape."',
      'when_to_use = ["A packet needs resolved multi-agent assignments."]',
      'packet_artifacts = ["request.md", "assignment.toml", "plan.md", "handoff.md", "findings.md", "decision.md"]',
      'quality_gates = ["Assignments are recorded before dispatch."]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow-file",
    "multi.toml",
    "--plan",
    "planner_a",
    "--plan",
    "planner_b",
    "--execute",
    "worker",
    "--review",
    "reviewer",
    "--decide",
    "decider_a",
    "--decide",
    "decider_b",
    "--task",
    "multi assignment packet",
    "--run-id",
    "multi-assignment-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const runDir = path.join(workspace, ".agentmesh", "runs", "multi-assignment-flow");
  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.equal(status.plan, undefined);
  assert.equal(status.execute, undefined);
  assert.equal(status.review, undefined);
  assert.equal(status.decide, undefined);
  assert.deepEqual(status.stage_assignments, {
    plan: ["planner_a", "planner_b"],
    execute: ["worker"],
    review: ["reviewer"],
    decide: ["decider_a", "decider_b"],
  });

  const assignment = readFileSync(path.join(runDir, "assignment.toml"), "utf-8");
  assert.match(assignment, /\[stage_assignments\]/);
  assert.match(assignment, /plan = \["planner_a", "planner_b"\]/);
  assert.match(assignment, /decide = \["decider_a", "decider_b"\]/);
}],
  ["workflow run records repeated stage nodes and node-id assignments", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config = writeConfig(
    workspace,
    [
      "[agents.planner]",
      'label = "Planner"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["plan"]',
      "stdin = true",
      "",
      "[agents.worker]",
      'label = "Worker"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["execute"]',
      "stdin = true",
      "",
      "[agents.reviewer]",
      'label = "Reviewer"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["review"]',
      "stdin = true",
      "",
      "[agents.decider]",
      'label = "Decider"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["decide"]',
      "stdin = true",
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(workspace, "repeated.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["plan", "execute", "review", "execute", "review", "decide"]',
      'description = "Exercise repeated workflow nodes."',
      'when_to_use = ["A delivery needs two execution and review rounds."]',
      'packet_artifacts = ["request.md", "assignment.toml", "plan.md", "handoff.md", "findings.md", "handoff_2.md", "findings_2.md", "decision.md"]',
      'quality_gates = ["Assignments are recorded per node id."]',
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
    "planner",
    "--execute",
    "worker",
    "--review",
    "reviewer",
    "--decide",
    "decider",
    "--task",
    "repeated assignment packet",
    "--run-id",
    "repeated-assignment-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const runDir = path.join(workspace, ".agentmesh", "runs", "repeated-assignment-flow");
  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.deepEqual(status.stages, [
    "plan",
    "execute",
    "review",
    "execute",
    "review",
    "decide",
  ]);
  assert.deepEqual(status.stage_nodes, [
    { id: "plan", type: "plan", occurrence: 1 },
    { id: "execute", type: "execute", occurrence: 1 },
    { id: "review", type: "review", occurrence: 1 },
    { id: "execute_2", type: "execute", occurrence: 2 },
    { id: "review_2", type: "review", occurrence: 2 },
    { id: "decide", type: "decide", occurrence: 1 },
  ]);
  assert.deepEqual(status.stage_assignments, {
    plan: ["planner"],
    execute: ["worker"],
    review: ["reviewer"],
    execute_2: ["worker"],
    review_2: ["reviewer"],
    decide: ["decider"],
  });
  assert.deepEqual(status.stage_status, {
    plan: "planned",
    execute: "planned",
    review: "planned",
    execute_2: "planned",
    review_2: "planned",
    decide: "planned",
  });

  const assignment = readFileSync(path.join(runDir, "assignment.toml"), "utf-8");
  assert.match(assignment, /\[\[stage_nodes\]\]\nid = "execute_2"\ntype = "execute"\noccurrence = 2/);
  assert.match(assignment, /\[stage_assignments\]\nplan = \["planner"\]/);
  assert.match(assignment, /execute_2 = \["worker"\]/);
  assert.match(assignment, /review_2 = \["reviewer"\]/);
}],
  ["workflow run accepts verify stage assignments without legacy verify status field", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config = writeConfig(
    workspace,
    [
      "[agents.verifier]",
      'label = "Verifier"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["verify"]',
      "stdin = true",
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(workspace, "verify-flow.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'name = "Verify Flow"',
      'stages = ["plan", "execute", "verify", "review", "decide"]',
      'description = "Exercise verify runtime stage."',
      'when_to_use = ["A workflow needs explicit verification before review."]',
      'packet_artifacts = ["request.md", "plan.md", "handoff.md", "verification.md", "findings.md", "decision.md"]',
      'quality_gates = ["Verification evidence is recorded before review."]',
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
    "--review",
    "current",
    "--decide",
    "current",
    "--task",
    "temporary verify workflow",
    "--run-id",
    "verify-flow",
  ]);
  assert.equal(run.status, 0, run.stderr);

  const runDir = path.join(workspace, ".agentmesh", "runs", "verify-flow");
  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.deepEqual(status.stages, ["plan", "execute", "verify", "review", "decide"]);
  assert.deepEqual(status.stage_nodes, [
    { id: "plan", type: "plan", occurrence: 1 },
    { id: "execute", type: "execute", occurrence: 1 },
    { id: "verify", type: "verify", occurrence: 1 },
    { id: "review", type: "review", occurrence: 1 },
    { id: "decide", type: "decide", occurrence: 1 },
  ]);
  assert.deepEqual(status.stage_assignments, {
    plan: ["current"],
    execute: ["current"],
    verify: ["verifier"],
    review: ["current"],
    decide: ["current"],
  });
  assert.equal(Object.hasOwn(status, "verify"), false);

  const assignment = readFileSync(path.join(runDir, "assignment.toml"), "utf-8");
  assert.match(assignment, /\[\[stage_nodes\]\]\nid = "verify"\ntype = "verify"\noccurrence = 1/);
  assert.match(assignment, /verify = \["verifier"\]/);
}],
  ["workflow file is mutually exclusive with registry workflow id", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  writeFileSync(
    path.join(workspace, "custom.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["plan"]',
      'description = "Custom plan."',
      'when_to_use = ["A custom plan is needed."]',
      'packet_artifacts = ["plan.md"]',
      'quality_gates = ["Plan is recorded."]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "flow",
    "run",
    "--workflow",
    "w-4963ede2",
    "--workflow-file",
    "custom.toml",
    "--plan",
    "current",
    "--decide",
    "current",
    "--task",
    "bad selector",
  ]);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /--workflow and --workflow-file are mutually exclusive/);
}],
  ["temporary workflow run rejects unknown assigned agents before packet creation", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config = writeConfig(
    workspace,
    [
      "[agents.known]",
      'label = "Known"',
      'adapter = "command"',
      `command = "${process.execPath}"`,
      "args = []",
      'capabilities = ["review", "decide"]',
      "stdin = true",
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(workspace, "custom.toml"),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["review", "decide"]',
      'description = "Custom review."',
      'when_to_use = ["A custom review is needed."]',
      'packet_artifacts = ["findings.md", "decision.md"]',
      'quality_gates = ["Decision is recorded."]',
      "",
    ].join("\n"),
  );

  const run = await captureSideRuntimeCli(workspace, [
    "--config",
    config,
    "flow",
    "run",
    "--workflow-file",
    "custom.toml",
    "--review",
    "missing",
    "--decide",
    "known",
    "--task",
    "bad temporary workflow assignment",
    "--run-id",
    "bad-temporary-flow",
  ]);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /unknown agent: missing/);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "bad-temporary-flow")), false);
}],
]));
