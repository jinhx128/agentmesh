import assert from "node:assert/strict";
import {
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
  defaultAgentLabel,
} from "../packages/runtime/src/adapters.js";
import {
  buildAgentRegistrationCandidate,
  probeAgentRegistrationReadiness,
} from "../packages/runtime/src/adapters/registration.js";
import {
  discoverAdapterModels,
  modelDiscoveryHook,
  modelSlugSegment,
  normalizeModelKey,
  resolveAdapterModel,
  resolveKnownAdapterModel,
  resolveKnownAdapterModelWithAliases,
} from "../packages/runtime/src/adapters/models.js";
import {
  createAgentRegistration,
  generateAgentRegistrationId,
} from "../packages/runtime/src/agents/lifecycle.js";

test("model resolver accepts exact and normalized shorthand", () => {
  const discoveredModels = ["gpt-5.5", "gpt-5.4"];

  assert.equal(normalizeModelKey("gpt 5.5"), "gpt-5-5");
  assert.deepEqual(resolveAdapterModel("gpt-5.5", discoveredModels), {
    status: "resolved",
    canonicalModel: "gpt-5.5",
  });
  assert.deepEqual(resolveAdapterModel("gpt55", discoveredModels), {
    status: "resolved",
    canonicalModel: "gpt-5.5",
  });
  assert.deepEqual(resolveAdapterModel("gpt 5.5", discoveredModels), {
    status: "resolved",
    canonicalModel: "gpt-5.5",
  });
});

test("model resolver exposes provider final segment slug", () => {
  const resolved = resolveAdapterModel("anthropic/claude-sonnet-4.5", [
    "anthropic/claude-sonnet-4.5",
  ]);

  assert.deepEqual(resolved, {
    status: "resolved",
    canonicalModel: "anthropic/claude-sonnet-4.5",
  });
  assert.equal(modelSlugSegment("anthropic/claude-sonnet-4.5"), "claude-sonnet-4-5");
});

test("model discovery exposes explicit hooks without returning default models", () => {
  const discovery = discoverAdapterModels("codex");

  assert.equal(discovery.status, "unsupported");
  assert.equal(discovery.adapterId, "codex-cli");
  assert.equal(discovery.source, "unsupported");

  const codexHook = modelDiscoveryHook("codex");
  assert.equal(codexHook.status, "supported");
  assert.equal(codexHook.adapterId, "codex-cli");
  assert.equal(codexHook.strategy, "command");
  assert.deepEqual(codexHook.command, ["codex", "debug", "models"]);

  const opencodeHook = modelDiscoveryHook("opencode");
  assert.equal(opencodeHook.status, "supported");
  assert.equal(opencodeHook.adapterId, "opencode-cli");
  assert.equal(opencodeHook.strategy, "command");
  assert.deepEqual(opencodeHook.command, ["opencode", "models", "--standalone"]);

  assert.equal(modelDiscoveryHook("cursor").status, "unsupported");

  const antigravityHook = modelDiscoveryHook("antigravity");
  assert.equal(antigravityHook.status, "supported");
  assert.equal(antigravityHook.adapterId, "antigravity-cli");
  assert.equal(antigravityHook.strategy, "command");
  assert.deepEqual(antigravityHook.command, ["agy", "models"]);
});

test("model discovery hydrates codex from the refreshed debug model catalog", () => {
  const codex = discoverAdapterModels("codex", {
    runCli: true,
    commandRunner: (command) => {
      assert.deepEqual(command, ["codex", "debug", "models"]);
      return {
        status: 0,
        stdout: JSON.stringify({
          models: [
            { slug: "gpt-5.5", visibility: "list" },
            { slug: "gpt-5.4-mini", visibility: "list" },
            { slug: "codex-auto-review", visibility: "hide" },
            { slug: "internal-debug", visibility: "hidden" },
          ],
        }),
        stderr: "",
      };
    },
  });

  assert.equal(codex.status, "discovered");
  assert.equal(codex.adapterId, "codex-cli");
  assert.equal(codex.source, "adapter-cli");
  assert.ok(codex.models.includes("gpt-5.5"));
  assert.ok(codex.models.includes("gpt-5.4-mini"));
  assert.equal(codex.models.includes("codex-auto-review"), false);
  assert.equal(codex.models.includes("internal-debug"), false);
});

