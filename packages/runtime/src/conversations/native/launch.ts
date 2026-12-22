import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConversationPermissionMode } from "@agentmesh/core";
import { fileURLToPath } from "node:url";
import type { ConversationImage } from "../image-input.js";
import { parseJsonc, readClaudeRouting } from "../route-identity.js";
import { CODEX_EXTENSIONS_OFF, CODEX_SKILLS_OFF, codexMcpOff } from "../../adapters/lean.js";
import { withWriteBoundary } from "./boundary.js";
import type { WorkerStart } from "./protocol.js";

/** Everything a member's native turn needs; the permission is already resolved and frozen with the turn. */
export interface NativeLaunchInput {
  toolId: string;
  /** Resolved CLI executable. */
  command: string;
  model: string;
  effort: string;
  /** Real path of the directory the member works in. */
  cwd: string;
  session: { mode: "fresh" | "resume"; sessionId: string };
  contextGeneration?: number;
  historyRecovery?: { id: string; strategy: "revert" | "rebuild"; beforeTurnId?: string };
  suppressGoalContinuation?: boolean;
  /** The member's private directory: CLI home, sessions, caches and temporary files. */
  state: string;
  level: ConversationPermissionMode;
  network: boolean;
  /** The member may use its own web search and page tools; defaults to the command network. */
  web?: boolean;
  userExtensions: boolean;
  /** Ask the person before each change or command. Has no effect for read-only members. */
  confirm?: boolean;
  /** Process environment from buildAgentProcessEnv. */
  baseEnv: Record<string, string>;
  /** Routing settings read with the route identity in the same snapshot; never re-read at launch. */
  routeSettings?: Record<string, unknown>;
  prompt: string;
  images?: ConversationImage[];
  fallbackPrompt?: string; fallbackImages?: ConversationImage[];
}

/** The worker process to start, and what it is told on its first stdin line. */
export interface NativeLaunch { command: string; args: string[]; env: Record<string, string>; stdin: string; start: WorkerStart;
  /** Whether commands can actually reach the network in this launch; can differ from what was asked. */
  network: boolean;
  /** Whether the launch runs inside AgentMesh's outer write boundary. */
  bounded: boolean }

const workerPath = fileURLToPath(new URL("./worker.js", import.meta.url));

/** Starts the member's worker, inside the outer write boundary when the tool cannot limit writes by itself. */
function workerLaunch(input: NativeLaunchInput, start: Omit<WorkerStart, "tool" | "command" | "model" | "effort" | "cwd" | "session" | "level" | "confirm" | "prompt" | "images">,
  network: boolean, bounded: boolean): NativeLaunch {
  const full: WorkerStart = { tool: input.toolId as WorkerStart["tool"], command: input.command, model: input.model, effort: input.effort, cwd: input.cwd,
    state: input.state, session: input.session, ...(input.contextGeneration ? { contextGeneration: input.contextGeneration } : {}),
    ...(input.historyRecovery ? { historyRecovery: input.historyRecovery } : {}), ...(input.suppressGoalContinuation ? { suppressGoalContinuation: true } : {}), level: input.level, confirm: confirmed(input), prompt: input.prompt,
    ...(input.images?.length ? { images: input.images } : {}), ...(input.fallbackPrompt ? { fallbackPrompt: input.fallbackPrompt } : {}),
    ...(input.fallbackImages?.length ? { fallbackImages: input.fallbackImages } : {}), ...start };
  const base = { command: process.execPath, args: [workerPath] };
  const launch = bounded ? withWriteBoundary(base, writable(input)) : base;
  return { ...launch, env: start.env, stdin: JSON.stringify(full) + "\n", start: full, network, bounded };
}

/** Confirmation only applies where a member can change things. */
const confirmed = (input: NativeLaunchInput) => input.confirm === true && input.level !== "read-only";

/** Whether the tool can keep commands offline at this level. */
export function nativeOfflineSupported(toolId: string, level: ConversationPermissionMode): boolean {
  if (level === "full-access") return false;
  return toolId === "codex-cli" || toolId === "claude-code-cli";
}

