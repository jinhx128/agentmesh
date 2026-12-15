import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Codex config overrides that keep plugins, hooks, memories, sub-agents, apps
 * and the browser/computer tools off. Shared by direct calls with
 * `lean_context` and by conversation members.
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
  const names = [...readFileSync(config, "utf8").matchAll(/^\s*\[mcp_servers\.([A-Za-z0-9_-]+)\]/gm)].map(match => match[1]);
  return [...new Set(names)].map(name => `mcp_servers.${name}.enabled=false`);
}

/**
 * What a direct call with `lean_context = true` adds to the provider command:
 * skills, plugins, MCP servers and hooks stay off, while the model route,
 * credentials and personal/project instructions (AGENTS.md, CLAUDE.md) still
 * load. Measured on a one-word prompt: Codex 0.172.0 48.4k → 32.8k input
 * tokens, Claude Code 39.1k → 29.1k; OpenCode had nothing to drop locally.
 */
export function leanContextInvocation(adapterId: string, agentArgs: string[], agentEnv: Record<string, string> | undefined): { args: string[]; env: Record<string, string> } {
  if (adapterId === "codex-cli") {
    const home = agentEnv?.CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    return { args: [...CODEX_EXTENSIONS_OFF, ...CODEX_SKILLS_OFF, ...codexMcpOff(home)].flatMap(value => ["-c", value]), env: {} };
  }
  if (adapterId === "claude-code-cli") {
    // A second --settings would replace one the user passed in args.
    const hooks = agentArgs.includes("--settings") ? [] : ["--settings", JSON.stringify({ disableAllHooks: true })];
    return { args: ["--strict-mcp-config", "--disable-slash-commands", ...hooks], env: {} };
  }
  if (adapterId === "opencode-cli") {
    if (agentEnv?.OPENCODE_CONFIG_CONTENT !== undefined) return { args: [], env: { OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1" } };
    const policies = ["mcp.use", "plugin.use", "skill.use"].map(action => ({ action, resource: "*", effect: "deny" }));
    return { args: [], env: { OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1", OPENCODE_CONFIG_CONTENT: JSON.stringify({ policies, plugins: ["-opencode.tool.skill"] }) } };
  }
  if (adapterId === "antigravity-cli") {
    // agy print mode has no verified switch for MCP or plugins; only skill expansion can be turned off.
    return { args: ["--disable-slash-commands"], env: {} };
  }
  return { args: [], env: {} };
}
