import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";

import { ConfigSourceRef, loadConfigWithSources } from "../config.js";
import { runCommandAsync } from "../process/async-command.js";
import { listWorkflows, workflowSearchDirs } from "../workflow/registry.js";
import { normalizeAgents, resolveAgent, type AgentConfig } from "../adapters.js";
import {
  prepareAdapterEnvironment,
  prepareAdapterInvocation,
} from "../adapters/invocation.js";
import {
  resolveProviderTool,
  resolveProviderToolAsync,
  type ProviderToolDiscoveryOptions,
  type ProviderToolResolution,
  type ProviderToolResolutionSource,
} from "../adapters/provider-tools.js";
import { lookupRuntimeAdapter } from "../adapters/registry.js";
import { buildAgentProcessEnv } from "../process-env.js";

// Opus 5's safeguards intermittently flagged the old "doctor authentication
// probe" wording once context levels stopped loading slash commands/skills
// (reproduced 7/9 with `--disable-slash-commands`, 0/4 without, real tasks
// unaffected). This wording passed 5/5 under the same flags.
const DOCTOR_AUTH_PROMPT = "AgentMesh connectivity check. Reply with OK.";
const DEFAULT_DOCTOR_PROBE_TIMEOUT_SECS = 30;
const DEFAULT_CODEX_PROBE_TIMEOUT_SECS = 60;
const DOCTOR_HELP_TIMEOUT_SECS = 5;
const DOCTOR_VERSION_TIMEOUT_SECS = 5;
const DOCTOR_OUTPUT_DETAIL_MAX_CHARS = 240;
const COMMAND_OK_NO_AUTH_PROBE = "command ok (no auth probe)";
const COMMAND_OK_AUTH_NOT_CHECKED = "command ok (auth not checked)";
const DOCTOR_OK_STATUSES = new Set([
  "ok",
  COMMAND_OK_NO_AUTH_PROBE,
  COMMAND_OK_AUTH_NOT_CHECKED,
]);

type Readiness = "ready" | "unknown" | "not_ready";
type DoctorClassification =
  | "ready"
  | "unknown"
  | "command_not_found"
  | "auth_failed"
  | "auth_timeout"
  | "model_unavailable"
  | "help_failed"
  | "version_failed";

interface AvailabilityStatus {
  status: string;
  environmentError?: string;
  agent?: AgentConfig;
  toolResolution: ProviderToolResolution;
}

export interface DoctorAgentReport {
  id: string;
  label: string;
  adapter: string;
  command: string;
  configured_command?: string;
  provider_tool_source: ProviderToolResolutionSource;
  provider_tool_path?: string;
  provider_tool_diagnostics: string[];
  status: string;
  ok: boolean;
  readiness: Readiness;
  ready: boolean | null;
  classification: DoctorClassification;
  non_interactive: Readiness;
  auth_probe: string;
  help_probe: string;
  version_probe: string;
  source_layer?: string;
  source_path?: string;
  hints: string[];
}

export interface DoctorDiagnostic {
  classification: string;
  message: string;
  hint: string;
}

export interface DoctorReport {
  schema_version: 1;
  config: string;
  config_layers: ConfigSourceRef[];
  probe_auth: boolean;
  ok: boolean;
  diagnostics: DoctorDiagnostic[];
  agents: DoctorAgentReport[];
}

export interface DoctorReportOptions {
  probeAuth?: boolean;
  probeTimeoutSecs?: number;
  agents?: string[];
  providerToolDiscovery?: ProviderToolDiscoveryOptions;
}

export interface AgentReadinessProbeOptions {
  probeAuth?: boolean;
  probeTimeoutSecs?: number;
  providerToolDiscovery?: ProviderToolDiscoveryOptions;
}

const STATIC_PROBE_CACHE_TTL_MS = 60_000;
const staticProbeCache = new Map<string, { expiresAt: number; value: string }>();
const staticProbeInflight = new Map<string, Promise<string>>();

export function clearReadinessProbeCache(): void {
  staticProbeCache.clear();
  staticProbeInflight.clear();
}