test("model discovery does not return built-in model defaults as discovered models", () => {
  const discovered = discoverAdapterModels("opencode", { runCli: true, commandRunner: () => ({ status: 0, stdout: "", stderr: "" }) });
  assert.equal(discovered.status, "unsupported");
});

test("model discovery returns exactly the models Claude is configured with", () => {
  const settingsDirectory = mkdtempSync(path.join(tmpdir(), "agentmesh-claude-configured-"));
  const settingsPath = path.join(settingsDirectory, "settings.json");
  test.after(() => rmSync(settingsDirectory, { recursive: true, force: true }));
  writeFileSync(settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5[1m]",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5[1m]",
      ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-fable-5[1m]",
      ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: "display-name-is-not-a-model",
      ANTHROPIC_AUTH_TOKEN: "not-a-model",
    },
  }));

  const claude = discoverAdapterModels("claude", { runCli: true, modelConfigPath: settingsPath });

  assert.equal(claude.status, "discovered");
  assert.equal(claude.source, "adapter-cli");
  assert.deepEqual(claude.models, [
    "claude-fable-5[1m]",
    "claude-haiku-5-5",
    "claude-opus-5-5[1m]",
    "claude-sonnet-5-5[1m]",
  ]);
});

test("model discovery for an unconfigured Claude falls back to its built-in aliases", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "agentmesh-claude-empty-"));
  test.after(() => rmSync(directory, { recursive: true, force: true }));
  const settingsPath = path.join(directory, "settings.json");
  writeFileSync(settingsPath, JSON.stringify({ env: {} }));

  const claude = discoverAdapterModels("claude", { runCli: true, modelConfigPath: settingsPath });

  assert.equal(claude.status, "discovered");
  assert.deepEqual(claude.models, ["fable", "haiku", "opus", "sonnet"]);
});

test("model discovery merges local model settings for every CLI adapter", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "agentmesh-model-configs-"));
  test.after(() => rmSync(directory, { recursive: true, force: true }));
  const fixtures: Array<[string, string, string, string]> = [
    ["codex", "codex.toml", 'model = "gpt-6-astra-custom"', "gpt-6-astra-custom"],
    ["opencode", "opencode.json", JSON.stringify({ provider: { local: { models: { "glm-5.2-custom": {} } } } }), "local/glm-5.2-custom"],
    ["antigravity", "agy.json", JSON.stringify({ model: "Claude Opus 5.5 (Thinking)" }), "Claude Opus 5.5 (Thinking)"],
  ];
  for (const [adapter, file, content, expected] of fixtures) {
    const discovery = discoverAdapterModels(adapter, {
      runCli: true,
      modelConfigPath: path.join(directory, file),
      commandRunner: () => ({ status: 1, stdout: "", stderr: "not available" }),
    });
    writeFileSync(path.join(directory, file), content);
    const loaded = discoverAdapterModels(adapter, {
      runCli: true,
      modelConfigPath: path.join(directory, file),
      commandRunner: () => ({ status: 1, stdout: "", stderr: "not available" }),
    });
    assert.equal(discovery.status, "unsupported");
    assert.equal(loaded.status, "discovered");
    assert.ok(loaded.models.includes(expected));
  }
});

test("Codex model discovery reads a configured local model catalog when the CLI is unavailable", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "agentmesh-codex-catalog-"));
  test.after(() => rmSync(directory, { recursive: true, force: true }));
  const configPath = path.join(directory, "config.toml");
  writeFileSync(configPath, [
    'model = "gpt-6-astra"',
    'model_catalog_json = "custom-models.json"',
  ].join("\n"));
  writeFileSync(path.join(directory, "custom-models.json"), JSON.stringify({
    models: [
      { slug: "gpt-6.1-sol", visibility: "list" },
      { slug: "hidden-model", visibility: "hidden" },
    ],
  }));

  const discovery = discoverAdapterModels("codex", {
    runCli: true,
    modelConfigPath: configPath,
    commandRunner: () => ({ status: 1, stdout: "", stderr: "not available" }),
  });

  assert.equal(discovery.status, "discovered");
  assert.ok(discovery.models.includes("gpt-6-astra"));
  assert.ok(discovery.models.includes("gpt-6.1-sol"));
  assert.equal(discovery.models.includes("hidden-model"), false);
});

