import assert from "node:assert/strict";
import { testExecutionBudget } from "./helpers/execution-budget.js";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { nativeLaunch, nativeNetworkPlan, nativeWebAllowed, type NativeLaunchInput } from "../packages/runtime/src/conversations/native/launch.js";
import { antigravityLaunch } from "../packages/runtime/src/conversations/antigravity.js";
import { AcpClient, sessionMissing } from "../packages/runtime/src/conversations/native/acp-client.js";
import { z } from "zod";
import { ConversationTurnSchema } from "../packages/core/src/conversations.js";
import { acpContextUsage, acpUsage, addAcpPrompt, claudeCallUsage, claudeResultUsage, claudeTurnSpend, CodexMeter, LiveUsage, noteClaudeCall, storedUsage, unknownSpend, withContextWindow, type NativeUsage } from "../packages/runtime/src/conversations/native/usage.js";
import { claudeOutcome, nativeOutcome } from "../packages/runtime/src/conversations/native/events.js";
import { acquireWorkspaceWrite, activeWorkspaceWriters, workspaceHolders } from "../packages/runtime/src/conversations/native/workspace-lock.js";
import { codexAppServerArgs } from "../packages/runtime/src/conversations/native/worker-io.js";
import { withWriteBoundary, writeBoundaryAvailable } from "../packages/runtime/src/conversations/native/boundary.js";
import { effectiveCommandNetwork, stepCommandNetwork } from "../packages/runtime/src/conversations/permission-settings.js";
import { conversationProviderArgs } from "../packages/runtime/src/conversations/provider.js";
import { groupedScenarios } from "./helpers/grouped-tests.js";

/** A private home, workspace and member state directory; the user's real home is never read. */
function fixture(body: (f: { root: string; home: string; cwd: string; state: string; input: (over: Partial<NativeLaunchInput>) => NativeLaunchInput }) => void) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-native-tools-"))), oldHome = process.env.HOME;
  const home = path.join(root, "home"), cwd = path.join(root, "workspace"), state = path.join(root, "state");
  for (const dir of [home, cwd, state, path.join(home, ".codex"), path.join(home, ".claude")]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(home, ".codex", "config.toml"), "[mcp_servers.docs]\ncommand = \"docs\"\n");
  writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://example.invalid" }, hooks: { Stop: [] } }));
  process.env.HOME = home;
  const input = (over: Partial<NativeLaunchInput>): NativeLaunchInput => ({ toolId: "codex-cli", command: "/usr/bin/true", model: "m", effort: "high", cwd, session: { mode: "fresh", sessionId: "s-1" },
    state, level: "workspace-write", network: true, contextLevel: "lean", baseEnv: { PATH: "/usr/bin:/bin", HOME: home, CODEX_HOME: path.join(home, ".codex") }, prompt: "hello", ...over });
  try { body({ root, home, cwd, state, input }); } finally { process.env.HOME = oldHome; rmSync(root, { recursive: true, force: true }); }
}

/** What the worker is told: its start line. */
const start = (launch: { stdin: string }) => JSON.parse(launch.stdin.trim());

