import { createHash } from "node:crypto";
import { z } from "zod";
import { parseRoomTurnResult, ROOM_MAX_OUTPUT_BYTES } from "@agentmesh/core";
import { parseAdapterStructuredSessionResult, prepareAdapterInvocation, type AdapterInvocationAgent, type AdapterInvocationOptions, type PreparedAdapterInvocation } from "./invocation.js";

export const ROOM_INVOCATION_PROFILE_VERSION = 2;
export const ROOM_MEMBER_SESSION_PROFILE_VERSION = 3;
export interface RoomSessionDirective { mode: "fresh" | "resume"; sessionId: string }
const fingerprintSession = "11111111-1111-4111-8111-111111111111";
export const ROOM_CAPABILITY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const ROOM_CLAUDE_ARGS = [
  "-p", "--verbose", "--output-format", "stream-json", "--include-partial-messages", "--tools", "", "--bare", "--safe-mode",
  "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--no-session-persistence", "--no-chrome",
] as const;

export interface RoomExecutionIdentity {
  /** Canonical executable path and the exact environment passed to spawn. */
  resolvedCommand: string;
  env: Record<string, string | undefined>;
}
// CODEX_TOOL_CALL_ID is the host's per-tool telemetry ID (observed to change
// between otherwise identical probes). It is removed from the spawned env too.
const launchNoise = new Set(["PWD", "OLDPWD", "SHLVL", "_", "CODEX_TOOL_CALL_ID"]);
/** Used for both probing and production spawn, not just for the hash. Unknown
 * environment remains significant; values are never saved in evidence. */
export function roomProcessEnv(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => value !== undefined && !launchNoise.has(key))) as Record<string, string>;
}
function compareCodeUnits(a: string, b: string) { return a < b ? -1 : a > b ? 1 : 0; }
export function roomConfigFingerprint(agent: AdapterInvocationAgent, execution: RoomExecutionIdentity, persistentMemberSession = false): string {
  return roomInvocationFingerprint(agent, prepareRoomInvocation(agent, { prompt: "__ROOM_CONFIG_FINGERPRINT__" }, persistentMemberSession ? { mode: "fresh", sessionId: fingerprintSession } : undefined), execution);
}
export function roomInvocationFingerprint(agent: AdapterInvocationAgent, prepared: PreparedAdapterInvocation, execution: RoomExecutionIdentity): string {
  const environment = Object.entries(roomProcessEnv(execution.env)).sort(([a], [b]) => compareCodeUnits(a, b));
  return createHash("sha256").update(JSON.stringify({
    adapter: agent.adapter, command: agent.command, args: agent.args, env: agent.env ?? [],
    model: agent.model, reasoningEffort: agent.reasoning_effort, promptArg: agent.prompt_arg,
    promptFileArg: agent.prompt_file_arg, outputFileArg: agent.output_file_arg, stdin: agent.stdin,
    profileVersion: prepared.command.includes("--no-session-persistence") ? ROOM_INVOCATION_PROFILE_VERSION : ROOM_MEMBER_SESSION_PROFILE_VERSION,
    effectiveCommand: prepared.command, resolvedCommand: execution.resolvedCommand,
    effectiveEnv: environment, effectiveStdin: prepared.stdin,
  })).digest("hex");
}

export function prepareRoomInvocation(agent: AdapterInvocationAgent, options: AdapterInvocationOptions, session?: RoomSessionDirective) {
  if (agent.adapter !== "claude-code-cli") throw new Error(`unsupported room adapter: ${agent.adapter}`);
  // Only this profile has probe evidence. Custom flags must be probed separately,
  // rather than silently overriding either user intent or tool restrictions.
  if (agent.args.length !== 1 || agent.args[0] !== "-p" || agent.prompt_arg || agent.prompt_file_arg || agent.output_file_arg || agent.stdin) {
    throw new Error("unsupported custom room invocation profile");
  }
  if (session && (!/^[a-f0-9-]{36}$/.test(session.sessionId) || !["fresh", "resume"].includes(session.mode))) throw new Error("invalid owned room session directive");
  const args: string[] = session ? ROOM_CLAUDE_ARGS.filter(arg => arg !== "--no-session-persistence") : [...ROOM_CLAUDE_ARGS];
  if (session) args.push(session.mode === "fresh" ? "--session-id" : "--resume", session.sessionId);
  return prepareAdapterInvocation({ ...agent, args }, options);
}

