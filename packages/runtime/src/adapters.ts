import { admitInvocation, assertInvocationActive, invocationSignal } from "./invocations/call-scope.js";
import { contextLevelOrDefault, isContextLevelSupported, type ContextLevel } from "@agentmesh/core";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { executeLegacyInvocationSync } from "./invocations/sync-call.js";
import { executeLegacyInvocation, type LegacyInvocationRequest, type LegacyInvocationOutcome } from "./invocations/legacy-call.js";
import { DEFAULT_PERMIT_WAIT_MS, InvocationPermitError, InvocationResourcePermits } from "./invocations/resource-permits.js";
import { runWindowsCallAsync, runWindowsCallSync } from "./invocations/windows-call.js";
import path from "node:path";

import {
  AgentmeshConfig,
  ConfigSourceRef,
  defaultUserConfigToml,
  loadConfig,
  loadConfigWithSources,
  parseAgentmeshToml,
  removeTomlTable,
  tomlArray,
  tomlString,
} from "./config.js";
import {
  listRuntimeAdapters,
  lookupRuntimeAdapter,
  normalizeRuntimeAdapterId,
  type RuntimeAdapterMetadata,
} from "./adapters/registry.js";
import {
  parseAdapterStructuredSessionResult,
  prepareAdapterInvocation,
  prepareAdapterSessionInvocation,
} from "./adapters/invocation.js";
import type { AdapterAttachment } from "./attachments.js";
import type { AdapterSessionDirective, AdapterStructuredResult } from "./adapters/session.js";
import { adapterUsageFormat, parseUsageOutput, type CallUsage } from "./calls/usage.js";
import { writeFileAtomic } from "./packet/io.js";
import { resolveProviderTool } from "./adapters/provider-tools.js";
import { buildAgentProcessEnv } from "./process-env.js";
import { prepareRoomInvocation, roomProcessEnv, roomConfigFingerprint, ROOM_INVOCATION_PROFILE_VERSION, ROOM_MEMBER_SESSION_PROFILE_VERSION, type RoomSessionDirective, type RoomCapabilityIdentity } from "./adapters/room-capabilities.js";

/** Resolve registration/tools in the recorded project; execute in a separate,
 * runtime-owned attempt directory. Legacy calls retain their existing API. */
export async function prepareRegisteredRoomInvocation(options: { workspace: string; executionCwd: string; agentId: string; prompt: string; configPath?: string; signal?: AbortSignal; permitDirectory?: string; session?: RoomSessionDirective; persistentMemberSession?: boolean }) {
  const workspace = realpathSync(options.workspace), executionCwd = realpathSync(options.executionCwd);
  const agent = resolveAgent(loadAgents(options.configPath, workspace), options.agentId);
  const prepared = prepareRoomInvocation(agent, { prompt: options.prompt, workspace: executionCwd }, options.session);
  const tool = resolveProviderTool(agent, { workspace });
  if (!tool.path) throw new Error("room provider executable was not found");
  const execution = { resolvedCommand: realpathSync(tool.path), env: roomProcessEnv(buildAgentProcessEnv(prepared.env, { adapterId: agent.adapter })) };
  const version = (await executeLegacyInvocation({ command: [execution.resolvedCommand, "--version"], cwd: executionCwd, captureStdout: false, timeoutMs: 10_000, waitTimeoutMs: 0, permitDirectory: options.permitDirectory, stdio: { stdin: "pipe", stdout: "pipe", stderr: "pipe" } }, execution.env, options.signal)).process;
  if (version.exitCode !== 0 || !version.closeConfirmed || !version.processGroupGone || !version.stdout.trim()) throw new Error("room provider version could not be verified");
  const identity: RoomCapabilityIdentity = { adapter: agent.adapter, cliVersion: version.stdout.trim(), platform: process.platform as RoomCapabilityIdentity["platform"], profileVersion: options.persistentMemberSession || options.session ? ROOM_MEMBER_SESSION_PROFILE_VERSION : ROOM_INVOCATION_PROFILE_VERSION, configHash: roomConfigFingerprint(agent, execution, options.persistentMemberSession || !!options.session) };
  return { workspace, executionCwd, agent, prepared, execution, identity };
}

export interface BuiltinAdapter {
  name: string;
  description: string;
  command: string;
  args: string[];
  label: string;
}

