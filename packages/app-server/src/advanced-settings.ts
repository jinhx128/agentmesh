import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  applyDefaultExecutionSettings,
  configPathForAgentWrite,
  loadConfigWithSources,
  parseAgentmeshToml,
  validateAgentmeshConfig,
  type AgentmeshConfig,
  type CapabilityProfilePreferenceConfig,
  type ConfigSourceRef,
  type ExecutionPolicyConfig,
  type ModelAliasConfig,
  type RunDefaultsConfig,
} from "@agentmesh/runtime/src/config.js";

export interface StudioAdvancedSettingsOptions {
  cwd?: string;
  configPath?: string;
}

export interface StudioAdvancedSettingsConfig {
  run_defaults: RunDefaultsConfig;
  execution_policy: ExecutionPolicyConfig;
  model_aliases: Record<string, ModelAliasConfig>;
  capability_profile_preferences: Record<string, CapabilityProfilePreferenceConfig>;
}

export interface StudioAdvancedSettingsPayload {
  user_config_path: string;
  layers: ConfigSourceRef[];
  user: StudioAdvancedSettingsConfig;
  resolved: StudioAdvancedSettingsConfig;
  diagnostics: Array<{ target: "advanced"; message: string }>;
}

export interface StudioAdvancedSettingsUpdateRequest {
  run_defaults?: {
    adapter_timeout_secs?: number | null;
  };
  execution_policy?: {
    max_fanout_concurrency?: number | null;
    max_retry_attempts?: number | null;
    require_user_gate?: boolean | null;
    allow_auto_dispatch?: boolean | null;
  };
}

const ADVANCED_SECTION_NAMES = [
  "run_defaults",
  "execution_policy",
] as const;

export function readStudioAdvancedSettings(
  options: StudioAdvancedSettingsOptions = {},
): StudioAdvancedSettingsPayload {
  const cwd = options.cwd ?? process.cwd();
  const userConfigPath = configPathForAgentWrite(cwd);
  const userConfig = loadConfigFileOrEmpty(userConfigPath);
  const diagnostics: StudioAdvancedSettingsPayload["diagnostics"] = [];
  let resolvedConfig: AgentmeshConfig;
  let layers: ConfigSourceRef[] = [];
  try {
    const loaded = loadConfigWithSources(options.configPath, cwd);
    resolvedConfig = loaded.config;
    layers = loaded.layers;
  } catch (error) {
    const message = errorMessage(error);
    resolvedConfig = emptyConfig(userConfigPath);
    applyDefaultExecutionSettings(resolvedConfig);
    if (!message.startsWith("no config found; searched:")) {
      diagnostics.push({ target: "advanced", message });
    }
  }
  return {
    user_config_path: userConfigPath,
    layers,
    user: advancedSettingsConfig(userConfig),
    resolved: advancedSettingsConfig(resolvedConfig),
    diagnostics,
  };
}

export function updateStudioAdvancedSettings(
  request: StudioAdvancedSettingsUpdateRequest,
  options: StudioAdvancedSettingsOptions = {},
): StudioAdvancedSettingsPayload {
  const cwd = options.cwd ?? process.cwd();
  const userConfigPath = configPathForAgentWrite(cwd);
  const existed = existsSync(userConfigPath);
  const previousContent = existed
    ? readFileSync(userConfigPath, { encoding: "utf-8" })
    : "schema_version = 1\n";
  const nextConfig = loadConfigFromContent(previousContent, userConfigPath);
  applyAdvancedSettingsUpdate(nextConfig, request);
  validateAgentmeshConfig(nextConfig);
  const nextContent = replaceAdvancedSections(previousContent, nextConfig);
  mkdirSync(path.dirname(userConfigPath), { recursive: true });
  writeFileSync(userConfigPath, nextContent, { encoding: "utf-8" });
  try {
    loadConfigWithSources(options.configPath, cwd);
    return readStudioAdvancedSettings(options);
  } catch (error) {
    if (existed) {
      writeFileSync(userConfigPath, previousContent, { encoding: "utf-8" });
    } else {
      rmSync(userConfigPath, { force: true });
    }
    throw error;
  }
}

function applyAdvancedSettingsUpdate(
  config: AgentmeshConfig,
  request: StudioAdvancedSettingsUpdateRequest,
): void {
  if (request.run_defaults) {
    applyNumberField(config.run_defaults, "adapter_timeout_secs", request.run_defaults.adapter_timeout_secs);
  }
  if (request.execution_policy) {
    applyNumberField(config.execution_policy, "max_fanout_concurrency", request.execution_policy.max_fanout_concurrency);
    applyNumberField(config.execution_policy, "max_retry_attempts", request.execution_policy.max_retry_attempts);
    applyBooleanField(config.execution_policy, "require_user_gate", request.execution_policy.require_user_gate);
    applyBooleanField(config.execution_policy, "allow_auto_dispatch", request.execution_policy.allow_auto_dispatch);
  }
}

