import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { existsSync, statSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConversationProfile } from "@agentmesh/core";
import { resolveProviderTool } from "../adapters/provider-tools.js";
import { prepareAdapterInvocation } from "../adapters/invocation.js";
import { prepareRoomInvocation, roomInvocationFingerprint, roomProcessEnv, type RoomSessionDirective } from "../adapters/room-capabilities.js";
import { buildAgentProcessEnv } from "../process-env.js";
import { fingerprintSettings } from "../adapters/restricted-profile.js";
import { boundedProviderLaunch } from "./native-boundary.js";
import { selfCheckedContract } from "./compat-evidence.js";
import { openCode2Environment, openCode2IsolatedEnvironment, openCode2SessionCheck, prepareOpenCode2Invocation } from "./opencode2.js";
import { codexIsolationSources, codexDisabledMcp, codexIsolationArguments, codexIsolationProfileIdentity, prepareCodexIsolatedInvocation, CODEX_ISOLATION_CONTRACTS, codexIsolationContract } from "./codex-isolation.js";
import { ANTIGRAVITY_VERSION, ANTIGRAVITY_PROFILE_HASH, ANTIGRAVITY_ISOLATION_CONTRACT, antigravityEnvironment, prepareAntigravityInvocation } from "./antigravity.js";
import { routeIdentity } from "./route-identity.js";

const execute = promisify(execFile);
const CONVERSATION_CONTROL_TOOL_IDS = new Set(["claude-code-cli", "codex-cli", "antigravity-cli", "opencode-cli"]);
const FINGERPRINT_SESSION = "11111111-1111-4111-8111-111111111111";
const FINGERPRINT_CWD = "/agentmesh/conversation-fingerprint";
type ConversationDirectInvocation = ReturnType<typeof prepareRoomInvocation>;

export function supportsConversationControlTool(toolId: string): boolean {
  return CONVERSATION_CONTROL_TOOL_IDS.has(toolId) && process.platform !== "win32";
}

/** Uses each CLI's verified non-interactive session protocol without starting a Room. */
/** Controlled permissions run through a configuration verified for one exact CLI version. The message
 * stays ISOLATION_PROBE_UNSUPPORTED for existing capability checks; the fields say what was found. */
export class ToolVersionUnverifiedError extends Error {
  constructor(readonly toolId: string, readonly detected: string, readonly verified: string) { super("ISOLATION_PROBE_UNSUPPORTED"); }
}
const versionText = (stdout: string) => stdout.trim().split(/\r?\n/)[0]?.slice(0, 80) ?? "";