export interface AgentConfig {
  id: string;
  label: string;
  adapter: string;
  command: string;
  args: string[];
  env: string[];
  model?: string;
  reasoning_effort?: string;
  timeout_seconds?: number;
  prompt_file_arg?: string;
  prompt_arg?: string;
  output_file_arg?: string;
  stdin?: boolean;
  context_level?: ContextLevel;
  disabled?: boolean;
  source_layer?: string;
  source_path?: string;
}

export interface AgentRegistrationInput {
  agentId: string;
  adapter: string;
  command?: string;
  args?: string[];
  env?: string[];
  model: string;
  reasoningEffort?: string;
  label?: string;
  timeoutSeconds?: number;
  contextLevel?: ContextLevel;
  promptFileArg?: string;
  promptArg?: string;
  outputFileArg?: string;
  stdin?: boolean;
  disabled?: boolean;
}

export interface AgentCallRuntimeTiming {
  config_load_ms: number;
  adapter_spawn_ms: number;
  agent_total_ms: number;
  total_ms: number;
  first_output_ms?: number;
}

export interface AgentCallResult {
  exitCode: number;
  timing: AgentCallRuntimeTiming;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
  structuredSessionResult?: AdapterStructuredResult;
  usage?: CallUsage;
  /** Time spent waiting for an overlapping external permit before spawn. */
  permitWaitMs?: number;
}

export class AgentCallError extends Error {
  readonly timing: Partial<AgentCallRuntimeTiming>;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly timedOut: boolean;
  readonly usage?: CallUsage;

  constructor(
    error: Error,
    timing: Partial<AgentCallRuntimeTiming>,
    output: { stdout?: string; stderr?: string; timedOut?: boolean; usage?: CallUsage } = {},
  ) {
    super(error.message, { cause: error });
    this.name = error.name;
    this.timing = timing;
    this.stdout = output.stdout;
    this.stderr = output.stderr;
    this.timedOut = output.timedOut ?? false;
    this.usage = output.usage;
  }
}

export function agentCallTimingFromError(
  error: unknown,
): Partial<AgentCallRuntimeTiming> | undefined {
  return error instanceof AgentCallError ? error.timing : undefined;
}

export function agentCallOutputFromError(
  error: unknown,
): { stdout?: string; stderr?: string; timedOut?: boolean; usage?: CallUsage } | undefined {
  return error instanceof AgentCallError
    ? { stdout: error.stdout, stderr: error.stderr, timedOut: error.timedOut, ...(error.usage ? { usage: error.usage } : {}) }
    : undefined;
}

/** Runtime output writes happen inside a short write permit and advance the
 * write generation before the first side effect, even after the provider's
 * own process permit has been released. */
export async function writeProtectedRuntimeOutput(outputPath: string, content: string): Promise<void> {
  const parent = path.dirname(path.resolve(outputPath));
  const permits = new InvocationResourcePermits();
  const permit = await permits.acquire([parent], { mode: "write", timeoutMs: DEFAULT_PERMIT_WAIT_MS });
  try {
    await permit.markWriteAttempt();
    writeFileAtomic(outputPath, content);
  } finally {
    await permit.releaseUnspawned();
  }
}

/** Publishes a batch of already-computed artifacts under one write permit per
 * unique output directory instead of waiting once per file. Individual write
 * failures are returned per entry so callers can classify them. */
export async function writeProtectedRuntimeOutputs(
  entries: Array<{ outputPath: string; content: string }>,
): Promise<Array<{ outputPath: string; error?: unknown }>> {
  if (!entries.length) return [];
  const parents = [...new Set(entries.map(entry => path.dirname(path.resolve(entry.outputPath))))];
  if (parents.length > 32) {
    const results: Array<{ outputPath: string; error?: unknown }> = [];
    for (const entry of entries) {
      try {
        await writeProtectedRuntimeOutput(entry.outputPath, entry.content);
        results.push({ outputPath: entry.outputPath });
      } catch (error) {
        results.push({ outputPath: entry.outputPath, error });
      }
    }
    return results;
  }
  const permits = new InvocationResourcePermits();
  let permit: Awaited<ReturnType<InvocationResourcePermits["acquire"]>>;
  try {
    permit = await permits.acquire(parents, { mode: "write", timeoutMs: DEFAULT_PERMIT_WAIT_MS });
  } catch (error) {
    return entries.map(entry => ({ outputPath: entry.outputPath, error }));
  }
  const results: Array<{ outputPath: string; error?: unknown }> = [];
  try {
    await permit.markWriteAttempt();
    for (const entry of entries) {
      try {
        writeFileAtomic(entry.outputPath, entry.content);
        results.push({ outputPath: entry.outputPath });
      } catch (error) {
        results.push({ outputPath: entry.outputPath, error });
      }
    }
  } finally {
    await permit.releaseUnspawned();
  }
  return results;
}