export async function buildDoctorReportAsync(
  configPath?: string,
  options: DoctorReportOptions = {},
): Promise<DoctorReport> {
  const loaded = loadConfigWithSources(configPath);
  const resolvedAgents = normalizeAgents(loaded.config, loaded.agentSources);
  const probeAuth = options.probeAuth ?? true;
  const agents = await Promise.all(selectDoctorAgents(resolvedAgents, options.agents)
    .map(agent => probeAgentReadinessAsync(agent, {
      probeAuth,
      probeTimeoutSecs: options.probeTimeoutSecs,
      providerToolDiscovery: options.providerToolDiscovery,
    })));
  const diagnostics = workflowRegistryDiagnostics(configPath);
  return {
    schema_version: 1,
    config: loaded.layers.map((layer) => layer.path).join(", "),
    config_layers: loaded.layers,
    probe_auth: probeAuth,
    ok: agents.every((agent) => agent.ok) && diagnostics.length === 0,
    diagnostics,
    agents,
  };
}

export async function probeAgentReadinessAsync(
  agent: AgentConfig,
  options: AgentReadinessProbeOptions = {},
): Promise<DoctorAgentReport> {
  const probeAuth = options.probeAuth ?? true;
  const timeoutSecs = options.probeTimeoutSecs ?? (
    lookupRuntimeAdapter(agent.adapter).id === "codex-cli"
      ? DEFAULT_CODEX_PROBE_TIMEOUT_SECS
      : DEFAULT_DOCTOR_PROBE_TIMEOUT_SECS
  );
  const availability = await availabilityStatusAsync(
    agent,
    probeAuth,
    timeoutSecs,
    options.providerToolDiscovery,
  );
  return buildDoctorAgentReportAsync(agent, availability);
}

export function buildDoctorReport(
  configPath?: string,
  options: DoctorReportOptions = {},
): DoctorReport {
  const loaded = loadConfigWithSources(configPath);
  const resolvedAgents = normalizeAgents(loaded.config, loaded.agentSources);
  const probeAuth = options.probeAuth ?? true;
  const agents = selectDoctorAgents(resolvedAgents, options.agents)
    .map((agent) => probeAgentReadiness(agent, {
      probeAuth,
      probeTimeoutSecs: options.probeTimeoutSecs,
      providerToolDiscovery: options.providerToolDiscovery,
    }));
  const diagnostics = workflowRegistryDiagnostics(configPath);
  return {
    schema_version: 1,
    config: loaded.layers.map((layer) => layer.path).join(", "),
    config_layers: loaded.layers,
    probe_auth: probeAuth,
    ok: agents.every((agent) => agent.ok) && diagnostics.length === 0,
    diagnostics,
    agents,
  };
}

export function probeAgentReadiness(
  agent: AgentConfig,
  options: AgentReadinessProbeOptions = {},
): DoctorAgentReport {
  const probeAuth = options.probeAuth ?? true;
  const timeoutSecs = options.probeTimeoutSecs ?? (
    lookupRuntimeAdapter(agent.adapter).id === "codex-cli"
      ? DEFAULT_CODEX_PROBE_TIMEOUT_SECS
      : DEFAULT_DOCTOR_PROBE_TIMEOUT_SECS
  );
  const availability = availabilityStatus(
    agent,
    probeAuth,
    timeoutSecs,
    options.providerToolDiscovery,
  );
  return buildDoctorAgentReport(agent, availability);
}

function selectDoctorAgents(
  agents: Record<string, AgentConfig>,
  targets: string[] = [],
): AgentConfig[] {
  if (targets.length === 0) {
    return Object.keys(agents)
      .sort()
      .map((agentId) => agents[agentId]);
  }
  const selected: AgentConfig[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const agent = resolveAgent(agents, target);
    if (seen.has(agent.id)) {
      continue;
    }
    seen.add(agent.id);
    selected.push(agent);
  }
  return selected;
}

function workflowRegistryDiagnostics(configPath?: string): DoctorDiagnostic[] {
  try {
    listWorkflows(workflowSearchDirs(process.cwd(), configPath));
    return [];
  } catch (error) {
    return [
      {
        classification: "workflow_registry_error",
        message: error instanceof Error ? error.message : String(error),
        hint: "Run `agentmesh workflows list --json` and rename or remove duplicate workflow ids.",
      },
    ];
  }
}