export async function prepareConversationProvider(profile: ConversationProfile, options: { historyIsolation?: boolean; bounded?: boolean; boundedProbes?: boolean; baseEnv?: NodeJS.ProcessEnv;
  /** Only the compatibility self-check prepares a version that has neither a pinned contract nor evidence. */
  allowUnverified?: boolean } = {}) {
  if (options.bounded && (process.platform !== "darwin" || !["claude-code-cli", "codex-cli", "opencode-cli"].includes(profile.toolId))) throw Error("NATIVE_PERMISSION_CHANNEL_UNAVAILABLE");
  if (profile.toolId === "antigravity-cli") return prepareAntigravityProvider(profile);
  if (options.historyIsolation && !CONVERSATION_CONTROL_TOOL_IDS.has(profile.toolId)) throw new Error("ISOLATION_PROBE_UNSUPPORTED");
  if (!supportsConversationControlTool(profile.toolId)) throw new Error("CONTROL_PROVIDER_UNVERIFIED");
  const defaults = providerDefaults(profile.toolId);
  const resolution = resolveProviderTool({ id: "direct", label: "conversation", adapter: profile.toolId, command: defaults.command, args: defaults.args, env: [], capabilities: [] }, { enabled: true, probeTimeoutMs: 500 });
  if (!resolution.ok || !resolution.path) throw new Error("PROVIDER_UNAVAILABLE");
  const env = roomProcessEnv(buildAgentProcessEnv(profile.toolId === "claude-code-cli" ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } : undefined, { adapterId: profile.toolId, baseEnv: options.baseEnv }));
  const probes = await providerProbes(profile.toolId, resolution.path, env, options.bounded || options.boundedProbes);
  assertVerifiedHelp(profile.toolId, probes);
  const codexIsolated = options.historyIsolation && profile.toolId === "codex-cli";
  // Do not make old user config warnings fatal. The isolation profile itself is
  // schema-checked against this CLI version; other versions need new verification.
  // A version without a pinned integration contract can still pass the offline self-check.
  const selfChecked = options.historyIsolation ? selfCheckedContract(profile.toolId, probes.version.stdout, resolution.path) : undefined;
  const codexContract = codexIsolated ? codexIsolationContract(probes.version.stdout) ?? selfChecked : undefined;
  if (codexIsolated && !codexContract && !options.allowUnverified) throw new ToolVersionUnverifiedError(profile.toolId, versionText(probes.version.stdout), Object.keys(CODEX_ISOLATION_CONTRACTS).map(v => "codex-cli " + v).join("、"));
  const codexSources = codexIsolated ? codexIsolationSources(env) : undefined;
  const codexMcp = codexSources ? codexDisabledMcp(codexSources) : [];
  const openCode2 = profile.toolId === "opencode-cli" && /^(?:opencode\s+)?v?2\./.test(probes.version.stdout.trim());
  if (options.historyIsolation && profile.toolId === "opencode-cli" && !openCode2) throw new ToolVersionUnverifiedError(profile.toolId, versionText(probes.version.stdout), "opencode 2.x");
  if (openCode2) {
    Object.assign(env, options.historyIsolation ? openCode2IsolatedEnvironment : openCode2Environment);
    // Native calls use private per-member cwd values. Resolve configuration before
    // fingerprinting so relative paths cannot select different files after dispatch.
    if (options.historyIsolation) for (const key of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "XDG_CONFIG_HOME"]) {
      if (env[key]) env[key] = path.resolve(env[key]);
    }
  }
  const agent = {
    id: "direct",
    adapter: profile.toolId,
    command: resolution.path,
    args: defaults.args,
    model: profile.model,
    ...(profile.reasoningEffort !== "none" ? { reasoning_effort: profile.reasoningEffort } : {}),
  };
  const execution = { resolvedCommand: resolution.path, env };
  const settingsPath = providerSettingsPath(profile.toolId, env);
  const settings = existsSync(settingsPath) ? fingerprintSettings(settingsPath) : null;
  // Opt-in evidence also binds alternate and managed config sources. Missing files matter:
  // adding one after verification must invalidate the proof and any existing isolated binding.
  const isolationSettings = openCode2 && options.historyIsolation ? openCodeIsolationSettings(env) : undefined;
  const fingerprintInvocation = openCode2
    ? prepareOpenCode2Invocation(agent, "__ROOM_CONFIG_FINGERPRINT__", { mode: "resume", sessionId: FINGERPRINT_SESSION })
    : controlInvocation(agent, "__ROOM_CONFIG_FINGERPRINT__", FINGERPRINT_CWD, { mode: "resume", sessionId: FINGERPRINT_SESSION });
  // Files are bound by content only: editors that save by renaming, and CLIs that rewrite their own
  // config, produce a new inode with the same bytes.
  const contents = (file: typeof settings) => file && { path: file.path, hash: file.hash };
  const sourceContents = (sources: typeof codexSources) => sources && { ...sources,
    files: sources.files.map(file => ({ ...file, fingerprint: contents(file.fingerprint) })), catalog: contents(sources.catalog) };
  const isolationContents = (files: typeof isolationSettings) => files?.map(file => ({ path: file.path, fingerprint: contents(file.fingerprint) }));
  /** Everything that shapes the launch; keys cached isolation evidence. Not what a session is bound to. */
  const identityHash = createHash("sha256").update(JSON.stringify({
    version: probes.version.stdout.trim(),
    ...(options.bounded && { transport: "owned-seatbelt-v1" }),
    fingerprint: roomInvocationFingerprint(agent, fingerprintInvocation, execution),
    settings: contents(settings),
    ...(isolationSettings ? { isolationSettings: isolationContents(isolationSettings) } : {}),
    ...(codexSources ? { codexSources: sourceContents(codexSources), codexProfile: codexIsolationArguments("/agentmesh/owned-codex-home", codexMcp), codexProfileIdentity: codexIsolationProfileIdentity(profile.model, codexSources) } : {}),
  })).digest("hex");
  const routeFiles = codexSources ? codexSources.files.map(file => file.path) : isolationSettings ? isolationSettings.map(file => file.path) : [settingsPath];
  /** What a member session is bound to: tool, model and the service route. Read fresh on every call. */
  const route = () => routeIdentity({ toolId: profile.toolId, model: profile.model, env, files: routeFiles });
  const assertSettingsCurrent = () => {
    const current = existsSync(settingsPath) ? fingerprintSettings(settingsPath) : null;
    if (JSON.stringify(contents(current)) !== JSON.stringify(contents(settings))) throw new Error("PROVIDER_SETTINGS_CHANGED");
    if (isolationSettings && JSON.stringify(isolationContents(openCodeIsolationSettings(env))) !== JSON.stringify(isolationContents(isolationSettings))) throw new Error("PROVIDER_SETTINGS_CHANGED");
    if (codexSources && JSON.stringify(sourceContents(codexIsolationSources(env))) !== JSON.stringify(sourceContents(codexSources))) throw new Error("PROVIDER_SETTINGS_CHANGED");
  };
  return {
    agent,
    execution,
    identityHash, route,
    version: probes.version.stdout.trim(),
    // These text-only profiles are integration-tested with the pinned CLI
    // protocols. Model/effort changes do not re-enable ambient context or tools.
    // Unrecognized versions still require separate integration/evidence.
    isolationContract: profile.toolId === "claude-code-cli" && probes.version.stdout.trim() === "2.1.319 (Claude Code)"
      ? "claude-safe-mode-2.1.319-v1"
      : codexIsolated ? codexContract
      : options.historyIsolation && openCode2 && /^(?:opencode\s+)?v?2\.2\.6$/.test(probes.version.stdout.trim())
        ? "opencode-instructions-2.2.6-v1"
      : profile.toolId === "claude-code-cli" || openCode2 ? selfChecked : undefined,
    sessionCheck: (cwd: string, session: RoomSessionDirective) => {
      assertSettingsCurrent(); assertOwnedSessionDirective(session);
      return openCode2 ? openCode2SessionCheck(agent.command, cwd, session) : undefined;
    },
    invocation: (prompt: string, cwd: string, session: RoomSessionDirective, stateDirectory = cwd): ConversationDirectInvocation => {
      assertSettingsCurrent();
      assertOwnedSessionDirective(session);
      const invocation = openCode2 ? prepareOpenCode2Invocation(agent, prompt, session) : controlInvocation(agent, prompt, cwd, session);
      if (profile.toolId === "claude-code-cli" && settings) invocation.command.push("--settings", settings.path);
      if (codexSources) return prepareCodexIsolatedInvocation(invocation, stateDirectory, codexSources, codexMcp, profile.model);
      return invocation;
    },
    classifier: (prompt: string, cwd: string): ConversationDirectInvocation => {
      assertSettingsCurrent();
      const classifierAgent = profile.toolId === "claude-code-cli" && /--effort\b[\s\S]{0,240}\blow\b/.test(probes.help.stdout)
        ? { ...agent, reasoning_effort: "low" }
        : agent;
      const invocation = openCode2 ? prepareOpenCode2Invocation(classifierAgent, prompt) : classifierInvocation(classifierAgent, prompt, cwd);
      if (profile.toolId === "claude-code-cli" && settings) invocation.command.push("--settings", settings.path);
      return invocation;
    },
  };
}