export function agentCallPermitError(error: unknown): InvocationPermitError | undefined {
  let current: unknown = error;
  for (let depth = 0; current && depth < 8; depth += 1) {
    if (current instanceof InvocationPermitError) return current;
    current = current instanceof Error ? current.cause : undefined;
  }
  return undefined;
}

export function listAdapters(): BuiltinAdapter[] {
  return listRuntimeAdapters().map(builtinAdapterFromMetadata);
}

export function defaultAgentLabel(adapterIdOrAlias: string, canonicalModel: string): string {
  const adapter = adapterDefaults(adapterIdOrAlias);
  return `${adapter.label} (${canonicalModel.trim()})`;
}

export function appendAgentRegistration(
  configPath: string,
  input: AgentRegistrationInput,
): void {
  const adapter = adapterDefaults(input.adapter);
  const lines = [
    "",
    `[agents.${input.agentId}]`,
    `label = ${tomlString(input.label ?? adapter.label)}`,
    `adapter = ${tomlString(adapter.name)}`,
    `command = ${tomlString(input.command ?? adapter.command)}`,
    `args = ${tomlArray(input.args ?? adapter.args)}`,
    ...(input.env?.length ? [`env = ${tomlArray(input.env)}`] : []),
    `model = ${tomlString(input.model)}`,
    `reasoning_effort = ${tomlString(input.reasoningEffort ?? "high")}`,
    ...(input.timeoutSeconds === undefined ? [] : [`timeout_seconds = ${input.timeoutSeconds}`]),
    ...(input.promptFileArg === undefined ? [] : [`prompt_file_arg = ${tomlString(input.promptFileArg)}`]),
    ...(input.promptArg === undefined ? [] : [`prompt_arg = ${tomlString(input.promptArg)}`]),
    ...(input.outputFileArg === undefined ? [] : [`output_file_arg = ${tomlString(input.outputFileArg)}`]),
    ...(input.stdin ? ["stdin = true"] : []),
    ...(input.disabled ? ["disabled = true"] : []),
    `context_level = ${tomlString(input.contextLevel ?? "full")}`,
    'context_mode = "workspace-aware"',
    "",
  ];
  mkdirSync(path.dirname(configPath), { recursive: true });
  if (!existsSync(configPath)) {
    writeFileSync(configPath, defaultUserConfigToml(), { encoding: "utf-8" });
  }
  appendFileSync(configPath, lines.join("\n"), { encoding: "utf-8" });
}

export function removeAgentRegistration(configPath: string, agentId: string): void {
  if (!existsSync(configPath)) {
    throw new Error(`agent not found: ${agentId}`);
  }
  const content = readFileSync(configPath, { encoding: "utf-8" });
  const config = parseAgentmeshToml(content, configPath);
  if (!Object.hasOwn(config.agents, agentId)) {
    throw new Error(`agent not found: ${agentId}`);
  }
  const updated = removeTomlTable(content, `agents.${agentId}`);
  if (updated === undefined) {
    throw new Error(`agent table not found in config: ${agentId}`);
  }
  writeFileSync(configPath, updated, { encoding: "utf-8" });
}

export function loadAgents(configPath?: string, cwd = process.cwd()): Record<string, AgentConfig> {
  const config = loadConfig(configPath, cwd);
  return normalizeAgents(config);
}

export function loadAgentsWithSources(configPath?: string, cwd = process.cwd()): Record<string, AgentConfig> {
  const loaded = loadConfigWithSources(configPath, cwd);
  return normalizeAgents(loaded.config, loaded.agentSources);
}

export function normalizeAgents(
  config: AgentmeshConfig,
  sources: Record<string, ConfigSourceRef> = {},
): Record<string, AgentConfig> {
  return Object.fromEntries(
    Object.entries(config.agents).map(([id, payload]) => [
      id,
      normalizeAgent(id, payload, sources[id]),
    ]),
  );
}

