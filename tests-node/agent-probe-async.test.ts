import assert from "node:assert/strict";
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

import {
  clearModelDiscoveryCache,
  discoverAdapterModelsAsync,
} from "../packages/runtime/src/adapters/models.js";
import {
  clearReadinessProbeCache,
  probeAgentReadinessAsync,
} from "../packages/runtime/src/doctor/readiness.js";
import { createAgentRegistrationAsync } from "../packages/runtime/src/agents/lifecycle.js";
import { runCommandAsync } from "../packages/runtime/src/process/async-command.js";

function writeExecutable(filePath: string, content: string): void {
  writeFileSync(filePath, content);
  chmodSync(filePath, 0o755);
}

test("async model discovery shares one CLI call across concurrent and repeated requests", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "agentmesh-async-models-"));
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const counter = path.join(workspace, "calls.txt");
  const command = path.join(workspace, "fake-codex");
  writeExecutable(command, [
    "#!/usr/bin/env node",
    `require("node:fs").appendFileSync(${JSON.stringify(counter)}, process.argv.slice(2).join(" ") + "\\n");`,
    'if (process.argv[2] === "debug" && process.argv[3] === "models") {',
    '  process.stdout.write(JSON.stringify({ models: [{ slug: "gpt-5.5" }] }));',
    "}",
    "",
  ].join("\n"));
  const options = {
    runCli: true,
    modelConfigPath: path.join(workspace, "missing-codex-config.toml"),
    providerToolDiscovery: false as const,
    commandPathResolver: () => command,
  };
  clearModelDiscoveryCache();
  const [first, second] = await Promise.all([
    discoverAdapterModelsAsync("codex", options),
    discoverAdapterModelsAsync("codex", options),
  ]);
  assert.equal(first.status, "discovered");
  assert.deepEqual(second, first);
  assert.deepEqual(first.models, ["gpt-5.5"]);
  const third = await discoverAdapterModelsAsync("codex", options);
  assert.deepEqual(third, first);
  const calls = readFileSync(counter, "utf-8").trim().split("\n");
  assert.deepEqual(calls, ["debug models"]);
});

test("async readiness does not block the event loop and caches help/version probes", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "agentmesh-async-probe-"));
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const staticCalls = path.join(workspace, "static-calls.txt");
  const command = path.join(workspace, "fake-codex");
  writeExecutable(command, [
    "#!/usr/bin/env bash",
    'if [[ "$1" == "login" && "$2" == "status" ]]; then sleep 0.5; exit 0; fi',
    `if [[ "$*" == *"--help"* || "$1" == "--version" ]]; then echo called >> ${JSON.stringify(staticCalls)}; exit 0; fi`,
    "exit 0",
    "",
  ].join("\n"));
  const agent = {
    id: "codex-gpt-5-5",
    label: "Codex CLI (gpt-5.5)",
    adapter: "codex-cli",
    command,
    args: ["exec"],
    env: [],
    model: "gpt-5.5",
    reasoning_effort: "none",
  };
  clearReadinessProbeCache();
  const started = Date.now();
  const pending = probeAgentReadinessAsync(agent, { probeAuth: true, probeTimeoutSecs: 5 });
  const tickDelay = await new Promise<number>(resolve => setTimeout(() => resolve(Date.now() - started), 50));
  assert.ok(tickDelay < 400, `event loop was blocked for ${tickDelay}ms`);
  const report = await pending;
  assert.equal(report.ok, true);
  assert.equal(report.classification, "ready");
  assert.equal(report.help_probe, "ok");
  assert.equal(report.version_probe, "ok");

  const second = await probeAgentReadinessAsync(agent, { probeAuth: true, probeTimeoutSecs: 5 });
  assert.equal(second.ok, true);
  assert.equal(readFileSync(staticCalls, "utf-8").trim().split("\n").length, 2);
});