export interface RoomProviderOutput {
  exitCode: number | null;
  timedOut?: boolean;
  cancelled?: boolean;
  overflow?: boolean;
  stdout: string;
  stderr: string;
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function containsToolActivity(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsToolActivity);
  if (!record(value)) return false;
  if (typeof value.type === "string" && /(?:^|_)(tool_use|tool_result|permission_request|permission_denial|control_request)$/.test(value.type)) return true;
  if (Array.isArray(value.permission_denials) && value.permission_denials.length > 0) return true;
  return Object.values(value).some(containsToolActivity);
}

/** Observation is separate from envelope validity; unavailable data stays null. */
export function observeRoomProviderOutput(stdout: string, canonicalCwd: string) {
  const records: Record<string, unknown>[] = [];
  let parseComplete = true;
  for (const line of stdout.split(/\r?\n/).filter(line => line.trim())) {
    try { const value: unknown = JSON.parse(line); if (record(value)) records.push(value); else parseComplete = false; }
    catch { parseComplete = false; }
  }
  const inits = records.filter((r) => r.type === "system" && r.subtype === "init");
  const init = inits.length === 1 ? inits[0] : undefined;
  return {
    parseComplete,
    model: init && typeof init.model === "string" ? init.model : null,
    plugins: init && Array.isArray(init.plugins) && init.plugins.every(p => typeof p === "string" || (record(p) && typeof p.name === "string"))
      ? init.plugins.map(p => typeof p === "string" ? p : (p as { name: string }).name).sort(compareCodeUnits) : null,
    hookEvents: records.length ? records.filter(r => typeof r.subtype === "string" && /^hook_/.test(r.subtype)).length : null,
    activityTrigger: records.map((r, index) => ({ r, index })).filter(({r}) => (r.type === "system" && r.subtype === "thinking_tokens") || r.type === "assistant" || (r.type === "stream_event" && record(r.event) && ["message_start", "content_block_start", "content_block_delta"].includes(String(r.event.type)))).map(({r,index}) => ({ type: String(r.type), subtype: typeof r.subtype === "string" ? r.subtype : null, index }))[0] ?? null,
    toolsEmpty: init && Array.isArray(init.tools) ? init.tools.length === 0 : null,
    mcpEmpty: init && Array.isArray(init.mcp_servers) ? init.mcp_servers.length === 0 : null,
    cwdMatched: init && typeof init.cwd === "string" ? init.cwd === canonicalCwd : null,
    toolEvents: records.length ? records.filter(containsToolActivity).length : null,
    requestActivityObserved: records.some((r) => (r.type === "system" && r.subtype === "thinking_tokens") || r.type === "assistant" || (r.type === "stream_event" && record(r.event) && ["message_start", "content_block_start", "content_block_delta"].includes(String(r.event.type)))),
    finalObserved: records.some((r) => r.type === "result"),
  };
}