export function resolveAgent(agents: Record<string, AgentConfig>, name: string): AgentConfig {
  if (agents[name]) {
    if (agents[name].disabled) {
      throw new Error(`agent is disabled: ${name}`);
    }
    return agents[name];
  }
  throw new Error(`unknown agent: ${name}`);
}

export function runAgentCall(options: {
  configPath?: string;
  cwd?: string;
  agentName: string;
  prompt?: string;
  promptFile?: string;
  outputFile?: string;
  timeoutSecs?: number;
}): number {
  return runAgentCallWithTiming(options).exitCode;
}

export function runAgentCallWithTiming(options: {
  configPath?: string;
  cwd?: string;
  agentName: string;
  prompt?: string;
  promptFile?: string;
  outputFile?: string;
  timeoutSecs?: number;
}): AgentCallResult {
  if (options.agentName === "current") {
    throw new Error(
      "current is host-only and cannot be invoked with agentmesh call; use flow prompt and flow attach on a run stage so the current entrance agent writes an artifact.",
    );
  }
  const totalStartedAt = Date.now();
  const configStartedAt = Date.now();
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const agents = loadAgents(options.configPath, cwd);
  const configLoadMs = elapsedMs(configStartedAt);
  const agent = resolveAgent(agents, options.agentName);
  const prepared = prepareAdapterInvocation(resolveInvokableAgent(agent, cwd), { ...options, ...callerRelativeInvocationFiles(options), collectUsage: false });
  const command = prepared.command;
  const stdin = prepared.stdin;
  const captureStdout = prepared.captureStdout;
  const spawnStartedAt = Date.now();
  const request: LegacyInvocationRequest = {
    command, cwd, stdin, captureStdout, outputFile: prepared.outputFile,
    timeoutMs: options.timeoutSecs ? options.timeoutSecs * 1000 : null,
    stdio: { stdin: stdin === undefined ? "inherit" : "pipe", stdout: captureStdout ? "pipe" : "inherit", stderr: "inherit" },
  };
  if (process.platform === "win32") {
    const timing = () => ({ config_load_ms: configLoadMs, adapter_spawn_ms: elapsedMs(spawnStartedAt), agent_total_ms: elapsedMs(totalStartedAt), total_ms: elapsedMs(totalStartedAt) });
    try { return { exitCode: runWindowsCallSync(request, buildAgentProcessEnv(prepared.env, { adapterId: prepared.adapterId })), timing: timing() }; }
    catch (error) { throw new AgentCallError(asError(error), timing()); }
  }
  let outcome: LegacyInvocationOutcome;
  try { outcome = executeLegacyInvocationSync(request, buildAgentProcessEnv(prepared.env, { adapterId: prepared.adapterId })); }
  catch (error) { throw new AgentCallError(asError(error), { config_load_ms: configLoadMs, adapter_spawn_ms: elapsedMs(spawnStartedAt), agent_total_ms: elapsedMs(totalStartedAt), total_ms: elapsedMs(totalStartedAt) }); }
  const adapterSpawnMs = elapsedMs(spawnStartedAt);
  const timing = (): AgentCallRuntimeTiming => {
    const totalMs = elapsedMs(totalStartedAt);
    return {
      config_load_ms: configLoadMs,
      adapter_spawn_ms: adapterSpawnMs,
      agent_total_ms: totalMs,
      total_ms: totalMs,
    };
  };
  if (outcome.error || outcome.process.timedOut) throw new AgentCallError(new Error(outcome.process.timedOut ? `agent invocation timed out after ${options.timeoutSecs}s` : outcome.error), timing(), { timedOut: outcome.process.timedOut });
  return { exitCode: outcome.process.exitCode ?? 1, timing: timing() };
}

