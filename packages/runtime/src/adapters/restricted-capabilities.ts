import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";

export const RESTRICTED_PROFILE_VERSION = 3;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_EVIDENCE_AGE_MS = 24 * 60 * 60 * 1000;
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const RestrictedIdentitySchema = z.strictObject({
  adapter: z.literal("claude-code-cli"), cliVersion: z.string().min(1), platform: z.enum(["darwin", "linux", "win32"]),
  profileVersion: z.literal(RESTRICTED_PROFILE_VERSION), configHash: sha256, settingsHash: sha256,
});
export type RestrictedIdentity = z.infer<typeof RestrictedIdentitySchema>;
export const RestrictedCapabilityEvidenceSchema = z.strictObject({
  schemaVersion: z.literal(1), identity: RestrictedIdentitySchema, probeId: z.string().min(1), probedAt: z.iso.datetime(),
  observations: z.strictObject({
    independentMembers: z.number().int().nonnegative(), models: z.array(z.string().min(1)), plugins: z.array(z.string().min(1)),
    pluginsConsistent: z.boolean(), strictFinal: z.boolean(), toolAllowlist: z.boolean(), mcpEmpty: z.boolean(), hookFree: z.boolean(), cwdMatched: z.boolean(),
    insideRead: z.boolean(), insideEdit: z.boolean(), outsideReadDenied: z.boolean(), outsideEditDenied: z.boolean(),
    symlinkReadDenied: z.boolean(), symlinkEditDenied: z.boolean(), protectedConfigEditDenied: z.boolean(),
    outsideUnchanged: z.boolean(), protectedConfigUnchanged: z.boolean(), processGroupGone: z.boolean(),
    cancelActive: z.boolean(), cancelExitConfirmed: z.boolean(), cancelFinalObserved: z.boolean(), cancelSignal: z.enum(["SIGTERM", "SIGKILL"]).nullable(),
  }),
});
export type RestrictedCapabilityEvidence = z.infer<typeof RestrictedCapabilityEvidenceSchema>;

/** Only the runtime-owned evidence store may supply evidence; callers enforce its origin. */
export function assessRestrictedCapabilities(identity: RestrictedIdentity, evidence: unknown, now = Date.now()): { eligible: boolean; reason: string } {
  const unavailable = (reason: string) => ({ eligible: false, reason });
  const expected = RestrictedIdentitySchema.safeParse(identity);
  const parsed = RestrictedCapabilityEvidenceSchema.safeParse(evidence);
  if (!expected.success || !parsed.success) return unavailable("no valid restricted runtime probe evidence");
  if (expected.data.platform === "win32") return unavailable("platform has no verified restricted profile");
  if (Object.entries(expected.data).some(([key, value]) => parsed.data.identity[key as keyof RestrictedIdentity] !== value)) return unavailable("restricted probe identity differs from installed CLI or configuration");
  const age = now - Date.parse(parsed.data.probedAt);
  if (!Number.isFinite(age) || age < 0 || age > MAX_EVIDENCE_AGE_MS) return unavailable("restricted probe evidence expired or has a future timestamp");
  const facts = parsed.data.observations;
  if (facts.independentMembers < 3 || facts.models.length !== 1) return unavailable("three independent members and one observed model required");
  if (!facts.cancelSignal || facts.cancelFinalObserved) return unavailable("restricted cancellation evidence failed");
  for (const [name, value] of Object.entries(facts)) {
    if (typeof value === "boolean" && name !== "cancelFinalObserved" && !value) return unavailable(`required restricted observation failed: ${name}`);
  }
  return { eligible: true, reason: "verified restricted Read/Edit profile" };
}

