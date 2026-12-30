import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { captureSideRuntimeCli } from "./helpers/cli-in-process.js";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(new URL("../packages/cli/src/cli.js", import.meta.url));

function makeWorkspace(): string {
  return mkdtempSync(path.join(tmpdir(), "agentmesh-management-cli-"));
}

function spawnCli(
  workspace: string,
  args: string[],
  envOverrides: NodeJS.ProcessEnv = {},
) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: workspace,
    env: {
      ...process.env,
      HOME: path.join(workspace, ".home"),
      AGENTMESH_CONFIG: undefined,
      ...envOverrides,
    },
    encoding: "utf-8",
  });
}

function userConfig(workspace: string): string {
  return path.join(workspace, ".home", ".config", "agentmesh", "config.toml");
}

function addedAgentId(output: string): string {
  const match = output.match(/Added agent: (a-[0-9a-f]{8})/);
  assert.ok(match, `expected generated agent id in output:\n${output}`);
  return match[1];
}

function addedWorkflowId(output: string): string {
  const match = output.match(/Added workflow: (w-[0-9a-f]{8})/);
  assert.ok(match, `expected generated workflow id in output:\n${output}`);
  return match[1];
}

function addedPresetId(output: string): string {
  const match = output.match(/Added preset: (p-[0-9a-f]{8})/);
  assert.ok(match, `expected generated preset id in output:\n${output}`);
  return match[1];
}

function userWorkflow(workspace: string, workflowId: string): string {
  return path.join(workspace, ".home", ".config", "agentmesh", "workflows", `${workflowId}.toml`);
}

function userPreset(workspace: string, presetId: string): string {
  return path.join(workspace, ".home", ".config", "agentmesh", "presets", `${presetId}.toml`);
}

function writeWorkflow(filePath: string, workflowId = "docs-delivery"): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'name = "Docs Delivery"',
      'stages = ["plan", "review", "decide"]',
      'description = "Plan, review, and decide a documentation artifact."',
      'when_to_use = ["A docs artifact needs focused review."]',
      'packet_artifacts = ["request.md", "plan.md", "findings.md", "decision.md"]',
      'quality_gates = ["The decider records accepted and rejected findings."]',
      "",
    ].join("\n"),
  );
}

function writePreset(filePath: string, presetId = "review-duo"): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    [
      "schema_version = 1",
      'workflow = "w-9d94d0db"',
      "",
      "[stage_assignments]",
      'review = ["reviewer"]',
      'decide = ["current"]',
      "",
    ].join("\n"),
  );
}

function writePresetAgentConfig(workspace: string): void {
  mkdirSync(path.dirname(userConfig(workspace)), { recursive: true });
  writeFileSync(
    userConfig(workspace),
    [
      "schema_version = 1",
      "",
      "[agents.reviewer]",
      'adapter = "command"',
      'capabilities = ["review"]',
      "",
      "[agents.decider]",
      'adapter = "command"',
      'capabilities = ["decide"]',
      "",
    ].join("\n"),
  );
}