test("conversation native tools scenarios (part 1)", groupedScenarios([
  ["command network follows the team level, member overrides and what each tool can enforce", () => {
  assert.deepEqual(nativeNetworkPlan("codex-cli", "full-access", false), { network: true, runnable: true });
  assert.deepEqual(nativeNetworkPlan("codex-cli", "workspace-write", false), { network: false, runnable: true });
  assert.deepEqual(nativeNetworkPlan("codex-cli", "read-only", true), { network: false, runnable: true });
  assert.deepEqual(nativeNetworkPlan("claude-code-cli", "workspace-write", false), { network: false, runnable: true });
  assert.deepEqual(nativeNetworkPlan("opencode-cli", "workspace-write", false), { network: true, runnable: false });
  assert.deepEqual(nativeNetworkPlan("antigravity-cli", "read-only", false), { network: true, runnable: false });
  assert.deepEqual(nativeNetworkPlan("opencode-cli", "workspace-write", true), { network: true, runnable: true });
  // Without an explicit choice every level asks for the network; only Codex's read-only sandbox keeps commands offline.
  assert.deepEqual(nativeNetworkPlan("codex-cli", "workspace-write", undefined), { network: true, runnable: true });
  assert.deepEqual(nativeNetworkPlan("claude-code-cli", "read-only", undefined), { network: true, runnable: true });
  assert.deepEqual(nativeNetworkPlan("opencode-cli", "read-only", undefined), { network: true, runnable: true });
  assert.deepEqual(nativeNetworkPlan("codex-cli", "read-only", undefined), { network: false, runnable: true });
  const value: any = { participants: [{ id: "a", enabled: true }, { id: "b", enabled: true, commandNetwork: false }] };
  // Network is no longer a session choice: stored values are ignored and every member asks for it.
  assert.equal(effectiveCommandNetwork(value, "a", "workspace-write"), true);
  assert.equal(effectiveCommandNetwork(value, "a", "full-access"), true);
  assert.equal(effectiveCommandNetwork(value, "b", "workspace-write"), true);
  assert.equal(effectiveCommandNetwork({ ...value, commandNetwork: false }, "a", "workspace-write"), true);
  assert.equal(effectiveCommandNetwork({ ...value, commandNetwork: false }, "b", "full-access"), true);
  assert.equal(stepCommandNetwork({ ...value, permissionMode: "full-access" }, "a", "read-only"), true);
  assert.equal(stepCommandNetwork({ ...value, permissionMode: "workspace-write" }, "a", "read-only"), true);
  assert.equal(stepCommandNetwork({ ...value, permissionMode: "workspace-write" }, "b", "read-only"), true);
  assert.equal(stepCommandNetwork({ ...value, permissionMode: "read-only" }, "a", "read-only"), true);
  assert.equal(stepCommandNetwork({ ...value, permissionMode: "full-access" }, "b", "full-access"), true);
  // Looking things up on the web follows what the person allowed, not whether the tool can keep commands offline.
  assert.equal(nativeWebAllowed("read-only", true), true); assert.equal(nativeWebAllowed("read-only", undefined), false);
  assert.equal(nativeWebAllowed("workspace-write", undefined), true); assert.equal(nativeWebAllowed("workspace-write", false), false);
  assert.equal(nativeWebAllowed("full-access", false), true);
}],
  ["Agent preset arguments, environment overrides and all three context levels reach the native launch", () => fixture(({ input, state: fixtureState }) => {
  assert.deepEqual(conversationProviderArgs("codex-cli", ["exec", "--skip-git-repo-check", "-c", "model_provider=fixture"]), ["-c", "model_provider=fixture"]);
  assert.deepEqual(conversationProviderArgs("claude-code-cli", ["-p", "--strict-mcp-config"]), ["--strict-mcp-config"]);
  assert.deepEqual(conversationProviderArgs("opencode-cli", ["run", "--print-logs"]), ["--print-logs"]);
  const codex = start(nativeLaunch(input({ contextLevel: "lean", args: ["-c", "model_provider=fixture"] })));
  assert.deepEqual(codex.args, ["-c", "model_provider=fixture"]);
  assert.equal(codex.contextLevel, "lean");
  assert.ok(codex.spec.config.includes("skills.include_instructions=false"));
  const codexSkills = start(nativeLaunch(input({ contextLevel: "skills" })));
  assert.ok(codexSkills.spec.config.includes("features.plugins=false") && !codexSkills.spec.config.includes("skills.include_instructions=false"));
  const userCodex = path.join(os.homedir(), ".codex");
  mkdirSync(path.join(userCodex, "skills"), { recursive: true }); mkdirSync(path.join(userCodex, "plugins"), { recursive: true });
  writeFileSync(path.join(userCodex, "AGENTS.md"), "user rules");
  nativeLaunch(input({ contextLevel: "skills" }));
  assert.equal(existsSync(path.join(fixtureState, "codex-home", "skills")), true);
  assert.equal(existsSync(path.join(fixtureState, "codex-home", "AGENTS.md")), true);
  assert.equal(existsSync(path.join(fixtureState, "codex-home", "plugins")), false);
  const codexFull = start(nativeLaunch(input({ contextLevel: "full" })));
  assert.ok(!codexFull.spec.config.includes("features.plugins=false") && !codexFull.spec.config.includes("skills.include_instructions=false"));
  assert.equal(existsSync(path.join(fixtureState, "codex-home", "plugins")), true);
  nativeLaunch(input({ contextLevel: "lean" }));
  assert.equal(existsSync(path.join(fixtureState, "codex-home", "skills")), false);
  assert.equal(existsSync(path.join(fixtureState, "codex-home", "plugins")), false);
  assert.equal(existsSync(path.join(fixtureState, "codex-home", "AGENTS.md")), false);
  const claude = start(nativeLaunch(input({ toolId: "claude-code-cli", contextLevel: "lean", args: ["--strict-mcp-config", "--max-turns", "3"] })));
  assert.deepEqual(claude.args, ["--strict-mcp-config", "--max-turns", "3"]);
  assert.deepEqual(claude.spec.extraArgs, { "disable-slash-commands": null, "strict-mcp-config": null, "max-turns": "3" });
  assert.equal(claude.spec.strictMcpConfig, true);
  const claudeSkills = start(nativeLaunch(input({ toolId: "claude-code-cli", contextLevel: "skills" })));
  assert.equal(claudeSkills.spec.extraArgs["disable-slash-commands"], undefined);
  assert.equal(claudeSkills.spec.strictMcpConfig, true);
  assert.throws(() => nativeLaunch(input({ toolId: "claude-code-cli", contextLevel: "skills", args: ["--mcp-config", "servers.json"] })), /CONTEXT_LEVEL_UNSUPPORTED/);
  assert.doesNotThrow(() => nativeLaunch(input({ toolId: "claude-code-cli", contextLevel: "skills", args: ["--mcp-config", '{"mcpServers":{}}'] })));
  assert.throws(() => nativeLaunch(input({ toolId: "codex-cli", contextLevel: "skills", args: ["-c", "features.plugins=true"] })), /CONTEXT_LEVEL_UNSUPPORTED/);
  assert.throws(() => nativeLaunch(input({ toolId: "opencode-cli", contextLevel: "lean", args: ["--server", "http://127.0.0.1:1"] })), /CONTEXT_LEVEL_UNSUPPORTED/);
  const opencode = start(nativeLaunch(input({ toolId: "opencode-cli", contextLevel: "lean", args: ["--print-logs"] })));
  assert.deepEqual(opencode.spec.args, ["acp", "--print-logs"]);
  const openPolicies = (launch: any) => JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT).policies as Array<{ action: string; effect: string }>;
  assert.ok(openPolicies(opencode).some(policy => policy.action === "skill.use" && policy.effect === "deny"));
  const openSkills = start(nativeLaunch(input({ toolId: "opencode-cli", contextLevel: "skills" })));
  assert.ok(openPolicies(openSkills).some(policy => policy.action === "plugin.use") && !openPolicies(openSkills).some(policy => policy.action === "skill.use"));
  const openFull = start(nativeLaunch(input({ toolId: "opencode-cli", contextLevel: "full" })));
  assert.ok(!openPolicies(openFull).some(policy => ["mcp.use", "plugin.use", "skill.use"].includes(policy.action)));
  assert.throws(() => nativeLaunch(input({ toolId: "antigravity-cli", contextLevel: "full" })), /CONTEXT_LEVEL_UNSUPPORTED/);
  const agyState = path.join(fixtureState, "agy"); mkdirSync(agyState, { mode: 0o700 });
  assert.equal(start(nativeLaunch(input({ toolId: "antigravity-cli", contextLevel: "lean", state: agyState }), antigravityLaunch)).contextLevel, "lean");
  assert.throws(() => nativeLaunch(input({ toolId: "antigravity-cli", contextLevel: "lean", state: agyState, args: ["--include-default-customizations=true"] }), antigravityLaunch), /CONTEXT_LEVEL_UNSUPPORTED/);
  const agy = start(nativeLaunch(input({ toolId: "antigravity-cli", contextLevel: "lean", state: agyState, args: ["--log-file", "member.log"] }), antigravityLaunch));
  assert.ok(agy.spec.args.indexOf("--gemini-dir") > agy.spec.args.indexOf("member.log"), "private home and policy flags win over custom flags");
  const codexWorkerArgs = codexAppServerArgs(["-c", "features.plugins=false"], ["-c", "model_provider=fixture"]);
  assert.ok(codexWorkerArgs.lastIndexOf("-c") > codexWorkerArgs.indexOf("model_provider=fixture"), "enforced Codex config is applied after user route overrides");
})],
  ["Codex runs its own sandbox per level, keeps temporary files private and turns extensions and MCP off", () => fixture(({ cwd, state, input }) => {
  const write = nativeLaunch(input({ network: false }));
  const spec = start(write).spec;
  assert.equal(spec.sandbox, "workspace-write"); assert.equal(spec.approvalPolicy, "never");
  assert.ok(spec.config.includes("sandbox_workspace_write.network_access=false") && spec.config.includes("sandbox_workspace_write.exclude_slash_tmp=true"));
  assert.ok(spec.config.includes(`sandbox_workspace_write.writable_roots=${JSON.stringify([realpathSync(state)])}`));
  assert.ok(spec.config.includes("mcp_servers.docs.enabled=false") && spec.config.includes("skills.include_instructions=false"));
  const skills = start(nativeLaunch(input({ contextLevel: "skills" }))).spec.config;
  assert.ok(skills.includes("mcp_servers.docs.enabled=false") && skills.includes("features.plugins=false") && !skills.includes("skills.include_instructions=false"));
  assert.ok(spec.config.includes('web_search="disabled"'), "offline: no web search");
  assert.ok(start(nativeLaunch(input({ level: "read-only", network: false, web: true }))).spec.config.includes('web_search="live"'),
    "read-only Codex keeps its commands offline but may still search the web when the member is allowed online");
  assert.equal(write.env.TMPDIR, path.join(state, "tmp") + "/");
  assert.equal(write.env.CODEX_HOME, path.join(state, "codex-home"));
  assert.equal(write.network, false); assert.equal(write.bounded, false);
  assert.equal(start(write).cwd, cwd); assert.equal(start(write).prompt, "hello");
  assert.equal(start(nativeLaunch(input({ level: "read-only" }))).spec.sandbox, "read-only");
  const full = start(nativeLaunch(input({ level: "full-access", network: false, contextLevel: "full" })));
  assert.equal(full.spec.sandbox, "danger-full-access"); assert.equal(full.spec.config.includes("skills.include_instructions=false"), false);
  assert.equal(full.spec.config.includes("features.plugins=false"), false);
  assert.equal(full.spec.config.includes("mcp_servers.docs.enabled=false"), false);
  // Asking first: Codex asks before every change, and a command the person approves still cannot leave the workspace.
  if (writeBoundaryAvailable()) {
    const confirm = nativeLaunch(input({ confirm: true }));
    assert.equal(start(confirm).spec.approvalPolicy, "untrusted"); assert.equal(start(confirm).confirm, true);
    assert.equal(confirm.bounded, true); assert.equal(confirm.command, "/usr/bin/sandbox-exec");
  }
  assert.equal(start(nativeLaunch(input({ level: "read-only", confirm: true }))).confirm, false, "read-only members never ask");
})],
  ["Claude keeps only the model route from user settings and uses its Bash sandbox only for offline commands", () => fixture(({ home, cwd, state, input }) => {
  const offline = nativeLaunch(input({ toolId: "claude-code-cli", network: false }));
  const spec = start(offline).spec;
  assert.equal(spec.permissionMode, "acceptEdits"); assert.deepEqual(spec.allowedTools, ["Bash"]); assert.deepEqual(spec.disallowedTools, ["Task", "Agent", "WebSearch", "WebFetch"]);
  // The member's request lists only its own tools; the CLI's host-side tools never ride along.
  assert.deepEqual(spec.tools, ["Read", "Edit", "Write", "Bash", "NotebookEdit", "AskUserQuestion"]);
  assert.ok(!spec.tools.includes("Workflow") && !spec.tools.includes("Monitor") && !spec.tools.includes("CronCreate"));
  // Online, web search and page fetching are the member's own tools; offline they are off, like its commands.
  const onlineSpec = start(nativeLaunch(input({ toolId: "claude-code-cli", level: "read-only", network: true }))).spec;
  assert.deepEqual(onlineSpec.allowedTools, ["WebSearch", "WebFetch"]); assert.deepEqual(onlineSpec.disallowedTools, ["Task", "Agent"]);
  assert.deepEqual(onlineSpec.tools, ["Read", "Edit", "Write", "Bash", "NotebookEdit", "AskUserQuestion", "WebSearch", "WebFetch"]);
  // Online, the domain lookup Claude runs against api.anthropic.com before each fetch is skipped; offline it never fetches.
  assert.equal(JSON.parse(readFileSync(path.join(state, "claude-settings.json"), "utf8")).skipWebFetchPreflight, true);
  nativeLaunch(input({ toolId: "claude-code-cli", network: false }));
  assert.deepEqual(spec.extraArgs, { "disable-slash-commands": null });
  const settings = JSON.parse(readFileSync(path.join(state, "claude-settings.json"), "utf8"));
  assert.deepEqual(settings.env, { ANTHROPIC_BASE_URL: "https://example.invalid" });
  assert.equal(settings.skipWebFetchPreflight, undefined, "offline: no page fetching to configure");
  assert.equal(settings.hooks, undefined);
  // Claude discovers CLAUDE.md up the tree, so a workspace under the home directory also picks up the person's own
  // ~/.claude/CLAUDE.md as a "project" instruction; it stays out unless personal extensions are on.
  assert.deepEqual(settings.claudeMdExcludes, [path.join(os.homedir(), ".claude", "CLAUDE.md")]);
  assert.equal(settings.disableAllHooks, true);
  assert.equal(settings.sandbox.enabled, true); assert.equal(settings.sandbox.autoAllowBashIfSandboxed, true);
  assert.deepEqual(settings.sandbox.network.allowedDomains, []);
  assert.equal(offline.env.CLAUDE_CONFIG_DIR, path.join(state, "claude"));
  assert.equal(offline.env.CLAUDE_CODE_TMPDIR, path.join(state, "tmp"));
  assert.equal(offline.bounded, false);
  if (writeBoundaryAvailable()) {
    const online = nativeLaunch(input({ toolId: "claude-code-cli", network: true }));
    assert.equal(online.bounded, true);
    assert.equal(JSON.parse(readFileSync(path.join(state, "claude-settings.json"), "utf8")).sandbox, undefined);
  }
  // Read-only offline also needs Claude's sandbox (the outer boundary cannot block network), which then denies workspace writes.
  const readOnlyOffline = nativeLaunch(input({ toolId: "claude-code-cli", level: "read-only", network: false }));
  assert.equal(start(readOnlyOffline).spec.permissionMode, "plan");
  assert.deepEqual(JSON.parse(readFileSync(path.join(state, "claude-settings.json"), "utf8")).sandbox.filesystem, { denyWrite: [input({}).cwd] });
  const full = nativeLaunch(input({ toolId: "claude-code-cli", level: "full-access", contextLevel: "full" }));
  assert.equal(full.bounded, false); assert.equal(start(full).spec.permissionMode, "bypassPermissions");
  assert.equal(start(full).spec.strictMcpConfig, false); assert.deepEqual(start(full).spec.settingSources, ["user", "project", "local"]);
  assert.equal(start(full).spec.tools, undefined); assert.equal(start(full).spec.disallowedTools, undefined);
  assert.equal(JSON.parse(readFileSync(path.join(state, "claude-settings.json"), "utf8")).disableAllHooks, undefined);
  // Asking first: Claude's default mode routes every edit and command to the person; sandboxed Bash is not auto-allowed.
  const confirm = nativeLaunch(input({ toolId: "claude-code-cli", network: false, confirm: true }));
  assert.equal(start(confirm).spec.permissionMode, "default"); assert.deepEqual(start(confirm).spec.allowedTools, []);
  assert.equal(JSON.parse(readFileSync(path.join(state, "claude-settings.json"), "utf8")).sandbox.autoAllowBashIfSandboxed, false);
  // Moving from full to skills removes the plugin/settings links while keeping instructions and Skills.
  const userClaude = path.join(os.homedir(), ".claude");
  mkdirSync(path.join(userClaude, "plugins"), { recursive: true }); mkdirSync(path.join(userClaude, "skills"), { recursive: true });
  writeFileSync(path.join(userClaude, "CLAUDE.md"), "user rules");
  writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://example.invalid" }, hooks: { Stop: [] }, enabledPlugins: { "user@market": true } }));
  mkdirSync(path.join(cwd, ".claude"), { recursive: true });
  writeFileSync(path.join(cwd, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "project@market": true }, hooks: { Stop: [] } }));
  nativeLaunch(input({ toolId: "claude-code-cli", contextLevel: "full" }));
  assert.equal(existsSync(path.join(state, "claude", "plugins")), true);
  const copiedSettings = path.join(state, "claude", "settings.json");
  assert.equal(existsSync(copiedSettings), true);
  assert.equal(lstatSync(copiedSettings).isSymbolicLink(), false, "user settings are copied into member state");
  assert.equal(JSON.parse(readFileSync(copiedSettings, "utf8")).enabledPlugins["user@market"], true);
  writeFileSync(copiedSettings, "{}");
  assert.equal(JSON.parse(readFileSync(path.join(home, ".claude", "settings.json"), "utf8")).enabledPlugins["user@market"], true);
  const personal = nativeLaunch(input({ toolId: "claude-code-cli", contextLevel: "skills" }));
  assert.equal(existsSync(path.join(state, "claude", "plugins")), false);
  assert.equal(existsSync(path.join(state, "claude", "settings.json")), false);
  assert.equal(existsSync(path.join(state, "claude", "skills")), true);
  assert.equal(existsSync(path.join(state, "claude", "CLAUDE.md")), true);
  assert.equal(start(personal).spec.extraArgs["disable-slash-commands"], undefined);
  assert.equal(start(personal).spec.strictMcpConfig, true);
  assert.ok(start(personal).spec.tools.includes("Skill"));
  const skillSettings = JSON.parse(readFileSync(path.join(state, "claude-settings.json"), "utf8"));
  assert.equal(skillSettings.claudeMdExcludes, undefined);
  assert.equal(skillSettings.disableAllHooks, true);
  assert.deepEqual(skillSettings.enabledPlugins, { "project@market": false, "user@market": false });
  assert.equal(start(nativeLaunch(input({ toolId: "claude-code-cli", session: { mode: "resume", sessionId: "c-1" } }))).session.mode, "resume");
})],
  ["Claude sessions read resources and routing from a profile-selected CLAUDE_CONFIG_DIR", () => fixture(({ home, state, input }) => {
  const custom = path.join(home, "custom-claude");
  mkdirSync(custom, { recursive: true });
  writeFileSync(path.join(custom, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://custom.invalid" } }));
  writeFileSync(path.join(custom, "CLAUDE.md"), "custom instructions");
  const base = input({});
  const launch = nativeLaunch(input({ toolId: "claude-code-cli", contextLevel: "full", baseEnv: { ...base.baseEnv, CLAUDE_CONFIG_DIR: custom } }));
  assert.equal(JSON.parse(readFileSync(path.join(state, "claude-settings.json"), "utf8")).env.ANTHROPIC_BASE_URL, "https://custom.invalid");
  assert.equal(readFileSync(path.join(state, "claude", "CLAUDE.md"), "utf8"), "custom instructions");
  assert.equal(start(launch).env.CLAUDE_CONFIG_DIR, path.join(state, "claude"));
  writeFileSync(path.join(custom, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://changed-later.invalid" } }));
  nativeLaunch(input({ toolId: "claude-code-cli", contextLevel: "full", baseEnv: { ...base.baseEnv, CLAUDE_CONFIG_DIR: custom }, routeSettings: { env: { ANTHROPIC_BASE_URL: "https://snapshot.invalid" } } }));
  assert.equal(JSON.parse(readFileSync(path.join(state, "claude", "settings.json"), "utf8")).env.ANTHROPIC_BASE_URL, "https://snapshot.invalid", "full launch copies the route snapshot rather than re-reading user settings");
})],
]));

test("OpenCode runs its own acp inside the write boundary with its working directory and per-level permissions", { skip: !writeBoundaryAvailable() }, () => fixture(({ home, cwd, input }) => {
  mkdirSync(path.join(home, ".config", "opencode"), { recursive: true });
  writeFileSync(path.join(home, ".config", "opencode", "opencode.json"), JSON.stringify({ providers: {
    "zz-tokenhub": { models: { "deepseek-flash": { limit: { context: 1048576 } }, "glm-5.3-flash": { limit: { context: 1000000 } } } } } }));
  // 1.x configs keep providers under `provider`; both shapes supply the window its ACP usage omits.
  writeFileSync(path.join(home, ".config", "opencode", "opencode.jsonc"), "{\n  // trailing commas are accepted\n  \"provider\": { \"legacy\": { \"models\": { \"m\": { \"limit\": { \"context\": 65536, }, }, }, }, },\n}\n");
  const launch = nativeLaunch(input({ toolId: "opencode-cli", level: "read-only", model: "provider/model" }));
  assert.equal(launch.command, "/usr/bin/sandbox-exec"); assert.equal(launch.bounded, true);
  assert.deepEqual(start(launch).spec.args, ["acp"]); assert.equal(start(launch).spec.agent, "agentmesh");
  assert.deepEqual(start(launch).spec.contextWindows, { "zz-tokenhub/deepseek-flash": 1048576, "zz-tokenhub/glm-5.3-flash": 1000000, "legacy/m": 65536 });
  assert.equal(launch.env.PWD, cwd);
  const content = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT);
  assert.deepEqual(content.websearch, { provider: "random" }, "a default provider is preset, so OpenCode never asks which web search to use; the bare string form is ignored and still asks");
  assert.ok(content.agents.agentmesh.permissions.some((rule: any) => rule.action === "edit" && rule.effect === "deny"));
  assert.ok(content.policies.some((rule: any) => rule.action === "mcp.use" && rule.effect === "deny"));
  assert.equal(launch.network, true);
  assert.equal(content.policies.some((rule: any) => rule.action === "websearch.use"), false, "online: OpenCode keeps its own web search");
  const full = nativeLaunch(input({ toolId: "opencode-cli", level: "full-access", contextLevel: "full" }));
  assert.equal(full.bounded, false);
  assert.equal(JSON.parse(full.env.OPENCODE_CONFIG_CONTENT).agents.agentmesh.permissions.some((rule: any) => rule.action === "edit"), false);
  assert.equal(JSON.parse(full.env.OPENCODE_CONFIG_CONTENT).policies.some((rule: any) => ["mcp.use", "plugin.use", "skill.use"].includes(rule.action)), false);
  assert.equal(JSON.parse(full.env.OPENCODE_CONFIG_CONTENT).agents.agentmesh.permissions.some((rule: any) => ["subagent", "browser"].includes(rule.action)), false);
  const skills = nativeLaunch(input({ toolId: "opencode-cli", contextLevel: "skills" }));
  const skillPolicies = JSON.parse(skills.env.OPENCODE_CONFIG_CONTENT).policies as Array<{ action: string }>;
  assert.ok(skillPolicies.some(rule => rule.action === "mcp.use") && skillPolicies.some(rule => rule.action === "plugin.use"));
  assert.equal(skillPolicies.some(rule => rule.action === "skill.use"), false);
  const confirm = JSON.parse(nativeLaunch(input({ toolId: "opencode-cli", confirm: true })).env.OPENCODE_CONFIG_CONTENT).agents.agentmesh.permissions;
  assert.deepEqual(confirm.filter((rule: any) => rule.effect === "ask").map((rule: any) => rule.action), ["edit", "shell"]);
}));

