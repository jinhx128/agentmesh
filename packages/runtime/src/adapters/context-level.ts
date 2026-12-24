import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { isContextLevelSupported, type ContextLevel, type ContextLevelSurface } from "@agentmesh/core";

const ANTIGRAVITY_RESERVED_ARGS = new Set(["--gemini-dir", "--gemini_dir", "--app-data-dir", "--app_data_dir", "--agent", "--include-default-customizations", "--dangerously-skip-permissions", "--ide-mcp-port", "--ide_mcp_port", "--login"]);

/**
 * Codex config overrides that keep plugins, hooks, memories, sub-agents, apps
 * and the browser/computer tools off. Skills are controlled separately so the
 * three context levels have a real intermediate state.
 */
export const CODEX_EXTENSIONS_OFF = ["notify=[]", "memories.use_memories=false", "memories.generate_memories=false", "features.memories=false", "features.external_agent_memory_import=false",
  "features.hooks=false", "features.plugins=false", "features.plugin_discovery_prefetch=false", "features.remote_plugin=false", "features.apps=false",
  "features.multi_agent_v2=false", "features.collab=false", "agents.enabled=false", "features.browser_use=false", "features.computer_use=false",
  "features.image_generation=false", "features.goals=false"];
export const CODEX_SKILLS_OFF = ["skills.include_instructions=false", "skills.bundled.enabled=false", "features.skip_host_skill_discovery=true", "features.skill_search=false"];

/** Codex has no switch for "no MCP"; each configured server is disabled by name. */
export function codexMcpOff(codexHome: string): string[] {
  const config = path.join(codexHome, "config.toml");
  if (!existsSync(config)) return [];
  let servers: unknown;
  try {
    servers = (parseToml(readFileSync(config, "utf8")) as Record<string, unknown>).mcp_servers;
  } catch {
    return [];
  }
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
  const key = (name: string) => /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
  return Object.keys(servers as Record<string, unknown>).sort().map(name => `mcp_servers.${key(name)}.enabled=false`);
}

function isEmptyMcpConfig(value: string | undefined): boolean {
  if (value === undefined) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const object = parsed as Record<string, unknown>;
    if (Object.keys(object).some(key => key !== "mcpServers")) return false;
    return !!object.mcpServers && typeof object.mcpServers === "object" && !Array.isArray(object.mcpServers)
      && Object.keys(object.mcpServers as Record<string, unknown>).length === 0;
  } catch {
    return false;
  }
}

/** Rejects provider overrides that could silently undo a selected context level. */
export function assertContextArgsAllowed(adapterId: string, level: ContextLevel, args: readonly string[] | undefined): void {
  if (level === "full" || !args?.length) return;
  if (adapterId === "codex-cli") {
    const protectedKey = /^(?:features|skills|mcp_servers|plugins|agents|memories|notify|tools)(?:$|\.)/;
    for (let index = 0; index < args.length; index++) {
      const token = args[index];
      let key: string | undefined;
      let consumed = 0;
      if (token === "-c" || token === "--config") { key = args[index + 1]; consumed = 1; }
      else if (token.startsWith("--config=")) key = token.slice("--config=".length);
      else if (token.startsWith("-c") && token.length > 2) key = token.slice(2);
      if (key !== undefined) {
        const normalized = key.trim().split("=")[0].replaceAll('"', "").replaceAll("'", "");
        if (protectedKey.test(normalized)) {
          throw new Error("CONTEXT_LEVEL_UNSUPPORTED: codex-cli custom config cannot override the selected context level");
        }
      }
      if (token === "--enable" || token === "--disable" || token.startsWith("--enable=") || token.startsWith("--disable=")) {
        throw new Error("CONTEXT_LEVEL_UNSUPPORTED: codex-cli feature flags cannot override the selected context level");
      }
      index += consumed;
    }
    return;
  }
  if (adapterId === "claude-code-cli") {
    const bypasses = ["--settings", "--plugin-dir", "--plugin-url"];
    for (let index = 0; index < args.length; index++) {
      const token = args[index];
      if (bypasses.some(flag => token === flag || token.startsWith(`${flag}=`))) {
        throw new Error("CONTEXT_LEVEL_UNSUPPORTED: claude-code-cli cannot enforce this context level with custom settings or plugin arguments");
      }
      if (token.startsWith("--mcp-config=")) {
        if (!isEmptyMcpConfig(token.slice("--mcp-config=".length))) {
          throw new Error("CONTEXT_LEVEL_UNSUPPORTED: claude-code-cli cannot enforce this context level with custom MCP configuration");
        }
        continue;
      }
      if (token !== "--mcp-config") continue;
      let found = false, valid = true;
      for (index++; index < args.length && !args[index].startsWith("-"); index++) {
        found = true;
        if (!isEmptyMcpConfig(args[index])) valid = false;
      }
      index--;
      if (!found || !valid) {
        throw new Error("CONTEXT_LEVEL_UNSUPPORTED: claude-code-cli cannot enforce this context level with custom MCP configuration");
      }
    }
    return;
  }
  if (adapterId === "opencode-cli") {
    for (let index = 0; index < args.length; index++) {
      const token = args[index];
      if (index === 0 && token === "run") continue;
      if (token === "--print-logs" || token === "--standalone") continue;
      if (token === "--log-level") { index++; continue; }
      if (token.startsWith("--log-level=")) continue;
      throw new Error("CONTEXT_LEVEL_UNSUPPORTED: opencode-cli custom arguments cannot override the selected context level");
    }
    return;
  }
  if (adapterId === "antigravity-cli") {
    for (const token of args) {
      for (const flag of ANTIGRAVITY_RESERVED_ARGS) {
        if (token === flag || token.startsWith(`${flag}=`)) {
          throw new Error("CONTEXT_LEVEL_UNSUPPORTED: antigravity-cli custom arguments cannot override the selected context level");
        }
      }
    }
  }
}