export async function runAgentCallAsync(options: {
  signal?: AbortSignal;
  configPath?: string;
  cwd?: string;
  agentName: string;
  prompt?: string;
  promptFile?: string;
  outputFile?: string;
  timeoutSecs?: number;
  session?: AdapterSessionDirective;
  contextLevel?: ContextLevel;
  /** Staged files from call/run attachments; provider-native flags are added where supported. */
  attachments?: AdapterAttachment[];
  /** Opaque runtime metadata; never added to prompts, artifacts, or adapter argv. */
  idempotencyKey?: string;
  /** Shared-read lane: provider must not receive an output file or write workspace. */
  readOnly?: boolean;
  /** Bound on waiting for an overlapping external permit; separate from adapter timeout. */
  permitWaitMs?: number;
}): Promise<AgentCallResult> {
  const signal = invocationSignal(options.signal);
  assertInvocationActive(signal);
  if (options.readOnly && process.platform === "win32") throw new Error("read-only lane invocations are not supported on Windows");
  if (options.readOnly && options.session) throw new Error("read-only lane invocations cannot resume provider sessions");
  if (signal && process.platform === "win32") throw new Error("cancellable agent invocations are not supported on Windows");
  if (options.agentName === "current") {
    throw new Error(
      "current is host-only and cannot be invoked with agentmesh call; use flow prompt and flow attach on a run stage so the current entrance agent writes an artifact.",
    );
  }
  const totalStartedAt = Date.now();
  const configStartedAt = Date.now();
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const agents = loadAgents(options.configPath, cwd);
  const configLoadMs = elapsedMs(configStartedAt);
  const configuredAgent = resolveAgent(agents, options.agentName);
  const agent = options.contextLevel === undefined ? configuredAgent : { ...configuredAgent, context_level: options.contextLevel };
  const invocationOptions = { ...options, ...callerRelativeInvocationFiles(options), workspace: cwd };
  const prepared = options.session
    ? prepareAdapterSessionInvocation(resolveInvokableAgent(agent, cwd), invocationOptions, options.session)
    : prepareAdapterInvocation(resolveInvokableAgent(agent, cwd), invocationOptions);
  await admitInvocation();
  assertInvocationActive(signal);
  const spawnStartedAt = Date.now();
  if (process.platform === "win32") {
    const timing = (first?: number) => ({ config_load_ms: configLoadMs, adapter_spawn_ms: elapsedMs(spawnStartedAt), ...(first === undefined ? {} : { first_output_ms: first }), agent_total_ms: elapsedMs(totalStartedAt), total_ms: elapsedMs(totalStartedAt) });
    try {
      const rawResult = await runWindowsCallAsync({ command: prepared.command, cwd, stdin: prepared.stdin, captureStdout: !options.session && prepared.captureStdout, outputFile: prepared.outputFile, deferCapturedOutput: Boolean(prepared.usageOutputFormat), timeoutMs: timeoutSecsToMs(options.timeoutSecs) ?? null, stdio: { stdin: prepared.stdin === undefined ? "inherit" : "pipe", stdout: "pipe", stderr: "pipe" } }, buildAgentProcessEnv({ ...prepared.env, ...(options.idempotencyKey ? { AGENTMESH_INTERNAL_IDEMPOTENCY_KEY: options.idempotencyKey } : {}) }, { adapterId: prepared.adapterId }));
      const result = normalizeProviderOutput(rawResult, prepared.usageOutputFormat, prepared.outputFile, rawResult.exitCode === 0 && !rawResult.timedOut);
      if (result.structuredOutputInvalid) throw new AgentCallError(new Error("provider produced invalid structured output"), timing(result.firstOutputMs), result);
      if (result.timedOut) throw new AgentCallError(new Error(`agent invocation timed out after ${options.timeoutSecs}s`), timing(result.firstOutputMs), result);
      const sessionUsageFormat = adapterUsageFormat(agent.adapter);
      const sessionUsage = options.session && sessionUsageFormat ? parseUsageOutput(sessionUsageFormat, result.stdout ?? "").usage : undefined;
      return { ...result, timing: timing(result.firstOutputMs), ...(sessionUsage ? { usage: sessionUsage } : {}), ...(options.session ? { structuredSessionResult: parseAdapterStructuredSessionResult(agent.adapter, result) } : {}) };
    } catch (error) {
      if (error instanceof AgentCallError) throw error;
      const output = error as { stdout?: string; stderr?: string; timedOut?: boolean; firstOutputMs?: number };
      throw new AgentCallError(asError(error), timing(output.firstOutputMs), output);
    }
  }
  let outcome: LegacyInvocationOutcome | undefined;
  const timing = (): AgentCallRuntimeTiming => ({
    config_load_ms: configLoadMs, adapter_spawn_ms: elapsedMs(spawnStartedAt),
    ...(outcome?.firstOutputMs === undefined ? {} : { first_output_ms: outcome.firstOutputMs }),
    agent_total_ms: elapsedMs(totalStartedAt), total_ms: elapsedMs(totalStartedAt),
  });
  try {
    outcome = await executeLegacyInvocation({
      command: prepared.command, cwd, stdin: prepared.stdin, captureStdout: !options.session && prepared.captureStdout,
      outputFile: options.session || options.readOnly ? undefined : prepared.outputFile,
      mode: options.readOnly ? "read" : "write",
      waitTimeoutMs: options.permitWaitMs ?? DEFAULT_PERMIT_WAIT_MS,
      deferCapturedOutput: Boolean(prepared.usageOutputFormat), timeoutMs: timeoutSecsToMs(options.timeoutSecs) ?? null,
      stdio: { stdin: prepared.stdin === undefined ? "inherit" : "pipe", stdout: "pipe", stderr: "pipe" },
    }, buildAgentProcessEnv({ ...prepared.env, ...(options.idempotencyKey ? { AGENTMESH_INTERNAL_IDEMPOTENCY_KEY: options.idempotencyKey } : {}) }, { adapterId: prepared.adapterId }), signal);
    assertInvocationActive(signal);
    if (outcome.process.cancelled) throw new Error("agent invocation cancelled");
    const { stdout, stderr, timedOut, exitCode } = outcome.process;
    const normalized = normalizeProviderOutput({ stdout, stderr, timedOut, exitCode: exitCode ?? 1 }, prepared.usageOutputFormat, undefined, exitCode === 0 && !timedOut && !outcome.error);
    if (normalized.structuredOutputInvalid) throw new AgentCallError(new Error("provider produced invalid structured output"), timing(), normalized);
    if (normalized.timedOut || outcome.error) throw new AgentCallError(new Error(normalized.timedOut ? `agent invocation timed out after ${options.timeoutSecs}s` : outcome.error), timing(), normalized);
    if (prepared.usageOutputFormat && !options.session && !options.readOnly && exitCode === 0 && !timedOut && !outcome.error && prepared.outputFile && normalized.stdout !== undefined) {
      await writeProtectedRuntimeOutput(prepared.outputFile, normalized.stdout);
    }
    const structuredSessionResult = options.session ? parseAdapterStructuredSessionResult(agent.adapter, { exitCode: exitCode ?? 1, stdout, stderr, timedOut }) : undefined;
    const sessionUsageFormat = adapterUsageFormat(agent.adapter);
    const sessionUsage = options.session && !normalized.usage && sessionUsageFormat ? parseUsageOutput(sessionUsageFormat, stdout ?? "").usage : undefined;
    return { exitCode: exitCode ?? 1, timing: timing(), stdout: normalized.stdout, stderr, timedOut, ...(outcome.permitWaitMs === undefined ? {} : { permitWaitMs: outcome.permitWaitMs }), ...(normalized.usage ?? sessionUsage ? { usage: normalized.usage ?? sessionUsage } : {}), ...(structuredSessionResult ? { structuredSessionResult } : {}) };
  } catch (error) {
    // Permit preparation may throw signal.reason. Sanitize before any caller
    // can record the exception in stage attempts or logs.
    assertInvocationActive(signal);
    if (error instanceof AgentCallError) throw error;
    throw new AgentCallError(asError(error), timing());
  }
}

