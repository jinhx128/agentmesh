import type { ContextLevel } from "@agentmesh/core";
import { lookupRuntimeAdapter, normalizeRuntimeAdapterId } from "./registry.js";
import type { AdapterInvocationAgent } from "./invocation.js";

export type LaneAccessMode = "read" | "write";

/** Built-in Claude tools that cannot modify files or run shell commands. */
export const READ_ONLY_CLAUDE_TOOLS = "Read,Grep,Glob,WebSearch,WebFetch";
const READ_ONLY_CLAUDE_TOOL_SET = new Set(READ_ONLY_CLAUDE_TOOLS.split(","));

/**
 * Whether this configured agent can run a fanout lane in read-only mode with
 * provider-enforced limits. Prompt-only promises are never enough: the adapter
 * must have a concrete non-writing command profile and must not carry an
 * explicit bypass. Unsupported adapters stay write lanes and run serially.
 */
export function isReadOnlyCapableAgent(agent: AdapterInvocationAgent): boolean {
  if (process.platform === "win32") return false;
  const adapterId = normalizeRuntimeAdapterId(agent.adapter);
  if (adapterId === "command") return false;
  // Context levels below `full` disable provider hooks/plugins/MCP through the
  // existing context-level invocation mapping; full cannot make that guarantee.
  if ((agent.context_level ?? "full") === "full") return false;
  if (agent.output_file_arg) return false;
  const args = agent.args;
  if (adapterId === "codex-cli") {
    return !args.some(arg => arg === "--dangerously-bypass-approvals-and-sandbox"
      || arg === "--full-auto"
      || (arg.includes("sandbox_mode") && !arg.includes("read-only")));
  }
  if (adapterId === "claude-code-cli") {
    return !args.some(arg => arg === "--dangerously-skip-permissions" || arg === "--allow-dangerously-skip-permissions"
      || arg === "--mcp-config" || arg.startsWith("--mcp-config="));
  }
  if (adapterId === "opencode-cli") {
    return !args.some(arg => arg === "--auto");
  }
  return false;
}

function stripOption(args: string[], names: string[], valueFlags: boolean): string[] {
  const next: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const name = names.find(candidate => arg === candidate || arg.startsWith(`${candidate}=`));
    if (!name) { next.push(arg); continue; }
    if (valueFlags && arg === name) index += 1;
  }
  return next;
}

/** Remove caller flags that could undo the provider's read-only mode. */
export function sanitizeReadOnlyArgs(adapterIdOrAlias: string, args: string[]): string[] {
  const adapterId = lookupRuntimeAdapter(adapterIdOrAlias).id;
  if (adapterId === "codex-cli") {
    let next = stripOption(args, ["--sandbox", "-s"], true);
    next = stripOption(next, ["--dangerously-bypass-approvals-and-sandbox", "--full-auto"], false);
    return next;
  }
  if (adapterId === "claude-code-cli") {
    let next = stripOption(args, ["--permission-mode", "--permission-prompts", "--tools", "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions"], true);
    next = next.filter(arg => !arg.startsWith("--tools=") && !arg.startsWith("--permission-mode=") && !arg.startsWith("--permission-prompts="));
    return next;
  }
  if (adapterId === "opencode-cli") {
    return stripOption(stripOption(args, ["--agent"], true), ["--auto"], false);
  }
  throw new Error(`adapter ${adapterId} has no read-only invocation profile`);
}

/** Flags appended to a certified read-only invocation. Non-full context levels
 * already add `--strict-mcp-config` for Claude, so it is only repeated for
 * `full` (which certification rejects anyway). */
export function readOnlyInvocationArgs(adapterIdOrAlias: string, contextLevel: ContextLevel = "full"): string[] {
  const adapterId = lookupRuntimeAdapter(adapterIdOrAlias).id;
  if (adapterId === "codex-cli") return ["--sandbox", "read-only"];
  if (adapterId === "claude-code-cli") {
    return [
      "--permission-mode", "plan",
      "--permission-prompts", "none",
      ...(contextLevel === "full" ? ["--strict-mcp-config"] : []),
      "--tools", READ_ONLY_CLAUDE_TOOLS,
    ];
  }
  if (adapterId === "opencode-cli") return ["--agent", "plan"];
  throw new Error(`adapter ${adapterId} has no read-only invocation profile`);
}

export interface ReadOnlyCertificate {
  adapter: string;
  context_level: ContextLevel;
  /** Non-writing built-in tools the provider keeps when the profile restricts them. */
  tools: string[];
  /** Effective provider switches that enforce the read-only profile. */
  flags: string[];
}