function writeAiCliShim(binDir: string, commandName: string): void {
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    path.join(binDir, commandName),
    [
      "#!/usr/bin/env bash",
      ...(commandName === "agy"
        ? ['if [[ "$1" == "models" ]]; then printf "Claude Sonnet 4.6 (Thinking)\\n"; exit 0; fi']
        : []),
      "if [[ \"$1\" == \"--version\" || \"$*\" == *\"--help\"* ]]; then exit 0; fi",
      "cat >/dev/null",
      "printf 'OK\\n'",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(path.join(binDir, commandName), 0o755);
}

test("agents remove deletes a user-level global agent only", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const binDir = path.join(workspace, "bin");
  writeAiCliShim(binDir, "codex");
  writeAiCliShim(binDir, "agy");
  const env = { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` };

  const addUser = await captureSideRuntimeCli(workspace, [
    "agents",
    "add",
    "--adapter",
    "codex",
    "--model",
    "gpt-5.5",
  ], env);
  assert.equal(addUser.status, 0, addUser.stderr);
  const userAgentId = addedAgentId(addUser.stdout);
  const addSecond = await captureSideRuntimeCli(workspace, [
    "agents",
    "add",
    "--adapter",
    "antigravity",
    "--model",
    "Claude Sonnet 4.6 (Thinking)",
  ], env);
  assert.equal(addSecond.status, 0, addSecond.stderr);
  const secondAgentId = addedAgentId(addSecond.stdout);

  const remove = await captureSideRuntimeCli(workspace, ["agents", "remove", userAgentId]);
  assert.equal(remove.status, 0, remove.stderr);
  assert.match(remove.stdout, new RegExp(`Removed agent: ${userAgentId}`));

  assert.doesNotMatch(readFileSync(userConfig(workspace), "utf-8"), new RegExp(`\\[agents\\.${userAgentId}\\]`));
  assert.match(readFileSync(userConfig(workspace), "utf-8"), new RegExp(`\\[agents\\.${secondAgentId}\\]`));

  const list = await captureSideRuntimeCli(workspace, ["agents", "list", "--json"]);
  assert.equal(list.status, 0, list.stderr);
  const agents = JSON.parse(list.stdout);
  assert.deepEqual(agents.map((agent: { id: string }) => agent.id), [secondAgentId]);
  assert.equal(agents[0].source_layer, "user");
});

test("agents remove reports a missing user-level agent without changing the registry", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(path.dirname(userConfig(workspace)), { recursive: true });
  writeFileSync(
    userConfig(workspace),
    [
      "schema_version = 1",
      "# keep this comment",
      "",
      "[agents.planner]",
      'adapter = "codex-cli"',
      'command = "codex"',
      'args = ["exec"]',
      'model = "gpt-5.5"',
      "",
    ].join("\n"),
  );

  const before = readFileSync(userConfig(workspace), "utf-8");
  const remove = await captureSideRuntimeCli(workspace, ["agents", "remove", "executor"]);

  assert.equal(remove.status, 1);
  assert.match(remove.stderr, /agent not found in user config: executor/);
  assert.equal(readFileSync(userConfig(workspace), "utf-8"), before);
});

test("agents enable and disable commands are removed", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(path.dirname(userConfig(workspace)), { recursive: true });
  writeFileSync(
    userConfig(workspace),
    [
      "schema_version = 1",
      "",
      "[agents.planner]",
      'label = "Planner"',
      'adapter = "command"',
      'command = "node"',
      'args = ["-e", "process.exit(0)"]',
      'model = "local"',
      'capabilities = ["plan"]',
      "",
    ].join("\n"),
  );
  const help = spawnCli(workspace, ["help", "agents"]);
  assert.equal(help.status, 0, help.stderr);
  assert.doesNotMatch(`${help.stdout}\n${help.stderr}`, /agents (?:enable|disable)/);
  for (const command of ["enable", "disable"]) {
    const result = spawnCli(workspace, ["agents", command, "planner"]);
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}\n${result.stderr}`, /agents add|agents remove/);
  }
  const shown = await captureSideRuntimeCli(workspace, ["agents", "show", "planner", "--json"]);
  assert.equal(shown.status, 0, shown.stderr);
  const agent = JSON.parse(shown.stdout);
  assert.equal(agent.id, "planner");
  assert.equal("status" in agent, false);
  assert.equal("disabled" in agent, false);
});

test("workflows add update and remove manage the user-level global registry", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const source = path.join(workspace, "docs-delivery.toml");
  writeWorkflow(source);

  const addUser = await captureSideRuntimeCli(workspace, ["workflows", "add", source]);
  assert.equal(addUser.status, 0, addUser.stderr);
  const userWorkflowId = addedWorkflowId(addUser.stdout);
  assert.equal(existsSync(userWorkflow(workspace, userWorkflowId)), true);

  const listUser = await captureSideRuntimeCli(workspace, ["workflows", "list", "--json"]);
  assert.equal(listUser.status, 0, listUser.stderr);
  assert.ok(
    JSON.parse(listUser.stdout).some(
      (workflow: { workflowId: string; source: string }) =>
        workflow.workflowId === userWorkflowId && workflow.source === "user",
    ),
  );

  const updatedSource = path.join(workspace, "docs-delivery-updated.toml");
  writeFileSync(
    updatedSource,
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'name = "Docs Delivery Updated"',
      'stages = ["plan", "review", "decide"]',
      'description = "Updated documentation delivery workflow."',
      'when_to_use = ["A docs artifact needs updated review."]',
      'packet_artifacts = ["request.md", "plan.md", "findings.md", "decision.md"]',
      'quality_gates = ["The updated decider records accepted and rejected findings."]',
      "",
    ].join("\n"),
  );
  const updateUser = await captureSideRuntimeCli(workspace, ["workflows", "update", userWorkflowId, updatedSource]);
  assert.equal(updateUser.status, 0, updateUser.stderr);
  assert.match(updateUser.stdout, new RegExp(`Updated workflow: ${userWorkflowId}`));
  const showUpdated = await captureSideRuntimeCli(workspace, ["workflows", "show", userWorkflowId]);
  assert.equal(showUpdated.status, 0, showUpdated.stderr);
  assert.match(showUpdated.stdout, /# Docs Delivery Updated/);

  const removeUser = await captureSideRuntimeCli(workspace, ["workflows", "remove", userWorkflowId]);
  assert.equal(removeUser.status, 0, removeUser.stderr);
  assert.match(removeUser.stdout, new RegExp(`Removed workflow: ${userWorkflowId}`));
  assert.equal(existsSync(userWorkflow(workspace, userWorkflowId)), false);

});

