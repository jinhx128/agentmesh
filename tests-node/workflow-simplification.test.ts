import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  BUILTIN_WORKFLOW_DEFINITIONS,
  BUILTIN_WORKFLOW_IDS,
  expandWorkflowDefinition,
  validateWorkflowDocument,
} from "../packages/core/src/index.js";

const cliPath = fileURLToPath(new URL("../packages/cli/src/cli.js", import.meta.url));
const ALL_CURRENT = [
  "--assign", "plan=current", "--assign", "execute=current", "--assign", "verify=current",
  "--assign", "review=current", "--assign", "decide=current",
];

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "agentmesh-simplify-"));
  mkdirSync(path.join(root, ".home"));
  return root;
}

function cli(cwd: string, args: string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    env: { ...process.env, HOME: path.join(cwd, ".home"), AGENTMESH_RUNTIME_WORKER: "1" },
    encoding: "utf-8",
  });
}

test("only five built-ins exist and delivery requirements compose once", () => {
  assert.equal(BUILTIN_WORKFLOW_DEFINITIONS.length, 5);
  assert.equal(Object.keys(BUILTIN_WORKFLOW_IDS).length, 5);
  const delivery = BUILTIN_WORKFLOW_DEFINITIONS.find((item) => item.workflowId === BUILTIN_WORKFLOW_IDS.GUIDED_DELIVERY)!;
  assert.deepEqual(expandWorkflowDefinition(delivery).stages, ["plan", "execute", "review", "decide"]);
  assert.deepEqual(expandWorkflowDefinition(delivery, ["reproduce", "verify", "verify"]).stages, ["plan", "execute", "verify", "review", "decide"]);
  assert.throws(() => expandWorkflowDefinition(delivery, ["handoff"]), /does not support/);
  const release = BUILTIN_WORKFLOW_DEFINITIONS.find((item) => item.workflowId === BUILTIN_WORKFLOW_IDS.RELEASE_CHECK)!;
  assert.equal(release.releaseGate, true);
});

test("run create persists frozen nodes without calling an agent and retired interfaces fail", () => {
  const cwd = workspace();
  test.after(() => rmSync(cwd, { recursive: true, force: true }));
  const created = cli(cwd, ["run", "create", "--workflow", BUILTIN_WORKFLOW_IDS.GUIDED_DELIVERY, "--require", "reproduce", "--require", "verify", ...ALL_CURRENT, "--task", "修复超时"]);
  assert.equal(created.status, 0, created.stderr);
  const run = created.stdout.match(/Run: ([^\n]+)/)?.[1];
  assert.ok(run);
  const status = JSON.parse(readFileSync(path.join(cwd, ".agentmesh", "runs", run, "status.json"), "utf-8"));
  assert.deepEqual(status.stages, ["plan", "execute", "verify", "review", "decide"]);
  assert.deepEqual(status.workflow_requirements, ["reproduce", "verify"]);
  assert.deepEqual(status.stage_assignments, { plan: ["current"], execute: ["current"], verify: ["current"], review: ["current"], decide: ["current"] });
  assert.equal(cli(cwd, ["flow", "status", run]).status, 2);
  assert.equal(cli(cwd, ["packet", "status", run]).status, 2);
  assert.equal(cli(cwd, ["preset", "list"]).status, 2);
  const retired = cli(cwd, ["run", "create", "--workflow", "w-7db15660", ...ALL_CURRENT, "--task", "旧流程"]);
  assert.notEqual(retired.status, 0);
  const bare = cli(cwd, ["run", BUILTIN_WORKFLOW_IDS.REVIEW_GATE, "--task", "旧入口"]);
  assert.notEqual(bare.status, 0);
});

