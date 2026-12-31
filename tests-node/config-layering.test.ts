import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { loadConfig } from "../packages/runtime/src/config.js";
import { loadAgents, resolveAgent } from "../packages/runtime/src/adapters.js";

interface Sandbox {
  root: string;
  workspace: string;
  home: string;
}

function makeSandbox(): Sandbox {
  const root = mkdtempSync(path.join(tmpdir(), "agentmesh-config-layering-"));
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { root, workspace, home };
}

function writeConfig(filePath: string, lines: string[]): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${lines.join("\n")}\n`, { encoding: "utf-8" });
}

function userConfig(home: string): string {
  return path.join(home, ".config", "agentmesh", "config.toml");
}

function legacyProjectConfig(workspace: string): string {
  return path.join(workspace, ".agentmesh", "config.toml");
}

function withAgentmeshEnv(
  home: string,
  envConfig: string | undefined,
  action: () => void,
): void {
  const previousHome = process.env.HOME;
  const previousConfig = process.env.AGENTMESH_CONFIG;
  process.env.HOME = home;
  if (envConfig) {
    process.env.AGENTMESH_CONFIG = envConfig;
  } else {
    delete process.env.AGENTMESH_CONFIG;
  }
  try {
    action();
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    if (previousConfig === undefined) {
      delete process.env.AGENTMESH_CONFIG;
    } else {
      process.env.AGENTMESH_CONFIG = previousConfig;
    }
  }
}

function assertUserConfigThrows(lines: string[], pattern: RegExp): void {
  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  writeConfig(userConfig(sandbox.home), lines);
  withAgentmeshEnv(sandbox.home, undefined, () => {
    assert.throws(() => loadConfig(undefined, sandbox.workspace), pattern);
  });
}

test("loadConfig reads user config when no project config exists", () => {
  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  writeConfig(userConfig(sandbox.home), [
    "schema_version = 1",
    "",
    "[agents.user_planner]",
    'adapter = "command"',
  ]);

  withAgentmeshEnv(sandbox.home, undefined, () => {
    const config = loadConfig(undefined, sandbox.workspace);
    assert.deepEqual(Object.keys(config.agents), ["user_planner"]);
  });
});

test("loadConfig ignores legacy project config files", () => {
  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  writeConfig(legacyProjectConfig(sandbox.workspace), [
    "schema_version = 1",
    "",
    "[agents.project_executor]",
    'adapter = "command"',
    "",
    "[context_policy]",
    "max_files = 5",
  ]);
  writeConfig(path.join(sandbox.workspace, "agentmesh.toml"), [
    "schema_version = 1",
    "",
    "[context_policy]",
    "max_files = 9",
  ]);

  withAgentmeshEnv(sandbox.home, undefined, () => {
    assert.throws(
      () => loadConfig(undefined, sandbox.workspace),
      /no config found; searched:/,
    );
  });
});

test("loadConfig maps pre-2.1.4 Agent fields into the three context levels", () => {
  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const configPath = path.join(sandbox.root, "legacy.toml");
  writeConfig(configPath, [
    "schema_version = 1",
    "",
    "[agents.legacy_lean]",
    'adapter = "codex-cli"',
    "lean_context = true",
    "disabled = true",
    "",
    "[agents.legacy_full]",
    'adapter = "codex-cli"',
    "lean_context = false",
    "",
    "[agents.default_full]",
    'adapter = "codex-cli"',
    "",
    "[agents.explicit_skills]",
    'adapter = "codex-cli"',
    'context_level = "skills"',
    "lean_context = true",
    "",
    "[agents.legacy_antigravity]",
    'adapter = "antigravity-cli"',
    "lean_context = true",
    "",
    "[agents.legacy_command]",
    'adapter = "command"',
    "lean_context = true",
  ]);

  const config = loadConfig(configPath, sandbox.workspace);
  assert.equal(config.agents.legacy_lean.context_level, "lean");
  assert.equal(config.agents.legacy_full.context_level, "full");
  assert.equal(config.agents.default_full.context_level, "full");
  assert.equal(config.agents.explicit_skills.context_level, "skills");
  assert.equal(config.agents.legacy_antigravity.context_level, "full");
  assert.equal(config.agents.legacy_command.context_level, "full");
  const loaded = loadAgents(configPath, sandbox.workspace);
  assert.equal(loaded.legacy_antigravity.context_level, "full");
  assert.equal(loaded.legacy_command.context_level, "full");
  for (const [id, agent] of Object.entries(config.agents)) {
    assert.equal("lean_context" in agent, false);
    assert.equal(agent.disabled === true, id === "legacy_lean");
  }
  assert.equal(loaded.legacy_lean.disabled, true);
  assert.throws(() => resolveAgent(loaded, "legacy_lean"), /agent is disabled: legacy_lean/);
});

test("loadConfig treats explicit config as highest-precedence overlay", () => {
  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const overlayConfig = path.join(sandbox.root, "overlay.toml");
  writeConfig(userConfig(sandbox.home), [
    "schema_version = 1",
    "",
    "[agents.user_planner]",
    'adapter = "command"',
    "",
    "[context_policy]",
    "max_files = 8",
  ]);
  writeConfig(overlayConfig, [
    "schema_version = 1",
    "",
    "[agents.overlay_reviewer]",
    'adapter = "command"',
    "",
    "[context_policy]",
    "max_files = 5",
  ]);

  withAgentmeshEnv(sandbox.home, undefined, () => {
    const config = loadConfig(overlayConfig, sandbox.workspace);
    assert.deepEqual(Object.keys(config.agents).sort(), [
      "overlay_reviewer",
      "user_planner",
    ]);
    assert.equal(config.context_policy.max_files, 5);
  });
});

test("loadConfig treats AGENTMESH_CONFIG as highest-precedence overlay", () => {
  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const envConfig = path.join(sandbox.root, "env-overlay.toml");
  writeConfig(userConfig(sandbox.home), [
    "schema_version = 1",
    "",
    "[agents.user_planner]",
    'adapter = "command"',
  ]);
  writeConfig(envConfig, [
    "schema_version = 1",
    "",
    "[agents.env_reviewer]",
    'adapter = "command"',
  ]);

  withAgentmeshEnv(sandbox.home, envConfig, () => {
    const config = loadConfig(undefined, sandbox.workspace);
    assert.deepEqual(Object.keys(config.agents).sort(), [
      "env_reviewer",
      "user_planner",
    ]);
  });
});

test("loadConfig rejects explicit agents that redefine user agent ids", () => {
  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const overlayConfig = path.join(sandbox.root, "overlay.toml");
  writeConfig(userConfig(sandbox.home), [
    "schema_version = 1",
    "",
    "[agents.planner]",
    'adapter = "command"',
  ]);
  writeConfig(overlayConfig, [
    "schema_version = 1",
    "",
    "[agents.planner]",
    'adapter = "command"',
  ]);

  withAgentmeshEnv(sandbox.home, undefined, () => {
    assert.throws(
      () => loadConfig(overlayConfig, sandbox.workspace),
      /duplicate agents id across config layers: planner/,
    );
  });
});

test("loadConfig rejects duplicate MCP server ids across user and explicit layers", () => {
  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const overlayConfig = path.join(sandbox.root, "overlay.toml");
  writeConfig(userConfig(sandbox.home), [
    "schema_version = 1",
    "",
    "[mcp_servers.docs]",
    'command = "user-docs"',
  ]);
  writeConfig(overlayConfig, [
    "schema_version = 1",
    "",
    "[mcp_servers.docs]",
    'command = "explicit-docs"',
  ]);

  withAgentmeshEnv(sandbox.home, undefined, () => {
    assert.throws(
      () => loadConfig(overlayConfig, sandbox.workspace),
      /duplicate mcp_servers id across config layers: docs/,
    );
  });
});

test("loadConfig rejects malformed MCP server configs", () => {
  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  writeConfig(userConfig(sandbox.home), [
    "schema_version = 1",
    "",
    "[mcp_servers.docs]",
    'args = ["--port", "1234"]',
    "",
    "[mcp_servers.bad_args]",
    'command = "mcp-server"',
    'args = ["ok", 7]',
  ]);

  withAgentmeshEnv(sandbox.home, undefined, () => {
    assert.throws(
      () => loadConfig(undefined, sandbox.workspace),
      /mcp_servers\.docs\.command is required/,
    );
  });
});

for (const [name, section, field, error] of [
  ["non-string args", "docs", 'args = ["ok", 7]', /mcp_servers\.docs\.args must be a list of strings/],
  ["non-string resource hints", "docs", 'resource_hints = ["memory://ok", 42]', /mcp_servers\.docs\.resource_hints must be a list of strings/],
  ["secret-bearing fields", "docs", 'env = ["TOKEN=secret"]', /mcp_servers\.docs\.env is not supported/],
  ["ids with spaces", '"bad id"', "", /mcp_servers id must contain only letters, numbers, dot, underscore, and dash: bad id/],
  ["ids with colons", '"bad:colon"', "", /mcp_servers id must contain only letters, numbers, dot, underscore, and dash: bad:colon/],
] as const) test(`loadConfig rejects MCP server ${name}`, () => {
  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  writeConfig(userConfig(sandbox.home), ["schema_version = 1", "", `[mcp_servers.${section}]`, 'command = "mcp-server"', ...(field ? [field] : [])]);
  withAgentmeshEnv(sandbox.home, undefined, () => assert.throws(() => loadConfig(undefined, sandbox.workspace), error));
});

test("loadConfig rejects malformed agent registration metadata", () => {
  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[agents.\"bad id\"]",
    'adapter = "command"',
  ], /agent id may only contain/);

  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[agents.runner]",
    'adapter = "command"',
    'aliases = ["legacy"]',
  ], /agents\.runner\.aliases is not supported/);

  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[agents.runner]",
    'adapter = "command"',
    'reasoning_effort = "warp"',
  ], /agents\.runner\.reasoning_effort must be one of/);

  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[agents.runner]",
    'adapter = "command"',
    "timeout_seconds = 10",
  ], /agents\.runner\.timeout_seconds must be between 30 and 3600/);
});

test("loadConfig merges context policy layers conservatively", () => {
  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const overlayConfig = path.join(sandbox.root, "overlay.toml");
  writeConfig(userConfig(sandbox.home), [
    "schema_version = 1",
    "",
    "[context_policy]",
    "max_bytes = 4096",
    "max_files = 5",
    "freshness_max_age_seconds = 86400",
    'required_sources = ["docs/base.md"]',
    'denied_paths = ["secrets"]',
    'redact_patterns = ["API_KEY=[A-Za-z0-9]+"]',
  ]);
  writeConfig(overlayConfig, [
    "schema_version = 1",
    "",
    "[context_policy]",
    "max_bytes = 1024",
    "max_files = 2",
    'required_sources = ["docs/overlay.md"]',
    'denied_paths = ["docs/private.md"]',
    'redact_patterns = ["SECRET=[^\\\\n]+"]',
  ]);

  withAgentmeshEnv(sandbox.home, undefined, () => {
    const config = loadConfig(overlayConfig, sandbox.workspace);
    assert.deepEqual(config.context_policy, {
      max_bytes: 1024,
      max_files: 2,
      freshness_max_age_seconds: 86400,
      required_sources: ["docs/base.md", "docs/overlay.md"],
      denied_paths: ["secrets", "docs/private.md"],
      redact_patterns: ["API_KEY=[A-Za-z0-9]+", "SECRET=[^\\n]+"],
    });
  });
});

test("loadConfig rejects malformed context policy configs", () => {
  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[context_policy]",
    "max_bytes = -1",
    'required_sources = ["docs/base.md", 7]',
  ], /context_policy\.max_bytes must be a positive integer|context_policy\.required_sources must be a list of strings/);

  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[context_policy]",
    "required_sources = 7",
  ], /context_policy\.required_sources must be a list of strings/);
});

test("explicit overlay accepts review and release policies; user config rejects them", () => {
  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const overlayConfig = path.join(sandbox.root, "overlay.toml");
  writeConfig(overlayConfig, [
    "schema_version = 1",
    "",
    "[review_policy.w-67ef1b1f]",
    'required_review_profiles = ["reviewer.security"]',
    "",
    "[release_policy.w-67ef1b1f]",
    'required_evidence = ["tests"]',
    'needs_decision_risks = ["migration"]',
  ]);

  withAgentmeshEnv(sandbox.home, undefined, () => {
    const config = loadConfig(overlayConfig, sandbox.workspace);
    assert.deepEqual(config.review_policy["w-67ef1b1f"], {
      required_review_profiles: ["reviewer.security"],
    });
    assert.deepEqual(config.release_policy["w-67ef1b1f"], {
      required_evidence: ["tests"],
      needs_decision_risks: ["migration"],
    });
  });

  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[review_policy.w-67ef1b1f]",
    'required_review_profiles = ["reviewer.security"]',
  ], /review_policy is explicit-only and cannot be set in user config/);

  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[release_policy.w-67ef1b1f]",
    'required_evidence = ["tests"]',
  ], /release_policy is explicit-only and cannot be set in user config/);
});

test("loadConfig merges run defaults and execution policy from user and explicit layers", () => {
  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const overlayConfig = path.join(sandbox.root, "overlay.toml");
  writeConfig(userConfig(sandbox.home), [
    "schema_version = 1",
    "",
    "[run_defaults]",
    "adapter_timeout_secs = 300",
    "",
    "[execution_policy]",
    "max_fanout_concurrency = 4",
    "max_retry_attempts = 3",
    "require_user_gate = false",
    "allow_auto_dispatch = true",
  ]);
  writeConfig(overlayConfig, [
    "schema_version = 1",
    "",
    "[run_defaults]",
    "adapter_timeout_secs = 120",
    "",
    "[execution_policy]",
    "max_fanout_concurrency = 2",
    "max_retry_attempts = 1",
    "require_user_gate = true",
    "allow_auto_dispatch = false",
  ]);

  withAgentmeshEnv(sandbox.home, undefined, () => {
    const config = loadConfig(overlayConfig, sandbox.workspace);
    assert.deepEqual(config.run_defaults, { adapter_timeout_secs: 120 });
    assert.deepEqual(config.execution_policy, {
      max_fanout_concurrency: 2,
      max_retry_attempts: 1,
      require_user_gate: true,
      allow_auto_dispatch: false,
    });
  });
});

test("loadConfig validates adapter_timeout_secs bounds and rejects removed timeout fields", () => {
  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[run_defaults]",
    "adapter_timeout_secs = 0",
  ], /run_defaults\.adapter_timeout_secs must be between 1 and 3600/);

  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[run_defaults]",
    "dispatch_timeout_secs = 60",
  ], /run_defaults\.dispatch_timeout_secs was removed/);

  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[run_defaults]",
    "event_page_size = 100",
  ], /run_defaults\.event_page_size was removed/);

  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[execution_policy]",
    "max_adapter_timeout_secs = 600",
  ], /execution_policy\.max_adapter_timeout_secs was removed; set run_defaults\.adapter_timeout_secs instead/);

  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[execution_policy]",
    "max_dispatch_timeout_secs = 600",
  ], /execution_policy\.max_dispatch_timeout_secs was removed/);
});

test("explicit overlay accepts capability profiles; user config rejects them", () => {
  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const overlayConfig = path.join(sandbox.root, "overlay.toml");
  writeConfig(userConfig(sandbox.home), [
    "schema_version = 1",
    "",
    "[model_aliases.mimo]",
    'adapter = "codex-cli"',
    'model = "gpt-5.5"',
    "",
    "[capability_profile_preferences.\"reviewer.long_context\"]",
    'agents = ["local_reviewer"]',
  ]);
  writeConfig(overlayConfig, [
    "schema_version = 1",
    "",
    "[capability_profiles.\"reviewer.long_context\"]",
    'stage = "review"',
    "min_count = 1",
  ]);

  withAgentmeshEnv(sandbox.home, undefined, () => {
    const config = loadConfig(overlayConfig, sandbox.workspace);
    assert.deepEqual(config.model_aliases.mimo, {
      adapter: "codex-cli",
      model: "gpt-5.5",
    });
    assert.deepEqual(config.capability_profiles["reviewer.long_context"], {
      stage: "review",
      min_count: 1,
    });
    assert.deepEqual(config.capability_profile_preferences["reviewer.long_context"], {
      agents: ["local_reviewer"],
    });
  });

  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[capability_profiles.\"reviewer.long_context\"]",
    'stage = "review"',
    "min_count = 1",
  ], /capability_profiles is explicit-only and cannot be set in user config/);
});

test("loadConfig rejects malformed model alias and capability profile configs", () => {
  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[model_aliases.mimo]",
    'adapter = "codex-cli"',
    'model = "gpt-5.5"',
    'extra = "ignored"',
  ], /model_aliases\.mimo\.extra is not supported/);

  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const overlayConfig = path.join(sandbox.root, "overlay.toml");
  writeConfig(overlayConfig, [
    "schema_version = 1",
    "",
    "[capability_profiles.\"reviewer.long_context\"]",
    'stage = "deploy"',
    "min_count = 1",
  ]);
  withAgentmeshEnv(sandbox.home, undefined, () => {
    assert.throws(
      () => loadConfig(overlayConfig, sandbox.workspace),
      /capability_profiles\.reviewer\.long_context\.stage is not a supported stage/,
    );
  });
});

test("loadConfig rejects removed configuration sections and capability profile keys", () => {
  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[rooms]",
    "enabled = false",
  ], /unsupported section or key: rooms/);

  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[workflow_defaults.w-67ef1b1f]",
    'plan = ["current"]',
  ], /unsupported section or key: workflow_defaults/);

  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[default_stage_agents]",
    'agents = ["current"]',
  ], /unsupported section or key: default_stage_agents/);

  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[fallback]",
    'agents = ["current"]',
  ], /unsupported section or key: fallback/);

  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const overlayConfig = path.join(sandbox.root, "overlay.toml");
  writeConfig(overlayConfig, [
    "schema_version = 1",
    "",
    "[capability_profiles.\"reviewer.long_context\"]",
    'stage = "review"',
    'required_capabilities = ["review"]',
    "min_count = 1",
  ]);
  withAgentmeshEnv(sandbox.home, undefined, () => {
    assert.throws(
      () => loadConfig(overlayConfig, sandbox.workspace),
      /capability_profiles\.reviewer\.long_context\.required_capabilities is not supported/,
    );
  });
});

test("loadConfig defaults max_fanout_concurrency to 3 and enforces 1-10", () => {
  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[execution_policy]",
    "max_fanout_concurrency = 0",
  ], /execution_policy\.max_fanout_concurrency must be between 1 and 10/);

  assertUserConfigThrows([
    "schema_version = 1",
    "",
    "[execution_policy]",
    "max_fanout_concurrency = 11",
  ], /execution_policy\.max_fanout_concurrency must be between 1 and 10/);

  const sandbox = makeSandbox();
  test.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const overlayConfig = path.join(sandbox.root, "overlay.toml");
  writeConfig(overlayConfig, ["schema_version = 1"]);
  withAgentmeshEnv(sandbox.home, undefined, () => {
    const config = loadConfig(overlayConfig, sandbox.workspace);
    assert.equal(config.execution_policy.max_fanout_concurrency, 3);
  });
  for (const value of [1, 10]) {
    writeConfig(overlayConfig, ["schema_version = 1", "", "[execution_policy]", `max_fanout_concurrency = ${value}`]);
    withAgentmeshEnv(sandbox.home, undefined, () => {
      assert.equal(loadConfig(overlayConfig, sandbox.workspace).execution_policy.max_fanout_concurrency, value);
    });
  }
});