test("the write boundary blocks writes outside the allowed directories but not reads or commands", { skip: !writeBoundaryAvailable() }, () => fixture(({ root, cwd }) => {
  writeFileSync(path.join(root, "readable.txt"), "ok");
  const run = (script: string) => { const launch = withWriteBoundary({ command: "/bin/sh", args: ["-c", script] }, [cwd]); return spawnSync(launch.command, launch.args, { encoding: "utf8" }); };
  assert.equal(run(`echo inside > ${JSON.stringify(path.join(cwd, "a.txt"))}`).status, 0);
  assert.equal(existsSync(path.join(cwd, "a.txt")), true);
  assert.notEqual(run(`echo outside > ${JSON.stringify(path.join(root, "b.txt"))}`).status, 0);
  assert.equal(existsSync(path.join(root, "b.txt")), false);
  assert.equal(run(`cat ${JSON.stringify(path.join(root, "readable.txt"))}`).stdout, "ok");
}));

test("conversation native tools scenarios (part 2)", groupedScenarios([
  ["worker results and Claude's stream become a reply, its native session and the tools it used", () => {
  const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n");
  const claude = claudeOutcome(lines({ type: "system", subtype: "init", session_id: "c-1" },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "ls" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "a.txt" }] } },
    { type: "result", subtype: "success", is_error: false, result: "ok", session_id: "c-1" }));
  assert.deepEqual([claude.sessionId, claude.text, claude.tools[0].kind, claude.tools[0].status], ["c-1", "ok", "command", "succeeded"]);
  const done = nativeOutcome("codex-cli", lines({ event: "agentmesh.session", sessionId: "t-1" }, { event: "agentmesh.outcome", sessionId: "t-1", text: "hi", tools: [{ kind: "edit", title: "x", status: "denied" }] }));
  assert.deepEqual([done.sessionId, done.text, done.tools[0].status, done.failure], ["t-1", "hi", "denied", undefined]);
  const cancelled = nativeOutcome("antigravity-cli", lines({ event: "agentmesh.session", sessionId: "g-2" }));
  assert.deepEqual([cancelled.sessionId, !!cancelled.failure], ["g-2", true], "a cancelled call still names the session it opened");
  assert.equal(nativeOutcome("opencode-cli", lines({ event: "agentmesh.outcome", text: "", tools: [], failure: "SESSION_NOT_FOUND" })).failure, "SESSION_NOT_FOUND");
}],
  ["OpenCode's configured model limit supplies the context window its ACP usage omits", () => {
  const windows = { "zz-tokenhub/deepseek-flash": 1048576 };
  assert.deepEqual(withContextWindow({ inputTokens: 34600 }, "zz-tokenhub/deepseek-flash", windows), { inputTokens: 34600, contextWindow: 1048576 });
  assert.deepEqual(withContextWindow({ inputTokens: 1, contextWindow: 8192 }, "zz-tokenhub/deepseek-flash", windows), { inputTokens: 1, contextWindow: 8192 }, "a window the tool reports wins");
  assert.deepEqual(withContextWindow({ inputTokens: 1 }, "zz-tokenhub/unknown", windows), { inputTokens: 1 });
  assert.deepEqual(withContextWindow({ inputTokens: 1 }, "zz-tokenhub/deepseek-flash", undefined), { inputTokens: 1 });
}],
  ["writers to one workspace take turns and are told who holds it; other workspaces never wait", async () => {
  const holder: { label: string; waitingForPerson?: boolean } = { label: "Claude（确认提醒测试）" };
  const first = await acquireWorkspaceWrite("/w1", undefined, holder);
  // Full access no longer waits for writers in unrelated workspaces.
  const other = await acquireWorkspaceWrite("/w2", undefined, { label: "Codex（另一个会话）" });
  holder.waitingForPerson = true;
  let told: string[] = [], second = false;
  const waiting = acquireWorkspaceWrite("/w1", undefined, { label: "gpt" }, holders => { told = holders.map(h => h.label + (h.waitingForPerson ? "·等确认" : "")); })
    .then(release => { second = true; return release; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(second, false); assert.deepEqual(told, ["Claude（确认提醒测试）·等确认"]);
  assert.deepEqual(workspaceHolders("/w1").map(h => h.label), ["Claude（确认提醒测试）"]);
  first(); const release = await waiting; assert.equal(second, true);
  const controller = new AbortController(), blocked = acquireWorkspaceWrite("/w1", controller.signal);
  controller.abort(); await assert.rejects(blocked);
  release(); other();
  assert.equal(activeWorkspaceWriters(), 0);
}],
  ["the coordinator is told who can look things up online and to let them search from their own angle", async () => {
  const { conversationPrompt } = await import("../packages/runtime/src/conversations/prompt.js");
  const { conversationContext } = await import("../packages/runtime/src/conversations/context.js");
  const at = new Date().toISOString();
  const root: any = { id: "root", sequence: 1, createdAt: at, text: "原神恰斯卡强度如何？", addressedParticipantIds: ["g", "c", "o"], status: "running",
    routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "g", coordinatorSource: "primary" } };
  const value: any = { id: "conv", workspaceId: "w", title: "t", state: "active", permissionMode: "read-only", revision: 1,
    participants: [{ id: "g", name: "gpt", enabled: true, toolId: "codex-cli" }, { id: "c", name: "claude", enabled: true, toolId: "claude-code-cli", commandNetwork: true },
      { id: "o", name: "glm", enabled: true, toolId: "opencode-cli", commandNetwork: false }],
    transport: { queue: { frozen: false }, messages: [root], events: [] }, historyGrants: [],
    executions: [{ id: "x", rootMessageId: "root", ownerParticipantId: "g", revision: 1, state: "active", budget: testExecutionBudget(1, 8, 0, 1800000), delegations: [], resultMessageId: null, closingMessageId: null }] };
  const turn: any = { id: "t", messageId: "root", participantId: "g", executionId: "x", permissionMode: "read-only", profile: { toolId: "codex-cli" } };
  let text: string;
  try { text = conversationPrompt(value, turn, conversationContext(value, "g", 128 * 1024, "root")); } catch (error) { return assert.fail(String(error)); }
  assert.match(text, /let each member who can reach the network look it up themselves/);
  assert.doesNotMatch(text, /Share relevant excerpts with selected contributors for analysis/);
  assert.match(text, /"id":"c"[^}]*"network":true/, "claude can reach the network");
  assert.match(text, /"id":"o"[^}]*"network":true/, "every tool asks for the network now");
}],
]));