function normalizeProviderOutput<T extends { stdout?: string; stderr?: string; timedOut?: boolean; exitCode?: number }>(
  output: T,
  format: ReturnType<typeof prepareAdapterInvocation>["usageOutputFormat"],
  outputFile: string | undefined,
  succeeded: boolean,
): T & { usage?: CallUsage; structuredOutputInvalid?: boolean } {
  if (!format || output.stdout === undefined) return output;
  const parsed = parseUsageOutput(format, output.stdout);
  if (succeeded && parsed.outputText !== undefined && outputFile) writeFileAtomic(outputFile, parsed.outputText);
  // Event streams are transport, not an answer. Drop unparseable raw stdout
  // on failures and timeouts as well, so diagnostics cannot leak provider JSON.
  return {
    ...output,
    stdout: parsed.outputText,
    ...(parsed.usage ? { usage: parsed.usage } : {}),
    ...(succeeded && parsed.outputText === undefined ? { structuredOutputInvalid: true } : {}),
  };
}

/** File arguments retain their existing caller-relative meaning even when the
 * provider executes in a different workspace. Parent capture and child file
 * arguments must resolve the same files. */
function callerRelativeInvocationFiles(options: { promptFile?: string; outputFile?: string }) {
  return {
    ...(options.promptFile ? { promptFile: path.resolve(options.promptFile) } : {}),
    ...(options.outputFile ? { outputFile: path.resolve(options.outputFile) } : {}),
  };
}