export function claudeEnabledPlugins(configDir: string, workspace: string): string[] {
  const files = [
    path.join(configDir, "settings.json"),
    path.join(workspace, ".claude", "settings.json"),
    path.join(workspace, ".claude", "settings.local.json"),
  ];
  const ids = new Set<string>();
  for (const file of files) {
    if (!existsSync(file)) continue;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      const plugins = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).enabledPlugins
        : undefined;
      if (plugins && typeof plugins === "object" && !Array.isArray(plugins)) {
        for (const id of Object.keys(plugins as Record<string, unknown>)) ids.add(id);
      }
    } catch {
      // Another setting file may still identify plugins to switch off.
    }
  }
  return [...ids].sort();
}

export function assertContextLevelSupported(adapterId: string, surface: ContextLevelSurface, level: ContextLevel): void {
  if (!isContextLevelSupported(adapterId, surface, level)) {
    throw new Error(`CONTEXT_LEVEL_UNSUPPORTED: ${adapterId} does not support ${level} context for ${surface} use`);
  }
}

/**
 * Maps one context level to the verified CLI switches/env for direct calls.
 * `full` leaves provider behavior alone; `skills` keeps instructions and
 * skills while dropping plugin/MCP/hook extensions; `lean` also drops skills.
 */
export function contextLevelInvocation(
  adapterId: string,
  level: ContextLevel,
  agentArgs: string[],
  agentEnv: Record<string, string> | undefined,
  workspace = process.cwd(),
): { args: string[]; env: Record<string, string> } {
  assertContextLevelSupported(adapterId, "direct", level);
  if (level === "full") return { args: [], env: {} };
  assertContextArgsAllowed(adapterId, level, agentArgs);

  if (adapterId === "codex-cli") {
    const home = agentEnv?.CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    const overrides = [...CODEX_EXTENSIONS_OFF, ...(level === "lean" ? CODEX_SKILLS_OFF : []), ...codexMcpOff(home)];
    return { args: overrides.flatMap(value => ["-c", value]), env: {} };
  }
  if (adapterId === "claude-code-cli") {
    const configDir = agentEnv?.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
    const plugins = claudeEnabledPlugins(configDir, workspace);
    const settings = { disableAllHooks: true, ...(plugins.length ? { enabledPlugins: Object.fromEntries(plugins.map(id => [id, false])) } : {}) };
    return { args: ["--strict-mcp-config", ...(level === "lean" ? ["--disable-slash-commands"] : []), "--settings", JSON.stringify(settings)], env: {} };
  }
  if (adapterId === "opencode-cli") {
    if (agentEnv?.OPENCODE_CONFIG_CONTENT !== undefined) {
      throw new Error("CONTEXT_LEVEL_UNSUPPORTED: opencode-cli cannot enforce this context level when OPENCODE_CONFIG_CONTENT is set");
    }
    const policies = ["mcp.use", "plugin.use", ...(level === "lean" ? ["skill.use"] : [])]
      .map(action => ({ action, resource: "*", effect: "deny" }));
    return { args: [], env: {
      ...(level === "lean" ? { OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1" } : {}),
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ policies, ...(level === "lean" ? { plugins: ["-opencode.tool.skill"] } : {}) }),
    } };
  }
  throw new Error(`CONTEXT_LEVEL_UNSUPPORTED: no context mapping for ${adapterId}`);
}
