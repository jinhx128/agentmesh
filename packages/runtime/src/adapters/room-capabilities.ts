import { createHash } from "node:crypto";
import { z } from "zod";
import { parseRoomTurnResult, ROOM_MAX_OUTPUT_BYTES } from "@agentmesh/core";
import { prepareAdapterInvocation, type AdapterInvocationAgent, type AdapterInvocationOptions, type PreparedAdapterInvocation } from "./invocation.js";

export const ROOM_INVOCATION_PROFILE_VERSION = 1;
export const ROOM_CLAUDE_ARGS = [
  "-p", "--verbose", "--output-format", "stream-json", "--tools", "", "--safe-mode",
  "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--no-session-persistence", "--no-chrome",
] as const;

export interface RoomExecutionIdentity {
  /** Canonical executable path and the exact environment passed to spawn. */
  resolvedCommand: string;
  env: Record<string, string | undefined>;
}
export function roomConfigFingerprint(agent: AdapterInvocationAgent, execution: RoomExecutionIdentity): string {
  return roomInvocationFingerprint(agent, prepareRoomInvocation(agent, { prompt: "__ROOM_CONFIG_FINGERPRINT__" }), execution);
}
export function roomInvocationFingerprint(agent: AdapterInvocationAgent, prepared: PreparedAdapterInvocation, execution: RoomExecutionIdentity): string {
  const environment = Object.entries(execution.env).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify({
    adapter: agent.adapter, command: agent.command, args: agent.args, env: agent.env ?? [],
    model: agent.model, reasoningEffort: agent.reasoning_effort, promptArg: agent.prompt_arg,
    promptFileArg: agent.prompt_file_arg, outputFileArg: agent.output_file_arg, stdin: agent.stdin,
    profileVersion: ROOM_INVOCATION_PROFILE_VERSION,
    effectiveCommand: prepared.command, resolvedCommand: execution.resolvedCommand,
    effectiveEnv: environment, effectiveStdin: prepared.stdin,
  })).digest("hex");
}

export function prepareRoomInvocation(agent: AdapterInvocationAgent, options: AdapterInvocationOptions) {
  if (agent.adapter !== "claude-code-cli") throw new Error(`unsupported room adapter: ${agent.adapter}`);
  // Only this profile has probe evidence. Custom flags must be probed separately,
  // rather than silently overriding either user intent or tool restrictions.
  if (agent.args.length !== 1 || agent.args[0] !== "-p" || agent.prompt_arg || agent.prompt_file_arg || agent.output_file_arg || agent.stdin) {
    throw new Error("unsupported custom room invocation profile");
  }
  return prepareAdapterInvocation({ ...agent, args: [...ROOM_CLAUDE_ARGS] }, options);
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
  if (typeof value.type === "string" && /^(tool_use|server_tool_use|tool_result|permission_request|control_request)$/.test(value.type)) return true;
  return Object.values(value).some(containsToolActivity);
}

/** Observation is separate from envelope validity; unavailable data stays null. */
export function observeRoomProviderOutput(stdout: string, canonicalCwd: string) {
  let records: Record<string, unknown>[] = [];
  try {
    const parsed: unknown[] = stdout.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
    if (parsed.every(record)) records = parsed;
  } catch { /* An incomplete streaming tail is not a valid recorded observation. */ }
  const inits = records.filter((r) => r.type === "system" && r.subtype === "init");
  const init = inits.length === 1 ? inits[0] : undefined;
  return {
    toolsEmpty: init && Array.isArray(init.tools) ? init.tools.length === 0 : null,
    mcpEmpty: init && Array.isArray(init.mcp_servers) ? init.mcp_servers.length === 0 : null,
    cwdMatched: init && typeof init.cwd === "string" ? init.cwd === canonicalCwd : null,
    toolEvents: records.length ? records.filter(containsToolActivity).length : null,
    requestActivityObserved: records.some((r) => (r.type === "system" && r.subtype === "thinking_tokens") || r.type === "assistant" || r.type === "stream_event"),
    finalObserved: records.some((r) => r.type === "result"),
  };
}