function buildDoctorAgentReport(
  agent: AgentConfig,
  availability: AvailabilityStatus,
): DoctorAgentReport {
  const effectiveAgent = availability.agent ?? agent;
  const status = availability.status;
  const { readiness, ready, authProbe } = doctorReadiness(status);
  const helpProbe = doctorHelpProbe(effectiveAgent, status, availability.environmentError);
  const versionProbe = doctorVersionProbe(effectiveAgent, status, availability.environmentError);
  const classification = doctorClassification(status, readiness, helpProbe, versionProbe);
  return {
    id: effectiveAgent.id,
    label: effectiveAgent.label,
    adapter: effectiveAgent.adapter,
    command: effectiveAgent.command,
    configured_command:
      effectiveAgent.command === agent.command ? undefined : agent.command,
    provider_tool_source: availability.toolResolution.source,
    provider_tool_path: availability.toolResolution.path,
    provider_tool_diagnostics: availability.toolResolution.diagnostics,
    status,
    ok: DOCTOR_OK_STATUSES.has(status),
    readiness,
    ready,
    classification,
    non_interactive: doctorNonInteractiveState(agent, authProbe),
    auth_probe: authProbe,
    help_probe: helpProbe,
    version_probe: versionProbe,
    source_layer: effectiveAgent.source_layer,
    source_path: effectiveAgent.source_path,
    hints: doctorHints(effectiveAgent, status, readiness, helpProbe, versionProbe),
  };
}

function doctorClassification(
  status: string,
  readiness: Readiness,
  helpProbe: string,
  versionProbe: string,
): DoctorClassification {
  if (status === "command not found") {
    return "command_not_found";
  }
  if (status.startsWith("auth probe timed out")) {
    return "auth_timeout";
  }
  if (
    status.startsWith("auth probe failed")
    && /model/i.test(status)
    && /invalid|not found|unknown|unavailable|unsupported/i.test(status)
  ) {
    return "model_unavailable";
  }
  if (status.startsWith("auth probe failed")) {
    return "auth_failed";
  }
  if (helpProbe.startsWith("failed") || helpProbe.startsWith("timeout")) {
    return "help_failed";
  }
  if (versionProbe.startsWith("failed") || versionProbe.startsWith("timeout")) {
    return "version_failed";
  }
  if (readiness === "ready") {
    return "ready";
  }
  return "unknown";
}

