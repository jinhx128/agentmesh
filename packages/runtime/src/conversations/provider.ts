import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConversationProfile } from "@agentmesh/core";
import { resolveProviderTool } from "../adapters/provider-tools.js";
import { roomProcessEnv } from "../adapters/room-capabilities.js";
import { buildAgentProcessEnv } from "../process-env.js";
import { antigravityAgentEnvironment, antigravityEnvironment, antigravityLaunch } from "./antigravity.js";
import { assertContextArgsAllowed, assertContextLevelSupported } from "../adapters/context-level.js";
import { nativeLaunch, type NativeLaunch, type NativeLaunchInput } from "./native/launch.js";
import { routeSnapshot, type RouteSnapshot } from "./route-identity.js";
import { lookupRuntimeAdapter } from "../adapters/registry.js";

const execute = promisify(execFile);
const TOOLS = new Set(["claude-code-cli", "codex-cli", "antigravity-cli", "opencode-cli"]);

export function supportsConversationControlTool(toolId: string): boolean {
  return TOOLS.has(toolId) && process.platform !== "win32";
}

/** The installed CLI lacks an option AgentMesh relies on (it was renamed or removed in this version). */
export class ToolVersionUnverifiedError extends Error {
  constructor(readonly toolId: string, readonly detected: string, readonly missing: string[]) { super("TOOL_VERSION_UNVERIFIED"); }
}

const COMMANDS: Record<string, string> = { "claude-code-cli": "claude", "codex-cli": "codex", "opencode-cli": "opencode", "antigravity-cli": "agy" };
/** What each worker relies on; a CLI version without it cannot run a member turn. */
const REQUIRED: Record<string, { probe: string[][]; flags: string[] }> = {
  "codex-cli": { probe: [["--version"], ["app-server", "--help"]], flags: ["generate-json-schema", "--config"] },
  // The Agent SDK drives these options of the installed CLI.
  "claude-code-cli": { probe: [["--version"], ["--help"]], flags: ["--input-format", "--output-format", "--permission-mode", "--permission-prompts", "--permission-prompt-tool",
    "--session-id", "--resume", "--settings", "--setting-sources", "--strict-mcp-config", "--disallowedTools", "--disable-slash-commands"] },
  "opencode-cli": { probe: [["--version"], ["acp", "--help"]], flags: ["Agent Client Protocol"] },
  "antigravity-cli": { probe: [["--version"], ["acp", "--help"]], flags: ["--gemini-dir", "--app-data-dir", "--agent", "--include-default-customizations", "--disable-telemetry", "--dangerously-skip-permissions"] },
};

/** Where each tool keeps settings that choose its model service; a change there starts a new session binding. */
export function conversationRouteFiles(toolId: string, env: Record<string, string>): string[] {
  const home = os.homedir();
  if (toolId === "codex-cli") return [path.join(env.CODEX_HOME || path.join(home, ".codex"), "config.toml")];
  if (toolId === "claude-code-cli") return [path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "settings.json")];
  if (toolId === "opencode-cli") { const config = env.XDG_CONFIG_HOME || path.join(home, ".config"); return [path.join(config, "opencode", "opencode.json"), path.join(config, "opencode", "opencode.jsonc")]; }
  return [];
}

/** The app-server methods the Codex worker uses; app-server is marked experimental, so each CLI build is checked once. */
const CODEX_METHODS = { client: ["initialize", "thread/start", "thread/resume", "turn/start", "turn/interrupt"],
  server: ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"], notification: ["item/completed", "turn/completed"] };
const codexProtocols = new Map<string, Promise<string[]>>();
function codexProtocolMissing(command: string, env: Record<string, string>, version: string): Promise<string[]> {
  const key = `${command}\0${version}`;
  if (!codexProtocols.has(key)) codexProtocols.set(key, (async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "agentmesh-codex-schema-"));
    try {
      await execute(command, ["app-server", "generate-json-schema", "--out", directory], { env, timeout: 15000, maxBuffer: 1024 * 1024 });
      const read = (name: string) => { try { return readFileSync(path.join(directory, name), "utf8"); } catch { return ""; } };
      const files = { client: read("ClientRequest.json"), server: read("ServerRequest.json"), notification: read("ServerNotification.json") };
      return (Object.keys(CODEX_METHODS) as (keyof typeof CODEX_METHODS)[]).flatMap(kind => CODEX_METHODS[kind].filter(method => !files[kind].includes(`"${method}"`)));
    } catch { codexProtocols.delete(key); return ["app-server generate-json-schema"]; }
    finally { rmSync(directory, { recursive: true, force: true }); }
  })());
  return codexProtocols.get(key)!;
}

export type NativeTurnLaunch = Omit<NativeLaunchInput, "toolId" | "command" | "model" | "effort" | "baseEnv" | "contextLevel">;

function profileEnvironment(entries: string[] | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of entries ?? []) {
    const separator = entry.indexOf("=");
    const key = separator < 0 ? "" : entry.slice(0, separator);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error("PROVIDER_CONFIG_INVALID");
    env[key] = entry.slice(separator + 1);
  }
  return env;
}