test("model discovery hydrates antigravity from the CLI model catalog", () => {
  const antigravity = discoverAdapterModels("antigravity", {
    runCli: true,
    commandRunner: (command) => {
      assert.deepEqual(command, ["agy", "models"]);
      return {
        status: 0,
        stdout: [
          "Gemini 3.5 Flash (Medium)",
          "Gemini 3.5 Flash (High)",
          "Gemini 3.5 Flash (Low)",
          "Gemini 3.1 Pro (High)",
          "Claude Sonnet 4.6 (Thinking)",
          "Claude Opus 4.6 (Thinking)",
          "GPT-OSS 120B (Medium)",
          "",
        ].join("\n"),
        stderr: "",
      };
    },
  });

  assert.equal(antigravity.status, "discovered");
  assert.equal(antigravity.adapterId, "antigravity-cli");
  assert.equal(antigravity.source, "adapter-cli");
  assert.deepEqual(antigravity.models, [
    "Claude Opus 4.6 (Thinking)",
    "Claude Sonnet 4.6 (Thinking)",
    "Gemini 3.1 Pro (High)",
    "Gemini 3.5 Flash (High)",
    "Gemini 3.5 Flash (Low)",
    "Gemini 3.5 Flash (Medium)",
    "GPT-OSS 120B (Medium)",
  ]);
});

test("antigravity model discovery allows its cold-start catalog command to finish", () => {
  const antigravity = discoverAdapterModels("antigravity", {
    runCli: true,
    timeoutMs: 15_000,
    commandRunner: (command) => {
      assert.deepEqual(command, ["agy", "models"]);
      return { status: 0, stdout: "Claude Sonnet 4.6 (Thinking)\n", stderr: "" };
    },
  });

  assert.equal(antigravity.status, "discovered");
  assert.deepEqual(antigravity.models, ["Claude Sonnet 4.6 (Thinking)"]);
});

test("antigravity does not accept a slug when live model discovery fails", () => {
  const resolved = resolveKnownAdapterModelWithAliases("antigravity", "gemini-3.1-pro", {}, {
    runCli: true,
    commandRunner: (command) => {
      assert.deepEqual(command, ["agy", "models"]);
      return { status: 1, stdout: "", stderr: "catalog unavailable" };
    },
  });

  assert.deepEqual(resolved, {
    status: "not_found",
    input: "gemini-3.1-pro",
  });
});

test("antigravity model discovery preserves prefixed and custom labels", () => {
  const antigravity = discoverAdapterModels("antigravity", {
    runCli: true,
    commandRunner: (command) => {
      assert.deepEqual(command, ["agy", "models"]);
      return {
        status: 0,
        stdout: [
          "> Claude Sonnet 4.6 (Thinking)",
          "Mistral Large 2 (Medium)",
          "Available models",
          "",
        ].join("\n"),
        stderr: "",
      };
    },
  });

  assert.equal(antigravity.status, "discovered");
  assert.deepEqual(antigravity.models, [
    "Claude Sonnet 4.6 (Thinking)",
    "Mistral Large 2 (Medium)",
  ]);
});

test("model discovery can hydrate supported adapters from their CLI output", () => {
  const opencode = discoverAdapterModels("opencode", {
    runCli: true,
    commandRunner: (command) => {
      if (command[1] === "--version") return { status: 0, stdout: "1.14.0", stderr: "" };
      assert.deepEqual(command, ["opencode", "models"]);
      return {
        status: 0,
        stdout: [
          "opencode/deepseek-v4-flash-free",
          "openai/gpt-5.5-pro",
          "zhuanzhuan/deepseek-v4-pro",
          "zhuanzhuan/glm-5.1",
          "",
        ].join("\n"),
        stderr: "",
      };
    },
  });

  assert.equal(opencode.status, "discovered");
  assert.equal(opencode.source, "adapter-cli");
  assert.ok(opencode.models.includes("zhuanzhuan/glm-5.1"));
  assert.ok(opencode.models.includes("openai/gpt-5.5-pro"));
  assert.equal(opencode.models.includes("openai/gpt-5.5"), false);

});