function availabilityStatus(
  agent: AgentConfig,
  probeAuth: boolean,
  timeoutSecs: number,
  providerToolDiscovery?: ProviderToolDiscoveryOptions,
): AvailabilityStatus {
  const toolResolution = resolveProviderTool(agent, providerToolDiscovery);
  if (!toolResolution.ok || !toolResolution.path) {
    return { status: "command not found", toolResolution };
  }
  const effectiveAgent: AgentConfig = {
    ...agent,
    command: toolResolution.path,
  };
  if (lookupRuntimeAdapter(agent.adapter).id === "command") {
    return { status: COMMAND_OK_NO_AUTH_PROBE, agent: effectiveAgent, toolResolution };
  }
  if (!probeAuth) {
    return { status: COMMAND_OK_AUTH_NOT_CHECKED, agent: effectiveAgent, toolResolution };
  }
  const adapterId = lookupRuntimeAdapter(agent.adapter).id;
  let command: string[];
  let stdin: string | undefined;
  let env: Record<string, string> | undefined;
  try {
    if (adapterId === "codex-cli") {
      command = [effectiveAgent.command, "login", "status"];
      env = prepareAdapterEnvironment(effectiveAgent);
    } else {
      const prepared = prepareAdapterInvocation(effectiveAgent, { prompt: DOCTOR_AUTH_PROMPT });
      command = prepared.command;
      stdin = prepared.stdin;
      env = prepared.env;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: `auth probe failed (${message})`,
      environmentError: isAdapterEnvironmentError(message) ? message : undefined,
      agent: effectiveAgent,
      toolResolution,
    };
  }
  let result = spawnSync(command[0], command.slice(1), {
    env: buildAgentProcessEnv(env, { adapterId }),
    input: stdin,
    encoding: "utf-8",
    timeout: timeoutSecs * 1000,
  });
  let codexModelProbed = false;
  // Custom providers can be usable even when Codex has no stored login.
  if (adapterId === "codex-cli" && !result.error && result.status !== 0) {
    try {
      const prepared = prepareAdapterInvocation({
        ...effectiveAgent,
        args: [...effectiveAgent.args, "--sandbox", "read-only", "--ephemeral"],
      }, { prompt: `${DOCTOR_AUTH_PROMPT} Do not access files or run commands.` });
      result = spawnSync(prepared.command[0], prepared.command.slice(1), {
        env: buildAgentProcessEnv(prepared.env, { adapterId: prepared.adapterId }),
        input: prepared.stdin,
        encoding: "utf-8",
        timeout: timeoutSecs * 1000,
      });
      codexModelProbed = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: `auth probe failed (${message})`,
        environmentError: isAdapterEnvironmentError(message) ? message : undefined,
        agent: effectiveAgent,
        toolResolution,
      };
    }
  }
  if (result.error) {
    if (isTimeoutError(result.error)) {
      return {
        status: `auth probe timed out after ${timeoutSecs}s`,
        agent: effectiveAgent,
        toolResolution,
      };
    }
    return {
      status: `auth probe failed (${result.error.message})`,
      agent: effectiveAgent,
      toolResolution,
    };
  }
  if (result.status === 0) {
    if ((adapterId === "antigravity-cli" || codexModelProbed) && !hasProbeResponse(result.stdout ?? "")) {
      return {
        status: `auth probe failed (empty response; ${lookupRuntimeAdapter(adapterId).label} did not confirm model readiness)`,
        agent: effectiveAgent,
        toolResolution,
      };
    }
    return { status: "ok", agent: effectiveAgent, toolResolution };
  }
  const detail = firstDiagnosticLine(
    result.stderr ?? "",
    result.stdout ?? "",
    DOCTOR_OUTPUT_DETAIL_MAX_CHARS,
  );
  const status = `auth probe failed (exit ${result.status ?? "unknown"})`;
  return {
    status: detail ? `${status}: ${detail}` : status,
    agent: effectiveAgent,
    toolResolution,
  };
}

async function availabilityStatusAsync(
  agent: AgentConfig,
  probeAuth: boolean,
  timeoutSecs: number,
  providerToolDiscovery?: ProviderToolDiscoveryOptions,
): Promise<AvailabilityStatus> {
  const toolResolution = await resolveProviderToolAsync(agent, providerToolDiscovery);
  if (!toolResolution.ok || !toolResolution.path) {
    return { status: "command not found", toolResolution };
  }
  const effectiveAgent: AgentConfig = { ...agent, command: toolResolution.path };
  if (lookupRuntimeAdapter(agent.adapter).id === "command") {
    return { status: COMMAND_OK_NO_AUTH_PROBE, agent: effectiveAgent, toolResolution };
  }
  if (!probeAuth) {
    return { status: COMMAND_OK_AUTH_NOT_CHECKED, agent: effectiveAgent, toolResolution };
  }
  const adapterId = lookupRuntimeAdapter(agent.adapter).id;
  let command: string[];
  let stdin: string | undefined;
  let env: Record<string, string> | undefined;
  try {
    if (adapterId === "codex-cli") {
      command = [effectiveAgent.command, "login", "status"];
      env = prepareAdapterEnvironment(effectiveAgent);
    } else {
      const prepared = prepareAdapterInvocation(effectiveAgent, { prompt: DOCTOR_AUTH_PROMPT });
      command = prepared.command;
      stdin = prepared.stdin;
      env = prepared.env;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: `auth probe failed (${message})`,
      environmentError: isAdapterEnvironmentError(message) ? message : undefined,
      agent: effectiveAgent,
      toolResolution,
    };
  }
  let result = await runCommandAsync(command, {
    env: buildAgentProcessEnv(env, { adapterId }),
    input: stdin,
    timeoutMs: timeoutSecs * 1000,
  });
  let codexModelProbed = false;
  if (adapterId === "codex-cli" && !result.error && result.status !== 0) {
    try {
      const prepared = prepareAdapterInvocation({
        ...effectiveAgent,
        args: [...effectiveAgent.args, "--sandbox", "read-only", "--ephemeral"],
      }, { prompt: `${DOCTOR_AUTH_PROMPT} Do not access files or run commands.` });
      result = await runCommandAsync(prepared.command, {
        env: buildAgentProcessEnv(prepared.env, { adapterId }),
        input: prepared.stdin,
        timeoutMs: timeoutSecs * 1000,
      });
      codexModelProbed = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: `auth probe failed (${message})`,
        environmentError: isAdapterEnvironmentError(message) ? message : undefined,
        agent: effectiveAgent,
        toolResolution,
      };
    }
  }
  if (result.error) {
    if (isTimeoutError(result.error)) {
      return {
        status: `auth probe timed out after ${timeoutSecs}s`,
        agent: effectiveAgent,
        toolResolution,
      };
    }
    return {
      status: `auth probe failed (${result.error.message})`,
      agent: effectiveAgent,
      toolResolution,
    };
  }
  if (result.status === 0) {
    if ((adapterId === "antigravity-cli" || codexModelProbed) && !hasProbeResponse(result.stdout ?? "")) {
      return {
        status: `auth probe failed (empty response; ${lookupRuntimeAdapter(adapterId).label} did not confirm model readiness)`,
        agent: effectiveAgent,
        toolResolution,
      };
    }
    return { status: "ok", agent: effectiveAgent, toolResolution };
  }
  const detail = firstDiagnosticLine(
    result.stderr ?? "",
    result.stdout ?? "",
    DOCTOR_OUTPUT_DETAIL_MAX_CHARS,
  );
  const status = `auth probe failed (exit ${result.status ?? "unknown"})`;
  return {
    status: detail ? `${status}: ${detail}` : status,
    agent: effectiveAgent,
    toolResolution,
  };
}

