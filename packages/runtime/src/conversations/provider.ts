import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConversationProfile } from "@agentmesh/core";
import { resolveProviderTool } from "../adapters/provider-tools.js";
import { prepareRoomInvocation, roomConfigFingerprint, roomProcessEnv, type RoomSessionDirective } from "../adapters/room-capabilities.js";
import { buildAgentProcessEnv } from "../process-env.js";
import { fingerprintSettings } from "../adapters/restricted-profile.js";

const execute = promisify(execFile);
const CONVERSATION_CONTROL_TOOL_IDS = new Set(["claude-code-cli"]);

export function supportsConversationControlTool(toolId: string): boolean {
  return CONVERSATION_CONTROL_TOOL_IDS.has(toolId) && process.platform !== "win32";
}

/** Uses the existing tools-disabled adapter mechanism, without starting a Room. */
export async function prepareConversationProvider(profile: ConversationProfile) {
  if (!supportsConversationControlTool(profile.toolId)) throw new Error("CONTROL_PROVIDER_UNVERIFIED");
  const resolution = resolveProviderTool({ id: "direct", label: "conversation", adapter: profile.toolId, command: "claude", args: ["-p"], env: [], capabilities: [] }, { enabled: true, probeTimeoutMs: 500 });
  if (!resolution.ok || !resolution.path) throw new Error("PROVIDER_UNAVAILABLE");
  const env = roomProcessEnv(buildAgentProcessEnv({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }, { adapterId: profile.toolId }));
  const [version, help] = await Promise.all([
    execute(resolution.path, ["--version"], { env, timeout: 3000, maxBuffer: 65536 }),
    execute(resolution.path, ["--help"], { env, timeout: 3000, maxBuffer: 128 * 1024 }),
  ]);
  if (!["--bare", "auto-memory", "--safe-mode", "--tools", "--session-id", "--resume"].every(flag => help.stdout.includes(flag))) throw new Error("CONTROL_PROVIDER_UNVERIFIED");
  const agent = { id: "direct", adapter: profile.toolId, command: resolution.path, args: ["-p"], model: profile.model,
    ...(profile.reasoningEffort !== "none" ? { reasoning_effort: profile.reasoningEffort } : {}) };
  const execution = { resolvedCommand: resolution.path, env };
  // Refer to the CLI's own auth configuration; never parse or copy its contents.
  // Bare mode requires an explicit apiKeyHelper/settings reference for this login path.
  const settingsPath = path.join(os.homedir(), ".claude", "settings.json"), settings = existsSync(settingsPath) ? fingerprintSettings(settingsPath) : null;
  const identityHash = createHash("sha256").update(JSON.stringify({ version: version.stdout.trim(), fingerprint: roomConfigFingerprint(agent, execution, true), settings })).digest("hex");
  return { agent, execution, identityHash, version: version.stdout.trim(),
    invocation: (prompt: string, cwd: string, session: RoomSessionDirective) => {
      if (settings && JSON.stringify(fingerprintSettings(settings.path)) !== JSON.stringify(settings)) throw new Error("PROVIDER_SETTINGS_CHANGED");
      const invocation = prepareRoomInvocation(agent, { prompt, workspace: cwd }, session);
      if (settings) invocation.command.push("--settings", settings.path);
      return invocation;
    }, classifier: (prompt: string, cwd: string) => {
      if (settings && JSON.stringify(fingerprintSettings(settings.path)) !== JSON.stringify(settings)) throw new Error("PROVIDER_SETTINGS_CHANGED");
      const lowSupported = /--effort\b[\s\S]{0,240}\blow\b/.test(help.stdout);
      const invocation = prepareRoomInvocation({ ...agent, ...(lowSupported ? { reasoning_effort: "low" } : {}) }, { prompt, workspace: cwd });
      if (settings) invocation.command.push("--settings", settings.path);
      return invocation;
    } };
}