test("OpenCode model discovery never starts a shared 2.x service or falls back on an unknown version", () => {
  for (const version of ["opencode v2.2.6", "", "unrecognized"]) {
    const calls: string[][] = [];
    const result = discoverAdapterModels("opencode", { runCli: true, commandRunner: command => {
      calls.push(command);
      return { status: 0, stdout: command[1] === "--version" ? version : "fixture/model", stderr: "" };
    } });
    assert.deepEqual(calls, [["opencode", "--version"], ["opencode", "models", "--standalone"]]);
    assert.equal(result.status, "discovered");
    assert.deepEqual(result.command, calls[1]);
  }
});

test("model discovery covers every Studio agent tool explicitly", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "agentmesh-discovery-coverage-"));
  test.after(() => rmSync(directory, { recursive: true, force: true }));
  const claudeSettings = path.join(directory, "settings.json");
  writeFileSync(claudeSettings, JSON.stringify({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5" } }));
  const adapters = [
    "codex-cli",
    "claude-code-cli",
    "antigravity-cli",
    "opencode-cli",
  ];
  const invokedCommands = new Map<string, string[]>();

  for (const adapter of adapters) {
    const hook = modelDiscoveryHook(adapter);
    const discovery = discoverAdapterModels(adapter, {
      runCli: true,
      ...(adapter === "claude-code-cli" ? { modelConfigPath: claudeSettings } : {}),
      commandRunner: (command) => {
        invokedCommands.set(adapter, command);
        if (adapter === "codex-cli") {
          return {
            status: 0,
            stdout: JSON.stringify({ models: [{ slug: "gpt-5.5", visibility: "list" }] }),
            stderr: "",
          };
        }
        if (adapter === "antigravity-cli") {
          return { status: 0, stdout: "Claude Sonnet 4.6 (Thinking)\n", stderr: "" };
        }
        if (adapter === "opencode-cli") {
          return { status: 0, stdout: "openai/gpt-5.5-pro\n", stderr: "" };
        }
        return { status: 0, stdout: "unexpected-model\n", stderr: "" };
      },
    });

    assert.equal(discovery.adapterId, adapter);
    assert.equal(hook.status, "supported");
    assert.equal(discovery.status, "discovered");
    assert.equal(discovery.source, "adapter-cli");
    assert.ok(discovery.models.length > 0);
  }

  assert.deepEqual(
    Array.from(invokedCommands.entries()).sort(),
    [
      ["antigravity-cli", ["agy", "models"]],
      ["codex-cli", ["codex", "debug", "models"]],
      ["opencode-cli", ["opencode", "models", "--standalone"]],
    ],
  );
});

test("model discovery reports unsupported for generic command adapter", () => {
  const discovery = discoverAdapterModels("command");

  assert.equal(discovery.status, "unsupported");
  assert.equal(discovery.adapterId, "command");
  assert.equal(discovery.source, "unsupported");
  assert.match(discovery.reason, /does not provide model discovery/i);
});

test("known adapter model resolution uses discovered canonical fixtures", () => {
  assert.deepEqual(resolveKnownAdapterModel("codex", "gpt55"), {
    status: "resolved",
    canonicalModel: "gpt-5.5",
  });
  assert.deepEqual(resolveKnownAdapterModel("command", "custom-model"), {
    status: "resolved",
    canonicalModel: "custom-model",
  });
});

test("model shorthand does not invent composer aliases", () => {
  assert.deepEqual(resolveAdapterModel("opencode", "compose2-fast", ["composer-2-fast"]), {
    status: "not_found",
    input: "compose2-fast",
  });
  assert.deepEqual(resolveAdapterModel("compose2-fast", ["composer-2-fast"]), {
    status: "not_found",
    input: "compose2-fast",
  });
});

test("model resolver uses explicit aliases after adapter discovery misses", () => {
  assert.deepEqual(
    resolveKnownAdapterModelWithAliases("codex", "mimo", {
      mimo: { adapter: "codex-cli", model: "gpt-5.5" },
    }),
    {
      status: "resolved",
      canonicalModel: "gpt-5.5",
    },
  );
  assert.deepEqual(
    resolveKnownAdapterModelWithAliases("codex", "gpt55", {
      gpt55: { adapter: "codex-cli", model: "gpt-5.4" },
    }),
    {
      status: "resolved",
      canonicalModel: "gpt-5.5",
    },
  );
  assert.deepEqual(
    resolveKnownAdapterModelWithAliases("antigravity", "mimo", {
      mimo: { adapter: "codex-cli", model: "gpt-5.5" },
    }),
    {
      status: "not_found",
      input: "mimo",
    },
  );
  assert.deepEqual(
    resolveKnownAdapterModelWithAliases("command", "local", {
      local: { adapter: "command", model: "canonical-local-model" },
    }),
    {
      status: "resolved",
      canonicalModel: "canonical-local-model",
    },
  );
});

test("known adapter model resolution can use live adapter discovery", () => {
  const resolved = resolveKnownAdapterModelWithAliases("opencode", "openai/gpt-5.5", {}, {
    runCli: true,
    commandRunner: (command) => {
      if (command[1] === "--version") return { status: 0, stdout: "1.14.0", stderr: "" };
      assert.deepEqual(command, ["opencode", "models"]);
      return {
        status: 0,
        stdout: [
          "Available models",
          "openai/gpt-5.5",
          "",
        ].join("\n"),
        stderr: "",
      };
    },
  });

  assert.deepEqual(resolved, {
    status: "resolved",
    canonicalModel: "openai/gpt-5.5",
  });

  const antigravity = resolveKnownAdapterModelWithAliases("antigravity", "claude sonnet 4.6 thinking", {}, {
    runCli: true,
    commandRunner: (command) => {
      assert.deepEqual(command, ["agy", "models"]);
      return { status: 0, stdout: "Claude Sonnet 4.6 (Thinking)\n", stderr: "" };
    },
  });

  assert.deepEqual(antigravity, {
    status: "resolved",
    canonicalModel: "Claude Sonnet 4.6 (Thinking)",
  });

  assert.deepEqual(resolveKnownAdapterModelWithAliases("antigravity", "current", {}, {
    runCli: true,
    commandPathResolver: (command) => command === "agy" ? "/tmp/fake-agy" : undefined,
    commandRunner: () => ({ status: 0, stdout: "", stderr: "" }),
  }), {
    status: "resolved",
    canonicalModel: "current",
  });
});

test("agent registration id generator emits short ids and skips collisions", () => {
  const candidates = ["a-00000001", "a-00000002", "a-00000003"];
  let nextCandidate = 0;
  const id = generateAgentRegistrationId(new Set(["a-00000001", "a-00000002"]), () =>
    candidates[nextCandidate++]
  );

  assert.equal(id, "a-00000003");
  assert.equal(nextCandidate, 3);
});

test("agent registration uses generated short ids that are unique across user and explicit config layers", () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "agentmesh-agent-id-"));
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const home = path.join(workspace, ".home");
  const previousHome = process.env.HOME;
  const previousConfig = process.env.AGENTMESH_CONFIG;
  process.env.HOME = home;
  delete process.env.AGENTMESH_CONFIG;
  try {
    const userConfigPath = path.join(home, ".config", "agentmesh", "config.toml");
    mkdirSync(path.dirname(userConfigPath), { recursive: true });
    writeFileSync(
      userConfigPath,
      [
        "schema_version = 1",
        "",
        "[agents.a-00000001]",
        'adapter = "command"',
        'command = "node"',
        'model = "local"',
        "",
      ].join("\n"),
    );
    const explicitConfigPath = path.join(workspace, "explicit-agentmesh.toml");
    writeFileSync(
      explicitConfigPath,
      [
        "schema_version = 1",
        "",
        "[agents.a-00000002]",
        'adapter = "command"',
        'command = "node"',
        'model = "local"',
        "",
      ].join("\n"),
    );

    const result = createAgentRegistration({
      adapter: "command",
      model: "local",
      command: process.execPath,
      args: ["--version"],
    }, {
      cwd: workspace,
      configPath: explicitConfigPath,
      agentIdGenerator: sequenceAgentIds(["a-00000001", "a-00000002", "a-00000003"]),
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.agentId, "a-00000003");
    const userContent = readFileSync(userConfigPath, "utf-8");
    assert.match(userContent, /\[agents\.a-00000001\]/);
    assert.match(userContent, /\[agents\.a-00000003\]/);
    const explicitContent = readFileSync(explicitConfigPath, "utf-8");
    assert.match(explicitContent, /\[agents\.a-00000002\]/);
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
});