test("verification requires a real completed non-empty stage before review", () => {
  const cwd = workspace();
  test.after(() => rmSync(cwd, { recursive: true, force: true }));
  const created = cli(cwd, ["run", "create", "--workflow", BUILTIN_WORKFLOW_IDS.GUIDED_DELIVERY, "--require", "verify", ...ALL_CURRENT, "--task", "验证改动"]);
  assert.equal(created.status, 0, created.stderr);
  const run = created.stdout.match(/Run: ([^\n]+)/)![1]!;
  for (const [node, text] of [["plan", "计划和验证办法"], ["execute", "完成改动与交接"]] as const) {
    const result = cli(cwd, ["run", "attach", run, "--node", node, "--text", text]);
    assert.equal(result.status, 0, result.stderr);
  }
  const empty = cli(cwd, ["run", "attach", run, "--node", "verify", "--text", ""]);
  assert.notEqual(empty.status, 0);
  const verified = cli(cwd, ["run", "attach", run, "--node", "verify", "--text", "命令：测试；结果：通过；跳过：无；风险：无。"]);
  assert.equal(verified.status, 0, verified.stderr);
  const status = JSON.parse(readFileSync(path.join(cwd, ".agentmesh", "runs", run, "status.json"), "utf-8"));
  assert.equal(status.stage_status.verify, "completed");
});

test("workflow writes use versions and reject concurrent edits without replacing the file", () => {
  const cwd = workspace();
  test.after(() => rmSync(cwd, { recursive: true, force: true }));
  const source = path.join(cwd, "custom.toml");
  const toml = (description: string) => [
    "schema_version = 1", "workflow_recipe_version = 1", "compatible_packet_schema_versions = [2]",
    'name = "Custom"', 'stages = ["plan", "decide"]', `description = ${JSON.stringify(description)}`,
    'when_to_use = ["Test"]', 'packet_artifacts = ["request.md", "plan.md", "decision.md"]',
    'quality_gates = ["Record the decision"]', '',
  ].join("\n");
  writeFileSync(source, toml("first"));
  const added = cli(cwd, ["workflows", "add", source]);
  assert.equal(added.status, 0, added.stderr);
  const id = added.stdout.match(/Added workflow: ([^\n]+)/)![1]!;
  const version = added.stdout.match(/Version: ([^\n]+)/)![1]!;
  writeFileSync(source, toml("second"));
  const stale = cli(cwd, ["workflows", "update", id, source, "--expected-version", "sha256:stale"]);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /version conflict/);
  const target = path.join(cwd, ".home", ".config", "agentmesh", "workflows", `${id}.toml`);
  assert.match(readFileSync(target, "utf-8"), /description = "first"/);
  const updated = cli(cwd, ["workflows", "update", id, source, "--expected-version", version]);
  assert.equal(updated.status, 0, updated.stderr);
  assert.match(readFileSync(target, "utf-8"), /description = "second"/);
});

test("saved workflow assignments are used unless the current invocation overrides them", () => {
  const cwd = workspace();
  test.after(() => rmSync(cwd, { recursive: true, force: true }));
  const configDir = path.join(cwd, ".home", ".config", "agentmesh");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(path.join(configDir, "config.toml"), `schema_version = 1\n[agents.worker-a]\nadapter = "command"\ncommand = "${process.execPath}"\nargs = ["--version"]\ncapabilities = ["plan"]\n`);
  const source = path.join(cwd, "saved-team.toml");
  writeFileSync(source, [
    "schema_version = 1", "workflow_recipe_version = 1", "compatible_packet_schema_versions = [2]",
    'name = "Saved Team"', 'stages = ["plan", "decide"]', 'description = "Uses a stored assignment."',
    'when_to_use = ["Test"]', 'packet_artifacts = ["request.md", "plan.md", "decision.md"]',
    'quality_gates = ["Record the decision"]', "", "[assignments]", 'plan = ["current"]', 'decide = ["current"]', "",
  ].join("\n"));
  const created = cli(cwd, ["run", "create", "--workflow-file", source, "--task", "use saved team", "--run-id", "saved-run"]);
  assert.equal(created.status, 0, created.stderr);
  let status = JSON.parse(readFileSync(path.join(cwd, ".agentmesh", "runs", "saved-run", "status.json"), "utf-8"));
  assert.deepEqual(status.stage_assignments, { plan: ["current"], decide: ["current"] });
  const overridden = cli(cwd, ["run", "create", "--workflow-file", source, "--assign", "plan=worker-a", "--task", "override plan", "--run-id", "override-run"]);
  assert.equal(overridden.status, 0, overridden.stderr);
  status = JSON.parse(readFileSync(path.join(cwd, ".agentmesh", "runs", "override-run", "status.json"), "utf-8"));
  assert.deepEqual(status.stage_assignments, { plan: ["worker-a"], decide: ["current"] });
});