test("async command timeout terminates descendants that keep stdio open", async () => {
  const script = [
    'const { spawn } = require("node:child_process");',
    'spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "inherit" });',
    "setInterval(() => {}, 1000);",
  ].join("\n");
  const started = Date.now();
  const result = await runCommandAsync([process.execPath, "-e", script], { timeoutMs: 200 });
  const elapsed = Date.now() - started;
  assert.equal((result.error as NodeJS.ErrnoException | undefined)?.code, "ETIMEDOUT");
  assert.ok(elapsed < 2000, `timeout waited ${elapsed}ms for descendants`);
});

test("async command bounds captured output like spawnSync", async () => {
  const result = await runCommandAsync(
    [process.execPath, "-e", "process.stdout.write('x'.repeat(2 * 1024 * 1024))"],
    { timeoutMs: 5000 },
  );
  assert.equal((result.error as NodeJS.ErrnoException | undefined)?.code, "ENOBUFS");
});

test("async command ignores stdin errors when the child exits before reading input", async () => {
  const result = await runCommandAsync(
    [process.execPath, "-e", "process.exit(0)"],
    { input: "x".repeat(1024 * 1024), timeoutMs: 5000 },
  );
  assert.equal(result.status, 0);
  assert.equal(result.error, undefined);
});

test("async readiness probe cache separates agents with different environments", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "agentmesh-probe-env-"));
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const command = path.join(workspace, "fake-codex");
  writeExecutable(command, [
    "#!/usr/bin/env bash",
    'if [[ "$*" == *"--help"* && "$VALID" != "yes" ]]; then exit 1; fi',
    "exit 0",
    "",
  ].join("\n"));
  const base = {
    adapter: "codex-cli",
    command,
    args: ["exec"],
    model: "gpt-5.5",
    reasoning_effort: "none",
  };
  clearReadinessProbeCache();
  const valid = await probeAgentReadinessAsync({ ...base, id: "env-yes", label: "env yes", env: ["VALID=yes"] }, { probeAuth: false, probeTimeoutSecs: 5 });
  const invalid = await probeAgentReadinessAsync({ ...base, id: "env-no", label: "env no", env: ["VALID=no"] }, { probeAuth: false, probeTimeoutSecs: 5 });
  assert.equal(valid.help_probe, "ok");
  assert.equal(invalid.help_probe, "failed (exit 1)");
});

test("async model discovery reuses its cache key and follows Claude's default settings file", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "agentmesh-async-claude-"));
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const command = path.join(workspace, "fake-codex");
  writeExecutable(command, [
    "#!/usr/bin/env node",
    'if (process.argv[2] === "debug" && process.argv[3] === "models") process.stdout.write(JSON.stringify({ models: [{ slug: "gpt-5.5" }] }));',
    "",
  ].join("\n"));
  let pathResolutions = 0;
  const codexOptions = {
    runCli: true,
    modelConfigPath: path.join(workspace, "missing-codex-config.toml"),
    providerToolDiscovery: false as const,
    commandPathResolver: () => { pathResolutions += 1; return command; },
  };
  clearModelDiscoveryCache();
  const first = await discoverAdapterModelsAsync("codex", codexOptions);
  const afterFirst = pathResolutions;
  const second = await discoverAdapterModelsAsync("codex", codexOptions);
  assert.deepEqual(second, first);
  assert.equal(pathResolutions, afterFirst, "a cache hit does not resolve the executable again");

  const home = path.join(workspace, "home");
  mkdirSync(path.join(home, ".claude"), { recursive: true });
  const settingsPath = path.join(home, ".claude", "settings.json");
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    writeFileSync(settingsPath, JSON.stringify({ env: { ANTHROPIC_MODEL: "claude-opus-4-7" } }));
    clearModelDiscoveryCache();
    const before = await discoverAdapterModelsAsync("claude-code-cli", { runCli: true, providerToolDiscovery: false });
    assert.ok(before.status === "discovered" && before.models.includes("claude-opus-4-7"));
    writeFileSync(settingsPath, JSON.stringify({ env: { ANTHROPIC_MODEL: "claude-sonnet-4-6" } }));
    const after = await discoverAdapterModelsAsync("claude-code-cli", { runCli: true, providerToolDiscovery: false });
    assert.ok(after.status === "discovered" && after.models.includes("claude-sonnet-4-6"), "editing Claude settings invalidates the cached catalog");
    assert.ok(!after.models.includes("claude-opus-4-7"));
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    clearModelDiscoveryCache();
  }
});