/** Whether the member may look things up on the web: any level allowed online, even where its commands stay offline. */
export function nativeWebAllowed(level: ConversationPermissionMode, requested: boolean | undefined): boolean {
  return level === "full-access" || (requested ?? level === "workspace-write");
}

/** Whether the tool can let commands reach the network at this level. */
export function nativeNetworkSupported(toolId: string, level: ConversationPermissionMode): boolean {
  return !(toolId === "codex-cli" && level === "read-only");
}

/**
 * What commands will actually do for a setting, and whether the member can run that way at all.
 * Commands always ask for the network now; only the tool's own sandbox can keep them offline
 * (Codex read-only), in which case its web search still works.
 */
export function nativeNetworkPlan(toolId: string, level: ConversationPermissionMode, requested: boolean | undefined): { network: boolean; runnable: boolean } {
  if (level === "full-access") return { network: true, runnable: true };
  requested ??= true;
  if (requested) return nativeNetworkSupported(toolId, level) ? { network: true, runnable: true } : { network: false, runnable: true };
  // Offline was asked for: a tool that cannot keep commands offline is not run.
  return nativeOfflineSupported(toolId, level) ? { network: false, runnable: true } : { network: true, runnable: false };
}

function directory(...parts: string[]) {
  const value = path.join(...parts);
  mkdirSync(value, { recursive: true, mode: 0o700 });
  return value;
}

/** Point a private file at the user's real one, so the CLI uses the user's login without AgentMesh copying it. */
function reference(file: string, target: string) {
  if (!existsSync(target)) return;
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() && readlinkSync(file) === target) return;
    throw new Error("NATIVE_REFERENCE_CHANGED");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    symlinkSync(target, file);
  }
}

/** Tool caches go to the member's private directory instead of the user's home. */
export function cacheEnv(state: string): Record<string, string> {
  const cache = directory(state, "cache"), tmp = directory(state, "tmp");
  return { TMPDIR: tmp + "/", TMP: tmp, TEMP: tmp, XDG_CACHE_HOME: cache, npm_config_cache: directory(cache, "npm"),
    PIP_CACHE_DIR: directory(cache, "pip"), YARN_CACHE_FOLDER: directory(cache, "yarn"), PNPM_HOME: directory(cache, "pnpm"), GOCACHE: directory(cache, "go") };
}

/** Codex config overrides for members: extensions off, but members may ask the person a question and get the answer in the same call. */
const CODEX_OFF = [...CODEX_EXTENSIONS_OFF, "tools.experimental_request_user_input.enabled=true"];

function codexLaunch(input: NativeLaunchInput): NativeLaunch {
  const home = directory(input.state, "codex-home"), source = input.baseEnv.CODEX_HOME || path.join(os.homedir(), ".codex");
  for (const name of ["config.toml", "auth.json"]) reference(path.join(home, name), path.join(source, name));
  const env = { ...input.baseEnv, ...cacheEnv(input.state), CODEX_HOME: home };
  const plan = nativeNetworkPlan(input.toolId, input.level, input.network);
  const sandbox = input.level === "read-only" ? "read-only" : input.level === "workspace-write" ? "workspace-write" : "danger-full-access";
  const config = [...(sandbox === "workspace-write" ? [`sandbox_workspace_write.network_access=${plan.network}`, "sandbox_workspace_write.exclude_slash_tmp=true",
      "sandbox_workspace_write.exclude_tmpdir_env_var=true", `sandbox_workspace_write.writable_roots=${JSON.stringify([realpathSync(input.state)])}`] : []),
    ...CODEX_OFF, ...(input.userExtensions ? [] : CODEX_SKILLS_OFF), ...codexMcpOff(source),
    // Its own web search follows the command network: a member allowed online can look things up itself.
    `web_search="${(input.web ?? input.network) ? "live" : "disabled"}"`];
  // Codex runs a command the person approved outside its own sandbox, so the outer boundary keeps the workspace limit.
  const confirm = confirmed(input);
  return workerLaunch(input, { env, spec: { config, sandbox, approvalPolicy: confirm ? "untrusted" : "never" } }, plan.network, confirm && sandbox === "workspace-write");
}