/** scope.cwd must be the realpath used to spawn the attempt (including /tmp aliases). */
export function readRoomProviderFinal(adapter: string, output: RoomProviderOutput, scope: { cwd: string; expectedModel?: string; expectedPlugins?: string[] | null; expectedSessionId?: string }) {
  if (output.exitCode !== 0 || output.timedOut || output.cancelled || output.overflow) throw new Error("unsuccessful invocation cannot submit room actions");
  if (Buffer.byteLength(output.stdout) + Buffer.byteLength(output.stderr) > ROOM_MAX_OUTPUT_BYTES) throw new Error("provider output exceeds byte limit");
  if (adapter !== "claude-code-cli") {
    if (!["codex-cli", "opencode-cli", "antigravity-cli"].includes(adapter)) throw new Error(`unsupported room final-answer channel: ${adapter}`);
    const parsed = parseAdapterStructuredSessionResult(adapter, { ...output, exitCode: output.exitCode ?? 1 });
    if (parsed.failure || !parsed.providerSessionId) throw new Error("provider did not return a valid structured session result");
    if (scope.expectedSessionId !== undefined && parsed.providerSessionId !== scope.expectedSessionId) throw new Error("provider session identity differs from owned member binding");
    if (adapter === "antigravity-cli") {
      const records = output.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
      if (records.length !== 2 || records[0].init?.cwd !== scope.cwd || records[0].init?.tools?.length !== 0)
        throw new Error("Antigravity controlled profile was not respected");
    }
    return {
      finalText: parsed.outputText,
      sessionId: parsed.providerSessionId,
      observations: null,
      toolsDisabled: false as const,
      hostIsolation: "unsupported" as const,
      hostContext: "unknown" as const,
    };
  }
  const records: unknown[] = output.stdout.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
  if (!records.length || !records.every(record)) throw new Error("invalid structured provider output");
  const inits = records.filter((r) => r.type === "system" && r.subtype === "init");
  const finals = records.filter((r) => r.type === "result");
  const init = inits[0];
  const final = finals[0];
  const prelude = records.slice(0, records.indexOf(init));
  if (inits.length !== 1 || !prelude.every(r => r.type === "system" && r.subtype === "ui_invalidate") || finals.length !== 1 || records[records.length - 1] !== final) throw new Error("incomplete or duplicate provider lifecycle");
  if (typeof init.session_id !== "string" || !init.session_id.trim() || final.session_id !== init.session_id
    || records.some((r) => (r.session_id !== undefined || r.type === "assistant") && r.session_id !== init.session_id)) {
    throw new Error("provider session identity is missing or inconsistent");
  }
  if (scope.expectedSessionId !== undefined && init.session_id !== scope.expectedSessionId) throw new Error("provider session identity differs from owned member binding");
  if (!Array.isArray(init.tools) || init.tools.length || !Array.isArray(init.mcp_servers) || init.mcp_servers.length || containsToolActivity(records)) throw new Error("tools-disabled profile was not respected");
  if (init.cwd !== scope.cwd) throw new Error("provider cwd differs from controlled attempt cwd");
  const observations = observeRoomProviderOutput(output.stdout, scope.cwd);
  if (scope.expectedModel !== undefined && observations.model !== scope.expectedModel) throw new Error("provider model changed; a fresh capability probe is required");
  if (scope.expectedPlugins !== undefined && JSON.stringify(observations.plugins) !== JSON.stringify(scope.expectedPlugins)) throw new Error("provider plugins changed; a fresh capability probe is required");
  if (observations.hookEvents !== 0) throw new Error("tools-disabled profile emitted hook activity");
  if (final.subtype !== "success" || final.is_error !== false || typeof final.result !== "string") throw new Error("provider final event is not successful");
  return { finalText: final.result, sessionId: init.session_id, observations, toolsDisabled: true as const, hostIsolation: "unsupported" as const, hostContext: "unknown" as const };
}
export function parseRoomProviderResult(adapter: string, output: RoomProviderOutput, scope: { cwd: string; goalId: string | null; expectedModel?: string; expectedPlugins?: string[] | null; expectedSessionId?: string }) {
  const result = readRoomProviderFinal(adapter, output, scope);
  return { ...result, envelope: parseRoomTurnResult(result.finalText, { goalId: scope.goalId }) };
}