test("async readiness resolves provider tools through the login shell without blocking", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "agentmesh-async-provider-"));
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const home = path.join(workspace, "home");
  const emptyBin = path.join(workspace, "empty-bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(emptyBin, { recursive: true });
  const providerDir = mkdtempSync(path.join(tmpdir(), "agentmesh-provider-bin-"));
  test.after(() => rmSync(providerDir, { recursive: true, force: true }));
  const provider = path.join(providerDir, "codex");
  writeExecutable(provider, "#!/usr/bin/env bash\nprintf 'ok\\n'\n");
  const shellPath = path.join(workspace, "slow-shell");
  writeExecutable(shellPath, `#!/usr/bin/env bash\nsleep 0.4\nprintf '%s\\n' ${JSON.stringify(provider)}\n`);
  const previousPath = process.env.PATH;
  process.env.PATH = "";
  try {
    const agent = {
      id: "codex-login-shell",
      label: "Codex login shell",
      adapter: "codex-cli",
      command: "codex",
      args: ["exec"],
      env: [],
      model: "gpt-5.5",
      reasoning_effort: "none",
    };
    const started = Date.now();
    const pending = probeAgentReadinessAsync(agent, {
      probeAuth: false,
      providerToolDiscovery: { enabled: true, homeDir: home, wellKnownPaths: [emptyBin], shellPath, workspace, probeTimeoutMs: 3000 },
    });
    const tickDelay = await new Promise<number>(resolve => setTimeout(() => resolve(Date.now() - started), 50));
    assert.ok(tickDelay < 250, `event loop was blocked for ${tickDelay}ms`);
    const report = await pending;
    assert.equal(report.provider_tool_source, "login_shell_probe");
    assert.equal(report.provider_tool_path, provider);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});

test("async agent registration writes config through the non-blocking path", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "agentmesh-async-register-"));
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const home = path.join(workspace, "home");
  const configPath = path.join(workspace, "explicit-agentmesh.toml");
  mkdirSync(path.join(home, ".config", "agentmesh"), { recursive: true });
  writeFileSync(
    path.join(home, ".config", "agentmesh", "config.toml"),
    ["schema_version = 1", "", "[agents.a-00000001]", 'adapter = "command"', 'command = "node"', 'model = "local"', ""].join("\n"),
  );
  writeFileSync(
    configPath,
    ["schema_version = 1", "", "[agents.a-00000002]", 'adapter = "command"', 'command = "node"', 'model = "local"', ""].join("\n"),
  );
  const previousHome = process.env.HOME;
  const previousConfig = process.env.AGENTMESH_CONFIG;
  process.env.HOME = home;
  delete process.env.AGENTMESH_CONFIG;
  try {
    const result = await createAgentRegistrationAsync({
      adapter: "command",
      model: "local",
      command: process.execPath,
      args: ["--version"],
    }, {
      cwd: workspace,
      configPath,
      agentIdGenerator: () => "a-00000003",
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.agentId, "a-00000003");
    const userConfigPath = path.join(home, ".config", "agentmesh", "config.toml");
    assert.match(readFileSync(userConfigPath, "utf-8"), /\[agents\.a-00000003\]/);
    assert.match(readFileSync(userConfigPath, "utf-8"), /\[agents\.a-00000001\]/);
    assert.doesNotMatch(readFileSync(configPath, "utf-8"), /a-00000003/);
    assert.equal(existsSync(configPath), true);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousConfig === undefined) delete process.env.AGENTMESH_CONFIG;
    else process.env.AGENTMESH_CONFIG = previousConfig;
  }
});