async function buildDoctorAgentReportAsync(
  agent: AgentConfig,
  availability: AvailabilityStatus,
): Promise<DoctorAgentReport> {
  const effectiveAgent = availability.agent ?? agent;
  const status = availability.status;
  const { readiness, ready, authProbe } = doctorReadiness(status);
  const [helpProbe, versionProbe] = await Promise.all([
    doctorHelpProbeAsync(effectiveAgent, status, availability.environmentError),
    doctorVersionProbeAsync(effectiveAgent, status, availability.environmentError),
  ]);
  const classification = doctorClassification(status, readiness, helpProbe, versionProbe);
  return {
    id: effectiveAgent.id,
    label: effectiveAgent.label,
    adapter: effectiveAgent.adapter,
    command: effectiveAgent.command,
    configured_command:
      effectiveAgent.command === agent.command ? undefined : agent.command,
    provider_tool_source: availability.toolResolution.source,
    provider_tool_path: availability.toolResolution.path,
    provider_tool_diagnostics: availability.toolResolution.diagnostics,
    status,
    ok: DOCTOR_OK_STATUSES.has(status),
    readiness,
    ready,
    classification,
    non_interactive: doctorNonInteractiveState(agent, authProbe),
    auth_probe: authProbe,
    help_probe: helpProbe,
    version_probe: versionProbe,
    source_layer: effectiveAgent.source_layer,
    source_path: effectiveAgent.source_path,
    hints: doctorHints(effectiveAgent, status, readiness, helpProbe, versionProbe),
  };
}

function hasProbeResponse(output: string): boolean {
  return output.trim().length > 0;
}

function doctorReadiness(status: string): {
  readiness: Readiness;
  ready: boolean | null;
  authProbe: string;
} {
  if (status === "ok") {
    return { readiness: "ready", ready: true, authProbe: "passed" };
  }
  if (status === COMMAND_OK_NO_AUTH_PROBE) {
    return { readiness: "ready", ready: true, authProbe: "not_applicable" };
  }
  if (status === COMMAND_OK_AUTH_NOT_CHECKED) {
    return { readiness: "unknown", ready: null, authProbe: "skipped" };
  }
  if (status === "command not found") {
    return { readiness: "not_ready", ready: false, authProbe: "not_run" };
  }
  if (status.startsWith("auth probe timed out")) {
    return { readiness: "not_ready", ready: false, authProbe: "timeout" };
  }
  return { readiness: "not_ready", ready: false, authProbe: "failed" };
}