function normalizeAgent(
  id: string,
  payload: Record<string, unknown>,
  source?: ConfigSourceRef,
): AgentConfig {
  const adapter = normalizeRuntimeAdapterId(optionalString(payload, "adapter") ?? "command");
  const defaults = adapterDefaults(adapter);
  const contextLevel = contextLevelOrDefault(payload.context_level);
  if (!isContextLevelSupported(adapter, "direct", contextLevel)) {
    throw new Error(`agents.${id}.context_level ${contextLevel} is not supported by ${adapter}`);
  }
  return {
    id,
    label: optionalString(payload, "label") ?? defaults.label,
    adapter,
    command: optionalString(payload, "command") ?? defaults.command,
    args: stringList(payload, "args", defaults.args),
    env: stringList(payload, "env"),
    model: optionalString(payload, "model"),
    reasoning_effort: optionalString(payload, "reasoning_effort"),
    timeout_seconds: optionalInteger(payload, "timeout_seconds"),
    prompt_file_arg: optionalString(payload, "prompt_file_arg"),
    prompt_arg: optionalString(payload, "prompt_arg"),
    output_file_arg: optionalString(payload, "output_file_arg"),
    stdin: payload.stdin === true,
    context_level: contextLevel,
    ...(payload.disabled === true ? { disabled: true } : {}),
    source_layer: source?.source,
    source_path: source?.path,
  };
}

function upsertTomlTableField(
  content: string,
  tablePath: string,
  field: string,
  value: string,
): string | undefined {
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.endsWith("\n")
    ? content.split(/\r?\n/).slice(0, -1)
    : content.split(/\r?\n/);
  const tableHeader = new RegExp(
    `^\\s*\\[\\s*${escapeRegExp(tablePath)}\\s*\\]\\s*(?:#.*)?$`,
  );
  const anyTableHeader = /^\s*\[[^\]]+\]\s*(?:#.*)?$/;
  const start = lines.findIndex((line) => tableHeader.test(line));
  if (start === -1) {
    return undefined;
  }
  let end = start + 1;
  while (end < lines.length && !anyTableHeader.test(lines[end])) {
    end += 1;
  }
  const fieldLine = new RegExp(`^(\\s*)${escapeRegExp(field)}\\s*=.*$`);
  for (let index = start + 1; index < end; index += 1) {
    const match = lines[index].match(fieldLine);
    if (match) {
      const updated = [...lines];
      updated[index] = `${match[1]}${field} = ${value}`;
      return `${updated.join(newline)}${newline}`;
    }
  }
  const updated = [...lines.slice(0, end), `${field} = ${value}`, ...lines.slice(end)];
  return `${updated.join(newline)}${newline}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function adapterDefaults(adapter: string): BuiltinAdapter {
  return builtinAdapterFromMetadata(lookupRuntimeAdapter(adapter));
}

function builtinAdapterFromMetadata(adapter: RuntimeAdapterMetadata): BuiltinAdapter {
  return {
    name: adapter.id,
    description: adapter.description,
    command: adapter.command,
    args: [...adapter.args],
    label: adapter.label,
  };
}

function optionalString(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function optionalInteger(payload: Record<string, unknown>, key: string): number | undefined {
  const value = payload[key];
  return Number.isInteger(value) ? value as number : undefined;
}

function stringList(
  payload: Record<string, unknown>,
  key: string,
  fallback: string[] = [],
): string[] {
  const value = payload[key];
  if (!Array.isArray(value)) {
    return fallback;
  }
  return value.filter((item): item is string => typeof item === "string");
}

function elapsedMs(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt);
}

function resolveInvokableAgent(agent: AgentConfig, workspace: string): AgentConfig {
  if (lookupRuntimeAdapter(agent.adapter).id === "command") {
    return agent;
  }
  const toolResolution = resolveProviderTool(agent, {
    enabled: true,
    workspace,
  });
  if (!toolResolution.ok || !toolResolution.path) {
    return agent;
  }
  return {
    ...agent,
    command: toolResolution.path,
  };
}

function timeoutSecsToMs(timeoutSecs: number | undefined): number | undefined {
  return timeoutSecs === undefined ? undefined : Math.max(0, timeoutSecs * 1000);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