test("default agent label uses canonical model and adapter metadata", () => {
  const resolved = resolveKnownAdapterModel("codex", "gpt55");
  assert.equal(resolved.status, "resolved");
  assert.equal(defaultAgentLabel("codex", resolved.canonicalModel), "Codex CLI (gpt-5.5)");
  assert.equal(
    defaultAgentLabel("opencode-cli", "zhuanzhuan/deepseek-v4-pro"),
    "OpenCode CLI (zhuanzhuan/deepseek-v4-pro)",
  );
  assert.throws(() => defaultAgentLabel("cursor", "composer-2-fast"), /unknown adapter/);
});

test("agent registration candidate is built from canonical adapter and model", () => {
  const resolved = resolveKnownAdapterModel("codex", "gpt55");
  assert.equal(resolved.status, "resolved");

  const candidate = buildAgentRegistrationCandidate({
    agentId: "a-12345678",
    adapter: "codex",
    model: resolved.canonicalModel,
    reasoningEffort: "high",
  });

  assert.equal(candidate.id, "a-12345678");
  assert.equal(candidate.label, "Codex CLI (gpt-5.5)");
  assert.equal(candidate.adapter, "codex-cli");
  assert.equal(candidate.command, "codex");
  assert.deepEqual(candidate.args, ["exec", "--skip-git-repo-check"]);
  assert.equal(candidate.model, "gpt-5.5");
  assert.equal(candidate.reasoning_effort, "high");
  assert.equal("capabilities" in candidate, false, "agents are universally capable and store no capability tags");
});

