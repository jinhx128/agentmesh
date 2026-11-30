import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "smol-toml";
import { fingerprintSettings } from "../adapters/restricted-profile.js";
import type { PreparedAdapterInvocation } from "../adapters/invocation.js";
import { roomDirectory } from "../rooms/transactions.js";

// These keys are verified against Codex 0.167's strict config schema and a native
// positive/negative probe, and re-verified on 0.172 (which ignores the removed
// features.collab). Authentication and routing remain provider-owned.
/** Each verified version keeps its own contract so evidence never carries across versions. */
export const CODEX_ISOLATION_CONTRACTS: Readonly<Record<string, string>> = {
  "0.167.0": "codex-text-only-0.167.0-v1",
  "0.172.0": "codex-text-only-0.172.0-v1",
};
export function codexIsolationContract(versionOutput: string): string | undefined {
  const version = /^codex-cli (\d+\.\d+\.\d+)(?:\s|$)/.exec(versionOutput.trim())?.[1];
  return version ? CODEX_ISOLATION_CONTRACTS[version] : undefined;
}
export const CODEX_ISOLATION_OVERRIDES = [
  "project_doc_max_bytes=0", "skills.include_instructions=false", "skills.bundled.enabled=false",
  "memories.use_memories=false", "memories.generate_memories=false", "notify=[]", "web_search=\"disabled\"",
  "developer_instructions=\"\"", "features.memories=false", "features.external_agent_memory_import=false",
  "features.skip_host_skill_discovery=true", "features.hooks=false", "features.plugins=false",
  "features.plugin_discovery_prefetch=false", "features.remote_plugin=false", "features.apps=false",
  "features.shell_tool=false", "features.js_repl=false", "features.apply_patch_freeform=false",
  "features.view_image=false", "features.multi_agent_v2=false", "features.collab=false",
  "features.code_mode=false", "features.code_mode_only=false", "features.browser_use=false",
  "features.computer_use=false", "features.image_generation=false", "features.skill_search=false",
  "features.tool_suggest=false", "features.shell_snapshot=false", "features.current_time_reminder=false",
  "features.sleep_tool=false", "tools.update_plan.enabled=false", "sandbox_mode=\"read-only\"", "approval_policy=\"never\"",
  "features.token_budget=false", "tools.experimental_request_user_input.enabled=false", "agents.enabled=false",
  "features.goals=false",
] as const;
const INSTRUCTIONS = "You are an AgentMesh conversation member. Use only the supplied conversation and authorized material payloads. Return text or the requested AgentMesh JSON protocol. Native tools are unavailable; request actions through that protocol.";

export function assertCodexIsolatedOutput(stdout: string) {
  for (const line of stdout.split(/\r?\n/).filter(line => line.trim())) {
    const event = JSON.parse(line);
    if (["thread.started", "turn.started", "turn.completed"].includes(event.type)) continue;
    // Exec reports recoverable transport diagnostics on the JSON channel too.
    // The final lifecycle parser still requires a successful completed turn.
    if (event.type === "error" && typeof event.message === "string" && !event.item) continue;
    if (["item.started", "item.updated", "item.completed"].includes(event.type)
      && event.item && ["agent_message", "reasoning"].includes(event.item.type)) continue;
    if (event.type === "item.completed" && event.item?.type === "error" && typeof event.item.message === "string") continue;
    throw new Error(`CODEX_ISOLATION_NATIVE_ACTIVITY:${String(event.type).slice(0, 50)}:${String(event.item?.type).slice(0, 50)}`);
  }
}