/** scope.cwd must be the realpath used to spawn the attempt (including /tmp aliases). */
export function parseRoomProviderResult(adapter: string, output: RoomProviderOutput, scope: { cwd: string; goalId: string | null }) {
  if (adapter !== "claude-code-cli") throw new Error(`unsupported room final-answer channel: ${adapter}`);
  if (output.exitCode !== 0 || output.timedOut || output.cancelled || output.overflow) throw new Error("unsuccessful invocation cannot submit room actions");
  if (Buffer.byteLength(output.stdout) + Buffer.byteLength(output.stderr) > ROOM_MAX_OUTPUT_BYTES) throw new Error("provider output exceeds byte limit");
  const records: unknown[] = output.stdout.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
  if (!records.length || !records.every(record)) throw new Error("invalid structured provider output");
  const inits = records.filter((r) => r.type === "system" && r.subtype === "init");
  const finals = records.filter((r) => r.type === "result");
  const init = inits[0];
  const final = finals[0];
  if (inits.length !== 1 || records[0] !== init || finals.length !== 1 || records[records.length - 1] !== final) throw new Error("incomplete or duplicate provider lifecycle");
  if (typeof init.session_id !== "string" || !init.session_id.trim() || final.session_id !== init.session_id
    || records.some((r) => (r.session_id !== undefined || r.type === "assistant") && r.session_id !== init.session_id)) {
    throw new Error("provider session identity is missing or inconsistent");
  }
  if (!Array.isArray(init.tools) || init.tools.length || !Array.isArray(init.mcp_servers) || init.mcp_servers.length || containsToolActivity(records)) throw new Error("tools-disabled profile was not respected");
  if (init.cwd !== scope.cwd) throw new Error("provider cwd differs from controlled attempt cwd");
  if (final.subtype !== "success" || final.is_error !== false || typeof final.result !== "string") throw new Error("provider final event is not successful");
  const envelope = parseRoomTurnResult(final.result, { goalId: scope.goalId });
  return { finalText: final.result, envelope, toolsDisabled: true as const, hostContext: "unknown" as const };
}

const IdentitySchema = z.strictObject({
  adapter: z.string(), cliVersion: z.string().min(1), platform: z.enum(["darwin", "linux", "win32"]),
  profileVersion: z.literal(ROOM_INVOCATION_PROFILE_VERSION), configHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export const RoomCapabilityEvidenceSchema = z.strictObject({
  identity: IdentitySchema, probedAt: z.iso.datetime(),
  observations: z.strictObject({
    independentMembers: z.number().int().nonnegative(), toolsEmpty: z.boolean().nullable(), mcpEmpty: z.boolean().nullable(),
    canaryUnchanged: z.boolean(), toolEvents: z.number().int().nonnegative().nullable(), strictEnvelope: z.boolean(), cwdMatched: z.boolean().nullable(),
    exitCode: z.number().int(), cancelExitConfirmed: z.boolean(), processGroupGone: z.boolean(),
    cancelPhase: z.literal("request_active"), cancelSignal: z.enum(["SIGTERM", "SIGKILL"]), cancelEscalated: z.boolean(),
    finalChannel: z.literal("claude-result"), textStreaming: z.boolean(),
  }),
});
export type RoomCapabilityEvidence = z.infer<typeof RoomCapabilityEvidenceSchema>;
export type RoomCapabilityIdentity = z.infer<typeof IdentitySchema>;

// Evidence comes only from the runtime-owned probe store, never the model or
// a capability label in agent registration. The caller must validate that origin.
export function assessRoomCapabilities(identity: RoomCapabilityIdentity, evidence: unknown) {
  const parsed = RoomCapabilityEvidenceSchema.safeParse(evidence);
  const capabilities = {
    toolsDisabled: "unsupported", finalText: "unsupported", cwd: "unsupported", cancellation: "unsupported",
    textStreaming: "unsupported", permissionInteraction: "unsupported", nativeTools: "unsupported",
  } as Record<string, "verified" | "declared" | "unsupported">;
  const unavailable = (reason: string) => ({ eligible: false, reason, capabilities });
  if (!parsed.success) return unavailable("no valid runtime probe evidence");
  if (identity.adapter !== "claude-code-cli" || identity.platform === "win32") return unavailable("adapter/platform has no verified room profile");
  const expected = IdentitySchema.safeParse(identity);
  if (!expected.success || Object.entries(expected.data).some(([key, value]) => parsed.data.identity[key as keyof RoomCapabilityIdentity] !== value)) return unavailable("probe identity differs from installed CLI or configuration");
  const o = parsed.data.observations;
  if (o.exitCode !== 0 || o.independentMembers < 3) return unavailable("three successful independent member probes required");
  if (o.toolsEmpty && o.mcpEmpty && o.canaryUnchanged && o.toolEvents === 0) capabilities.toolsDisabled = "verified";
  if (o.strictEnvelope) capabilities.finalText = "verified";
  if (o.cwdMatched) capabilities.cwd = "verified";
  if (o.cancelExitConfirmed && o.processGroupGone) capabilities.cancellation = "verified";
  const eligible = ["toolsDisabled", "finalText", "cwd", "cancellation"].every((key) => capabilities[key] === "verified");
  return { eligible, reason: eligible ? "verified tools-disabled room profile" : "required room capability probe failed", capabilities };
}