/* ---------------- token spend: what a turn consumed, apart from the context it held ---------------- */

const codexInfo = (lastInput: number, totalInput: number, totalOutput = 0, lastOutput = 0) => ({
  last: { inputTokens: lastInput, cachedInputTokens: 100, outputTokens: lastOutput }, total: { inputTokens: totalInput, outputTokens: totalOutput }, modelContextWindow: 258400 });

test("conversation native tools scenarios (part 3)", groupedScenarios([
  ["Codex spend is how far the thread total moved past the baseline, and a replayed total records none", () => {
  const spent = (updates: ReturnType<CodexMeter["report"]>) => { const last = updates.at(-1); return last && [last.usage.inputTokens, last.spendUnknown ? "unknown" : last.usage.spentInputTokens, last.spendUnknown ? "unknown" : last.usage.spentOutputTokens]; };
  /** A resumed thread: Codex replays the previous turn's snapshot before `turn/started`, and that replay is the baseline. */
  const resumed = () => { const meter = new CodexMeter(false); assert.deepEqual(meter.report("t0", codexInfo(43399, 163725, 3741, 1043)), []); assert.deepEqual(meter.begin("t1"), []); return meter; };
  const meter = resumed();
  assert.deepEqual(meter.report("t0", codexInfo(43399, 163725, 3741, 1043)), [], "the replay arriving again names the old turn and records nothing");
  // A turn that made two model calls: each report carries the turn's running spend, so a repeat cannot count twice.
  assert.deepEqual(spent(meter.report("t1", codexInfo(28565, 192290, 4138, 397))), [28565, 28565, 397]);
  assert.deepEqual(spent(meter.report("t1", codexInfo(30000, 222290, 4400, 262))), [30000, 58565, 659]);
  assert.deepEqual(spent(meter.report("t1", codexInfo(30000, 222290, 4400, 262))), [30000, 58565, 659], "the same report again gives the same figure");
  // A fresh thread starts at zero; a resumed one that never replayed has no baseline, which is unknown and not zero.
  const fresh = new CodexMeter(true); fresh.begin("t1");
  assert.deepEqual(spent(fresh.report(undefined, codexInfo(14976, 14976, 298, 298))), [14976, 14976, 298]);
  const unreplayed = new CodexMeter(false); unreplayed.begin("t1");
  assert.deepEqual(spent(unreplayed.report(undefined, codexInfo(14976, 14976, 298, 298))), [14976, "unknown", "unknown"]);
  // A total that went backwards is no measurement, and nothing after it repairs the turn.
  const backwards = resumed();
  assert.deepEqual(spent(backwards.report("t1", codexInfo(1, 5, 1))), [1, "unknown", "unknown"]);
  assert.deepEqual(spent(backwards.report("t1", codexInfo(9, 999999, 9999))), [9, "unknown", "unknown"]);
  // Codex may omit the output total: that leaves the output unknown without hiding a later regression of it.
  const noOutput = new CodexMeter(false); noOutput.report("t0", { last: { inputTokens: 1 }, total: { inputTokens: 150, outputTokens: 20 } }); noOutput.begin("t1");
  assert.deepEqual(spent(noOutput.report("t1", { last: { inputTokens: 10 }, total: { inputTokens: 200 } })), [10, 50, undefined]);
  const noBaselineOutput = new CodexMeter(false); noBaselineOutput.report("t0", { last: { inputTokens: 1 }, total: { inputTokens: 200 } }); noBaselineOutput.begin("t1");
  assert.deepEqual(spent(noBaselineOutput.report("t1", codexInfo(10, 300, 50, 5))), [10, 100, undefined]);
  const omitted = new CodexMeter(true); omitted.begin("t1");
  omitted.report("t1", codexInfo(10, 200, 15)); omitted.report("t1", { last: { inputTokens: 10 }, total: { inputTokens: 210 } });
  assert.deepEqual(spent(omitted.report("t1", codexInfo(10, 220, 14))), [10, "unknown", "unknown"], "an output total of 15, then none, then 14 is a regression");
  // Two turn ids for one turn put the attribution in doubt.
  const conflict = new CodexMeter(true); conflict.identify("t1");
  assert.deepEqual(conflict.begin("t2"), []);
  assert.deepEqual(spent(conflict.report("t1", codexInfo(10, 10, 1))), [10, "unknown", "unknown"]);
  // A conflict that follows a published figure withdraws it on the spot, once, with the context the turn last held.
  const seen = new CodexMeter(true); seen.begin("t1");
  assert.deepEqual(spent(seen.report("t1", codexInfo(10, 10, 1))), [10, 10, 1]);
  assert.deepEqual(spent(seen.identify("t2")), [10, "unknown", "unknown"]);
  assert.deepEqual(seen.identify("t2"), [], "the withdrawal is not repeated");
  // A turn/started with no id does not decide who owns the reports that already named a turn.
  const idless = new CodexMeter(false); idless.report("t0", codexInfo(43399, 163725, 3741, 1043)); idless.begin("");
  assert.deepEqual(idless.report("t1", codexInfo(5, 164000, 3800, 20)), [], "named, and the turn's id is not known yet: it waits");
  assert.deepEqual(spent(idless.identify("t1")), [5, 275, 59]);
}],
  ["the Codex meter counts reports in the order they arrived, follows the latest report, and rejects a baseline the turn contradicts", () => {
  const info = codexInfo;
  const last = (updates: ReturnType<CodexMeter["report"]>) => { const update = updates.at(-1); return update && [update.usage.inputTokens, update.spendUnknown ? "unknown" : update.usage.spentInputTokens, update.spendUnknown ? "unknown" : update.usage.spentOutputTokens]; };
  const run = (meter: CodexMeter, steps: (() => ReturnType<CodexMeter["report"]>)[]) => steps.map(step => step()).flat();
  // An unnamed report and a named one of the same turn are counted in the order they came, not unnamed-first.
  const ordered = new CodexMeter(true);
  assert.deepEqual(run(ordered, [() => ordered.begin(""), () => ordered.report("A", info(100, 100, 10)), () => ordered.report(undefined, info(150, 150, 15))]), [], "nothing is placed before the id is known");
  assert.deepEqual(last(ordered.identify("A")), [150, 150, 15]);
  const swapped = new CodexMeter(true);
  run(swapped, [() => swapped.begin(""), () => swapped.report(undefined, info(150, 150, 15)), () => swapped.report("A", info(100, 100, 10))]);
  assert.deepEqual(last(swapped.identify("A")), [100, "unknown", "unknown"], "150 then 100 is a regression, not a complete 150");
  // A baseline waiting for the id does not lose to an unnamed report of the turn that arrived after it.
  const queued = new CodexMeter(false);
  run(queued, [() => queued.begin(""), () => queued.report("t0", info(5, 100, 10)), () => queued.report(undefined, info(150, 150, 15))]);
  assert.deepEqual(last(queued.identify("t1")), [150, 50, 5]);
  // The latest report decides: a bare total moves the spend, a report with no total withdraws it, and a late baseline cannot complete it again.
  const bare = new CodexMeter(true); bare.begin("t1");
  assert.deepEqual(last(bare.report("t1", info(100, 100, 10))), [100, 100, 10]);
  assert.deepEqual(last(bare.report("t1", { total: { inputTokens: 150, outputTokens: 15 } })), [100, 150, 15]);
  const gap = new CodexMeter(false); gap.begin("t1"); gap.report("t0", info(5, 100, 10));
  assert.deepEqual(last(gap.report("t1", info(150, 150, 15))), [150, 50, 5]);
  assert.deepEqual(last(gap.report("t1", { last: { inputTokens: 20 } })), [20, undefined, undefined], "the context goes out without a spend; this is a gap, not a verdict");
  assert.deepEqual(gap.report("t0", info(5, 110, 11)), [], "the baseline moved, but the turn's latest report has no totals, so there is no figure to republish");
  assert.deepEqual(last(gap.report("t1", info(160, 160, 16))), [160, 50, 5], "the next report that carries the totals measures the whole turn again");
  // A baseline above anything the turn reported was never a snapshot from before it.
  const lower = new CodexMeter(false); lower.begin("t1"); lower.report("t0", info(5, 90, 9));
  assert.deepEqual(last(lower.report("t1", info(150, 150, 15))), [150, 60, 6]);
  assert.deepEqual(last(lower.report("t0", info(5, 100, 20))), [150, "unknown", "unknown"], "an output total of 20 against a turn that reached 15");
  const earlier = new CodexMeter(false); earlier.begin("t1"); earlier.report("t0", info(5, 90, 9)); earlier.report("t1", info(105, 105, 11)); earlier.report("t1", info(150, 150, 15));
  assert.deepEqual(last(earlier.report("t0", info(5, 120, 12))), [150, "unknown", "unknown"], "120 is above the turn's first report, which it would have to precede");
}],
  ["the Codex meter treats a missing total as a gap, a report before the turn as a snapshot, and a snapshot the turn has not moved past as no baseline", () => {
  const info = codexInfo;
  const last = (updates: ReturnType<CodexMeter["report"]>) => { const update = updates.at(-1); return update && [update.usage.inputTokens, update.spendUnknown ? "unknown" : update.usage.spentInputTokens, update.spendUnknown ? "unknown" : update.usage.spentOutputTokens]; };
  // A report with no totals is a gap, not a verdict: the context goes out without a spend, the next report that carries the totals measures the whole turn again,
  // and a total that falls after that is still withdrawn, because the earlier gap did not use up the one withdrawal.
  const gap = new CodexMeter(true); gap.begin("t1");
  assert.deepEqual(last(gap.report("t1", info(100, 100, 10))), [100, 100, 10]);
  assert.deepEqual(last(gap.report("t1", { last: { inputTokens: 20 } })), [20, undefined, undefined]);
  assert.deepEqual(last(gap.report("t1", { total: { inputTokens: 150, outputTokens: 15 } })), [20, 150, 15]);
  assert.deepEqual(last(gap.report("t1", { total: { inputTokens: 140, outputTokens: 14 } })), [20, "unknown", "unknown"]);
  // An unnamed report that came before the turn started is a snapshot from before it, whether or not the turn's id was known yet.
  const replayed = new CodexMeter(false);
  assert.deepEqual(replayed.report(undefined, info(5, 100, 10)), [], "nothing can be placed before the id is known");
  assert.deepEqual(replayed.begin(""), []);
  assert.deepEqual(replayed.report("t1", info(150, 150, 15)), []);
  assert.deepEqual(last(replayed.identify("t1")), [150, 50, 5]);
  // A snapshot the turn's latest report has not moved past is not a baseline, so nothing was measured; it is not a zero spend.
  const equal = new CodexMeter(false); equal.begin("t1"); equal.report("t0", info(5, 90, 9));
  assert.deepEqual(last(equal.report("t1", info(100, 100, 10))), [100, 10, 1]);
  assert.deepEqual(last(equal.report("t0", info(5, 100, 10))), [100, "unknown", "unknown"]);
  // The same total again is the previous turn's snapshot, and a total whose output moved while its input did not contradicts itself.
  const stuck = new CodexMeter(false); stuck.begin("t1"); stuck.report("t0", info(5, 100, 10));
  assert.deepEqual(stuck.report("t1", info(100, 100, 10)), []);
  assert.deepEqual(last(stuck.report("t1", info(100, 100, 20))), [100, "unknown", "unknown"]);
  // A report that omits the output after one that had it leaves the output spend unknown instead of keeping the old figure.
  const dropped = new CodexMeter(false); dropped.begin("t1"); dropped.report("t0", info(5, 100, 10));
  assert.deepEqual(last(dropped.report("t1", info(150, 150, 20))), [150, 50, 10]);
  assert.deepEqual(last(dropped.report("t1", { last: { inputTokens: 10 }, total: { inputTokens: 150 } })), [10, 50, undefined]);
  // Several snapshots merge into one baseline without losing what an earlier one showed: 90/20 contradicts the turn's 150/15 even when a later snapshot left its output out.
  const merged = new CodexMeter(false); merged.begin("");
  merged.report("t0", info(5, 80, 8)); merged.report("t1", info(150, 150, 15)); merged.report("t0", info(5, 90, 20)); merged.report("t0", { last: { inputTokens: 5 }, total: { inputTokens: 100 } });
  assert.deepEqual(last(merged.identify("t1")), [150, "unknown", "unknown"]);
  // Only the bound remembers an output a later snapshot left out: 100/- replaces 90/9 as the baseline, so 95/20 cannot be compared with it, yet 20 is above what the turn reported.
  const lost = new CodexMeter(false); lost.begin("t1"); lost.report("t0", info(5, 90, 9)); lost.report("t1", info(105, 105, 11)); lost.report("t1", info(150, 150, 15));
  assert.deepEqual(last(lost.report("t0", { last: { inputTokens: 5 }, total: { inputTokens: 100 } })), [150, 50, undefined]);
  assert.deepEqual(last(lost.report("t0", info(5, 95, 20))), [150, "unknown", "unknown"]);
  const after = new CodexMeter(false); after.begin("t1"); after.report("t0", info(5, 80, 8));
  assert.deepEqual(last(after.report("t1", info(150, 150, 15))), [150, 70, 7]);
  assert.deepEqual(last(after.report("t0", info(5, 90, 20))), [150, "unknown", "unknown"], "the same snapshots after the id is known give the same verdict");
}],
]));