export function codexIsolationSources(env: Record<string, string>, systemDirectory = process.platform === "win32"
  ? path.join(env.ProgramData || "C:\\ProgramData", "OpenAI", "Codex") : "/etc/codex") {
  const sourceHome = path.resolve(env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  // Resolve ordinary configuration from low to high precedence. Legacy managed
  // configuration is a requirements source, not a user-catalog override.
  const files = [path.join(systemDirectory, "config.toml"), path.join(sourceHome, "config.toml")];
  const managed = [path.join(systemDirectory, "requirements.toml"),
    process.platform === "win32" ? path.join(sourceHome, "managed_config.toml") : path.join(systemDirectory, "managed_config.toml"),
    ...(process.platform === "darwin" ? ["/Library/Managed Preferences/com.openai.codex.plist",
      path.join("/Library/Managed Preferences", os.userInfo().username, "com.openai.codex.plist")] : [])];
  // A managed requirement can override runtime sqlite_home/log_dir settings.
  // Do not claim member-owned storage on a managed installation we cannot prove.
  if (managed.some(file => existsSync(file))) throw new Error("CODEX_ISOLATION_MANAGED_CONFIG_UNSUPPORTED");
  const fingerprints = files.map(file => ({ path: file, fingerprint: existsSync(file) ? fingerprintSettings(file) : null }));
  let catalog: ReturnType<typeof fingerprintSettings> | null = null;
  try {
    for (const source of fingerprints) if (source.fingerprint) {
      const config = parse(readFileSync(source.path, "utf8"));
      if (typeof config.model_catalog_json === "string") catalog = fingerprintSettings(path.resolve(path.dirname(source.path), config.model_catalog_json));
    }
  } catch { throw new Error("CODEX_ISOLATION_CONFIG_INVALID"); }
  return { sourceHome, files: fingerprints, managed, catalog };
}

/** Only server names are retained. Never serialize provider routes or credentials. */
export function codexDisabledMcp(sources: ReturnType<typeof codexIsolationSources>): string[] {
  try {
    const names = new Set<string>();
    for (const source of sources.files) {
      if (!source.fingerprint) continue;
      const config = parse(readFileSync(source.path, "utf8"));
      if (config.mcp_servers && typeof config.mcp_servers === "object") for (const name of Object.keys(config.mcp_servers)) names.add(name);
    }
    // Codex -c splits dotted keys; TOML quoting is not a literal-key escape here.
    if ([...names].some(name => !/^[A-Za-z0-9_-]+$/.test(name))) throw new Error("unsupported MCP config key");
    return [...names].sort().map(name => `mcp_servers.${name}.enabled=false`);
  } catch { throw new Error("CODEX_ISOLATION_CONFIG_INVALID"); }
}

export function codexIsolationArguments(home: string, disabledMcp: string[]): string[] {
  return [...[...CODEX_ISOLATION_OVERRIDES, ...disabledMcp,
    `model_instructions_file=${JSON.stringify(path.join(home, "agentmesh-instructions.md"))}`,
    `experimental_compact_prompt_file=${JSON.stringify(path.join(home, "agentmesh-instructions.md"))}`,
    `model_catalog_json=${JSON.stringify(path.join(home, "agentmesh-models.json"))}`,
    `sqlite_home=${JSON.stringify(home)}`,
    `log_dir=${JSON.stringify(path.join(home, "log"))}`,
  ].flatMap(value => ["-c", value])];
}

/** A file AgentMesh generates in the member's private home: rewritten when a newer release or the
 * user's catalog produces different content, but never followed through a link. */
function ownedFile(file: string, content: string, code: string) {
  if (existsSync(file) || isLink(file)) {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(code);
    if (readFileSync(file, "utf8") === content) return;
  }
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
  renameSync(temporary, file);
}
function isLink(file: string) { try { return lstatSync(file).isSymbolicLink(); } catch { return false; } }

function reference(file: string, target: string) {
  try {
    const stat = lstatSync(file);
    if (!stat.isSymbolicLink() || readlinkSync(file) !== target) throw new Error("CODEX_ISOLATION_REFERENCE_CHANGED");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    symlinkSync(target, file);
  }
}

/** A home per owned member/channel/epoch; no shared memory or session discovery. */
export function prepareCodexIsolatedInvocation(invocation: PreparedAdapterInvocation, stateDirectory: string,
  sources: ReturnType<typeof codexIsolationSources>, disabledMcp: string[], model: string) {
  const parent = realpathSync(stateDirectory), home = path.join(parent, "codex-home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const stat = lstatSync(home);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o077 || process.getuid && stat.uid !== process.getuid()) throw new Error("CODEX_ISOLATION_HOME_INVALID");
  for (const name of ["config.toml", "auth.json"]) {
    const target = path.join(sources.sourceHome, name);
    // A dangling auth reference permits the provider's existing file login to
    // become available later without AgentMesh opening the credential file.
    reference(path.join(home, name), target);
  }
  ownedFile(path.join(home, "agentmesh-instructions.md"), INSTRUCTIONS, "CODEX_ISOLATION_INSTRUCTIONS_CHANGED");
  // apply_patch and model-advertised tools can bypass feature toggles. Use an
  // explicit text-only catalog rather than inheriting those model defaults.
  ownedFile(path.join(home, "agentmesh-models.json"), codexIsolationCatalog(model, sources), "CODEX_ISOLATION_CATALOG_CHANGED");
  invocation.command.splice(2, 0, ...codexIsolationArguments(home, disabledMcp));
  invocation.env = { ...invocation.env, CODEX_HOME: home, CODEX_SQLITE_HOME: home };
  return invocation;
}

// Provider-native SQLite/WAL files and authentication references are not client
// authority snapshots. Keep them in a separate private, deterministically scoped
// store; deletion still follows the corresponding owned binding.
export function codexStateDirectory(authorityRoot: string, bindingKey: string): string {
  if (!/^[a-f0-9]{64}$/.test(bindingKey)) throw new Error("CODEX_ISOLATION_BINDING_INVALID");
  return roomDirectory(path.dirname(authorityRoot), [path.basename(authorityRoot) + ".provider-sessions", "codex", bindingKey], true);
}

export function codexIsolationCatalog(model: string, sources: ReturnType<typeof codexIsolationSources>): string {
  let contextWindow = 32768;
  if (sources.catalog) {
    const entry = JSON.parse(readFileSync(sources.catalog.path, "utf8")).models?.find((entry: { slug?: string }) => entry.slug === model);
    if (Number.isSafeInteger(entry?.context_window) && entry.context_window > 0) contextWindow = entry.context_window;
  }
  return JSON.stringify({ models: [{ slug: model, display_name: model, description: null,
    base_instructions: INSTRUCTIONS,
    default_reasoning_level: null, supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra"].map(effort => ({ effort, description: effort })),
    shell_type: "disabled", visibility: "list", supported_in_api: true, priority: 0, availability_nux: null,
    upgrade: null, support_verbosity: false, default_verbosity: null, apply_patch_tool_type: null,
    truncation_policy: { mode: "bytes", limit: 10000 }, context_window: contextWindow, experimental_supported_tools: [],
    supports_search_tool: false, tool_mode: "direct", include_apps_usage_instructions: false,
    include_skills_usage_instructions: false, include_plugin_usage_instructions: false,
  }] });
}

export function codexIsolationProfileIdentity(model: string, sources: ReturnType<typeof codexIsolationSources>) {
  return { version: 2, instructions: INSTRUCTIONS, catalog: codexIsolationCatalog(model, sources) };
}
