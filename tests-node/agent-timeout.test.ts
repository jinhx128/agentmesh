import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { listAgents } from "../packages/sdk/src/index.js";
import {
  StageFallbackCandidateSchema,
  StageInvocationSchema,
} from "../packages/core/src/index.js";
import {
  readStudioAgents,
  studioAgentLifecycleCommand,
} from "../packages/app-server/src/agent-lifecycle.js";

test("agent summaries expose timeout_seconds and lifecycle commands update or clear it", () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentmesh-agent-timeout-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const configPath = path.join(home, ".config", "agentmesh", "config.toml");
  mkdirSync(path.dirname(configPath), { recursive: true });
  const command = JSON.stringify(process.execPath);
  writeFileSync(configPath, [
    "schema_version = 1",
    "",
    "[agents.timed_runner]",
    'label = "Timed Runner"',
    'adapter = "command"',
    `command = ${command}`,
    "args = []",
    'model = "custom"',
    "timeout_seconds = 1200",
    "",
    "[agents.default_runner]",
    'label = "Default Runner"',
    'adapter = "command"',
    `command = ${command}`,
    "args = []",
    'model = "custom"',
    "",
  ].join("\n"));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const sdkAgents = listAgents({ cwd: workspace, configPath });
    const timed = sdkAgents.find((agent) => agent.id === "timed_runner");
    const fallback = sdkAgents.find((agent) => agent.id === "default_runner");
    assert.equal(timed?.timeout_seconds, 1200);
    assert.equal(fallback?.timeout_seconds, undefined);

    const studioAgents = readStudioAgents({ cwd: workspace, configPath }).agents;
    assert.equal(studioAgents.find((agent) => agent.id === "timed_runner")?.timeout_seconds, 1200);
    assert.equal(studioAgents.find((agent) => agent.id === "default_runner")?.timeout_seconds, undefined);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }

  const create = studioAgentLifecycleCommand({
    action: "create",
    create: { adapter: "codex-cli", model: "gpt55", timeout_seconds: 1800 },
  });
  assert.ok(create.includes("--timeout-seconds"));
  assert.equal(create[create.indexOf("--timeout-seconds") + 1], "1800");

  const update = studioAgentLifecycleCommand({
    action: "update",
    agentId: "timed_runner",
    update: { adapter: "codex-cli", model: "gpt55", timeout_seconds: 900 },
  });
  assert.equal(update[update.indexOf("--timeout-seconds") + 1], "900");

  const clear = studioAgentLifecycleCommand({
    action: "update",
    agentId: "timed_runner",
    update: { adapter: "codex-cli", model: "gpt55", timeout_seconds: null },
  });
  assert.ok(clear.includes("--clear-timeout-seconds"));
  assert.equal(clear.includes("--timeout-seconds"), false);
});

test("persisted packet invocation schemas accept 1-second timeouts", () => {
  assert.equal(StageInvocationSchema.parse({
    lane_id: "plan:runner",
    kind: "primary",
    agent: "runner",
    timeout_seconds: 1,
  }).timeout_seconds, 1);
  assert.equal(StageFallbackCandidateSchema.parse({
    agent: "runner",
    timeout_seconds: 1,
  }).timeout_seconds, 1);
  assert.equal(StageInvocationSchema.safeParse({
    lane_id: "plan:runner",
    kind: "primary",
    agent: "runner",
    timeout_seconds: 0,
  }).success, false);
  assert.equal(StageInvocationSchema.safeParse({
    lane_id: "plan:runner",
    kind: "primary",
    agent: "runner",
    timeout_seconds: 3601,
  }).success, false);
});