function claudeLaunch(input: NativeLaunchInput): NativeLaunch {
  const config = directory(input.state, "claude");
  const user = path.join(os.homedir(), ".claude");
  // The user's model route and credentials live in their settings env; nothing else is inherited.
  // The prepared provider hands over the snapshot its route identity was computed from; a direct
  // launch reads the file itself.
  const routing = input.routeSettings ?? readClaudeRouting(path.join(user, "settings.json"));
  if (input.userExtensions) for (const name of ["CLAUDE.md", "skills"]) reference(path.join(config, name), path.join(user, name));
  const plan = nativeNetworkPlan(input.toolId, input.level, input.network), confirm = confirmed(input);
  // Offline commands need Claude's own Bash sandbox (its network proxy is what blocks them); it cannot run inside
  // the outer boundary, so for read-only it also denies writes to the workspace.
  const claudeSandbox = input.level !== "full-access" && !plan.network;
  const settings = path.join(input.state, "claude-settings.json");
  // Before each page fetch Claude asks api.anthropic.com whether the domain is allowed; behind a model gateway
  // that lookup is often refused (403) and every fetch fails. Members allowed on the web skip it, as the other tools never had it.
  const web = input.web ?? input.network;
  // Claude Code discovers CLAUDE.md up the directory tree, so a workspace under the home directory picks up the
  // person's own ~/.claude/CLAUDE.md as a "project" instruction even when personal extensions are off.
  const exclusions = input.userExtensions ? {} : { claudeMdExcludes: [path.join(user, "CLAUDE.md")] };
  writeFileSync(settings, JSON.stringify({ ...routing, ...exclusions, ...(web ? { skipWebFetchPreflight: true } : {}), ...(claudeSandbox ? { sandbox: { enabled: true, autoAllowBashIfSandboxed: !confirm, allowUnsandboxedCommands: false,
    network: { allowedDomains: [] }, ...(input.level === "read-only" ? { filesystem: { denyWrite: [input.cwd] } } : {}) } } : {}) }), { mode: 0o600 });
  const permissionMode = input.level === "read-only" ? "plan" : confirm ? "default" : input.level === "full-access" ? "bypassPermissions" : "acceptEdits";
  // Claude's Bash tool keeps its scratch files under /tmp/claude-<uid> unless told otherwise; inside the write boundary that must be private.
  const caches = cacheEnv(input.state);
  const env = { ...input.baseEnv, ...caches, CLAUDE_CODE_TMPDIR: caches.TMP, CLAUDE_CONFIG_DIR: config };
  // Web search and page fetching run in Claude's own process, outside the Bash sandbox: they follow the member's network.
  const webTools = ["WebSearch", "WebFetch"];
  // A member works with its own tools only; the CLI also ships host-side tools (Workflow, Monitor, cron, messaging,
  // worktrees) whose full schemas would ride along on every request, so the member's request lists just these.
  const memberTools = ["Read", "Edit", "Write", "Bash", "NotebookEdit", "AskUserQuestion", ...(web ? webTools : [])];
  return workerLaunch(input, { env, spec: { permissionMode, settings, tools: memberTools,
    allowedTools: [...(input.level === "workspace-write" && !confirm ? ["Bash"] : []), ...(web ? webTools : [])],
    disallowedTools: ["Task", "Agent", ...(web ? [] : webTools)], extraArgs: input.userExtensions ? {} : { "disable-slash-commands": null } } }, plan.network, !claudeSandbox && input.level !== "full-access");
}

function openCodePermissions(level: ConversationPermissionMode, confirm: boolean) {
  const rule = (effect: string, ...actions: string[]) => actions.map(action => ({ action, resource: "*", effect }));
  return [...rule("allow", "*"), ...rule("deny", "subagent", "browser"),
    ...(level === "read-only" ? rule("deny", "edit") : confirm ? rule("ask", "edit", "shell") : [])];
}

