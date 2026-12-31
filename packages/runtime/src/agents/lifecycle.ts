import { randomBytes } from "node:crypto";
import type { ContextLevel } from "@agentmesh/core";

import {
  appendAgentRegistration,
  loadAgentsWithSources,
  removeAgentRegistration,
} from "../adapters.js";
import {
  buildAgentRegistrationCandidate,
  probeAgentRegistrationReadiness,
  probeAgentRegistrationReadinessAsync,
} from "../adapters/registration.js";
import {
  resolveKnownAdapterModelWithAliases,
  resolveKnownAdapterModelWithAliasesAsync,
  type ModelResolution,
} from "../adapters/models.js";
import type { ProviderToolDiscoveryOptions } from "../adapters/provider-tools.js";
import { listRuntimeAdapters, normalizeRuntimeAdapterId } from "../adapters/registry.js";
import { configPathForAgentWrite, loadConfig } from "../config.js";

const REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);
const GENERATED_AGENT_ID_PATTERN = /^a-[0-9a-f]{8}$/;
const MAX_AGENT_ID_GENERATION_ATTEMPTS = 64;

export type AgentLifecycleAction = "create" | "update" | "delete";
export type AgentIdGenerator = () => string;

export interface AgentCreateInput {
  adapter: string;
  model: string;
  label?: string;
  reasoningEffort?: string;
  timeoutSeconds?: number;
  contextLevel?: ContextLevel;
  command?: string;
  args?: string[];
  env?: string[];
  skipVerify?: boolean;
}

export interface AgentUpdateInput {
  adapter?: string;
  model?: string;
  label?: string;
  reasoningEffort?: string;
  timeoutSeconds?: number | null;
  contextLevel?: ContextLevel;
  command?: string;
  args?: string[];
  env?: string[];
  skipVerify?: boolean;
}

export interface AgentLifecycleRuntimeOptions {
  cwd?: string;
  configPath?: string;
  agentIdGenerator?: AgentIdGenerator;
  providerToolDiscovery?: ProviderToolDiscoveryOptions;
}