function singleOptionValues(args: readonly string[], names: readonly string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    for (const name of names) {
      if (arg === name) {
        if (index + 1 < args.length) values.push(args[index + 1]!);
        break;
      }
      if (arg.startsWith(`${name}=`)) { values.push(arg.slice(name.length + 1)); break; }
    }
  }
  return values;
}

function variadicOptionValues(args: readonly string[], names: readonly string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    for (const name of names) {
      if (arg === name) {
        for (index += 1; index < args.length && !args[index]!.startsWith("-"); index += 1) values.push(args[index]!);
        index -= 1;
        break;
      }
      if (arg.startsWith(`${name}=`)) { values.push(arg.slice(name.length + 1)); break; }
    }
  }
  return values;
}

/**
 * Re-verify the final provider command against the non-writing profile right
 * before launch. Static capability checks pick the mode; this certificate
 * rejects any composed command that could write, run shell commands, or load
 * MCP/plugins/hooks. It is provider-flag based, not an OS sandbox.
 */
export function certifyReadOnlyInvocation(
  adapterIdOrAlias: string,
  command: readonly string[],
  contextLevel: ContextLevel,
): ReadOnlyCertificate {
  if (contextLevel === "full") throw new Error("read-only invocation certificate requires a non-full context level");
  const adapterId = lookupRuntimeAdapter(adapterIdOrAlias).id;
  const args = command.slice(1);
  if (adapterId === "claude-code-cli") {
    // `--settings` here is the context-level generated settings (hooks off);
    // custom settings/plugins/MCP flags are rejected by assertContextArgsAllowed.
    for (const forbidden of ["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--mcp-config", "--plugin-dir", "--plugin-url"]) {
      if (args.some(arg => arg === forbidden || arg.startsWith(`${forbidden}=`))) {
        throw new Error(`read-only invocation certificate rejected claude flag: ${forbidden}`);
      }
    }
    const modes = singleOptionValues(args, ["--permission-mode"]);
    if (modes.length !== 1 || modes[0] !== "plan") throw new Error("read-only invocation certificate requires claude --permission-mode plan");
    const prompts = singleOptionValues(args, ["--permission-prompts"]);
    if (prompts.length !== 1 || prompts[0] !== "none") throw new Error("read-only invocation certificate requires claude --permission-prompts none");
    if (!args.includes("--strict-mcp-config")) throw new Error("read-only invocation certificate requires claude --strict-mcp-config");
    const tools = variadicOptionValues(args, ["--tools"]).flatMap(value => value.split(",").map(tool => tool.trim()).filter(Boolean));
    if (!tools.includes("Read")) throw new Error("read-only invocation certificate requires the claude Read tool");
    for (const tool of tools) {
      if (!READ_ONLY_CLAUDE_TOOL_SET.has(tool)) throw new Error(`read-only invocation certificate rejected claude tool: ${tool}`);
    }
    return {
      adapter: adapterId, context_level: contextLevel, tools,
      flags: ["--permission-mode=plan", "--permission-prompts=none", "--strict-mcp-config", `--tools=${tools.join(",")}`],
    };
  }
  if (adapterId === "codex-cli") {
    for (const forbidden of ["--dangerously-bypass-approvals-and-sandbox", "--full-auto"]) {
      if (args.includes(forbidden)) throw new Error(`read-only invocation certificate rejected codex flag: ${forbidden}`);
    }
    const sandboxes = singleOptionValues(args, ["--sandbox", "-s"]);
    if (sandboxes.length !== 1 || sandboxes[0] !== "read-only") throw new Error("read-only invocation certificate requires codex sandbox read-only");
    for (const config of singleOptionValues(args, ["-c", "--config"])) {
      if (config.includes("sandbox_mode") && !config.includes("read-only")) {
        throw new Error("read-only invocation certificate rejected codex sandbox_mode override");
      }
    }
    return { adapter: adapterId, context_level: contextLevel, tools: [], flags: ["--sandbox=read-only"] };
  }
  if (adapterId === "opencode-cli") {
    if (args.includes("--auto")) throw new Error("read-only invocation certificate rejected opencode --auto");
    const agents = singleOptionValues(args, ["--agent"]);
    if (agents.length !== 1 || agents[0] !== "plan") throw new Error("read-only invocation certificate requires opencode --agent plan");
    return { adapter: adapterId, context_level: contextLevel, tools: [], flags: ["--agent=plan"] };
  }
  throw new Error(`adapter ${adapterId} has no read-only invocation profile`);
}