async function prepareAntigravityProvider(profile: ConversationProfile) {
  if (!supportsConversationControlTool(profile.toolId)) throw new Error("CONTROL_PROVIDER_UNVERIFIED");
  const resolution = resolveProviderTool({ id: "direct", label: "conversation", adapter: profile.toolId, command: "agy", args: [], env: [], capabilities: [] }, { enabled: true, probeTimeoutMs: 500 });
  if (!resolution.ok || !resolution.path) throw new Error("PROVIDER_UNAVAILABLE");
  const env = antigravityEnvironment(roomProcessEnv(buildAgentProcessEnv(undefined, { adapterId: profile.toolId })));
  const base = { env, timeout: 3000, maxBuffer: 128 * 1024, encoding: "utf8" as const };
  const [version, help] = await Promise.all([
    execute(resolution.path, ["--version"], base), execute(resolution.path, ["acp", "--help"], base),
  ]);
  const detail = `${help.stdout}\n${help.stderr}`;
  if (version.stdout.trim() !== ANTIGRAVITY_VERSION
    || !["--gemini-dir", "--app-data-dir", "--agent", "--include-default-customizations", "--disable-telemetry"].every(flag => detail.includes(flag))) {
    throw new Error("CONTROL_PROVIDER_UNVERIFIED");
  }
  const executableIdentity = () => { const stat = statSync(resolution.path!); return [stat.dev, stat.ino, stat.size, stat.mtimeMs]; };
  const binary = executableIdentity();
  const assertCurrent = () => { if (JSON.stringify(executableIdentity()) !== JSON.stringify(binary)) throw new Error("PROVIDER_SETTINGS_CHANGED"); };
  // ACP has no native tools. PATH is used to resolve the executable above;
  // bind that resolved binary, not unrelated entries from a GUI/terminal launch.
  // Locale/terminal presentation does not select credentials or session config.
  // Home, proxy, certificate and all other allowed environment remain bound.
  const identityEnv = Object.entries(env).filter(([name]) => !/^(?:PATH|TERM|COLORTERM|LANG|LC_[A-Z_]+)$/.test(name));
  const identityHash = createHash("sha256").update(JSON.stringify({ adapter: profile.toolId, model: profile.model, effort: profile.reasoningEffort,
    version: version.stdout.trim(), executable: resolution.path, binary, profile: ANTIGRAVITY_PROFILE_HASH, env: identityEnv.sort(([a], [b]) => a.localeCompare(b)) })).digest("hex");
  return {
    agent: { id: "direct", adapter: profile.toolId, command: resolution.path, args: [], model: profile.model, reasoning_effort: profile.reasoningEffort },
    execution: { resolvedCommand: process.execPath, env }, identityHash,
    route: () => routeIdentity({ toolId: profile.toolId, model: profile.model, env, files: [] }), version: version.stdout.trim(),
    isolationContract: ANTIGRAVITY_ISOLATION_CONTRACT,
    sessionCheck: () => undefined,
    invocation: (prompt: string, cwd: string, session: RoomSessionDirective, stateDirectory = cwd) => {
      assertCurrent(); assertOwnedSessionDirective(session);
      return prepareAntigravityInvocation(resolution.path!, profile.model, profile.reasoningEffort, prompt, cwd, session, stateDirectory);
    },
    classifier: (prompt: string, cwd: string) => {
      assertCurrent();
      return prepareAntigravityInvocation(resolution.path!, profile.model, profile.reasoningEffort, prompt, cwd,
        { mode: "fresh", sessionId: FINGERPRINT_SESSION }, path.dirname(cwd));
    },
  };
}

