import { createHash } from "node:crypto";
import { nativeConfirmed, nativeWorkerLaunch, type NativeLaunch, type NativeLaunchInput } from "./native/launch.js";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RoomSessionDirective } from "../adapters/room-capabilities.js";
import { storageDirectory } from "../fs/transactions.js";

export const ANTIGRAVITY_VERSION = "1.5.5";
export const ANTIGRAVITY_ISOLATION_CONTRACT = "antigravity-acp-1.5.5-v1" as const;
/** ACP uses only cached login references and the fixed private configuration.
 * Do not inherit provider configuration, endpoint, plugin or runtime injection variables. */
export function antigravityEnvironment(source: Record<string, string>): Record<string, string> {
  const allowed = /^(?:HOME|USER|LOGNAME|SHELL|PATH|TMPDIR|TEMP|TMP|LANG|LC_[A-Z_]+|TERM|COLORTERM|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|https?_proxy|all_proxy|no_proxy|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|AGENTMESH_PARENT_RESOURCE_PERMIT)$/;
  return Object.fromEntries(Object.entries(source).filter(([name]) => allowed.test(name)));
}

const ANTIGRAVITY_EXPLICIT_ENV_BLOCKED = /^(?:AGENTMESH_.*|HOME|PATH|PWD|OLDPWD|TMPDIR|TEMP|TMP|NODE_OPTIONS|NODE_PATH|BUN_OPTIONS|LD_.*|DYLD_.*|PYTHONPATH|PYTHONHOME|PERL5(?:LIB|OPT)|RUBYLIB|RUBYOPT|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|AGY_CONFIG|GEMINI_.*|GOOGLE_.*|ANTIGRAVITY_.*|XDG_(?:CONFIG|DATA|STATE|CACHE)_HOME)$/;

/** Explicit Agent variables may extend the CLI, but cannot move its private home or inject loader options. */
export function antigravityAgentEnvironment(source: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(source).filter(([name]) => !ANTIGRAVITY_EXPLICIT_ENV_BLOCKED.test(name)));
}

export const ANTIGRAVITY_AGENT = `---
name: agentmesh
description: AgentMesh conversation member
mainAgent: true
subagent: false
mcpServers: []
skills: []
plugins: []
---
You are an AgentMesh conversation member working in the user's project. Use your own tools for files and commands within the permission you were given.
`;
/** Per-level settings: AgentMesh answers each tool permission question; MCP is always off. */
export function antigravitySettings(level: string, confirm = false) {
  return JSON.stringify({ enableTelemetry: false, disableSlashCommands: true, allowNonWorkspaceAccess: level === "full-access",
    toolPermission: level === "full-access" && !confirm ? "auto" : "strict", permissions: { deny: ["mcp(*)", ...(level === "read-only" ? ["write_file(*)"] : [])] } });
}
const ANTIGRAVITY_CONFIG = JSON.stringify({ plugins: { swarm: { enabled: false } } });
const ANTIGRAVITY_MCP = JSON.stringify({ mcpServers: {} });
export const ANTIGRAVITY_PROFILE_HASH = createHash("sha256").update(ANTIGRAVITY_AGENT + ANTIGRAVITY_CONFIG + ANTIGRAVITY_MCP + "acp-v2-native-tools").digest("hex");
const nativeWorker = fileURLToPath(new URL("./native/worker.js", import.meta.url));

function privateDirectory(directory: string) {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) || process.getuid && stat.uid !== process.getuid()) throw new Error("AGY_PRIVATE_DIRECTORY_CHANGED");
}
/** A private config file AgentMesh owns: written when missing or different, never followed through a link. */
function fixedFile(file: string, content: string) {
  if (existsSync(file)) {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || process.getuid && stat.uid !== process.getuid()) throw new Error("AGY_PRIVATE_CONFIG_CHANGED");
    if (readFileSync(file, "utf8") === content) return;
  }
  writeFileSync(file, content, { mode: 0o600 });
}

/** Authentication is referenced, never copied into authority snapshots. No user
 * rules, hooks, plugins, MCP config or provider conversations are inherited. */