/**
 * Agent presets store the adapter's direct-call arguments. Conversation members drive the
 * provider's structured interface instead, so remove only that direct subcommand/print flag and
 * retain the user's remaining overrides.
 */
export function conversationProviderArgs(toolId: string, args: string[] | undefined): string[] {
  const effective = [...(args ?? [])];
  const defaults = lookupRuntimeAdapter(toolId).args;
  if (defaults.length && defaults.every((value, index) => effective[index] === value)) effective.splice(0, defaults.length);
  if (toolId === "codex-cli") {
    if (effective[0] === "exec") effective.shift();
    return effective.filter(value => value !== "--skip-git-repo-check");
  }
  if (toolId === "claude-code-cli") return effective.filter(value => value !== "-p" && value !== "--print");
  if (toolId === "opencode-cli" && effective[0] === "run") effective.shift();
  return effective;
}

/** Resolves the member's CLI, checks the options its adapter needs, and builds launches for its turns. */
export async function prepareConversationProvider(profile: ConversationProfile, options: { baseEnv?: NodeJS.ProcessEnv } = {}) {
  if (!supportsConversationControlTool(profile.toolId)) throw new Error("CONTROL_PROVIDER_UNVERIFIED");
  const contextLevel = profile.contextLevel ?? "full";
  assertContextLevelSupported(profile.toolId, "conversation", contextLevel);
  const configuredCommand = profile.command ?? COMMANDS[profile.toolId];
  const environmentOverrides = profileEnvironment(profile.env);
  const antigravity = profile.toolId === "antigravity-cli";
  const launchOverrides = antigravity ? antigravityAgentEnvironment(environmentOverrides) : environmentOverrides;
  const customArgs = conversationProviderArgs(profile.toolId, profile.args);
  assertContextArgsAllowed(profile.toolId, contextLevel, customArgs);
  const resolution = resolveProviderTool({ id: "direct", label: "conversation", adapter: profile.toolId, command: configuredCommand, args: customArgs,
    env: Object.entries(launchOverrides).map(([key, value]) => `${key}=${value}`) }, { enabled: true, probeTimeoutMs: 500 });
  if (!resolution.ok || !resolution.path) throw new Error("PROVIDER_UNAVAILABLE");
  const command = resolution.path;
  const base = roomProcessEnv(buildAgentProcessEnv(antigravity ? undefined : environmentOverrides, { adapterId: profile.toolId, baseEnv: options.baseEnv }));
  const env = antigravity ? { ...antigravityEnvironment(base), ...launchOverrides } : base;
  const required = REQUIRED[profile.toolId];
  const probes = await Promise.all(required.probe.map(args => execute(command, args, { env, timeout: 4000, maxBuffer: 256 * 1024, encoding: "utf8" })
    .then(result => `${result.stdout}\n${result.stderr}`).catch(() => "")));
  const version = probes[0].trim().split(/\r?\n/)[0]?.slice(0, 80) ?? "";
  const detail = probes.slice(1).join("\n"), missing = required.flags.filter(flag => !detail.includes(flag));
  if (!version || missing.length) throw new ToolVersionUnverifiedError(profile.toolId, version, missing);
  if (profile.toolId === "codex-cli") {
    const methods = await codexProtocolMissing(command, env, version);
    if (methods.length) throw new ToolVersionUnverifiedError(profile.toolId, version, methods);
  }
  // Keys cached evidence for this exact CLI build and its option set.
  const identityHash = createHash("sha256").update(JSON.stringify({ tool: profile.toolId, version, command, model: profile.model, effort: profile.reasoningEffort,
    contextLevel, args: customArgs, env: launchOverrides })).digest("hex");
  // One read of the settings files per call: the binding is checked against exactly the routing
  // the launch will inherit, even if another program rewrites the file while the turn waits.
  let snapshot: RouteSnapshot | undefined;
  const readRoute = () => snapshot ??= routeSnapshot({ toolId: profile.toolId, model: profile.model, env, args: customArgs, files: conversationRouteFiles(profile.toolId, env) });
  const launch = (input: NativeTurnLaunch): NativeLaunch => {
    const route = readRoute();
    return nativeLaunch({ ...input, toolId: profile.toolId, command, model: profile.model, effort: profile.reasoningEffort, baseEnv: env,
      ...(Object.keys(launchOverrides).length ? { agentEnv: launchOverrides } : {}),
      contextLevel, ...(customArgs.length ? { args: customArgs } : {}),
      ...(route.launchSettings ? { routeSettings: route.launchSettings } : {}) }, antigravityLaunch);
  };
  return {
    agent: { id: "direct", adapter: profile.toolId, command, args: customArgs, env: Object.entries(launchOverrides).map(([key, value]) => `${key}=${value}`), model: profile.model, reasoning_effort: profile.reasoningEffort },
    execution: { resolvedCommand: command, env },
    version, identityHash,
    /** What a member session is bound to: tool, model and the service route. Read fresh on every call. */
    route: () => readRoute().identity,
    launch,
  };
}

export type ConversationProvider = Awaited<ReturnType<typeof prepareConversationProvider>>;