function openCodeIsolationSettings(env: Record<string, string>) {
  const config = env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode");
  const system = process.platform === "darwin" ? "/Library/Application Support/opencode" : "/etc/opencode";
  const sources = [path.join(config, "opencode.json"), path.join(config, "opencode.jsonc"),
    path.join(system, "opencode.json"), path.join(system, "opencode.jsonc"),
    ...(env.OPENCODE_CONFIG ? [path.resolve(env.OPENCODE_CONFIG)] : []),
    ...(process.platform === "darwin" ? ["/Library/Managed Preferences/ai.opencode.managed.plist",
      path.join("/Library/Managed Preferences", os.userInfo().username, "ai.opencode.managed.plist")] : [])];
  return [...new Set(sources)].map(file => ({ path: file, fingerprint: existsSync(file) ? fingerprintSettings(file) : null }));
}

function providerDefaults(toolId: string): { command: string; args: string[] } {
  if (toolId === "claude-code-cli") return { command: "claude", args: ["-p"] };
  if (toolId === "codex-cli") return { command: "codex", args: ["exec"] };
  if (toolId === "opencode-cli") return { command: "opencode", args: ["run"] };
  throw new Error("CONTROL_PROVIDER_UNVERIFIED");
}

function providerProbes(toolId: string, command: string, env: Record<string, string>, bounded = false) {
  async function probe(args: string[]) {
    if (!bounded) return execute(command, args, base);
    const state = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agentmesh-provider-probe-")));
    try {
      const launch = boundedProviderLaunch({ toolId, metadataOnly: true, command, args, cwd: state, state, env: {PATH:"/usr/bin:/bin"} });
      return await execute(launch.command, launch.args, {...base, cwd: state, env:launch.env});
    } finally { rmSync(state, {recursive:true,force:true}); }
  }
  const base = { env, timeout: 3000, maxBuffer: 128 * 1024, encoding: "utf8" as const };
  if (toolId === "codex-cli") {
    return Promise.all([
      probe(["--version"]),
      probe(["--help"]),
      probe(["exec", "--help"]),
      probe(["exec", "resume", "--help"]),
    ]).then(([version, help, execHelp, resumeHelp]) => ({ version, help, detail: [help, execHelp, resumeHelp].map((probe) => `${probe.stdout}\n${probe.stderr}`).join("\n") }));
  }
  if (toolId === "opencode-cli") {
    return Promise.all([
      probe(["--version"]),
      probe(["--help"]),
      probe(["run", "--help"]),
    ]).then(([version, help, runHelp]) => ({ version, help, detail: [help, runHelp].map((probe) => `${probe.stdout}\n${probe.stderr}`).join("\n") }));
  }
  return Promise.all([
    probe(["--version"]),
    probe(["--help"]),
  ]).then(([version, help]) => ({ version, help, detail: `${help.stdout}\n${help.stderr}` }));
}