export function prepareAntigravityHome(stateDirectory: string, level = "read-only", sourceHome = path.join(os.homedir(), ".gemini"), confirm = false) {
  privateDirectory(stateDirectory);
  const root = realpathSync(stateDirectory); privateDirectory(root);
  const home = storageDirectory(root, ["gemini"], true), config = storageDirectory(home, ["config"], true);
  const agents = storageDirectory(config, ["agents"], true), app = storageDirectory(home, ["agentmesh"], true);
  for (const directory of [home, config, agents, app]) privateDirectory(directory);
  const forbidden = ["AGENTS.md", "GEMINI.md", "config/AGENTS.md", "config/GEMINI.md", "config/rules", "config/rules.json", "config/skills", "config/skills.json",
    "config/plugins", "config/plugins.json", "config/agents.json", "config/hooks.json", "skills", "agentmesh/skills"];
  if (forbidden.some(name => { try { lstatSync(path.join(home, name)); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; } })
    || readdirSync(agents).some(name => name !== "agentmesh.md")) throw new Error("AGY_PRIVATE_CUSTOMIZATIONS_CHANGED");
  fixedFile(path.join(agents, "agentmesh.md"), ANTIGRAVITY_AGENT);
  fixedFile(path.join(config, "config.json"), ANTIGRAVITY_CONFIG);
  fixedFile(path.join(config, "mcp_config.json"), ANTIGRAVITY_MCP);
  fixedFile(path.join(app, "settings.json"), antigravitySettings(level, confirm));
  for (const name of ["jetski-standalone-oauth-token", "oauth_creds.json", "google_accounts.json"]) {
    const target = path.join(sourceHome, name), reference = path.join(home, name);
    try {
      const stat = lstatSync(reference);
      if (!stat.isSymbolicLink() || readlinkSync(reference) !== target) throw new Error("AGY_AUTH_REFERENCE_CHANGED");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (existsSync(target)) symlinkSync(target, reference);
    }
  }
  return home;
}

const acpArgs = (home: string, skipPermissions = false) => ["acp", "--gemini-dir", home, "--app-data-dir", "agentmesh", "--agent", "agentmesh",
  "--include-default-customizations=false", "--disable-telemetry", ...(skipPermissions ? ["--dangerously-skip-permissions"] : [])];

/** The worker drives `agy acp` in the member's real workspace; restricted levels run inside the outer write boundary. */
export function antigravityLaunch(input: NativeLaunchInput): NativeLaunch {
  const confirm = nativeConfirmed(input);
  const home = prepareAntigravityHome(input.state, input.level, undefined, confirm);
  return nativeWorkerLaunch(input, { env: { ...antigravityEnvironment(input.baseEnv), ...antigravityAgentEnvironment(input.agentEnv ?? {}) },
    spec: { args: [...(input.args ?? []), ...acpArgs(home, input.level === "full-access" && !confirm)], autoAllow: "level", version: ANTIGRAVITY_VERSION } }, true, input.level !== "full-access");
}

/** Bounded metadata-only ACP exchange; never calls session/prompt. */
export function antigravityConversationCatalog(command: string, env: Record<string, string>) {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-agy-catalog-")));
  const cwd = path.join(directory, "cwd"); mkdirSync(cwd, { mode: 0o700 });
  const home = prepareAntigravityHome(directory);
  const environment = antigravityEnvironment(env);
  const start = { tool: "antigravity-cli", command, model: "", effort: "none", contextLevel: "lean", cwd, session: { mode: "fresh", sessionId: "catalog-session" }, level: "read-only",
    confirm: false, prompt: "", env: environment, spec: { mode: "catalog", args: acpArgs(home) } };
  const result = spawnSync(process.execPath, [nativeWorker], { cwd, env: environment, input: JSON.stringify(start) + "\n", encoding: "utf8", timeout: 12000, maxBuffer: 1024 * 1024 });
  try {
    if (result.error || result.status !== 0) throw new Error(result.status !== 0 && result.stderr.trim() === "PROVIDER_AUTH_REQUIRED" ? "PROVIDER_AUTH_REQUIRED" : "AGY_CATALOG_UNAVAILABLE");
    const value = JSON.parse(result.stdout);
    if (!Array.isArray(value.models) || !value.models.length || value.models.length > 500 || !value.modelReasoningEfforts
      || value.models.some((model: unknown) => typeof model !== "string" || !Array.isArray(value.modelReasoningEfforts[model])
        || !value.modelReasoningEfforts[model].every((effort: unknown) => typeof effort === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(effort)))) throw new Error("AGY_CATALOG_INVALID");
    return value as { models: string[]; modelReasoningEfforts: Record<string, string[]> };
  } finally {
    // A timed-out worker may still own its child; retain that directory for reconciliation.
    if (!result.error && result.status !== null) rmSync(directory, { recursive: true, force: true });
  }
}