/**
 * The context window each configured OpenCode model declares. Its ACP prompt result reports tokens
 * but never the window, so the user's own model config (`limit.context`) is the only source for it.
 */
export function openCodeContextWindows(env: Record<string, string>): Record<string, number> {
  const config = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const windows: Record<string, number> = {};
  for (const file of [path.join(config, "opencode", "opencode.json"), path.join(config, "opencode", "opencode.jsonc")]) {
    if (!existsSync(file)) continue;
    let parsed: unknown;
    try { parsed = parseJsonc(readFileSync(file, "utf8")); } catch { continue; }
    const settings = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
    // 1.x keeps providers under `provider`; 2.x uses `providers`.
    for (const group of [settings.provider, settings.providers]) {
      if (!group || typeof group !== "object" || Array.isArray(group)) continue;
      for (const [providerId, provider] of Object.entries(group as Record<string, Record<string, unknown>>)) {
        const models = provider?.models;
        if (!models || typeof models !== "object" || Array.isArray(models)) continue;
        for (const [key, model] of Object.entries(models as Record<string, Record<string, unknown>>)) {
          const limit = model?.limit && typeof model.limit === "object" ? model.limit as Record<string, unknown> : undefined;
          const context = Number(limit?.context);
          const id = typeof model?.id === "string" && model.id ? model.id : key;
          if (Number.isSafeInteger(context) && context > 0) windows[`${providerId}/${id}`] = context;
        }
      }
    }
  }
  return windows;
}

function openCodeLaunch(input: NativeLaunchInput): NativeLaunch {
  const data = directory(input.state, "data"), state = directory(input.state, "state");
  const sourceData = path.join(input.baseEnv.XDG_DATA_HOME || path.join(os.homedir(), ".local/share"), "opencode");
  directory(data, "opencode");
  reference(path.join(data, "opencode", "auth.json"), path.join(sourceData, "auth.json"));
  // Web search follows the member's network, like the other tools.
  const policies = ["mcp.use", "plugin.use", ...((input.web ?? input.network) ? [] : ["websearch.use"]), ...(input.userExtensions ? [] : ["skill.use"])].map(action => ({ action, resource: "*", effect: "deny" }));
  const env = { ...input.baseEnv, ...cacheEnv(input.state), PWD: input.cwd, XDG_DATA_HOME: data, XDG_STATE_HOME: state,
    OPENCODE_CONFIG_PROJECT_DISABLE: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_FILEWATCHER: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ autoupdate: false, share: "disabled", snapshots: false, policies,
      // OpenCode asks which web-search provider to use whenever none is selected, once per search.
      // A member's sandbox cannot persist that choice, so provide a default provider selection.
      websearch: { provider: "random" },
      ...(input.userExtensions ? {} : { plugins: ["-opencode.tool.skill"] }),
      agents: { agentmesh: { mode: "primary", permissions: openCodePermissions(input.level, confirmed(input)) } } }) };
  // OpenCode has no switch for command network; the outer boundary limits writes at restricted levels.
  return workerLaunch(input, { env, spec: { args: ["acp"], agent: "agentmesh", autoAllow: "deny", contextWindows: openCodeContextWindows(input.baseEnv) } }, true, input.level !== "full-access");
}

/** Where a restricted member may write: its private directory, plus the workspace when it can write there. */
function writable(input: NativeLaunchInput): string[] {
  return [realpathSync(input.state), ...(input.level === "workspace-write" ? [input.cwd] : [])];
}

export function nativeLaunch(input: NativeLaunchInput, antigravity?: (input: NativeLaunchInput) => NativeLaunch): NativeLaunch {
  if (input.toolId === "codex-cli") return codexLaunch(input);
  if (input.toolId === "claude-code-cli") return claudeLaunch(input);
  if (input.toolId === "opencode-cli") return openCodeLaunch(input);
  if (input.toolId === "antigravity-cli" && antigravity) return antigravity(input);
  throw new Error("NATIVE_TOOL_UNSUPPORTED");
}

export { writable as nativeWritableDirectories, workerLaunch as nativeWorkerLaunch, confirmed as nativeConfirmed };