function sequenceAgentIds(ids: string[]): () => string {
  let index = 0;
  return () => ids[index++] ?? ids.at(-1) ?? "a-ffffffff";
}

test("legacy capability input is ignored when building an agent", () => {
  const candidate = buildAgentRegistrationCandidate({
    agentId: "a-11111111",
    adapter: "codex",
    model: "gpt-5.5",
    capabilities: ["plan", "decide"],
    timeoutSeconds: 1200,
  } as any);

  assert.equal("capabilities" in candidate, false);
  assert.equal(candidate.timeout_seconds, 1200);
});

test("agent registration candidate rejects invalid static metadata", () => {
  assert.throws(
    () => buildAgentRegistrationCandidate({
      agentId: "bad id",
      adapter: "codex",
      model: "gpt-5.5",
    }),
    /agent id may only contain/,
  );
  assert.throws(
    () => buildAgentRegistrationCandidate({
      agentId: "a-44444444",
      adapter: "codex",
      model: "gpt-5.5",
      reasoningEffort: "warp",
    }),
    /reasoning_effort must be one of/,
  );
  assert.throws(
    () => buildAgentRegistrationCandidate({
      agentId: "a-55555555",
      adapter: "codex",
      model: "gpt-5.5",
      timeoutSeconds: 10,
    } as any),
    /timeout_seconds must be between 30 and 3600/,
  );
});

test("agent registration readiness treats command adapters as command-existence only", () => {
  const candidate = buildAgentRegistrationCandidate({
    agentId: "a-66666666",
    adapter: "command",
    model: "custom",
    command: process.execPath,
    label: "Local Echo",
  });

  const result = probeAgentRegistrationReadiness(candidate);

  assert.equal(result.ok, true);
  assert.equal(result.report.classification, "ready");
  assert.equal(result.report.help_probe, "not_applicable");
  assert.equal(result.report.version_probe, "not_applicable");
});

