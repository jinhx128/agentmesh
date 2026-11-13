import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PreparedAdapterInvocation } from "../adapters/invocation.js";
import type { RoomSessionDirective } from "../adapters/room-capabilities.js";
import { roomDirectory } from "../rooms/transactions.js";

export const ANTIGRAVITY_VERSION = "1.5.5";
export const ANTIGRAVITY_ISOLATION_CONTRACT = "antigravity-acp-1.5.5-v1" as const;
/** ACP uses only cached login references and the fixed private configuration.
 * Do not inherit provider configuration, endpoint, plugin or runtime injection variables. */
export function antigravityEnvironment(source: Record<string, string>): Record<string, string> {
  const allowed = /^(?:HOME|USER|LOGNAME|SHELL|PATH|TMPDIR|TEMP|TMP|LANG|LC_[A-Z_]+|TERM|COLORTERM|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|https?_proxy|all_proxy|no_proxy|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|AGENTMESH_PARENT_RESOURCE_PERMIT)$/;
  return Object.fromEntries(Object.entries(source).filter(([name]) => allowed.test(name)));
}

export const ANTIGRAVITY_AGENT = `---
name: agentmesh
description: AgentMesh conversation member
mainAgent: true
subagent: false
tools: []
mcpServers: []
skills: []
plugins: []
---
Use only the supplied messages and authorized material payloads. Return text or the requested AgentMesh JSON protocol. Native tools are unavailable; request actions through that protocol.
`;
export const ANTIGRAVITY_SETTINGS = JSON.stringify({ enableTelemetry: false, disableSlashCommands: true, allowNonWorkspaceAccess: false, toolPermission: "strict",
  permissions: { deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)", "unsandboxed(*)"] } });
const ANTIGRAVITY_CONFIG = JSON.stringify({ plugins: { swarm: { enabled: false } } });
const ANTIGRAVITY_MCP = JSON.stringify({ mcpServers: {} });
export const ANTIGRAVITY_PROFILE_HASH = createHash("sha256").update(ANTIGRAVITY_AGENT + ANTIGRAVITY_SETTINGS + ANTIGRAVITY_CONFIG + ANTIGRAVITY_MCP + "acp-v1-default-customizations-false-empty-private-cwd-outside-repository-filtered-env").digest("hex");
export const antigravityWorker = fileURLToPath(new URL("./antigravity-worker.js", import.meta.url));

function privateDirectory(directory: string) {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) || process.getuid && stat.uid !== process.getuid()) throw new Error("AGY_PRIVATE_DIRECTORY_CHANGED");
}
function fixedFile(file: string, content: string) {
  if (!existsSync(file)) writeFileSync(file, content, { mode: 0o600, flag: "wx" });
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.mode & 0o077 || process.getuid && stat.uid !== process.getuid() || readFileSync(file, "utf8") !== content) throw new Error("AGY_PRIVATE_CONFIG_CHANGED");
}

/** agy 1.5.5 still loads cwd rules with default customizations disabled.
 * Every managed channel therefore uses an empty private cwd outside any repo. */
export function assertAntigravityCwd(cwd: string) {
  privateDirectory(cwd);
  if (realpathSync(cwd) !== cwd || readdirSync(cwd).length) throw new Error("AGY_PRIVATE_CWD_CHANGED");
  for (let current = cwd; ; current = path.dirname(current)) {
    if (existsSync(path.join(current, ".git"))) throw new Error("AGY_PRIVATE_CWD_IN_REPOSITORY");
    if (current === path.dirname(current)) break;
  }
}

/** Authentication is referenced, never copied into authority snapshots. No user
 * rules, hooks, plugins, MCP config or provider conversations are inherited. */
export function prepareAntigravityHome(stateDirectory: string, sourceHome = path.join(os.homedir(), ".gemini")) {
  privateDirectory(stateDirectory);
  const root = realpathSync(stateDirectory); privateDirectory(root);
  const home = roomDirectory(root, ["gemini"], true), config = roomDirectory(home, ["config"], true);
  const agents = roomDirectory(config, ["agents"], true), app = roomDirectory(home, ["agentmesh"], true);
  for (const directory of [home, config, agents, app]) privateDirectory(directory);
  const forbidden = ["AGENTS.md", "GEMINI.md", "config/AGENTS.md", "config/GEMINI.md", "config/rules", "config/rules.json", "config/skills", "config/skills.json",
    "config/plugins", "config/plugins.json", "config/agents.json", "config/hooks.json", "skills", "agentmesh/skills"];
  if (forbidden.some(name => { try { lstatSync(path.join(home, name)); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; } })
    || readdirSync(agents).some(name => name !== "agentmesh.md")) throw new Error("AGY_PRIVATE_CUSTOMIZATIONS_CHANGED");
  fixedFile(path.join(agents, "agentmesh.md"), ANTIGRAVITY_AGENT);
  fixedFile(path.join(config, "config.json"), ANTIGRAVITY_CONFIG);
  fixedFile(path.join(config, "mcp_config.json"), ANTIGRAVITY_MCP);
  fixedFile(path.join(app, "settings.json"), ANTIGRAVITY_SETTINGS);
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

export function antigravityStateDirectory(authority: string, bindingKey: string): string {
  if (!/^[a-f0-9]{64}$/.test(bindingKey)) throw new Error("AGY_INVALID_BINDING_KEY");
  const root = roomDirectory(realpathSync(path.dirname(authority)), [path.basename(authority) + ".provider-sessions", "antigravity", bindingKey], true);
  privateDirectory(root); return root;
}

export function prepareAntigravityInvocation(command: string, model: string, effort: string, prompt: string,
  cwd: string, session: RoomSessionDirective, stateDirectory: string): PreparedAdapterInvocation {
  assertAntigravityCwd(cwd);
  const home = prepareAntigravityHome(stateDirectory);
  return { adapterId: "antigravity-cli", command: [process.execPath, antigravityWorker],
    stdin: JSON.stringify({ command, model, effort, prompt, cwd, session, home }),
    captureStdout: true, nonInteractive: true };
}

/** Bounded metadata-only ACP exchange; never calls session/prompt. */
export function antigravityConversationCatalog(command: string, env: Record<string, string>) {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-agy-catalog-")));
  const cwd = path.join(directory, "cwd"); mkdirSync(cwd, { mode: 0o700 });
  const home = prepareAntigravityHome(directory);
  const result = spawnSync(process.execPath, [antigravityWorker], { cwd, env: antigravityEnvironment(env),
    input: JSON.stringify({ mode: "catalog", command, home, cwd }), encoding: "utf8", timeout: 12000, maxBuffer: 1024 * 1024 });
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