export interface AgentLifecycleRuntimeResult {
  action: AgentLifecycleAction;
  agentId?: string;
  configPath?: string;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function createAgentRegistration(
  input: AgentCreateInput,
  options: AgentLifecycleRuntimeOptions = {},
): AgentLifecycleRuntimeResult {
  const cwd = options.cwd ?? process.cwd();
  const providerToolDiscovery = providerToolDiscoveryForLifecycle(cwd, options.providerToolDiscovery);
  const existingAgents = loadExistingAgentsForDuplicateCheck(options.configPath, cwd);
  const resolvedModel = resolveKnownAdapterModelWithAliases(
    input.adapter,
    input.model,
    loadModelAliases(options.configPath, cwd),
    { runCli: true, providerToolDiscovery },
  );
  if (resolvedModel.status !== "resolved") {
    return failure("create", reportModelResolutionFailure(resolvedModel), 2);
  }
  const storedModel = resolvedModel.canonicalModel;
  if (input.reasoningEffort && !REASONING_EFFORTS.has(input.reasoningEffort)) {
    return failure(
      "create",
      `reasoning_effort must be one of: ${[...REASONING_EFFORTS].join(", ")}`,
      2,
    );
  }
  let agentId: string;
  try {
    agentId = generateAgentRegistrationId(Object.keys(existingAgents), options.agentIdGenerator);
  } catch (error) {
    return failure("create", errorMessage(error), 1);
  }

  let candidate: ReturnType<typeof buildAgentRegistrationCandidate>;
  try {
    candidate = buildAgentRegistrationCandidate({
      agentId,
      adapter: input.adapter,
      model: storedModel,
      command: input.command,
      args: input.args,
      env: input.env,
      reasoningEffort: reasoningEffortForAdapter(input.adapter, input.reasoningEffort),
      label: input.label,
      timeoutSeconds: input.timeoutSeconds,
      contextLevel: input.contextLevel,
    });
  } catch (error) {
    const message = errorMessage(error);
    return failure(
      "create",
      message.startsWith("unknown adapter:")
        ? `${message}\nSupported adapters: ${supportedAdapters().join(", ")}`
        : message,
      2,
    );
  }

  if (input.skipVerify) {
    return failure(
      "create",
      "--skip-verify is diagnostic-only and does not write config; run without --skip-verify after readiness succeeds.",
      2,
      candidate.id,
    );
  }
  const readiness = probeAgentRegistrationReadiness(candidate, {
    skipVerify: false,
    providerToolDiscovery,
  });
  if (!readiness.ok) {
    return failure(
      "create",
      [readiness.message, ...readiness.hints.map((hint) => `Hint: ${hint}`)].join("\n"),
      1,
      candidate.id,
    );
  }

  const targetConfigPath = configPathForAgentWrite(cwd);
  appendAgentRegistration(targetConfigPath, {
    agentId: candidate.id,
    adapter: candidate.adapter,
    command: candidate.command,
    args: candidate.args,
    env: candidate.env,
    model: candidate.model ?? storedModel,
    reasoningEffort: candidate.reasoning_effort,
    label: candidate.label,
    timeoutSeconds: candidate.timeout_seconds,
    contextLevel: candidate.context_level ?? "full",
    promptFileArg: candidate.prompt_file_arg,
    promptArg: candidate.prompt_arg,
    outputFileArg: candidate.output_file_arg,
    stdin: candidate.stdin === true,
    disabled: candidate.disabled === true,
  });

  const lines = [
    `Added agent: ${candidate.id}`,
    `Config: ${targetConfigPath}`,
    ...readiness.warnings.map((warning) => `Warning: ${warning}`),
  ];
  return success("create", lines.join("\n"), candidate.id, targetConfigPath);
}

export async function createAgentRegistrationAsync(
  input: AgentCreateInput,
  options: AgentLifecycleRuntimeOptions = {},
): Promise<AgentLifecycleRuntimeResult> {
  const cwd = options.cwd ?? process.cwd();
  const providerToolDiscovery = providerToolDiscoveryForLifecycle(cwd, options.providerToolDiscovery);
  const existingAgents = loadExistingAgentsForDuplicateCheck(options.configPath, cwd);
  const resolvedModel = await resolveKnownAdapterModelWithAliasesAsync(
    input.adapter,
    input.model,
    loadModelAliases(options.configPath, cwd),
    { runCli: true, providerToolDiscovery },
  );
  if (resolvedModel.status !== "resolved") {
    return failure("create", reportModelResolutionFailure(resolvedModel), 2);
  }
  const storedModel = resolvedModel.canonicalModel;
  if (input.reasoningEffort && !REASONING_EFFORTS.has(input.reasoningEffort)) {
    return failure(
      "create",
      `reasoning_effort must be one of: ${[...REASONING_EFFORTS].join(", ")}`,
      2,
    );
  }
  let agentId: string;
  try {
    agentId = generateAgentRegistrationId(Object.keys(existingAgents), options.agentIdGenerator);
  } catch (error) {
    return failure("create", errorMessage(error), 1);
  }

  let candidate: ReturnType<typeof buildAgentRegistrationCandidate>;
  try {
    candidate = buildAgentRegistrationCandidate({
      agentId,
      adapter: input.adapter,
      model: storedModel,
      command: input.command,
      args: input.args,
      env: input.env,
      reasoningEffort: reasoningEffortForAdapter(input.adapter, input.reasoningEffort),
      label: input.label,
      timeoutSeconds: input.timeoutSeconds,
      contextLevel: input.contextLevel,
    });
  } catch (error) {
    const message = errorMessage(error);
    return failure(
      "create",
      message.startsWith("unknown adapter:")
        ? `${message}\nSupported adapters: ${supportedAdapters().join(", ")}`
        : message,
      2,
    );
  }

  if (input.skipVerify) {
    return failure(
      "create",
      "--skip-verify is diagnostic-only and does not write config; run without --skip-verify after readiness succeeds.",
      2,
      candidate.id,
    );
  }
  const readiness = await probeAgentRegistrationReadinessAsync(candidate, {
    skipVerify: false,
    providerToolDiscovery,
  });
  if (!readiness.ok) {
    return failure(
      "create",
      [readiness.message, ...readiness.hints.map((hint) => `Hint: ${hint}`)].join("\n"),
      1,
      candidate.id,
    );
  }

  const targetConfigPath = configPathForAgentWrite(cwd);
  appendAgentRegistration(targetConfigPath, {
    agentId: candidate.id,
    adapter: candidate.adapter,
    command: candidate.command,
    args: candidate.args,
    env: candidate.env,
    model: candidate.model ?? storedModel,
    reasoningEffort: candidate.reasoning_effort,
    label: candidate.label,
    timeoutSeconds: candidate.timeout_seconds,
    contextLevel: candidate.context_level ?? "full",
    promptFileArg: candidate.prompt_file_arg,
    promptArg: candidate.prompt_arg,
    outputFileArg: candidate.output_file_arg,
    stdin: candidate.stdin === true,
    disabled: candidate.disabled === true,
  });

  const lines = [
    `Added agent: ${candidate.id}`,
    `Config: ${targetConfigPath}`,
    ...readiness.warnings.map((warning) => `Warning: ${warning}`),
  ];
  return success("create", lines.join("\n"), candidate.id, targetConfigPath);
}

export function deleteAgentRegistration(
  agentId: string,
  options: AgentLifecycleRuntimeOptions = {},
): AgentLifecycleRuntimeResult {
  const cwd = options.cwd ?? process.cwd();
  const configPath = configPathForAgentWrite(cwd);
  try {
    removeAgentRegistration(configPath, agentId);
  } catch (error) {
    if (error instanceof Error && error.message === `agent not found: ${agentId}`) {
      return failure("delete", `agent not found in user config: ${agentId}`, 1, agentId, configPath);
    }
    return failure("delete", errorMessage(error), 1, agentId, configPath);
  }
  return success(
    "delete",
    [`Removed agent: ${agentId}`, `Config: ${configPath}`].join("\n"),
    agentId,
    configPath,
  );
}

export function updateAgentRegistration(
  currentAgentId: string,
  input: AgentUpdateInput,
  options: AgentLifecycleRuntimeOptions = {},
): AgentLifecycleRuntimeResult {
  const cwd = options.cwd ?? process.cwd();
  const providerToolDiscovery = providerToolDiscoveryForLifecycle(cwd, options.providerToolDiscovery);
  const targetConfigPath = configPathForAgentWrite(cwd);
  const scopedAgents = loadExistingAgentsForDuplicateCheck(targetConfigPath, cwd);
  const existingAgent = scopedAgents[currentAgentId];
  if (!existingAgent) {
    return failure("update", `agent not found in user config: ${currentAgentId}`, 1, currentAgentId, targetConfigPath);
  }
  const adapter = input.adapter ?? existingAgent.adapter;
  const model = input.model ?? existingAgent.model;
  if (!model) {
    return failure("update", `agent model is required: ${currentAgentId}`, 2, currentAgentId, targetConfigPath);
  }
  const resolvedModel = resolveKnownAdapterModelWithAliases(
    adapter,
    model,
    loadModelAliases(options.configPath, cwd),
    { runCli: true, providerToolDiscovery },
  );
  if (resolvedModel.status !== "resolved") {
    return failure("update", reportModelResolutionFailure(resolvedModel), 2, currentAgentId, targetConfigPath);
  }
  const storedModel = resolvedModel.canonicalModel;
  const requestedReasoningEffort = input.reasoningEffort ?? existingAgent.reasoning_effort;
  if (requestedReasoningEffort && !REASONING_EFFORTS.has(requestedReasoningEffort)) {
    return failure(
      "update",
      `reasoning_effort must be one of: ${[...REASONING_EFFORTS].join(", ")}`,
      2,
      currentAgentId,
      targetConfigPath,
    );
  }

  let candidate: ReturnType<typeof buildAgentRegistrationCandidate>;
  try {
    candidate = buildAgentRegistrationCandidate({
      agentId: currentAgentId,
      adapter,
      model: storedModel,
      command: input.command ?? existingAgent.command,
      args: input.args ?? existingAgent.args,
      env: input.env ?? existingAgent.env,
      reasoningEffort: reasoningEffortForAdapter(adapter, requestedReasoningEffort),
      label: input.label ?? existingAgent.label,
      timeoutSeconds: input.timeoutSeconds === null ? undefined : input.timeoutSeconds ?? existingAgent.timeout_seconds,
      contextLevel: input.contextLevel ?? existingAgent.context_level ?? "full",
      promptFileArg: existingAgent.prompt_file_arg,
      promptArg: existingAgent.prompt_arg,
      outputFileArg: existingAgent.output_file_arg,
      stdin: existingAgent.stdin === true,
      disabled: existingAgent.disabled === true,
    });
  } catch (error) {
    const message = errorMessage(error);
    return failure(
      "update",
      message.startsWith("unknown adapter:")
        ? `${message}\nSupported adapters: ${supportedAdapters().join(", ")}`
        : message,
      2,
      currentAgentId,
      targetConfigPath,
    );
  }
  if (input.skipVerify) {
    return failure(
      "update",
      "--skip-verify is diagnostic-only and does not write config; run without --skip-verify after readiness succeeds.",
      2,
      currentAgentId,
      targetConfigPath,
    );
  }
  const readiness = probeAgentRegistrationReadiness(candidate, {
    skipVerify: false,
    providerToolDiscovery,
  });
  if (!readiness.ok) {
    return failure(
      "update",
      [readiness.message, ...readiness.hints.map((hint) => `Hint: ${hint}`)].join("\n"),
      1,
      currentAgentId,
      targetConfigPath,
    );
  }

  try {
    removeAgentRegistration(targetConfigPath, currentAgentId);
    appendAgentRegistration(targetConfigPath, {
      agentId: candidate.id,
      adapter: candidate.adapter,
      command: candidate.command,
      args: candidate.args,
      env: candidate.env,
      model: candidate.model ?? storedModel,
      reasoningEffort: candidate.reasoning_effort,
        label: candidate.label,
      timeoutSeconds: candidate.timeout_seconds,
      contextLevel: candidate.context_level ?? "full",
      promptFileArg: candidate.prompt_file_arg,
      promptArg: candidate.prompt_arg,
      outputFileArg: candidate.output_file_arg,
      stdin: candidate.stdin === true,
      disabled: candidate.disabled === true,
    });
  } catch (error) {
    return failure("update", errorMessage(error), 1, currentAgentId, targetConfigPath);
  }

  const lines = [
    `Updated agent: ${candidate.id}`,
    `Config: ${targetConfigPath}`,
    ...readiness.warnings.map((warning) => `Warning: ${warning}`),
  ];
  return success("update", lines.join("\n"), candidate.id, targetConfigPath);
}

export async function updateAgentRegistrationAsync(
  currentAgentId: string,
  input: AgentUpdateInput,
  options: AgentLifecycleRuntimeOptions = {},
): Promise<AgentLifecycleRuntimeResult> {
  const cwd = options.cwd ?? process.cwd();
  const providerToolDiscovery = providerToolDiscoveryForLifecycle(cwd, options.providerToolDiscovery);
  const targetConfigPath = configPathForAgentWrite(cwd);
  const scopedAgents = loadExistingAgentsForDuplicateCheck(targetConfigPath, cwd);
  const existingAgent = scopedAgents[currentAgentId];
  if (!existingAgent) {
    return failure("update", `agent not found in user config: ${currentAgentId}`, 1, currentAgentId, targetConfigPath);
  }
  const adapter = input.adapter ?? existingAgent.adapter;
  const model = input.model ?? existingAgent.model;
  if (!model) {
    return failure("update", `agent model is required: ${currentAgentId}`, 2, currentAgentId, targetConfigPath);
  }
  const resolvedModel = await resolveKnownAdapterModelWithAliasesAsync(
    adapter,
    model,
    loadModelAliases(options.configPath, cwd),
    { runCli: true, providerToolDiscovery },
  );
  if (resolvedModel.status !== "resolved") {
    return failure("update", reportModelResolutionFailure(resolvedModel), 2, currentAgentId, targetConfigPath);
  }
  const storedModel = resolvedModel.canonicalModel;
  const requestedReasoningEffort = input.reasoningEffort ?? existingAgent.reasoning_effort;
  if (requestedReasoningEffort && !REASONING_EFFORTS.has(requestedReasoningEffort)) {
    return failure(
      "update",
      `reasoning_effort must be one of: ${[...REASONING_EFFORTS].join(", ")}`,
      2,
      currentAgentId,
      targetConfigPath,
    );
  }

  let candidate: ReturnType<typeof buildAgentRegistrationCandidate>;
  try {
    candidate = buildAgentRegistrationCandidate({
      agentId: currentAgentId,
      adapter,
      model: storedModel,
      command: input.command ?? existingAgent.command,
      args: input.args ?? existingAgent.args,
      env: input.env ?? existingAgent.env,
      reasoningEffort: reasoningEffortForAdapter(adapter, requestedReasoningEffort),
      label: input.label ?? existingAgent.label,
      timeoutSeconds: input.timeoutSeconds === null ? undefined : input.timeoutSeconds ?? existingAgent.timeout_seconds,
      contextLevel: input.contextLevel ?? existingAgent.context_level ?? "full",
      promptFileArg: existingAgent.prompt_file_arg,
      promptArg: existingAgent.prompt_arg,
      outputFileArg: existingAgent.output_file_arg,
      stdin: existingAgent.stdin === true,
      disabled: existingAgent.disabled === true,
    });
  } catch (error) {
    const message = errorMessage(error);
    return failure(
      "update",
      message.startsWith("unknown adapter:")
        ? `${message}\nSupported adapters: ${supportedAdapters().join(", ")}`
        : message,
      2,
      currentAgentId,
      targetConfigPath,
    );
  }
  if (input.skipVerify) {
    return failure(
      "update",
      "--skip-verify is diagnostic-only and does not write config; run without --skip-verify after readiness succeeds.",
      2,
      currentAgentId,
      targetConfigPath,
    );
  }
  const readiness = await probeAgentRegistrationReadinessAsync(candidate, {
    skipVerify: false,
    providerToolDiscovery,
  });
  if (!readiness.ok) {
    return failure(
      "update",
      [readiness.message, ...readiness.hints.map((hint) => `Hint: ${hint}`)].join("\n"),
      1,
      currentAgentId,
      targetConfigPath,
    );
  }

  try {
    removeAgentRegistration(targetConfigPath, currentAgentId);
    appendAgentRegistration(targetConfigPath, {
      agentId: candidate.id,
      adapter: candidate.adapter,
      command: candidate.command,
      args: candidate.args,
      env: candidate.env,
      model: candidate.model ?? storedModel,
      reasoningEffort: candidate.reasoning_effort,
      label: candidate.label,
      timeoutSeconds: candidate.timeout_seconds,
      contextLevel: candidate.context_level ?? "full",
      promptFileArg: candidate.prompt_file_arg,
      promptArg: candidate.prompt_arg,
      outputFileArg: candidate.output_file_arg,
      stdin: candidate.stdin === true,
      disabled: candidate.disabled === true,
    });
  } catch (error) {
    return failure("update", errorMessage(error), 1, currentAgentId, targetConfigPath);
  }

  const lines = [
    `Updated agent: ${candidate.id}`,
    `Config: ${targetConfigPath}`,
    ...readiness.warnings.map((warning) => `Warning: ${warning}`),
  ];
  return success("update", lines.join("\n"), candidate.id, targetConfigPath);
}

export function generateAgentRegistrationId(
  existingAgentIds: Iterable<string>,
  generator: AgentIdGenerator = defaultAgentIdGenerator,
): string {
  const existing = new Set(existingAgentIds);
  for (let attempt = 0; attempt < MAX_AGENT_ID_GENERATION_ATTEMPTS; attempt += 1) {
    const candidate = generator();
    if (!GENERATED_AGENT_ID_PATTERN.test(candidate)) {
      throw new Error(`generated agent id must match a-xxxxxxxx: ${candidate}`);
    }
    if (!existing.has(candidate)) {
      return candidate;
    }
  }
  throw new Error(`could not generate a unique agent id after ${MAX_AGENT_ID_GENERATION_ATTEMPTS} attempts`);
}

function defaultAgentIdGenerator(): string {
  return `a-${randomBytes(4).toString("hex")}`;
}

function reasoningEffortForAdapter(adapter: string, requested: string | undefined): string {
  return requested ?? (normalizeRuntimeAdapterId(adapter) === "antigravity-cli" ? "none" : "high");
}

function reportModelResolutionFailure(resolution: Exclude<ModelResolution, { status: "resolved" }>): string {
  if (resolution.status === "ambiguous") {
    return `ambiguous --model: ${resolution.input}\nCandidates: ${resolution.candidates.join(", ")}`;
  }
  return `could not resolve --model: ${resolution.input}`;
}

function supportedAdapters(): string[] {
  return listRuntimeAdapters().flatMap((adapter) => [adapter.id, ...adapter.aliases]);
}

function loadExistingAgentsForDuplicateCheck(configPath: string | undefined, cwd: string) {
  try {
    return loadAgentsWithSources(configPath, cwd);
  } catch (error) {
    const message = errorMessage(error);
    if (message.startsWith("no config found; searched:")) {
      return {};
    }
    throw error;
  }
}

function loadModelAliases(configPath: string | undefined, cwd: string) {
  try {
    return loadConfig(configPath, cwd).model_aliases;
  } catch (error) {
    const message = errorMessage(error);
    if (message.startsWith("no config found; searched:")) {
      return {};
    }
    throw error;
  }
}

function success(
  action: AgentLifecycleAction,
  stdout: string,
  agentId: string,
  configPath: string,
): AgentLifecycleRuntimeResult {
  return {
    action,
    agentId,
    configPath,
    exitCode: 0,
    stdout: `${stdout}\n`,
    stderr: "",
  };
}

function providerToolDiscoveryForLifecycle(
  cwd: string,
  overrides: ProviderToolDiscoveryOptions | undefined,
): ProviderToolDiscoveryOptions {
  return {
    ...(overrides ?? {}),
    enabled: overrides?.enabled ?? true,
    workspace: overrides?.workspace ?? cwd,
  };
}

function failure(
  action: AgentLifecycleAction,
  stderr: string,
  exitCode: number,
  agentId?: string,
  configPath?: string,
): AgentLifecycleRuntimeResult {
  return {
    action,
    ...(agentId ? { agentId } : {}),
    ...(configPath ? { configPath } : {}),
    exitCode,
    stdout: "",
    stderr: `${stderr.trimEnd()}\n`,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