test("model resolver reports ambiguous shorthand candidates", () => {
  assert.deepEqual(resolveAdapterModel("gpt5", ["gpt-5.5", "gpt-5.4"]), {
    status: "ambiguous",
    input: "gpt5",
    candidates: ["gpt-5.4", "gpt-5.5"],
  });
});

test("model resolver reports not_found for unknown input", () => {
  assert.deepEqual(resolveAdapterModel("gpt-6", ["gpt-5.5", "gpt-5.4"]), {
    status: "not_found",
    input: "gpt-6",
  });
});

test("model resolver reports not_found for punctuation-only input", () => {
  assert.deepEqual(resolveAdapterModel("!!!", ["gpt-5.5", "gpt-5.4"]), {
    status: "not_found",
    input: "!!!",
  });
});

test("Claude model discovery exposes configured display names without changing model ids", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "agentmesh-claude-labels-"));
  test.after(() => rmSync(directory, { recursive: true, force: true }));
  const settingsPath = path.join(directory, "settings.json");
  writeFileSync(settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5",
      ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: "deepseek-flash",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5[1m]",
      ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: "zz-claude-opus-5-5",
    },
  }));
  const discovered = discoverAdapterModels("claude", { runCli: true, modelConfigPath: settingsPath });
  assert.equal(discovered.status, "discovered");
  assert.deepEqual(discovered.models, ["claude-haiku-5-5", "claude-opus-5-5[1m]"]);
  assert.deepEqual(discovered.modelLabels, {
    "claude-haiku-5-5": "deepseek-flash",
    "claude-opus-5-5[1m]": "zz-claude-opus-5-5",
  });
});

test("Codex and OpenCode model discovery expose configured display names without changing model ids", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "agentmesh-tool-model-labels-"));
  test.after(() => rmSync(directory, { recursive: true, force: true }));
  const codexConfigPath = path.join(directory, "config.toml");
  writeFileSync(codexConfigPath, 'model = "deepseek-flash"\n');
  const codex = discoverAdapterModels("codex", {
    runCli: true,
    modelConfigPath: codexConfigPath,
    commandRunner: () => ({
      status: 0,
      stdout: JSON.stringify({
        models: [
          { slug: "gpt-6.3-astra", display_name: "gpt-6.3-astra" },
          { slug: "deepseek-flash", display_name: "deepseek-flash" },
        ],
      }),
      stderr: "",
    }),
  });
  assert.equal(codex.status, "discovered");
  assert.deepEqual(codex.models, ["deepseek-flash", "gpt-6.3-astra"]);
  assert.deepEqual(codex.modelLabels, {
    "gpt-6.3-astra": "gpt-6.3-astra",
    "deepseek-flash": "deepseek-flash",
  });

  const opencodeConfigPath = path.join(directory, "opencode.json");
  writeFileSync(opencodeConfigPath, JSON.stringify({
    provider: {
      "zz-tokenhub": {
        models: {
          "deepseek-flash": { name: "deepseek-flash" },
          "glm-5.3-flash": { name: "glm-5.3-flash" },
        },
      },
    },
  }));
  const opencode = discoverAdapterModels("opencode", {
    runCli: true,
    modelConfigPath: opencodeConfigPath,
    commandRunner: (command) => command.includes("--version")
      ? { status: 0, stdout: "2.0.0", stderr: "" }
      : { status: 0, stdout: "openai/gpt-5.6-luna\nzz-tokenhub/deepseek-flash\nzz-tokenhub/glm-5.3-flash\n", stderr: "" },
  });
  assert.equal(opencode.status, "discovered");
  assert.deepEqual(opencode.models, ["openai/gpt-5.6-luna", "zz-tokenhub/deepseek-flash", "zz-tokenhub/glm-5.3-flash"]);
  assert.deepEqual(opencode.modelLabels, {
    "openai/gpt-5.6-luna": "openai/gpt-5.6-luna",
    "zz-tokenhub/deepseek-flash": "zz-tokenhub/deepseek-flash",
    "zz-tokenhub/glm-5.3-flash": "zz-tokenhub/glm-5.3-flash",
  });
});