test("runtime config rejects retired workflow defaults and global fallback", async () => {
  const { parseAgentmeshToml } = await import("../packages/runtime/src/config.js");
  for (const retired of ["[workflow_defaults.w-f43236a0]\nplan = [\"current\"]", "[default_stage_agents]\nagents = [\"current\"]", "[fallback]\nagents = [\"current\"]"]) {
    assert.throws(() => parseAgentmeshToml(`schema_version = 1\n${retired}\n`, "retired.toml"), /unsupported section or key/);
  }
});

test("a protected workflow copy keeps frozen gates and inherits its source policy", () => {
  const cwd = workspace(); test.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = path.join(cwd, ".home", ".config", "agentmesh"); mkdirSync(dir, { recursive: true });
  const projectConfig = path.join(cwd, "project.toml");
  writeFileSync(projectConfig, "schema_version = 1\n[release_policy.w-67ef1b1f]\nrequired_evidence = [\"tests\"]\nneeds_decision_risks = []\n");
  const source = path.join(cwd, "release-copy.toml");
  writeFileSync(source, [
    "schema_version = 1", "workflow_recipe_version = 1", "compatible_packet_schema_versions = [2]",
    'name = "Release Copy"', 'stages = ["review", "decide"]', 'description = "Protected copy"', 'when_to_use = ["Release"]',
    'packet_artifacts = ["request.md", "findings.md", "decision.md"]', 'quality_gates = ["Verify release"]',
    'review_session_mode = "independent"', "release_gate = true", 'copy_of = "w-67ef1b1f"', "",
    "[assignments]", 'review = ["current"]', 'decide = ["current"]', "",
  ].join("\n"));
  const created = cli(cwd, ["--config", projectConfig, "run", "create", "--workflow-file", source, "--task", "release", "--run-id", "release-copy"]);
  assert.equal(created.status, 0, created.stderr);
  const status = JSON.parse(readFileSync(path.join(cwd, ".agentmesh", "runs", "release-copy", "status.json"), "utf-8"));
  assert.equal(status.workflow_release_gate, true);
  assert.deepEqual(status.resolved_review_release_policy.required_evidence, ["tests"]);
  assert.equal(status.resolved_reviewer_session_policy.effective_mode, "independent");
});


test("saved verify requirements validate expanded nodes and release workflows require a final decide", () => {
  const base = { schema_version: 1, workflow_recipe_version: 1, compatible_packet_schema_versions: [2], name: "Saved verify", stages: ["plan", "execute", "review", "decide"], description: "Verify.", when_to_use: ["verify"], packet_artifacts: ["request.md", "plan.md", "handoff.md", "verification.md", "findings.md", "decision.md"], quality_gates: ["verify"], requirements: ["verify"], supported_requirements: ["verify"], assignments: { verify: ["qa"] }, fallback: { stage_types: { plan: { inherit_common: false } }, nodes: { verify: { inherit_common: false } } } };
  const parsed = validateWorkflowDocument(base, "saved-verify.toml");
  assert.deepEqual(parsed.stageNodes.map((node) => node.id), ["plan", "execute", "review", "decide"]);
  assert.equal(parsed.assignments.verify[0], "qa");
  assert.equal(parsed.fallback.stage_types.plan?.inherit_common, false);
  assert.throws(() => validateWorkflowDocument({ schema_version: 1, workflow_recipe_version: 1, compatible_packet_schema_versions: [2], name: "Late", stages: ["review", "decide", "plan"], description: "Late.", when_to_use: ["Late"], packet_artifacts: ["request.md", "plan.md", "findings.md", "decision.md"], quality_gates: ["Late"], release_gate: true, review_session_mode: "independent" }, "late-plan.toml"), /end with exactly one decide/);
  assert.throws(() => validateWorkflowDocument({ ...base, copy_of: "custom-id" }, "bad-copy.toml"), /must reference a current built-in/);
});