function doctorNonInteractiveState(agent: AgentConfig, authProbe: string): Readiness {
  const supportsNonInteractive =
    lookupRuntimeAdapter(agent.adapter).capabilities.supports_non_interactive === true;
  if (!supportsNonInteractive) {
    return "unknown";
  }
  if (authProbe === "passed") {
    return "ready";
  }
  if (["failed", "timeout", "not_run"].includes(authProbe)) {
    return "not_ready";
  }
  return "unknown";
}

function doctorHelpProbe(
  agent: AgentConfig,
  availabilityStatusValue: string,
  environmentError?: string,
): string {
  if (lookupRuntimeAdapter(agent.adapter).id === "command") {
    return "not_applicable";
  }
  if (availabilityStatusValue === "command not found") {
    return "not_run";
  }
  if (environmentError) {
    return `not_run (${environmentError})`;
  }
  const probeEnv = probeEnvironment(agent);
  if (probeEnv.error) {
    return `failed (${probeEnv.error})`;
  }
  return runProbe(
    [agent.command, ...agent.args, "--help"],
    DOCTOR_HELP_TIMEOUT_SECS,
    probeEnv.env,
    lookupRuntimeAdapter(agent.adapter).id,
  );
}

function doctorVersionProbe(
  agent: AgentConfig,
  availabilityStatusValue: string,
  environmentError?: string,
): string {
  if (lookupRuntimeAdapter(agent.adapter).id === "command") {
    return "not_applicable";
  }
  if (availabilityStatusValue === "command not found") {
    return "not_run";
  }
  if (environmentError) {
    return `not_run (${environmentError})`;
  }
  const probeEnv = probeEnvironment(agent);
  if (probeEnv.error) {
    return `failed (${probeEnv.error})`;
  }
  return runProbe([agent.command, "--version"], DOCTOR_VERSION_TIMEOUT_SECS, probeEnv.env, lookupRuntimeAdapter(agent.adapter).id);
}