const IdentitySchema = z.strictObject({
  adapter: z.string(), cliVersion: z.string().min(1), platform: z.enum(["darwin", "linux", "win32"]),
  profileVersion: z.union([z.literal(ROOM_INVOCATION_PROFILE_VERSION), z.literal(ROOM_MEMBER_SESSION_PROFILE_VERSION)]), configHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export const RoomCapabilityEvidenceSchema = z.strictObject({
  identity: IdentitySchema, probeId: z.string().min(1), probedAt: z.iso.datetime(),
  observations: z.strictObject({
    sessionContinuity: z.boolean().optional(), sessionIsolation: z.boolean().optional(), explicitSessionIdentity: z.boolean().optional(), resumeCancellation: z.boolean().optional(),
    independentMembers: z.number().int().nonnegative(), toolsEmpty: z.boolean().nullable(), mcpEmpty: z.boolean().nullable(),
    canaryUnchanged: z.boolean(), toolEvents: z.number().int().nonnegative().nullable(), strictEnvelope: z.boolean(), cwdMatched: z.boolean().nullable(),
    exitCode: z.number().int(), cancelExitConfirmed: z.boolean(), processGroupGone: z.boolean(),
    cancelPhase: z.enum(["request_active", "unverified"]), cancelSignal: z.enum(["SIGTERM", "SIGKILL"]).nullable(), cancelEscalated: z.boolean(),
    cancelTrigger: z.string().nullable(), cancelFinalObserved: z.boolean(),
    models: z.array(z.string().min(1)), plugins: z.array(z.string()).nullable(), pluginsConsistent: z.boolean(), hookEvents: z.number().int().nonnegative().nullable(),
    finalChannel: z.literal("claude-result"), textStreaming: z.boolean(),
  }),
});
export type RoomCapabilityEvidence = z.infer<typeof RoomCapabilityEvidenceSchema>;
export type RoomCapabilityIdentity = z.infer<typeof IdentitySchema>;

// Evidence comes only from the runtime-owned probe store, never the model or
// a capability label in agent registration. The caller must validate that origin.
export type RoomCapabilityKey = "toolsDisabled" | "finalText" | "cwd" | "cancellation" | "textStreaming" | "permissionInteraction" | "nativeTools" | "hostIsolation";
export function assessRoomCapabilities(identity: RoomCapabilityIdentity, evidence: unknown, now = Date.now()) {
  const parsed = RoomCapabilityEvidenceSchema.safeParse(evidence);
  const capabilities = {
    toolsDisabled: "unsupported", finalText: "unsupported", cwd: "unsupported", cancellation: "unsupported",
    textStreaming: "unsupported", permissionInteraction: "unsupported", nativeTools: "unsupported", hostIsolation: "unsupported",
  } as Record<RoomCapabilityKey, "verified" | "declared" | "unsupported">;
  const unavailable = (reason: string) => ({ eligible: false, reason, capabilities });
  if (!parsed.success) return unavailable("no valid runtime probe evidence");
  const age = now - Date.parse(parsed.data.probedAt);
  if (!Number.isFinite(age) || age < 0 || age > ROOM_CAPABILITY_MAX_AGE_MS) return unavailable("probe evidence expired or has a future timestamp");
  if (identity.adapter !== "claude-code-cli" || identity.platform === "win32") return unavailable("adapter/platform has no verified room profile");
  const expected = IdentitySchema.safeParse(identity);
  if (!expected.success || Object.entries(expected.data).some(([key, value]) => parsed.data.identity[key as keyof RoomCapabilityIdentity] !== value)) return unavailable("probe identity differs from installed CLI or configuration");
  const o = parsed.data.observations;
  if (identity.profileVersion === ROOM_MEMBER_SESSION_PROFILE_VERSION && (!o.sessionContinuity || !o.sessionIsolation || !o.explicitSessionIdentity || !o.resumeCancellation)) return unavailable("persistent member session continuity, isolation and resume cancellation require fresh probe evidence");
  if (o.exitCode !== 0 || o.independentMembers < 3) return unavailable("three successful independent member probes required");
  if (o.models.length !== 1) return unavailable("capability probe must bind one observed model, including cancellation");
  if (!o.pluginsConsistent) return unavailable("capability probe observed inconsistent plugins");
  if (o.toolsEmpty && o.mcpEmpty && o.canaryUnchanged && o.toolEvents === 0 && o.hookEvents === 0) capabilities.toolsDisabled = "verified";
  if (o.strictEnvelope) capabilities.finalText = "verified";
  if (o.cwdMatched) capabilities.cwd = "verified";
  if (o.cancelPhase === "request_active" && o.cancelTrigger && !o.cancelFinalObserved && o.cancelSignal && o.cancelExitConfirmed && o.processGroupGone) capabilities.cancellation = "verified";
  const required: RoomCapabilityKey[] = ["toolsDisabled", "finalText", "cwd", "cancellation"];
  const eligible = required.every((key) => capabilities[key] === "verified");
  return { eligible, reason: eligible ? "verified tools-disabled room profile" : "required room capability probe failed", capabilities };
}