function assertVerifiedHelp(toolId: string, probes: { detail: string; version: { stdout: string } }) {
  const openCodeMajor = /^(?:opencode\s+)?v?(\d+)\./.exec(probes.version.stdout.trim())?.[1];
  if (toolId === "opencode-cli" && !["1", "2"].includes(openCodeMajor ?? "")) throw new Error("CONTROL_PROVIDER_UNVERIFIED");
  const required = toolId === "codex-cli"
    ? ["resume", "--json", "--sandbox", "--skip-git-repo-check", "--ephemeral", "--ignore-rules"]
    : toolId === "opencode-cli"
      ? openCodeMajor === "2" ? ["run", "api", "--format", "--session", "--agent", "--model", "--standalone", "--archived"] : ["run", "--format", "--session", "--dir", "--pure", "--agent", "--variant"]
      : ["--bare", "auto-memory", "--safe-mode", "--tools", "--session-id", "--resume"];
  if (!required.every((flag) => probes.detail.includes(flag))) throw new Error("CONTROL_PROVIDER_UNVERIFIED");
}

function providerSettingsPath(toolId: string, env: Record<string, string>) {
  return toolId === "claude-code-cli"
    ? path.join(os.homedir(), ".claude", "settings.json")
    : toolId === "codex-cli"
      ? path.resolve(env.CODEX_HOME || path.join(os.homedir(), ".codex"), "config.toml")
      : path.join(os.homedir(), ".config", "opencode", "opencode.json");
}

function assertOwnedSessionDirective(session: RoomSessionDirective) {
  if (!["fresh", "resume"].includes(session.mode) || !/^[A-Za-z0-9_-]{8,200}$/.test(session.sessionId)) throw new Error("invalid owned conversation session directive");
}

function controlInvocation(
  agent: ReturnType<typeof providerAgent>,
  prompt: string,
  cwd: string,
  session: RoomSessionDirective,
): ConversationDirectInvocation {
  if (agent.adapter === "claude-code-cli") return prepareRoomInvocation(agent, { prompt, workspace: cwd }, session);
  assertOwnedSessionDirective(session);
  if (agent.adapter === "codex-cli") {
    const args = [
      "exec",
      ...(session.mode === "resume" ? ["resume"] : []),
      "--json",
      "--skip-git-repo-check",
      "--ignore-rules",
      ...(session.mode === "fresh" ? ["--sandbox", "read-only", "-C", cwd] : []),
      ...(session.mode === "resume" ? [session.sessionId] : []),
    ];
    return prepareAdapterInvocation({ ...agent, args }, { prompt, workspace: cwd });
  }
  if (agent.adapter === "opencode-cli") {
    const args = [
      "run",
      "--format",
      "json",
      "--pure",
      "--agent",
      "plan",
      "--dir",
      cwd,
      ...(session.mode === "resume" ? ["--session", session.sessionId] : []),
    ];
    return prepareAdapterInvocation({ ...agent, args }, { prompt, workspace: cwd });
  }
  throw new Error(`unsupported conversation provider: ${agent.adapter}`);
}

function classifierInvocation(agent: ReturnType<typeof providerAgent>, prompt: string, cwd: string): ConversationDirectInvocation {
  if (agent.adapter === "claude-code-cli") return prepareRoomInvocation(agent, { prompt, workspace: cwd });
  if (agent.adapter === "codex-cli") {
    return prepareAdapterInvocation({
      ...agent,
      args: ["exec", "--json", "--skip-git-repo-check", "--ignore-rules", "--sandbox", "read-only", "--ephemeral", "-C", cwd],
    }, { prompt, workspace: cwd });
  }
  if (agent.adapter === "opencode-cli") {
    return prepareAdapterInvocation({
      ...agent,
      args: ["run", "--format", "json", "--pure", "--agent", "plan", "--dir", cwd],
    }, { prompt, workspace: cwd });
  }
  throw new Error(`unsupported conversation provider: ${agent.adapter}`);
}

function providerAgent(profile: ConversationProfile) {
  return {
    id: "direct",
    adapter: profile.toolId,
    command: providerDefaults(profile.toolId).command,
    args: providerDefaults(profile.toolId).args,
    model: profile.model,
    ...(profile.reasoningEffort !== "none" ? { reasoning_effort: profile.reasoningEffort } : {}),
  };
}