function probeEnvironment(agent: AgentConfig): {
  env?: Record<string, string>;
  error?: string;
} {
  try {
    return { env: prepareAdapterEnvironment(agent) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function runProbe(command: string[], timeoutSecs: number, env?: Record<string, string>, adapterId?: string): string {
  const result = spawnSync(command[0], command.slice(1), {
    env: buildAgentProcessEnv(env, { adapterId }),
    encoding: "utf-8",
    timeout: timeoutSecs * 1000,
  });
  if (result.error) {
    if (isTimeoutError(result.error)) {
      return `timeout after ${timeoutSecs}s`;
    }
    return `failed (${result.error.message})`;
  }
  if (result.status === 0) {
    return "ok";
  }
  return `failed (exit ${result.status ?? "unknown"})`;
}

async function doctorHelpProbeAsync(
  agent: AgentConfig,
  availabilityStatusValue: string,
  environmentError?: string,
): Promise<string> {
  if (lookupRuntimeAdapter(agent.adapter).id === "command") return "not_applicable";
  if (availabilityStatusValue === "command not found") return "not_run";
  if (environmentError) return `not_run (${environmentError})`;
  const probeEnv = probeEnvironment(agent);
  if (probeEnv.error) return `failed (${probeEnv.error})`;
  return runProbeAsync(
    [agent.command, ...agent.args, "--help"],
    DOCTOR_HELP_TIMEOUT_SECS,
    probeEnv.env,
    lookupRuntimeAdapter(agent.adapter).id,
  );
}

async function doctorVersionProbeAsync(
  agent: AgentConfig,
  availabilityStatusValue: string,
  environmentError?: string,
): Promise<string> {
  if (lookupRuntimeAdapter(agent.adapter).id === "command") return "not_applicable";
  if (availabilityStatusValue === "command not found") return "not_run";
  if (environmentError) return `not_run (${environmentError})`;
  const probeEnv = probeEnvironment(agent);
  if (probeEnv.error) return `failed (${probeEnv.error})`;
  return runProbeAsync([agent.command, "--version"], DOCTOR_VERSION_TIMEOUT_SECS, probeEnv.env, lookupRuntimeAdapter(agent.adapter).id);
}

function runProbeAsync(
  command: string[],
  timeoutSecs: number,
  env?: Record<string, string>,
  adapterId?: string,
): Promise<string> {
  const key = staticProbeKey(command, adapterId, env);
  const cached = staticProbeCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return Promise.resolve(cached.value);
  }
  const pending = staticProbeInflight.get(key);
  if (pending) return pending;
  const promise = executeProbeAsync(command, timeoutSecs, env, adapterId)
    .then((value) => {
      staticProbeCache.set(key, { expiresAt: Date.now() + STATIC_PROBE_CACHE_TTL_MS, value });
      return value;
    })
    .finally(() => { staticProbeInflight.delete(key); });
  staticProbeInflight.set(key, promise);
  return promise;
}

async function executeProbeAsync(
  command: string[],
  timeoutSecs: number,
  env?: Record<string, string>,
  adapterId?: string,
): Promise<string> {
  const result = await runCommandAsync(command, {
    env: buildAgentProcessEnv(env, { adapterId }),
    timeoutMs: timeoutSecs * 1000,
  });
  if (result.error) {
    if (isTimeoutError(result.error)) return `timeout after ${timeoutSecs}s`;
    return `failed (${result.error.message})`;
  }
  if (result.status === 0) return "ok";
  return `failed (exit ${result.status ?? "unknown"})`;
}

function staticProbeKey(command: string[], adapterId?: string, env?: Record<string, string>): string {
  let executable = command[0];
  try {
    const stat = statSync(command[0]);
    executable = `${command[0]}:${stat.mtimeMs}:${stat.size}`;
  } catch { /* Keep the configured command when it cannot be stat'ed. */ }
  const environment = env ? Object.entries(env).sort(([left], [right]) => left.localeCompare(right)) : undefined;
  return JSON.stringify([executable, command.slice(1), adapterId ?? "", environment ?? null]);
}

function doctorHints(
  agent: AgentConfig,
  status: string,
  readiness: Readiness,
  helpProbe: string,
  versionProbe: string,
): string[] {
  const hints: string[] = [];
  if (status === "command not found") {
    hints.push(
      `Install the ${agent.adapter} CLI or set this agent command to an executable path: ${agent.command}`,
    );
  } else if (status === COMMAND_OK_AUTH_NOT_CHECKED) {
    hints.push(
      "Run `agentmesh doctor` without `--skip-auth-probe` before dispatching this AI CLI.",
    );
  } else if (status.startsWith("auth probe timed out")) {
    hints.push(
      `Check whether \`${agent.command}\` waits for interactive input; refresh login state or increase --probe-timeout-secs.`,
    );
  } else if (status.startsWith("auth probe failed")) {
    hints.push(adapterLoginHint(agent.adapter, agent.command));
    hints.push("Confirm the configured model is available for this account.");
  }
  if (helpProbe.startsWith("failed") || helpProbe.startsWith("timeout")) {
    hints.push(
      `\`${agent.command} --help\` did not complete cleanly; check the CLI install and PATH.`,
    );
  }
  if (versionProbe.startsWith("failed") || versionProbe.startsWith("timeout")) {
    hints.push(
      `\`${agent.command} --version\` did not complete cleanly; check the CLI install and PATH.`,
    );
  }
  if (readiness === "ready" && helpProbe === "not_applicable") {
    hints.push(
      "Generic command adapters do not have an auth probe; test the command non-interactively before using it as a worker.",
    );
  }
  return hints;
}

function adapterLoginHint(adapter: string, command: string): string {
  const label = lookupRuntimeAdapter(adapter).label;
  if (adapter === "codex-cli") {
    return `Verify ${label} authentication: run \`${command} login\` for the official account, or check the configured provider/API key and confirm \`${command}\` can run non-interactively.`;
  }
  return `Open ${label} once on this machine, refresh its login state, then verify \`${command}\` can run non-interactively.`;
}

function firstDiagnosticLine(primaryOutput: string, secondaryOutput: string, maxChars: number): string {
  for (const output of [primaryOutput, secondaryOutput]) {
    for (const line of output.split(/\r?\n/)) {
      const detail = line.trim();
      if (!detail) {
        continue;
      }
      return detail.length <= maxChars ? detail : `${detail.slice(0, maxChars - 3)}...`;
    }
  }
  return "";
}

function isTimeoutError(error: Error): boolean {
  return "code" in error && (error as NodeJS.ErrnoException).code === "ETIMEDOUT";
}

function isAdapterEnvironmentError(message: string): boolean {
  return message.includes("env entries must be KEY=value strings");
}