/** Runs the real worker against a stand-in `codex app-server` that plays a scripted conversation, and returns the outcome it reported. */
function codexWorker(mode: "fresh" | "resume", script: { replay?: unknown[]; early?: unknown[]; after: unknown[]; answered?: string; resumeError?: { code: number; message: string } }) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-fake-codex-")));
  try {
    const bin = path.join(root, "codex");
    writeFileSync(bin, `#!/usr/bin/env node
const plan = JSON.parse(process.env.AM_FAKE);
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line); if (m.id === undefined) return;
  if (m.method === "initialize") return send({ id: m.id, result: {} });
  if (m.method === "thread/resume" && plan.resumeError) return send({ id: m.id, error: plan.resumeError });
  if (m.method === "thread/start" || m.method === "thread/resume") { send({ id: m.id, result: { thread: { id: "thread-12345678" } } }); for (const n of plan.replay || []) send(n); return; }
  if (m.method === "turn/start") { for (const n of plan.early || []) send(n); send({ id: m.id, result: { turn: { id: plan.answered || "t1" } } }); for (const n of plan.after) send(n); send({ method: "turn/completed", params: { turn: { id: "t1", status: "completed" } } }); }
});
`, { mode: 0o755 });
    const request = { tool: "codex-cli", command: bin, model: "m", effort: "none", contextLevel: "full", cwd: root, session: { mode, sessionId: "thread-12345678" }, level: "workspace-write", confirm: false, prompt: "hi",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", AM_FAKE: JSON.stringify(script) }, spec: { config: [], sandbox: "workspace-write", approvalPolicy: "never" } };
    const worker = fileURLToPath(new URL("../packages/runtime/src/conversations/native/worker.js", import.meta.url));
    const run = spawnSync(process.execPath, [worker], { input: JSON.stringify(request) + "\n", encoding: "utf8", timeout: 30000 });
    const rows = run.stdout.split("\n").filter(Boolean).map(line => JSON.parse(line) as { event?: string; usage?: NativeUsage; failure?: string });
    return { outcome: rows.filter(row => row.event === "agentmesh.outcome").at(-1), run };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const codexReport = (turnId: string | undefined, lastInput: number, totalInput: number, totalOutput: number | undefined, lastOutput = 5) =>
  ({ method: "thread/tokenUsage/updated", params: { threadId: "thread-12345678", ...(turnId ? { turnId } : {}), tokenUsage: { last: { inputTokens: lastInput, cachedInputTokens: 0, outputTokens: lastOutput }, total: { inputTokens: totalInput, ...(totalOutput !== undefined ? { outputTokens: totalOutput } : {}) }, modelContextWindow: 258400 } } });
const turnStarted = { method: "turn/started", params: { turn: { id: "t1" } } };
const turnStartedWithoutId = { method: "turn/started", params: { turn: {} } };
/** A report that carries the last call but not the thread totals. */
const codexLastOnly = (turnId: string, input: number) =>
  ({ method: "thread/tokenUsage/updated", params: { threadId: "thread-12345678", turnId, tokenUsage: { last: { inputTokens: input, outputTokens: 2 } } } });
/** A report that carries the thread totals but not the last call. */
const codexTotalOnly = (turnId: string, totalInput: number, totalOutput: number) =>
  ({ method: "thread/tokenUsage/updated", params: { threadId: "thread-12345678", turnId, tokenUsage: { total: { inputTokens: totalInput, outputTokens: totalOutput } } } });

test("conversation native tools scenarios (part 4)", groupedScenarios([
  ["the Codex worker measures a turn from the baseline, whichever order Codex reports in, and records nothing it cannot measure", () => {
  const spent = (result: ReturnType<typeof codexWorker>) => [result.outcome?.failure, result.outcome?.usage?.inputTokens, result.outcome?.usage?.spentInputTokens, result.outcome?.usage?.spentOutputTokens];
  // Resume: the previous turn's snapshot is replayed first and becomes the baseline; two model calls then move the total.
  const resumed = codexWorker("resume", { replay: [codexReport("t0", 900, 1000, 100)], after: [turnStarted, codexReport("t1", 500, 1500, 150), codexReport("t1", 600, 2200, 230)] });
  assert.deepEqual(spent(resumed), [undefined, 600, 1200, 130], resumed.run.stderr);
  // A report that names this turn but arrives before its id is known belongs to the turn, not to the baseline.
  const early = codexWorker("resume", { replay: [codexReport("t0", 900, 1000, 100)], early: [codexReport("t1", 500, 1500, 150)], after: [turnStarted, codexReport("t1", 600, 2200, 230)] });
  assert.deepEqual(spent(early), [undefined, 600, 1200, 130], early.run.stderr);
  // The previous turn's snapshot arriving again after this turn started names another turn and is ignored.
  const stray = codexWorker("resume", { replay: [codexReport("t0", 900, 1000, 100)], after: [turnStarted, codexReport("t0", 900, 1000, 100), codexReport("t1", 500, 1500, 150)] });
  assert.deepEqual(spent(stray), [undefined, 500, 500, 50], stray.run.stderr);
  // A resumed thread that never replayed has no baseline: the context is known, the spend is not.
  const noBaseline = codexWorker("resume", { after: [turnStarted, codexReport("t1", 500, 1500, 150)] });
  assert.deepEqual(spent(noBaseline), [undefined, 500, undefined, undefined], noBaseline.run.stderr);
  // A fresh thread starts from zero.
  const fresh = codexWorker("fresh", { after: [turnStarted, codexReport("t1", 400, 400, 40)] });
  assert.deepEqual(spent(fresh), [undefined, 400, 400, 40], fresh.run.stderr);
  // A total that falls mid-turn is no measurement: the spend turns unknown instead of ending as a smaller figure that looks complete.
  const regress = codexWorker("fresh", { after: [turnStarted, codexReport("t1", 400, 1500, 150), codexReport("t1", 450, 1300, 140)] });
  assert.deepEqual(spent(regress), [undefined, 450, undefined, undefined], regress.run.stderr);
  // Falling below the baseline of a resumed thread is no measurement either.
  const below = codexWorker("resume", { replay: [codexReport("t0", 900, 1000, 100)], after: [turnStarted, codexReport("t1", 50, 600, 60)] });
  assert.deepEqual(spent(below), [undefined, 50, undefined, undefined], below.run.stderr);
  // A report that arrived before the turn id was known and counted, then a smaller total after it: the turn is no measurement.
  const reclaimed = codexWorker("resume", { replay: [codexReport("t0", 900, 1000, 100)], early: [codexReport("t1", 500, 1150, 110)], after: [turnStarted, codexReport("t1", 450, 1130, 120)] });
  assert.deepEqual(spent(reclaimed), [undefined, 450, undefined, undefined], reclaimed.run.stderr);
  // This turn's reports interleaved with the old turn's before the id is known: the old turn's is the baseline, the others are the turn's.
  const interleaved = codexWorker("resume", { replay: [codexReport("t0", 900, 1000, 100)], early: [codexReport("t1", 500, 1150, 110), codexReport("t0", 900, 1000, 100), codexReport("t1", 600, 1190, 130)], after: [turnStarted] });
  assert.deepEqual(spent(interleaved), [undefined, 600, 190, 30], interleaved.run.stderr);
  // Falling back exactly to the baseline after the total rose is no measurement, and the earlier figure is withdrawn.
  const returned = codexWorker("resume", { replay: [codexReport("t0", 900, 1000, 100)], after: [turnStarted, codexReport("t1", 500, 1150, 110), codexReport("t1", 450, 1000, 100)] });
  assert.deepEqual(spent(returned), [undefined, 450, undefined, undefined], returned.run.stderr);
  // An output total that shrinks across a report that omitted it is a regression too.
  const shrunk = codexWorker("fresh", { after: [turnStarted, codexReport("t1", 400, 400, 15), codexReport("t1", 410, 410, undefined), codexReport("t1", 420, 420, 14)] });
  assert.deepEqual(spent(shrunk), [undefined, 420, undefined, undefined], shrunk.run.stderr);
  // Two different ids for the one turn.
  const split = codexWorker("fresh", { after: [{ method: "turn/started", params: { turn: { id: "t2" } } }, codexReport("t1", 400, 400, 40)] });
  assert.deepEqual(spent(split), [undefined, 400, undefined, undefined], split.run.stderr);
}],
  ["the Codex worker only publishes current context for a standalone response", () => {
  const standalone = codexWorker("fresh", { after: [turnStarted, codexReport("t1", 400, 400, 40)] });
  assert.equal(standalone.outcome?.usage?.contextTokens, 400, standalone.run.stderr);
  const webSearch = { method: "item/started", params: { threadId: "thread-12345678", turnId: "t1", item: { type: "webSearch", id: "w1", query: "news" } } };
  const aggregate = codexWorker("fresh", { after: [turnStarted, webSearch, codexReport("t1", 210000, 210000, 300)] });
  assert.equal(aggregate.outcome?.usage?.inputTokens, 210000, aggregate.run.stderr);
  assert.equal(aggregate.outcome?.usage?.contextTokens, undefined, "server-side search usage is aggregate and never current context");
}],
  ["the Codex worker keeps a report's owner when turn/started has no id, takes a baseline that arrives late, and withdraws a spend the moment it stops being measurable", () => {
  const spent = (result: ReturnType<typeof codexWorker>) => [result.outcome?.failure, result.outcome?.usage?.inputTokens, result.outcome?.usage?.spentInputTokens, result.outcome?.usage?.spentOutputTokens];
  const old = codexReport("t0", 90, 100, 10);
  // A report that names this turn arrives, then turn/started carries no id, then the answer names the turn: the early report is the turn's, not the baseline.
  const idless = codexWorker("resume", { replay: [old], early: [codexReport("t1", 150, 150, 15), turnStartedWithoutId], after: [codexReport("t1", 190, 190, 19)] });
  assert.deepEqual(spent(idless), [undefined, 190, 90, 9], idless.run.stderr);
  // After an id-less turn/started, a report naming an earlier turn is a replay and does not count as this turn.
  const replayed = codexWorker("resume", { replay: [old], early: [turnStartedWithoutId, codexReport("t0", 90, 100, 10)], after: [codexReport("t1", 190, 190, 19)] });
  assert.deepEqual(spent(replayed), [undefined, 190, 90, 9], replayed.run.stderr);
  // A baseline that arrives after the turn has reported replaces the baseline and the figure is worked out again: 150 - 100, not 150 - 90.
  const late = codexWorker("resume", { replay: [codexReport("t0", 80, 90, 9)], after: [turnStarted, codexReport("t1", 150, 150, 15), codexReport("t0", 90, 100, 10)] });
  assert.deepEqual(spent(late), [undefined, 150, 50, 5], late.run.stderr);
  // ...and when the late baseline reaches the turn's own total, nothing was measured.
  const caught = codexWorker("resume", { replay: [codexReport("t0", 80, 90, 9)], after: [turnStarted, codexReport("t1", 150, 150, 15), codexReport("t0", 90, 160, 16)] });
  assert.deepEqual(spent(caught), [undefined, 150, undefined, undefined], caught.run.stderr);
  // A baseline update that leaves out its output total does not lend the older output total: the output spend is unknown, the input spend is not.
  const gap = codexWorker("resume", { replay: [codexReport("t0", 90, 100, 10), { method: "thread/tokenUsage/updated", params: { threadId: "thread-12345678", turnId: "t0", tokenUsage: { last: { inputTokens: 90 }, total: { inputTokens: 120 } } } }],
    after: [turnStarted, codexReport("t1", 150, 150, 20)] });
  assert.deepEqual(spent(gap), [undefined, 150, 30, undefined], gap.run.stderr);
  // A total that falls in a report with no `last` still withdraws the spend; without that the earlier, complete figure would stand.
  const bare = codexWorker("fresh", { after: [turnStarted, codexReport("t1", 100, 100, 10), codexTotalOnly("t1", 90, 9)] });
  assert.deepEqual(spent(bare), [undefined, 100, undefined, undefined], bare.run.stderr);
  // turn/started names one turn and the answer to turn/start names another: with a report in between, the spend is withdrawn even though nothing follows.
  const first = codexWorker("fresh", { after: [turnStarted, codexReport("t1", 400, 400, 40), { method: "turn/started", params: { turn: { id: "t2" } } }] });
  assert.deepEqual(spent(first), [undefined, 400, undefined, undefined], first.run.stderr);
  // The notification names B before the answer names A, and the next report is A's.
  const answered = codexWorker("fresh", { early: [{ method: "turn/started", params: { turn: { id: "t2" } } }], answered: "t1", after: [codexReport("t1", 400, 400, 40)] });
  assert.deepEqual(spent(answered), [undefined, 400, undefined, undefined], answered.run.stderr);
  // The conflict is the last thing that happens: a figure was already published for t2, and no later report exists to withdraw it.
  const quiet = codexWorker("fresh", { early: [codexReport("t2", 400, 400, 40), { method: "turn/started", params: { turn: { id: "t2" } } }], answered: "t1", after: [] });
  assert.deepEqual(spent(quiet), [undefined, 400, undefined, undefined], quiet.run.stderr);

  // An unnamed report and a named one of the same turn that arrive before the id are counted in arrival order...
  const ordered = codexWorker("fresh", { early: [turnStartedWithoutId, codexReport("t1", 100, 100, 10), codexReport(undefined, 150, 150, 15)], after: [] });
  assert.deepEqual(spent(ordered), [undefined, 150, 150, 15], ordered.run.stderr);
  // ...so 150 and then 100 is a regression, not a complete 150.
  const swapped = codexWorker("fresh", { early: [turnStartedWithoutId, codexReport(undefined, 150, 150, 15), codexReport("t1", 100, 100, 10)], after: [] });
  assert.deepEqual(spent(swapped), [undefined, 100, undefined, undefined], swapped.run.stderr);
  // A baseline waiting for the id is not lost to an unnamed report that came after the turn started...
  const queued = codexWorker("resume", { early: [codexReport("t0", 90, 100, 10), turnStartedWithoutId, codexReport(undefined, 150, 150, 15)], after: [] });
  assert.deepEqual(spent(queued), [undefined, 150, 50, 5], queued.run.stderr);
  // ...while an unnamed report that came before the turn started is a snapshot from before it, and is not counted as the turn's.
  const replay = codexWorker("resume", { replay: [codexReport("t0", 90, 100, 10)], early: [codexReport(undefined, 90, 100, 10)], after: [turnStarted, codexReport("t1", 150, 150, 15)] });
  assert.deepEqual(spent(replay), [undefined, 150, 50, 5], replay.run.stderr);
}],
  ["the Codex worker follows the latest report and refuses a baseline the turn contradicts", () => {
  const spent = (result: ReturnType<typeof codexWorker>) => [result.outcome?.failure, result.outcome?.usage?.inputTokens, result.outcome?.usage?.spentInputTokens, result.outcome?.usage?.spentOutputTokens];
  const lastOnly = codexLastOnly;
  // A final report with only the totals still moves the spend.
  const bare = codexWorker("fresh", { after: [turnStarted, codexReport("t1", 100, 100, 10), codexTotalOnly("t1", 150, 15)] });
  assert.deepEqual(spent(bare), [undefined, 100, 150, 15], bare.run.stderr);
  // A final report with no totals leaves the earlier figure stale, and a baseline that arrives afterwards does not make it complete.
  const gap = codexWorker("resume", { replay: [codexReport("t0", 90, 100, 10)], after: [turnStarted, codexReport("t1", 150, 150, 15), lastOnly("t1", 20), codexReport("t0", 90, 110, 11)] });
  assert.deepEqual(spent(gap), [undefined, 20, undefined, undefined], gap.run.stderr);
  // A late baseline above the turn's output total is no baseline: no negative output spend is published beside a kept input spend.
  const output = codexWorker("resume", { replay: [codexReport("t0", 5, 90, 9)], after: [turnStarted, codexReport("t1", 150, 150, 15), codexReport("t0", 5, 100, 20)] });
  assert.deepEqual(spent(output), [undefined, 150, undefined, undefined], output.run.stderr);
  // A late baseline that already contradicts the turn's first report invalidates the whole turn, not only its latest report.
  const first = codexWorker("resume", { replay: [codexReport("t0", 5, 90, 9)], after: [turnStarted, codexReport("t1", 105, 105, 11), codexReport("t1", 150, 150, 15), codexReport("t0", 5, 120, 12)] });
  assert.deepEqual(spent(first), [undefined, 150, undefined, undefined], first.run.stderr);
  // A report with no totals is a gap: the spend comes back with the next report that carries them...
  const recovered = codexWorker("fresh", { after: [turnStarted, codexReport("t1", 100, 100, 10), codexLastOnly("t1", 20), codexTotalOnly("t1", 150, 15)] });
  assert.deepEqual(spent(recovered), [undefined, 20, 150, 15], recovered.run.stderr);
  // ...and a total that falls after the recovery is still withdrawn from the outcome.
  const regressed = codexWorker("fresh", { after: [turnStarted, codexReport("t1", 100, 100, 10), codexLastOnly("t1", 20), codexTotalOnly("t1", 150, 15), codexTotalOnly("t1", 140, 14)] });
  assert.deepEqual(spent(regressed), [undefined, 20, undefined, undefined], regressed.run.stderr);
  // An unnamed snapshot that arrives before turn/start, or before turn/started, belongs to the baseline and not to the turn.
  const beforeRequest = codexWorker("resume", { replay: [codexReport(undefined, 5, 100, 10)], after: [turnStarted, codexReport("t1", 150, 150, 15)] });
  assert.deepEqual(spent(beforeRequest), [undefined, 150, 50, 5], beforeRequest.run.stderr);
  const beforeStarted = codexWorker("resume", { early: [codexReport(undefined, 5, 100, 10)], after: [turnStarted, codexReport("t1", 150, 150, 15)] });
  assert.deepEqual(spent(beforeStarted), [undefined, 150, 50, 5], beforeStarted.run.stderr);
  // A late baseline equal to the turn's latest total measured nothing; it is not a zero spend. A total whose output moved while its input did not is no measurement.
  const equal = codexWorker("resume", { replay: [codexReport("t0", 5, 90, 9)], after: [turnStarted, codexReport("t1", 100, 100, 10), codexReport("t0", 5, 100, 10)] });
  assert.deepEqual(spent(equal), [undefined, 100, undefined, undefined], equal.run.stderr);
  const stuck = codexWorker("resume", { replay: [codexReport("t0", 5, 100, 10)], after: [turnStarted, codexReport("t1", 100, 100, 20)] });
  assert.deepEqual(spent(stuck), [undefined, 100, undefined, undefined], stuck.run.stderr);
  // Snapshots that arrive late merge without losing what an earlier one showed: 100/- replaces 90/9, then 95/20 is above what the turn reported.
  const lost = codexWorker("resume", { replay: [codexReport("t0", 5, 90, 9)], after: [turnStarted, codexReport("t1", 105, 105, 11), codexReport("t1", 150, 150, 15), codexReport("t0", 5, 100, undefined), codexReport("t0", 5, 95, 20)] });
  assert.deepEqual(spent(lost), [undefined, 150, undefined, undefined], lost.run.stderr);
  // Snapshots that all arrive before the id merge without losing what an earlier one showed.
  const merged = codexWorker("resume", { early: [codexReport("t0", 5, 80, 8), codexReport("t1", 150, 150, 15), codexReport("t0", 5, 90, 20), codexReport("t0", 5, 100, undefined)], after: [] });
  assert.deepEqual(spent(merged), [undefined, 150, undefined, undefined], merged.run.stderr);
}],
  ["Claude spend adds each API call once, keeps the latest prompt as context, and measures each attempt of a retried turn on its own", () => {
  const call = (id: string, input: number, cacheRead: number, cacheWrite: number, output: number) => ({ id, usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite, output_tokens: output } });
  const calls = new Map<string, NativeUsage>();
  // One message streams as several content blocks that repeat the same usage.
  for (const [id, usage] of [["m1", call("m1", 300, 20000, 1000, 17).usage], ["m1", call("m1", 300, 20000, 1000, 17).usage], ["m2", call("m2", 200, 25000, 500, 9).usage]] as const) {
    const parsed = claudeCallUsage(usage); assert.ok(parsed); noteClaudeCall(calls, id, parsed);
  }
  const first = { calls, result: claudeResultUsage({ input_tokens: 500, cache_read_input_tokens: 45000, cache_creation_input_tokens: 1500, output_tokens: 126 }) };
  const turn = claudeTurnSpend([first]);
  assert.deepEqual([turn?.inputTokens, turn?.contextTokens, turn?.spentInputTokens, turn?.spentOutputTokens], [25700, 25700, 47000, 126], "context is the latest prompt; spend is both calls; output comes from the turn's own total");
  const compacted = new Map<string, NativeUsage>();
  noteClaudeCall(compacted, "before", claudeCallUsage(call("before", 30000, 0, 0, 5).usage)!);
  noteClaudeCall(compacted, "after", claudeCallUsage(call("after", 12000, 0, 0, 4).usage)!);
  const afterCompaction = claudeTurnSpend([{ calls: compacted, result: claudeResultUsage({ input_tokens: 42000, output_tokens: 9 }) }]);
  assert.deepEqual([afterCompaction?.contextTokens, afterCompaction?.spentInputTokens], [12000, 42000], "a smaller post-compaction prompt replaces the old context");
  assert.equal(claudeCallUsage({ input_tokens: 0 }), undefined, "an empty report is partial, not a zero spend");
  // The empty-reply retry is a second native turn with its own calls and its own result; both were paid for.
  const retryCalls = new Map<string, NativeUsage>(); noteClaudeCall(retryCalls, "retry", claudeCallUsage(call("retry", 100, 26000, 0, 4).usage)!);
  const retried = claudeTurnSpend([first, { calls: retryCalls, result: claudeResultUsage({ input_tokens: 100, cache_read_input_tokens: 26000, output_tokens: 4 }) }]);
  assert.deepEqual([retried?.inputTokens, retried?.spentInputTokens, retried?.spentOutputTokens], [26100, 47000 + 26100, 130]);
  // The retry that never reached its result leaves the output unknown: the streamed figure is a partial snapshot, so the sum would look complete while short.
  const interrupted = claudeTurnSpend([first, { calls: retryCalls }]);
  assert.deepEqual([interrupted?.spentInputTokens, interrupted?.spentOutputTokens], [47000 + 26100, undefined]);
  // A first attempt that reported 100/0 must not make a second attempt's streamed 80/3 look like the finished total.
  const small = new Map<string, NativeUsage>(); noteClaudeCall(small, "s", claudeCallUsage(call("s", 80, 0, 0, 3).usage)!);
  const partial = claudeTurnSpend([{ calls: new Map(), result: { input: 100, output: 0 } }, { calls: small }]);
  assert.deepEqual([partial?.spentInputTokens, partial?.spentOutputTokens], [180, undefined]);
  // A turn that only produced a result message still has a known spend; one without an output figure keeps the output unknown, never zero.
  const only = claudeTurnSpend([{ calls: new Map(), result: { input: 900, output: 40 } }]);
  assert.deepEqual([only?.inputTokens, only?.spentInputTokens, only?.spentOutputTokens], [900, 900, 40]);
  assert.deepEqual(claudeResultUsage({ input_tokens: 5 }), { input: 5 });
  assert.equal(claudeTurnSpend([{ calls: new Map(), result: claudeResultUsage({ input_tokens: 5 }) }])?.spentOutputTokens, undefined);
  assert.equal(claudeTurnSpend([{ calls: new Map() }]), undefined);
}],
  ["ACP usage records turn spend but never claims an aggregate prompt is current context", () => {
  // Real OpenCode turn (opencode.db, seq 456-558): input 144751 + cache.read 2321024 + output 4190. OpenCode reports the fresh input and the cache apart.
  const first = acpUsage({ inputTokens: 144751, cachedReadTokens: 2321024, cachedWriteTokens: 0, outputTokens: 4190, totalTokens: 2469965 });
  assert.deepEqual([first?.inputTokens, first?.cachedTokens, first?.spentInputTokens, first?.spentOutputTokens], [144751, 2321024, 2465775, 4190],
    "provider input and spend stay available, and totalTokens (which holds the output) is never the input");
  assert.equal(first?.contextTokens, undefined);
  assert.equal(acpUsage({ inputTokens: 10, cachedReadTokens: 5, cachedWriteTokens: 3 })?.spentInputTokens, 18);
  assert.deepEqual(acpUsage({ totalTokens: 15, outputTokens: 5 }), { inputTokens: 15, outputTokens: 5 }, "a report with only a total still shows the context it always did, and says nothing about what the input cost");
  const total = addAcpPrompt(first, acpUsage({ input_tokens: 150000, output_tokens: 600 }));
  assert.deepEqual([total?.inputTokens, total?.spentInputTokens, total?.spentOutputTokens], [150000, 2615775, 4790], "provider input follows the latest report while spend adds both prompts");
  assert.equal(total?.contextTokens, undefined, "adding ACP prompts never invents a single-call context reading");
  assert.equal(acpUsage(undefined), undefined);
  // A follow-up prompt that reported nothing leaves the sum short, so the spend becomes unknown rather than looking complete.
  const short = addAcpPrompt(first, undefined);
  assert.deepEqual([short?.inputTokens, short?.spentInputTokens, short?.spentOutputTokens], [144751, undefined, undefined]);
  const noOutput = addAcpPrompt(first, acpUsage({ inputTokens: 100 }));
  assert.deepEqual([noOutput?.spentInputTokens, noOutput?.spentOutputTokens], [2465875, undefined], "a missing output on either prompt leaves the output total unknown");
}],
  ["ACP usage_update supplies the measured current context and window while turn spend stays separate", () => {
  // Real OpenCode 2.6.7 turn: usage_update { used: 14533, size: 1048576 }, prompt result input 12438 + cache.read 2048 + output 47.
  const reported = { inputTokens: 12438, cachedReadTokens: 2048, cachedWriteTokens: 0, outputTokens: 47, totalTokens: 14533 };
  const context = acpContextUsage({ sessionUpdate: "usage_update", used: 14533, size: 1048576, cost: { amount: 0, currency: "USD" } });
  assert.deepEqual(context, { used: 14533, size: 1048576 });
  const usage = acpUsage(reported, context);
  assert.deepEqual([usage?.contextTokens, usage?.contextWindow, usage?.spentInputTokens, usage?.spentOutputTokens], [14533, 1048576, 14486, 47],
    "the agent's own reading is current context; the aggregate prompt remains spend");
  assert.equal(acpUsage(reported)?.contextTokens, undefined, "without usage_update the aggregate prompt is never current context");
  assert.deepEqual(acpUsage({ ...reported, contextWindow: 1000000 }, context)?.contextWindow, 1000000, "a window in the prompt result wins");
  assert.deepEqual([acpUsage(reported, { used: 0 })?.contextTokens, acpUsage(reported, { size: 0 })?.contextWindow], [undefined, undefined], "zero is not a measurement");
  assert.equal(acpContextUsage({ sessionUpdate: "usage_update", used: -1, size: "x" }), undefined);
  assert.equal(acpContextUsage(undefined), undefined);
  const combined = addAcpPrompt(acpUsage(reported, context), acpUsage({ inputTokens: 100, outputTokens: 5 }, { used: 200, size: 1048576 }));
  assert.deepEqual([combined?.contextTokens, combined?.contextWindow, combined?.spentInputTokens, combined?.spentOutputTokens], [200, 1048576, 14586, 52],
    "a follow-up prompt's own usage_update replaces the context while spend still adds up");
}],
  ["the ACP client takes the agent's usage_update notification as current context for the prompt", async () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-fake-acp-usage-")));
  const script = path.join(dir, "acp.js");
  writeFileSync(script, `#!${process.execPath}
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const session = "session-12345678";
let turn = 0;
rl.on("line", line => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (m.method === "session/new") return send({ id: m.id, result: { sessionId: session } });
  if (m.method === "session/prompt") {
    turn++;
    send({ method: "session/update", params: { sessionId: session, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
    if (turn === 1) send({ method: "session/update", params: { sessionId: session, update: { sessionUpdate: "usage_update", used: 14533, size: 1048576 } } });
    return send({ id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 12438, cachedReadTokens: 2048, outputTokens: 47, totalTokens: 14533 } } });
  }
});
`, { mode: 0o755 });
  const client = new AcpClient(process.execPath, [script], dir, process.env, async () => ({ allow: false }), "OPENCODE");
  try {
    await client.initialize();
    await client.open({ mode: "fresh", sessionId: "session-12345678" });
    const first = await client.prompt("hello");
    assert.deepEqual([first.usage?.contextTokens, first.usage?.contextWindow, first.usage?.spentInputTokens], [14533, 1048576, 14486]);
    const second = await client.prompt("again");
    assert.equal(second.usage?.contextTokens, undefined, "a later turn without usage_update does not reuse the earlier reading");
    assert.equal(second.usage?.contextWindow, undefined);
  } finally { await client.close().catch(() => {}); rmSync(dir, { recursive: true, force: true }); }
}],
  ["a worker's spend and current context survive the outcome line, and a turn that reported none stays unknown", () => {
  const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n");
  const done = nativeOutcome("claude-code-cli", lines({ event: "agentmesh.outcome", text: "ok", tools: [], usage: { inputTokens: 100, contextTokens: 90, spentInputTokens: 300, spentOutputTokens: 7, contextWindow: 1000, extra: 1 } }));
  assert.deepEqual(done.usage, { inputTokens: 100, contextTokens: 90, contextWindow: 1000, spentInputTokens: 300, spentOutputTokens: 7 });
  assert.equal(nativeOutcome("codex-cli", lines({ event: "agentmesh.outcome", text: "ok", tools: [], usage: { inputTokens: 100 } })).usage?.spentInputTokens, undefined);
}],
  ["the runner's live usage keeps context and spend apart, and a withdrawn spend also leaves what was already stored", () => {
  const live = new LiveUsage();
  live.accept({ inputTokens: 500, spentInputTokens: 300, spentOutputTokens: 5 });
  live.accept({ inputTokens: 600 });
  assert.deepEqual(live.value, { inputTokens: 600 }, "a report that leaves the spend out withdraws it: a corrected baseline made it unknown");
  live.accept({ inputTokens: 200, spentInputTokens: 900, spentOutputTokens: 20 });
  assert.deepEqual(live.value, { inputTokens: 600, spentInputTokens: 900, spentOutputTokens: 20 }, "a smaller prompt does not lower the context");
  live.accept({ inputTokens: 700, spentInputTokens: 100, spentOutputTokens: 4 });
  assert.deepEqual(live.value, { inputTokens: 700, spentInputTokens: 100, spentOutputTokens: 4 }, "a later report replaces the spend, so a corrected baseline can lower it");
  assert.deepEqual(storedUsage({ inputTokens: 900, spentInputTokens: 50 }, live.value!), { inputTokens: 900, spentInputTokens: 100, spentOutputTokens: 4 }, "the larger stored context is kept, the spend is the live one");
  live.accept({ inputTokens: 650, spendUnknown: true });
  assert.deepEqual(live.value, { inputTokens: 700 });
  live.accept({ inputTokens: 800, spentInputTokens: 5000, spentOutputTokens: 9 });
  assert.deepEqual([live.value, live.context], [{ inputTokens: 800 }, { inputTokens: 800 }], "once withdrawn the spend stays withdrawn");
  assert.deepEqual(storedUsage({ inputTokens: 700, spentInputTokens: 900, spentOutputTokens: 20 }, live.value!), { inputTokens: 800 }, "what was stored while the spend was still believed is removed");
  const contextual = new LiveUsage();
  contextual.accept({ inputTokens: 500, contextTokens: 480, spentInputTokens: 100, spentOutputTokens: 4 });
  assert.equal(storedUsage(undefined, contextual.value!).contextTokens, 480);
  contextual.accept({ inputTokens: 520, spentInputTokens: 120, spentOutputTokens: 8 });
  assert.equal(contextual.value?.contextTokens, undefined, "a later aggregate report clears current context");
  assert.equal(storedUsage({ inputTokens: 500, contextTokens: 480 }, contextual.value!).contextTokens, undefined, "stale context is not carried forward");
}],
  ["the live spend follows the meter's corrections instead of keeping the largest figure it has seen", () => {
  const feed = (live: LiveUsage, updates: ReturnType<CodexMeter["report"]>) => { for (const update of updates) live.accept(update.spendUnknown ? { ...unknownSpend(update.usage), spendUnknown: true } : update.usage); };
  const spend = (live: LiveUsage) => [live.value?.spentInputTokens, live.value?.spentOutputTokens];
  // The baseline's output total grows while its input stays the same: the output spend is 20 - 14, not the 20 - 10 shown earlier.
  const corrected = new LiveUsage(), a = new CodexMeter(false); a.begin("t1"); feed(corrected, a.report("t0", codexInfo(5, 100, 10)));
  feed(corrected, a.report("t1", codexInfo(150, 150, 20)));
  assert.deepEqual(spend(corrected), [50, 10]);
  feed(corrected, a.report("t0", codexInfo(5, 100, 14)));
  assert.deepEqual(spend(corrected), [50, 6]);
  // A baseline that leaves its output out makes the output spend unknown, not the 6 it was before.
  const omitted = new LiveUsage(), b = new CodexMeter(false); b.begin("t1"); feed(omitted, b.report("t0", codexInfo(5, 90, 9)));
  feed(omitted, b.report("t1", codexInfo(150, 150, 15)));
  assert.deepEqual(spend(omitted), [60, 6]);
  feed(omitted, b.report("t0", { last: { inputTokens: 5 }, total: { inputTokens: 100 } }));
  assert.deepEqual(spend(omitted), [50, undefined]);
  // A gap in the totals does not withdraw the spend for good: the next report that carries them shows it again, and a verdict still does.
  const gapped = new LiveUsage(), g = new CodexMeter(true); g.begin("t1");
  feed(gapped, g.report("t1", codexInfo(100, 100, 10)));
  assert.deepEqual(spend(gapped), [100, 10]);
  feed(gapped, g.report("t1", { last: { inputTokens: 20 } }));
  assert.deepEqual(spend(gapped), [undefined, undefined]);
  feed(gapped, g.report("t1", { total: { inputTokens: 150, outputTokens: 15 } }));
  assert.deepEqual(spend(gapped), [150, 15], "the spend came back");
  feed(gapped, g.report("t1", { total: { inputTokens: 140, outputTokens: 14 } }));
  assert.deepEqual(spend(gapped), [undefined, undefined], "a total that falls withdraws it for good");
}],
  ["the stored usage keeps accepting data written before the spend fields, and reads the new ones", () => {
  const schema = ConversationTurnSchema.shape.usage.unwrap();
  assert.ok(schema.safeParse({ inputTokens: 5, cachedTokens: 2, outputTokens: 1, contextTokens: 4, contextWindow: 10 }).success, "new reader, old data");
  assert.ok(schema.safeParse({ inputTokens: 5, spentInputTokens: 9, spentOutputTokens: 2 }).success, "new reader, new data");
  assert.ok(!schema.safeParse({ inputTokens: 5, spentInputTokens: -1 }).success);
  // The old reader's schema was strict, so it rejects the new keys: rolling back after new data is written cannot read it.
  const old = z.strictObject({ inputTokens: z.number().int().nonnegative(), cachedTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(), contextWindow: z.number().int().positive().optional() });
  assert.ok(!old.safeParse({ inputTokens: 5, spentInputTokens: 9 }).success, "old reader, new data is rejected");
}],
  ["the Codex worker reports SESSION_NOT_FOUND only for a confirmed missing thread, not a missing model or credentials", () => {
  const missingModel = codexWorker("resume", { resumeError: { code: -32600, message: "model not found: gpt-6" }, after: [] });
  assert.equal(missingModel.outcome?.failure, "CODEX_APP_SERVER_ERROR");
  const missingCredentials = codexWorker("resume", { resumeError: { code: -32600, message: "thread resume failed: missing credentials" }, after: [] });
  assert.equal(missingCredentials.outcome?.failure, "CODEX_APP_SERVER_ERROR");
  for (const message of ["thread credentials missing", "thread metadata not found", "thread option unknown", "Invalid params: missing thread ID"])
    assert.notEqual(codexWorker("resume", { resumeError: { code: -32600, message }, after: [] }).outcome?.failure, "SESSION_NOT_FOUND");
  const missingThread = codexWorker("resume", { resumeError: { code: -32600, message: "thread not found: thread-12345678" }, after: [] });
  assert.equal(missingThread.outcome?.failure, "SESSION_NOT_FOUND");
}],
  ["ACP load errors distinguish a missing session from temporary, model or auth failures", async () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-fake-acp-load-")));
  const script = path.join(dir, "acp.js");
  writeFileSync(script, `#!${process.execPath}
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
rl.on("line", line => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (m.method === "session/load") return send({ id: m.id, error: JSON.parse(process.env.AM_ERROR) });
});
`, { mode: 0o755 });
  const load = async (error: unknown) => {
    const client = new AcpClient(process.execPath, [script], dir, { ...process.env, AM_ERROR: JSON.stringify(error) }, async () => ({ allow: false }), "OPENCODE");
    try {
      await client.initialize();
      await client.open({ mode: "resume", sessionId: "session-12345678" });
      return "NO_ERROR";
    } catch (failure) { return (failure as Error).message; }
    finally { await client.close().catch(() => {}); }
  };
  try {
    assert.equal(await load({ code: -32001, message: "temporary backend failure" }), "OPENCODE_ACP_LOAD_FAILED");
    assert.equal(await load({ code: -32602, message: "model not found" }), "OPENCODE_ACP_LOAD_FAILED");
    assert.equal(await load({ code: -32602, message: "Cannot load session: model not found" }), "OPENCODE_ACP_LOAD_FAILED");
    for (const message of ["session load failed: missing credentials", "session model not found", "session credentials missing", "missing session token", "unknown session option",
      "Invalid params: missing session ID", "session id is missing", "session access_token not found", "session not found: other-session-12345678"])
      assert.equal(await load({ code: -32602, message }), "OPENCODE_ACP_LOAD_FAILED");
    assert.equal(await load({ code: -32602, message: "Session not found" }), "OPENCODE_ACP_SESSION_NOT_FOUND");
    assert.equal(await load({ code: -32602, message: "missing session" }), "OPENCODE_ACP_SESSION_NOT_FOUND");
    assert.equal(await load({ code: -32000, message: "Authentication required" }), "PROVIDER_AUTH_REQUIRED");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}],
  ["missing-resource matching rejects multiline invalid params and accepts expected no-digit IDs and punctuation", () => {
  assert.equal(sessionMissing("Invalid params:\nmissing session", "session-12345678"), false);
  assert.equal(sessionMissing("Invalid params:\r\nmissing session", "session-12345678"), false);
  assert.equal(sessionMissing("Session not found.", "ses_abcdefgh"), true);
  assert.equal(sessionMissing("Session not found: ses_abcdefgh", "ses_abcdefgh"), true);
  assert.equal(sessionMissing("Session not found: ses_abcdefgh", "ses_other"), false);
  assert.equal(sessionMissing("Session not found: ses_abcdefgh"), true);
}],
]));