test("workflows remove rejects built-in workflows", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));

  const remove = await captureSideRuntimeCli(workspace, ["workflows", "remove", "w-f43236a0"]);
  assert.equal(remove.status, 1);
  assert.match(remove.stderr, /cannot modify built-in workflow: w-f43236a0/);
});

test("workflows update rejects built-in workflows", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const source = path.join(workspace, "docs-delivery.toml");
  writeWorkflow(source);

  const update = await captureSideRuntimeCli(workspace, ["workflows", "update", "w-f43236a0", source]);
  assert.equal(update.status, 1);
  assert.match(update.stderr, /cannot modify built-in workflow: w-f43236a0/);
});

test("workflows add generates a new id instead of overwriting by source name", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const existingPath = userWorkflow(workspace, "incoming");
  writeWorkflow(existingPath, "keep-me");
  const before = readFileSync(existingPath, "utf-8");
  const source = path.join(workspace, "incoming.toml");
  writeWorkflow(source, "incoming");

  const add = await captureSideRuntimeCli(workspace, ["workflows", "add", source]);

  assert.equal(add.status, 0, add.stderr);
  const workflowId = addedWorkflowId(add.stdout);
  assert.notEqual(workflowId, "incoming");
  assert.equal(existsSync(userWorkflow(workspace, workflowId)), true);
  assert.equal(readFileSync(existingPath, "utf-8"), before);
});

test("workflows add rejects invalid workflow files before copying", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const source = path.join(workspace, "invalid.toml");
  writeFileSync(
    source,
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'stages = ["plan", "review", "decide"]',
      'description = "Invalid workflow."',
      'when_to_use = ["Invalid workflow file is tested."]',
      'packet_artifacts = ["plan.md", "decision.md"]',
      'quality_gates = ["Invalid workflow is rejected."]',
      "",
    ].join("\n"),
  );

  const add = await captureSideRuntimeCli(workspace, ["workflows", "add", source]);

  assert.equal(add.status, 1);
  assert.match(add.stderr, /packet_artifacts missing canonical artifact findings\.md for review/);
  assert.equal(existsSync(userWorkflow(workspace, "invalid-workflow")), false);
});

test("workflows remove rejects explicit scope flags because workflows are global", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const workflowPath = userWorkflow(workspace, "docs-delivery");
  writeWorkflow(workflowPath);

  const remove = await captureSideRuntimeCli(workspace, [
    "workflows",
    "remove",
    "docs-delivery",
    "--scope",
    "user",
  ]);

  assert.equal(remove.status, 2);
  assert.match(remove.stderr, /workflows are global user-level resources; --scope is not supported/);
  assert.equal(existsSync(workflowPath), true);
});

test("resource add commands reject explicit scope flags", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const source = path.join(workspace, "docs-delivery.toml");
  writeWorkflow(source);

  const addAgent = await captureSideRuntimeCli(workspace, [
    "agents",
    "add",
    "--adapter",
    "codex",
    "--model",
    "gpt-5.5",
    "--scope",
  ]);
  assert.equal(addAgent.status, 2);
  assert.match(addAgent.stderr, /agents are global user-level resources; --scope is not supported/);
  assert.equal(existsSync(userConfig(workspace)), false);

  const addWorkflow = await captureSideRuntimeCli(workspace, ["workflows", "add", source, "--scope"]);
  assert.equal(addWorkflow.status, 2);
  assert.match(addWorkflow.stderr, /workflows are global user-level resources; --scope is not supported/);
  assert.equal(existsSync(userWorkflow(workspace, "docs-delivery")), false);

});