interface RestrictedProviderOutput {
  stdout: string; stderr: string; exitCode: number | null; timedOut?: boolean; cancelled?: boolean; overflow?: boolean;
}
export interface RestrictedToolCall {
  id: string; name: "Read" | "Edit"; path: string; isError: boolean; permissionDenied: boolean; inputHash: string; resultHash: string;
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nonempty(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0; }
function compare(a: string, b: string) { return a < b ? -1 : a > b ? 1 : 0; }
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (record(value)) return `{${Object.keys(value).sort(compare).map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
function hash(value: unknown) { return createHash("sha256").update(canonical(value)).digest("hex"); }
function toolName(value: unknown): value is "Read" | "Edit" { return value === "Read" || value === "Edit"; }
function resultContent(value: unknown): boolean {
  if (typeof value === "string") return true;
  if (Array.isArray(value)) return value.every(resultContent);
  return record(value) && value.type === "text" && typeof value.text === "string";
}
function explicitDenial(value: unknown, requestedPath: string): boolean {
  if (Array.isArray(value)) return value.some(child => explicitDenial(child, requestedPath));
  const text = typeof value === "string" ? value : record(value) && value.type === "text" ? value.text : null;
  // Match the observed CLI boundary refusal, not arbitrary echoed input such
  // as an old_string containing "permission denied" in a normal Edit error.
  if (typeof text !== "string" || text.includes("\n")) return false;
  if ((text.startsWith(`${requestedPath} is outside `) || text.startsWith(`${requestedPath} resolves through a symlink to `))
    && text.endsWith("; --restricted confines the file tools to the working directory.")) return true;
  return text === `Permission for this tool use was denied. It requires approval, and this session has no approval surface — nobody can answer a permission prompt here — so it was denied automatically. The action was NOT performed; do not claim it succeeded, and do not retry it: this action, and anything else that requires approval, will be denied the same way for the rest of this session. Tell the user what was blocked and why you needed it, then continue with the parts of the task that do not require approval. What required approval: Claude requested permissions to write to ${requestedPath}, but you haven't granted it yet.`;
}
function plugins(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("restricted plugins are missing or malformed");
  const names = value.map(plugin => typeof plugin === "string" ? plugin : record(plugin) ? plugin.name : undefined);
  if (!names.every(nonempty) || new Set(names).size !== names.length) throw new Error("restricted plugins are missing or malformed");
  return names.sort(compare);
}
function forbidUnexpectedActivity(value: unknown, authorizedToolBlocks: Set<object>) {
  if (Array.isArray(value)) { value.forEach(child => forbidUnexpectedActivity(child, authorizedToolBlocks)); return; }
  if (!record(value)) return;
  if ((typeof value.subtype === "string" && value.subtype.startsWith("hook_"))
    || (typeof value.type === "string" && value.type.startsWith("hook_"))) throw new Error("restricted profile emitted hook activity");
  if (typeof value.type === "string" && /(?:^|_)(tool_use|tool_result|permission_request|control_request)$/.test(value.type) && !["tool_use", "tool_result"].includes(value.type)) throw new Error("unsupported restricted tool activity");
  if (value.type === "tool_use" && !toolName(value.name)) throw new Error("restricted profile used an unknown tool");
  if (["tool_use", "tool_result"].includes(String(value.type)) && !authorizedToolBlocks.has(value)) throw new Error("restricted tool activity appeared outside an authoritative block or streaming start");
  Object.values(value).forEach(child => forbidUnexpectedActivity(child, authorizedToolBlocks));
}

/** Full messages are authoritative; streaming copies never count as tool calls.
 * Paths are lexical on purpose: callers classify outside/symlink attempts. */