function applyNumberField(
  target: object,
  key: string,
  value: number | null | undefined,
): void {
  const record = target as Record<string, unknown>;
  if (value === undefined) {
    return;
  }
  if (value === null) {
    delete record[key];
    return;
  }
  if (!Number.isInteger(value)) {
    throw new Error(`${key} must be an integer`);
  }
  record[key] = value;
}

function applyBooleanField(
  target: object,
  key: string,
  value: boolean | null | undefined,
): void {
  const record = target as Record<string, unknown>;
  if (value === undefined) {
    return;
  }
  if (value === null) {
    delete record[key];
    return;
  }
  if (typeof value !== "boolean") {
    throw new Error(`${key} must be a boolean`);
  }
  record[key] = value;
}

function advancedSettingsConfig(config: AgentmeshConfig): StudioAdvancedSettingsConfig {
  return { run_defaults: { ...config.run_defaults }, execution_policy: { ...config.execution_policy }, model_aliases: cloneRecord(config.model_aliases), capability_profile_preferences: cloneRecord(config.capability_profile_preferences) };
}

function replaceAdvancedSections(content: string, config: AgentmeshConfig): string {
  let next = ensureSchemaVersion(content);
  for (const section of ADVANCED_SECTION_NAMES) {
    next = removeTomlSectionTree(next, section);
  }
  const sections = [
    renderRunDefaults(config.run_defaults),
    renderExecutionPolicy(config.execution_policy),
  ].filter((section) => section.length > 0);
  const base = next.trimEnd();
  if (sections.length === 0) {
    return `${base}\n`;
  }
  return `${base}\n\n${sections.join("\n\n")}\n`;
}

function renderRunDefaults(config: RunDefaultsConfig): string {
  return renderNumberTable("[run_defaults]", config, [
    "adapter_timeout_secs",
  ]);
}

function renderExecutionPolicy(config: ExecutionPolicyConfig): string {
  const record = config as Record<string, unknown>;
  const lines = ["[execution_policy]"];
  for (const key of [
    "max_fanout_concurrency",
    "max_retry_attempts",
  ]) {
    const value = record[key];
    if (typeof value === "number") {
      lines.push(`${key} = ${value}`);
    }
  }
  if (config.require_user_gate !== undefined) {
    lines.push(`require_user_gate = ${config.require_user_gate ? "true" : "false"}`);
  }
  if (config.allow_auto_dispatch !== undefined) {
    lines.push(`allow_auto_dispatch = ${config.allow_auto_dispatch ? "true" : "false"}`);
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

function renderNumberTable(
  header: string,
  config: object,
  keys: string[],
): string {
  const record = config as Record<string, unknown>;
  const lines = [header];
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number") {
      lines.push(`${key} = ${value}`);
    }
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

function removeTomlSectionTree(content: string, section: string): string {
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.endsWith("\n")
    ? content.split(/\r?\n/).slice(0, -1)
    : content.split(/\r?\n/);
  const tableHeader = /^\s*\[\s*([^\]]+)\s*\]\s*(?:#.*)?$/;
  const ranges: Array<[number, number]> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const tablePath = tablePathFromLine(lines[index], tableHeader);
    if (!tablePath || (tablePath !== section && !tablePath.startsWith(`${section}.`))) {
      continue;
    }
    let end = index + 1;
    while (end < lines.length && !tableHeader.test(lines[end])) {
      end += 1;
    }
    const start = index > 0 && lines[index - 1].trim() === "" ? index - 1 : index;
    ranges.push([start, end]);
  }
  let nextLines = lines;
  for (const [start, end] of ranges.reverse()) {
    nextLines = [...nextLines.slice(0, start), ...nextLines.slice(end)];
  }
  return nextLines.length ? `${nextLines.join(newline)}${newline}` : "";
}

function tablePathFromLine(line: string, tableHeader: RegExp): string | undefined {
  const match = line.match(tableHeader);
  return match ? match[1].replace(/\s+/g, "") : undefined;
}

function ensureSchemaVersion(content: string): string {
  return /^\s*schema_version\s*=/.test(content) ? content : `schema_version = 1\n${content}`;
}

function loadConfigFileOrEmpty(configPath: string): AgentmeshConfig {
  return existsSync(configPath)
    ? loadConfigFromContent(readFileSync(configPath, { encoding: "utf-8" }), configPath)
    : emptyConfig(configPath);
}

function loadConfigFromContent(content: string, label: string): AgentmeshConfig {
  return parseAgentmeshToml(ensureSchemaVersion(content), label);
}

function emptyConfig(label: string): AgentmeshConfig {
  return parseAgentmeshToml("schema_version = 1\n", label);
}

function cloneRecord<T>(value: Record<string, T>): Record<string, T> {
  return JSON.parse(JSON.stringify(value)) as Record<string, T>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