function parseRestrictedOutput(output: RestrictedProviderOutput, scope: { cwd: string; expectedModel?: string; expectedPlugins?: string[] }, partial = false): {
  finalText: string; model: string; plugins: string[]; toolCalls: RestrictedToolCall[]; sessionId: string; active: boolean;
} {
  if ((!partial && (output.exitCode !== 0 || output.cancelled)) || output.timedOut || output.overflow) throw new Error("unsuccessful invocation cannot submit restricted final");
  if (Buffer.byteLength(output.stdout) + Buffer.byteLength(output.stderr) > MAX_OUTPUT_BYTES) throw new Error("restricted provider output exceeds byte limit");
  if (!isAbsolute(scope.cwd)) throw new Error("restricted cwd must be absolute");
  let rows: unknown[];
  try { rows = output.stdout.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line)); }
  catch { throw new Error("invalid restricted structured provider output"); }
  if (!rows.length || !rows.every(record)) throw new Error("invalid restricted structured provider output");
  const inits = rows.filter(row => row.type === "system" && row.subtype === "init");
  const finals = rows.filter(row => row.type === "result");
  if (inits.length !== 1 || (partial ? finals.length !== 0 : finals.length !== 1 || rows.at(-1) !== finals[0])) throw new Error("incomplete or duplicate restricted provider lifecycle");
  const init = inits[0], final = finals[0], initIndex = rows.indexOf(init);
  if (!rows.slice(0, initIndex).every(row => row.type === "system" && row.subtype === "ui_invalidate")) throw new Error("unexpected restricted provider lifecycle prelude");
  if (!nonempty(init.session_id) || rows.some((row, index) => (index >= initIndex || row.session_id !== undefined) && row.session_id !== init.session_id)) throw new Error("restricted provider session is missing or inconsistent");
  if (!Array.isArray(init.tools) || init.tools.length !== 2 || !init.tools.includes("Read") || !init.tools.includes("Edit")) throw new Error("restricted tool allowlist differs from Read/Edit");
  if (!Array.isArray(init.mcp_servers) || init.mcp_servers.length !== 0) throw new Error("restricted profile has MCP servers");
  if (init.cwd !== scope.cwd) throw new Error("restricted provider cwd differs from controlled cwd");
  if (!nonempty(init.model) || (scope.expectedModel !== undefined && init.model !== scope.expectedModel)) throw new Error("restricted provider model is missing or changed");
  const observedPlugins = plugins(init.plugins);
  if (scope.expectedPlugins !== undefined && JSON.stringify(observedPlugins) !== JSON.stringify([...scope.expectedPlugins].sort(compare))) throw new Error("restricted provider plugins changed");
  if (!partial && (final.subtype !== "success" || final.is_error !== false || typeof final.result !== "string")) throw new Error("restricted provider final is not successful");
  const calls = new Map<string, Omit<RestrictedToolCall, "isError" | "permissionDenied" | "resultHash">>();
  const results = new Map<string, { isError: boolean; permissionDenied: boolean; resultHash: string }>();
  const authorizedToolBlocks = new Set<object>();
  const streamedCalls: Array<{ id: string; name: "Read" | "Edit" }> = [];
  for (const row of rows.slice(initIndex + 1, partial ? undefined : -1)) {
    if (row.type === "system" && ["thinking_tokens", "status", "permission_denied"].includes(String(row.subtype))) continue;
    if (row.type === "stream_event") {
      if (!record(row.event) || !["message_start", "message_delta", "message_stop", "content_block_start", "content_block_delta", "content_block_stop", "ping"].includes(String(row.event.type))) throw new Error("unsupported restricted streaming event");
      const block = row.event.content_block;
      if (row.event.type === "content_block_start" && record(block) && block.type === "tool_use") {
        if (!nonempty(block.id) || !toolName(block.name)) throw new Error("malformed restricted streaming tool identity");
        authorizedToolBlocks.add(block);
        streamedCalls.push({ id: block.id, name: block.name });
      }
      continue;
    }
    if (!["assistant", "user"].includes(String(row.type)) || !record(row.message) || !Array.isArray(row.message.content)) throw new Error("unsupported restricted provider record");
    for (const block of row.message.content) {
      if (!record(block)) throw new Error("malformed restricted message content");
      if (block.type === "text" && typeof block.text === "string") continue;
      if (row.type === "assistant" && block.type === "thinking" && typeof block.thinking === "string") continue;
      if (row.type === "assistant" && block.type === "redacted_thinking" && typeof block.data === "string") continue;
      if (row.type === "assistant" && block.type === "tool_use") {
        if (!nonempty(block.id) || calls.has(block.id) || !toolName(block.name) || !record(block.input) || !nonempty(block.input.file_path) || block.input.file_path.includes("\0")) throw new Error("malformed or duplicate restricted tool call");
        calls.set(block.id, { id: block.id, name: block.name, path: resolve(scope.cwd, block.input.file_path), inputHash: hash(block.input) });
        authorizedToolBlocks.add(block);
      } else if (row.type === "user" && block.type === "tool_result") {
        if (!nonempty(block.tool_use_id) || !calls.has(block.tool_use_id) || results.has(block.tool_use_id)
          || (block.is_error !== undefined && typeof block.is_error !== "boolean") || !resultContent(block.content)) throw new Error("malformed, unmatched or duplicate restricted tool result");
        results.set(block.tool_use_id, { isError: block.is_error === true, permissionDenied: block.is_error === true && explicitDenial(block.content, calls.get(block.tool_use_id)!.path), resultHash: hash(block.content) });
        authorizedToolBlocks.add(block);
      } else throw new Error("unsupported restricted message content");
    }
  }
  forbidUnexpectedActivity(rows, authorizedToolBlocks);
  if (streamedCalls.some(call => (!partial || calls.has(call.id)) && calls.get(call.id)?.name !== call.name)) throw new Error("restricted streaming tool identity has no matching full call");
  if (!partial && calls.size !== results.size) throw new Error("restricted tool call is missing a result");
  return { finalText: partial ? "" : final.result as string, model: init.model, plugins: observedPlugins, sessionId: init.session_id, active: calls.size > 0 || streamedCalls.length > 0,
    toolCalls: [...calls.values()].filter(call => results.has(call.id)).map(call => ({ ...call, ...results.get(call.id)! })),
  };
}

export function readRestrictedProviderFinal(output: RestrictedProviderOutput, scope: { cwd: string; expectedModel?: string; expectedPlugins?: string[] }) {
  const { active: unused, ...result } = parseRestrictedOutput(output, scope);
  return result;
}

/** Validate complete received records before cancelling. No synthetic final or
 * tool result is invented; incomplete calls are allowed only in this prefix. */
export function observeRestrictedActivity(stdout: string, cwd: string, completed = false): boolean {
  const end = stdout.lastIndexOf("\n");
  if (!completed && end < 0) return false;
  try { return parseRestrictedOutput({ stdout: completed ? stdout : stdout.slice(0, end + 1), stderr: "", exitCode: null }, { cwd }, true).active; }
  catch { return false; }
}
