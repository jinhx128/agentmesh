import { spawnSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import type { AgentConfig } from "../adapters.js";
import { runCommandAsync } from "../process/async-command.js";
import { buildAgentProcessEnv } from "../process-env.js";
import { resolveProviderTool, resolveProviderToolAsync, type ProviderToolDiscoveryOptions } from "./provider-tools.js";
import { lookupRuntimeAdapter, normalizeRuntimeAdapterId } from "./registry.js";

const MODEL_DISCOVERY_CACHE_TTL_MS = 30_000;
const modelDiscoveryCache = new Map<string, { expiresAt: number; value: AdapterModelDiscovery }>();
const modelDiscoveryInflight = new Map<string, Promise<AdapterModelDiscovery>>();
const modelDiscoveryCommandCache = new Map<string, string>();

export function clearModelDiscoveryCache(): void {
  modelDiscoveryCache.clear();
  modelDiscoveryInflight.clear();
  modelDiscoveryCommandCache.clear();
}

export type ModelDiscoverySource = "adapter-cli" | "unsupported";

export type AdapterModelDiscovery =
  | {
      status: "discovered";
      adapterId: string;
      source: "adapter-cli";
      models: string[];
      command?: string[];
      modelLabels?: Record<string, string>;
    }
  | {
      status: "unsupported";
      adapterId: string;
      source: "unsupported";
      reason: string;
    };

export type AdapterModelDiscoveryHook =
  | {
      status: "supported";
      adapterId: string;
      source: "adapter-cli";
      strategy: "command";
      command: string[];
      parser?: "lines" | "codex-json" | "antigravity-lines";
      calibratedBy: string[];
    }
  | {
      status: "supported";
      adapterId: string;
      source: "adapter-cli";
      strategy: "configured";
      calibratedBy: string[];
    }
  | {
      status: "unsupported";
      adapterId: string;
      source: "unsupported";
      reason: string;
      calibratedBy: string[];
    };

export interface AdapterModelDiscoveryOptions {
  runCli?: boolean;
  /** Overrides the adapter's local model configuration path. Intended for embedding and tests. */
  modelConfigPath?: string;
  commandRunner?: (command: string[]) => {
    status: number | null;
    stdout: string;
    stderr: string;
    error?: Error;
  };
  commandPathResolver?: (command: string) => string | undefined;
  providerToolDiscovery?: ProviderToolDiscoveryOptions | false;
  timeoutMs?: number;
}

export type ModelResolutionOptions = AdapterModelDiscoveryOptions;

export type ModelResolution =
  | {
      status: "resolved";
      canonicalModel: string;
    }
  | {
      status: "ambiguous";
      input: string;
      candidates: string[];
    }
  | {
      status: "not_found";
      input: string;
    };

export interface ModelAliasConfig {
  adapter: string;
  model: string;
}

const KNOWN_MODEL_RESOLUTION_FIXTURES: Record<string, string[]> = {
  "codex-cli": ["gpt-5.4", "gpt-5.5", "gpt-5.5-mini"],
  "claude-code-cli": ["opus-4.7", "claude-opus-4-7", "claude-sonnet-4.5", "claude-sonnet-4-6"],
  "opencode-cli": ["openai/gpt-5.5", "zhuanzhuan/deepseek-v4-pro"],
};

const CLI_MODEL_DISCOVERY_HOOKS: Record<string, AdapterModelDiscoveryHook> = {
  "codex-cli": {
    status: "supported",
    adapterId: "codex-cli",
    source: "adapter-cli",
    strategy: "command",
    // Without --bundled the CLI refreshes the account-aware catalog. The bundled
    // catalog ships every model the binary knows about, including ones this
    // account cannot use, so it must not drive the picker.
    command: ["codex", "debug", "models"],
    parser: "codex-json",
    calibratedBy: ["codex", "debug", "models", "--help"],
  },
  "claude-code-cli": {
    status: "supported",
    adapterId: "claude-code-cli",
    source: "adapter-cli",
    // Claude Code has no model-list command. Its own configuration is the
    // authoritative catalog: whatever models the CLI is configured with are
    // exactly the ones it accepts, so the picker must not curate or filter
    // them (and must not fall back to every model id embedded in the binary).
    strategy: "configured",
    calibratedBy: ["claude", "--help"],
  },
  "antigravity-cli": {
    status: "supported",
    adapterId: "antigravity-cli",
    source: "adapter-cli",
    strategy: "command",
    command: ["agy", "models"],
    parser: "antigravity-lines",
    calibratedBy: ["agy", "models", "--help"],
  },
  "opencode-cli": {
    status: "supported",
    adapterId: "opencode-cli",
    source: "adapter-cli",
    strategy: "command",
    command: ["opencode", "models", "--standalone"],
    calibratedBy: ["opencode", "models", "--help"],
  },
};

export function resolveKnownAdapterModel(
  adapterIdOrAlias: string,
  userInput: string,
): ModelResolution {
  return resolveKnownAdapterModelWithAliases(adapterIdOrAlias, userInput, {});
}

export async function resolveKnownAdapterModelWithAliasesAsync(
  adapterIdOrAlias: string,
  userInput: string,
  aliases: Record<string, ModelAliasConfig>,
  options: ModelResolutionOptions = {},
): Promise<ModelResolution> {
  const adapterId = normalizeRuntimeAdapterId(adapterIdOrAlias);
  if (adapterId === "antigravity-cli" && normalizeModelKey(userInput) === "current") {
    return { status: "resolved", canonicalModel: "current" };
  }
  const discovery = await discoverAdapterModelsAsync(adapterIdOrAlias, options);
  return resolveWithDiscovery(adapterIdOrAlias, adapterId, userInput, aliases, discovery);
}

export function resolveKnownAdapterModelWithAliases(
  adapterIdOrAlias: string,
  userInput: string,
  aliases: Record<string, ModelAliasConfig>,
  options: ModelResolutionOptions = {},
): ModelResolution {
  const adapterId = normalizeRuntimeAdapterId(adapterIdOrAlias);
  if (adapterId === "antigravity-cli" && normalizeModelKey(userInput) === "current") {
    return {
      status: "resolved",
      canonicalModel: "current",
    };
  }
  const discovery = discoverAdapterModels(adapterIdOrAlias, options);
  return resolveWithDiscovery(adapterIdOrAlias, adapterId, userInput, aliases, discovery);
}

function resolveWithDiscovery(
  adapterIdOrAlias: string,
  adapterId: string,
  userInput: string,
  aliases: Record<string, ModelAliasConfig>,
  discovery: AdapterModelDiscovery,
): ModelResolution {
  if (discovery.status === "discovered") {
    const discovered = resolveAdapterModel(discovery.adapterId, userInput, discovery.models);
    if (discovered.status !== "not_found") {
      return discovered;
    }
    const fixtureResolved = resolveKnownModelFixture(adapterId, userInput);
    if (fixtureResolved.status !== "not_found") {
      return fixtureResolved;
    }
    return resolveExplicitModelAlias(adapterIdOrAlias, userInput, aliases) ?? discovered;
  }
  const knownModels = KNOWN_MODEL_RESOLUTION_FIXTURES[adapterId] ?? [];
  if (knownModels.length > 0) {
    const fixtureResolved = resolveAdapterModel(adapterId, userInput, knownModels);
    if (fixtureResolved.status !== "not_found") {
      return fixtureResolved;
    }
    return resolveExplicitModelAlias(adapterIdOrAlias, userInput, aliases) ?? fixtureResolved;
  }
  const alias = resolveExplicitModelAlias(adapterIdOrAlias, userInput, aliases);
  if (alias) {
    return alias;
  }
  if (modelDiscoveryHook(adapterId).status === "supported") {
    const input = userInput.trim();
    if (adapterId !== "antigravity-cli" && isExplicitModelId(input)) {
      return { status: "resolved", canonicalModel: input };
    }
    return { status: "not_found", input };
  }
  return {
    status: "resolved",
    canonicalModel: userInput.trim(),
  };
}

function resolveKnownModelFixture(adapterId: string, userInput: string): ModelResolution {
  const models = KNOWN_MODEL_RESOLUTION_FIXTURES[adapterId] ?? [];
  return models.length > 0
    ? resolveAdapterModel(adapterId, userInput, models)
    : { status: "not_found", input: userInput.trim() };
}

function resolveExplicitModelAlias(
  adapterIdOrAlias: string,
  userInput: string,
  aliases: Record<string, ModelAliasConfig>,
): Extract<ModelResolution, { status: "resolved" }> | undefined {
  const alias = aliases[userInput.trim()];
  if (
    !alias ||
    normalizeRuntimeAdapterId(alias.adapter) !== normalizeRuntimeAdapterId(adapterIdOrAlias)
  ) {
    return undefined;
  }
  return {
    status: "resolved",
    canonicalModel: alias.model.trim(),
  };
}
export function discoverAdapterModels(
  adapterIdOrAlias: string,
  options: AdapterModelDiscoveryOptions = {},
): AdapterModelDiscovery {
  const adapterId = normalizeRuntimeAdapterId(adapterIdOrAlias);
  const hook = modelDiscoveryHook(adapterId);
  if (options.runCli && hook.status === "supported") {
    const { models, command, labels } = discoverCliModels(hook, options);
    if (models.length > 0) {
      const normalized = uniqueSorted(models);
      const resolvedLabels = adapterId === "opencode-cli"
        ? Object.fromEntries(normalized.map((model) => [model, model]))
        : labels;
      return {
        status: "discovered",
        adapterId,
        source: "adapter-cli",
        models: normalized,
        ...(command ? { command } : {}),
        ...(resolvedLabels && Object.keys(resolvedLabels).length ? { modelLabels: resolvedLabels } : {}),
      };
    }
  }
  return {
    status: "unsupported",
    adapterId,
    source: "unsupported",
    reason: hook.status === "unsupported"
      ? hook.reason
      : `adapter ${adapterId} model discovery returned no models`,
  };
}

function discoverCliModels(
  hook: Extract<AdapterModelDiscoveryHook, { status: "supported"; source: "adapter-cli" }>,
  options: AdapterModelDiscoveryOptions,
): { models: string[]; command?: string[]; labels?: Record<string, string> } {
  if (hook.strategy === "configured") {
    // The adapter itself defines its catalog; never add or remove entries.
    const configured = discoverConfiguredModels(hook.adapterId, options);
    const labels = discoverConfiguredModelLabels(hook.adapterId, options);
    return { models: configured.length > 0 ? configured : [...CLAUDE_BUILTIN_MODEL_ALIASES], ...(Object.keys(labels).length ? { labels } : {}) };
  }
  let command = modelDiscoveryCommand(hook, options);
  const run = options.commandRunner ?? ((args: string[]) => spawnModelDiscoveryCommand(args, options.timeoutMs, hook.adapterId));
  if (hook.adapterId === "opencode-cli") {
    command = opencodeDiscoveryCommand(command, run([command[0], "--version"]));
  }
  const result = run(command);
  const parsed = result.status !== 0
    ? { models: [] as string[], labels: {} as Record<string, string> }
    : hook.parser === "codex-json"
      ? parseCodexModelCatalog(result.stdout)
      : hook.parser === "antigravity-lines"
        ? { models: parseAntigravityModelCatalog(result.stdout), labels: {} as Record<string, string> }
        : { models: parseModelDiscoveryOutput(result.stdout), labels: {} as Record<string, string> };
  const labels = { ...parsed.labels, ...discoverConfiguredModelLabels(hook.adapterId, options) };
  return {
    command,
    models: [...parsed.models, ...discoverConfiguredModels(hook.adapterId, options)],
    ...(Object.keys(labels).length ? { labels } : {}),
  };
}

export async function discoverAdapterModelsAsync(
  adapterIdOrAlias: string,
  options: AdapterModelDiscoveryOptions = {},
): Promise<AdapterModelDiscovery> {
  const adapterId = normalizeRuntimeAdapterId(adapterIdOrAlias);
  const hook = modelDiscoveryHook(adapterId);
  if (options.runCli && hook.status === "supported") {
    const cacheable = !options.commandRunner;
    const key = cacheable ? await discoveryCacheKey(adapterId, hook, options) : undefined;
    const discover = async (): Promise<AdapterModelDiscovery> => {
      const { models, command, labels } = await discoverCliModelsAsync(hook, options);
      if (models.length > 0) {
        const normalized = uniqueSorted(models);
        const resolvedLabels = adapterId === "opencode-cli"
          ? Object.fromEntries(normalized.map((model) => [model, model]))
          : labels;
        return {
          status: "discovered",
          adapterId,
          source: "adapter-cli",
          models: normalized,
          ...(command ? { command } : {}),
          ...(resolvedLabels && Object.keys(resolvedLabels).length ? { modelLabels: resolvedLabels } : {}),
        };
      }
      return {
        status: "unsupported",
        adapterId,
        source: "unsupported",
        reason: `adapter ${adapterId} model discovery returned no models`,
      };
    };
    if (!key) {
      return discover();
    }
    const cached = modelDiscoveryCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    const pending = modelDiscoveryInflight.get(key);
    if (pending) {
      return pending;
    }
    const promise = discover()
      .then((value) => {
        modelDiscoveryCache.set(key, { expiresAt: Date.now() + MODEL_DISCOVERY_CACHE_TTL_MS, value });
        return value;
      })
      .finally(() => { modelDiscoveryInflight.delete(key); });
    modelDiscoveryInflight.set(key, promise);
    return promise;
  }
  return {
    status: "unsupported",
    adapterId,
    source: "unsupported",
    reason: hook.status === "unsupported"
      ? hook.reason
      : `adapter ${adapterId} model discovery returned no models`,
  };
}

async function discoverCliModelsAsync(
  hook: Extract<AdapterModelDiscoveryHook, { status: "supported"; source: "adapter-cli" }>,
  options: AdapterModelDiscoveryOptions,
): Promise<{ models: string[]; command?: string[]; labels?: Record<string, string> }> {
  if (hook.strategy === "configured") {
    const configured = discoverConfiguredModels(hook.adapterId, options);
    const labels = discoverConfiguredModelLabels(hook.adapterId, options);
    return { models: configured.length > 0 ? configured : [...CLAUDE_BUILTIN_MODEL_ALIASES], ...(Object.keys(labels).length ? { labels } : {}) };
  }
  let command = await modelDiscoveryCommandAsync(hook, options);
  const run = options.commandRunner
    ?? ((args: string[]) => runModelDiscoveryCommandAsync(args, options.timeoutMs, hook.adapterId));
  if (hook.adapterId === "opencode-cli") {
    command = opencodeDiscoveryCommand(command, await run([command[0], "--version"]));
  }
  const result = await run(command);
  const parsed = result.status !== 0
    ? { models: [] as string[], labels: {} as Record<string, string> }
    : hook.parser === "codex-json"
      ? parseCodexModelCatalog(result.stdout)
      : hook.parser === "antigravity-lines"
        ? { models: parseAntigravityModelCatalog(result.stdout), labels: {} as Record<string, string> }
        : { models: parseModelDiscoveryOutput(result.stdout), labels: {} as Record<string, string> };
  const labels = { ...parsed.labels, ...discoverConfiguredModelLabels(hook.adapterId, options) };
  return {
    command,
    models: [...parsed.models, ...discoverConfiguredModels(hook.adapterId, options)],
    ...(Object.keys(labels).length ? { labels } : {}),
  };
}

/** Only 1.x lists models locally without --standalone. A bare 2.x command starts a persistent
 * service, so an unknown or failed version probe keeps the hook's --standalone fallback. */
function opencodeDiscoveryCommand(
  command: string[],
  version: { status: number | null; stdout: string },
): string[] {
  const oneX = version.status === 0 && /^(?:opencode\s+)?v?1\.\d+\.\d+(?:[-+][\w.-]+)?$/i.test(version.stdout.trim());
  return oneX ? [command[0], "models"] : command;
}

async function discoveryCacheKey(
  adapterId: string,
  hook: AdapterModelDiscoveryHook,
  options: AdapterModelDiscoveryOptions,
): Promise<string> {
  const configPath = options.modelConfigPath ?? defaultModelConfigPath(adapterId);
  const workspace = options.providerToolDiscovery === false ? "" : options.providerToolDiscovery?.workspace ?? "";
  const isCommandHook = hook.status === "supported" && hook.strategy === "command";
  const timeoutMs = options.timeoutMs ?? 15_000;
  const discoveryMode = options.providerToolDiscovery === false ? false : options.providerToolDiscovery ?? null;
  const baseKey = JSON.stringify([adapterId, isCommandHook ? hook.command : [], configPath, workspace, discoveryMode, process.env.PATH ?? ""]);
  let executable = "";
  if (isCommandHook) {
    let commandPath = modelDiscoveryCommandCache.get(baseKey);
    if (commandPath && (commandPath.includes("/") || commandPath.includes("\\")) && !existsSync(commandPath)) {
      commandPath = undefined;
      modelDiscoveryCommandCache.delete(baseKey);
    }
    if (!commandPath) {
      commandPath = (await resolveCommandPathAsync(hook.command[0], options, hook.adapterId)) ?? hook.command[0];
      modelDiscoveryCommandCache.set(baseKey, commandPath);
    }
    executable = commandFingerprint(commandPath);
  }
  return JSON.stringify([adapterId, executable, fileFingerprint(configPath), workspace, discoveryMode, process.env.PATH ?? "", timeoutMs]);
}

function commandFingerprint(command: string): string {
  return command.includes("/") || command.includes("\\") ? fileFingerprint(command) : command;
}

function fileFingerprint(filePath: string): string {
  if (!filePath) return "";
  try {
    const stat = statSync(filePath);
    return `${filePath}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return filePath;
  }
}

async function modelDiscoveryCommandAsync(
  hook: Extract<AdapterModelDiscoveryHook, { strategy: "command" }>,
  options: AdapterModelDiscoveryOptions,
): Promise<string[]> {
  if (options.commandRunner) {
    return [...hook.command];
  }
  const commandPath = await resolveCommandPathAsync(hook.command[0], options, hook.adapterId);
  return [commandPath ?? hook.command[0], ...hook.command.slice(1)];
}

async function resolveCommandPathAsync(
  command: string,
  options: AdapterModelDiscoveryOptions,
  adapterId?: string,
): Promise<string | undefined> {
  const resolved = options.commandPathResolver?.(command);
  if (resolved) return resolved;
  if ((command.includes("/") || command.includes("\\")) && existsSync(command)) return command;
  const providerResolved = adapterId ? await resolveProviderCommandPathAsync(adapterId, command, options) : undefined;
  if (providerResolved) return providerResolved;
  const lookupCommand = process.platform === "win32" ? ["where", command] : ["which", command];
  const result = await runModelDiscoveryCommandAsync(lookupCommand, options.timeoutMs, adapterId);
  if (result.status !== 0) return undefined;
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
}

async function resolveProviderCommandPathAsync(
  adapterId: string,
  command: string,
  options: AdapterModelDiscoveryOptions,
): Promise<string | undefined> {
  if (options.providerToolDiscovery === false) {
    return undefined;
  }
  let adapter;
  try {
    adapter = lookupRuntimeAdapter(adapterId);
  } catch {
    return undefined;
  }
  if (adapter.command !== command) {
    return undefined;
  }
  const agent: AgentConfig = {
    id: adapter.id,
    label: adapter.label,
    adapter: adapter.id,
    command: adapter.command,
    args: [...adapter.args],
    env: [],
  };
  const resolution = await resolveProviderToolAsync(agent, {
    ...(options.providerToolDiscovery ?? {}),
    enabled: options.providerToolDiscovery?.enabled ?? true,
    workspace: options.providerToolDiscovery?.workspace ?? process.cwd(),
  });
  return resolution.path;
}

function runModelDiscoveryCommandAsync(
  command: string[],
  timeoutMs = 15_000,
  adapterId?: string,
): Promise<{ status: number | null; stdout: string; stderr: string; error?: Error }> {
  return runCommandAsync(command, {
    env: buildAgentProcessEnv(undefined, { adapterId }),
    timeoutMs,
    windowsHide: true,
  });
}

function spawnModelDiscoveryCommand(
  command: string[],
  timeoutMs = 15_000,
  adapterId?: string,
): { status: number | null; stdout: string; stderr: string; error?: Error } {
  const result = spawnSync(command[0], command.slice(1), {
    env: buildAgentProcessEnv(undefined, { adapterId }),
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    ...(result.error ? { error: result.error } : {}),
  };
}

function parseModelDiscoveryOutput(stdout: string): string[] {
  const models: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("Tip:") || /^available models$/i.test(line)) {
      continue;
    }
    const model = line.includes(" - ") ? line.split(" - ", 1)[0].trim() : line;
    if (isModelId(model)) {
      models.push(model);
    }
  }
  return uniqueSorted(models);
}

function parseAntigravityModelCatalog(stdout: string): string[] {
  return uniqueSorted(parseAntigravityModelRows(stdout).map(row => row.id));
}

export function parseAntigravityModelRows(stdout: string): Array<{ id: string; label: string }> {
  const rows: Array<{ id: string; label: string }> = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim().replace(/^>\s*/, "");
    if (!line || /^available models$/i.test(line) || /^tip:/i.test(line)) continue;
    if (line.includes("\t")) {
      const [id, label = ""] = line.split("\t", 2).map(value => value.trim());
      if (isModelId(id) && label) rows.push({ id, label });
      continue;
    }
    if (/^[A-Za-z][A-Za-z0-9][A-Za-z0-9 ._:/-]*(?:\s+\([^\r\n)]+\))?$/.test(line)) rows.push({ id: line, label: line });
  }
  return [...new Map(rows.map(row => [row.id, row])).values()];
}

function parseCodexModelCatalog(stdout: string): { models: string[]; labels: Record<string, string> } {
  try {
    const payload = JSON.parse(stdout) as {
      models?: Array<string | { slug?: unknown; id?: unknown; name?: unknown; display_name?: unknown; visibility?: unknown }>;
    };
    const models = Array.isArray(payload.models) ? payload.models : [];
    const values: string[] = [];
    const labels: Record<string, string> = {};
    for (const item of models) {
      if (typeof item === "string") {
        if (isModelId(item)) values.push(item);
        continue;
      }
      const visibility = typeof item.visibility === "string" ? item.visibility : "";
      if (visibility.toLowerCase() === "hidden" || visibility.toLowerCase() === "hide") {
        continue;
      }
      const value = [item.slug, item.id, item.name].find((candidate): candidate is string =>
        typeof candidate === "string" && isModelId(candidate)
      );
      if (!value) continue;
      values.push(value);
      if (typeof item.display_name === "string" && item.display_name.trim()) {
        labels[value] = item.display_name.trim();
      }
    }
    return { models: uniqueSorted(values), labels };
  } catch {
    return { models: [], labels: {} };
  }
}

/** Claude Code ships no model-list command, so its own configured model slots
 * are the catalog. Every value is shown verbatim, including provider
 * prefixes and suffixes such as `[1m]`. */
const CLAUDE_BUILTIN_MODEL_ALIASES = ["fable", "haiku", "opus", "sonnet"] as const;
const CLAUDE_FIXED_MODEL_ENV_KEYS = ["ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"] as const;
const CLAUDE_DEFAULT_MODEL_ENV_KEY = /^ANTHROPIC_DEFAULT_[A-Z0-9_]+_MODEL$/;

function discoverConfiguredModels(adapterId: string, options: AdapterModelDiscoveryOptions): string[] {
  // An injected runner represents a fully controlled discovery fixture. Only merge host
  // configuration when the caller also supplies the fixture's explicit config path.
  if (options.commandRunner && !options.modelConfigPath) {
    return [];
  }
  if (adapterId === "claude-code-cli") {
    return discoverConfiguredClaudeModels(options);
  }
  const configPath = options.modelConfigPath ?? defaultModelConfigPath(adapterId);
  const configText = readTextFile(configPath);
  if (!configText) return [];
  try {
    if (adapterId === "codex-cli") return discoverConfiguredCodexModels(configPath, configText);
    const config = JSON.parse(configText) as Record<string, unknown>;
    if (adapterId === "opencode-cli") return discoverConfiguredOpenCodeModels(config);
    if (adapterId === "antigravity-cli") return discoverConfiguredAntigravityModels(config);
  } catch {
    return [];
  }
  return [];
}

function discoverConfiguredCodexModels(configPath: string, configText: string): string[] {
  const model = configText.match(/^model\s*=\s*["']([^"']+)["']/m)?.[1];
  const catalogPath = configText.match(/^model_catalog_json\s*=\s*["']([^"']+)["']/m)?.[1];
  const catalogModels = catalogPath
    ? parseCodexModelCatalog(readTextFile(path.resolve(path.dirname(configPath), catalogPath)) ?? "").models
    : [];
  return uniqueSorted([...(model && isModelId(model) ? [model] : []), ...catalogModels]);
}

function discoverConfiguredOpenCodeModels(config: Record<string, unknown>): string[] {
  const disabled = new Set(asStringArray(config.disabled_providers));
  const providers = asRecord(config.provider) ?? {};
  return Object.entries(providers).flatMap(([provider, raw]) => {
    if (disabled.has(provider)) return [];
    const models = asRecord(asRecord(raw)?.models) ?? {};
    return Object.keys(models).filter(isModelId).map((model) => `${provider}/${model}`);
  });
}

/** Display labels for configured models, taken verbatim from the tool's own configuration. */
function discoverConfiguredModelLabels(adapterId: string, options: AdapterModelDiscoveryOptions): Record<string, string> {
  if (adapterId === "claude-code-cli") {
    return discoverConfiguredClaudeModelLabels(options);
  }
  if (options.commandRunner && !options.modelConfigPath) {
    return {};
  }
  if (adapterId === "codex-cli") {
    const configPath = options.modelConfigPath ?? defaultModelConfigPath(adapterId);
    const configText = readTextFile(configPath);
    if (!configText) return {};
    const catalogPath = configText.match(/^model_catalog_json\s*=\s*["']([^"']+)["']/m)?.[1];
    return catalogPath
      ? parseCodexModelCatalog(readTextFile(path.resolve(path.dirname(configPath), catalogPath)) ?? "").labels
      : {};
  }
  return {};
}

function discoverConfiguredAntigravityModels(config: Record<string, unknown>): string[] {
  const model = nestedString(config, ["model"]);
  return model && isAntigravityConfiguredModel(model) ? [model] : [];
}

/** Claude Code reads `ANTHROPIC_DEFAULT_<SLOT>_MODEL_NAME` as the display label for a
 * configured model id (ccswitch writes the provider name such as `deepseek-flash` here). */
function discoverConfiguredClaudeModelLabels(options: AdapterModelDiscoveryOptions): Record<string, string> {
  const settingsPath = options.modelConfigPath ?? defaultModelConfigPath("claude-code-cli");
  const settingsText = readTextFile(settingsPath);
  if (!settingsText) return {};
  try {
    const settings = JSON.parse(settingsText) as { env?: unknown };
    const env = settings.env;
    if (!env || typeof env !== "object" || Array.isArray(env)) return {};
    const entries = env as Record<string, unknown>;
    const labels: Record<string, string> = {};
    for (const [key, value] of Object.entries(entries)) {
      if (typeof value !== "string" || !value.trim()) continue;
      const isModel = CLAUDE_FIXED_MODEL_ENV_KEYS.includes(key as typeof CLAUDE_FIXED_MODEL_ENV_KEYS[number]) || CLAUDE_DEFAULT_MODEL_ENV_KEY.test(key);
      if (!isModel) continue;
      const name = entries[`${key}_NAME`];
      if (typeof name === "string" && name.trim()) labels[value.trim()] = name.trim();
    }
    return labels;
  } catch {
    return {};
  }
}

function discoverConfiguredClaudeModels(options: AdapterModelDiscoveryOptions): string[] {
  const settingsPath = options.modelConfigPath ?? defaultModelConfigPath("claude-code-cli");
  const settingsText = readTextFile(settingsPath);
  if (!settingsText) {
    return [];
  }
  try {
    const settings = JSON.parse(settingsText) as { env?: unknown };
    const env = settings.env;
    if (!env || typeof env !== "object" || Array.isArray(env)) {
      return [];
    }
    return uniqueSorted(Object.entries(env as Record<string, unknown>).flatMap(([key, value]) => {
      if (typeof value !== "string" || !value.trim()) {
        return [];
      }
      if (!CLAUDE_FIXED_MODEL_ENV_KEYS.includes(key as typeof CLAUDE_FIXED_MODEL_ENV_KEYS[number]) && !CLAUDE_DEFAULT_MODEL_ENV_KEY.test(key)) {
        return [];
      }
      return [value.trim()];
    }));
  } catch {
    return [];
  }
}

function defaultModelConfigPath(adapterId: string): string {
  switch (adapterId) {
    case "claude-code-cli": return path.join(homedir(), ".claude", "settings.json");
    case "codex-cli": return path.join(homedir(), ".codex", "config.toml");
    case "opencode-cli": return path.join(homedir(), ".config", "opencode", "opencode.json");
    case "antigravity-cli": return path.join(homedir(), ".gemini", "antigravity-cli", "settings.json");
    default: return "";
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nestedString(value: unknown, keys: string[]): string | undefined {
  let current: unknown = value;
  for (const key of keys) current = asRecord(current)?.[key];
  return typeof current === "string" ? current.trim() : undefined;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function isAntigravityConfiguredModel(value: string): boolean {
  return /^(?:Gemini|Claude|GPT-OSS)\s+[A-Za-z0-9 .-]+(?:\s+\((?:Current|High|Medium|Low|Thinking|None)\))?$/i.test(value.trim());
}

function modelDiscoveryCommand(
  hook: Extract<AdapterModelDiscoveryHook, { strategy: "command" }>,
  options: AdapterModelDiscoveryOptions,
): string[] {
  if (options.commandRunner) {
    return [...hook.command];
  }
  const commandPath = resolveCommandPath(hook.command[0], options, hook.adapterId);
  return [commandPath ?? hook.command[0], ...hook.command.slice(1)];
}

function resolveCommandPath(
  command: string,
  options: AdapterModelDiscoveryOptions,
  adapterId?: string,
): string | undefined {
  const resolved = options.commandPathResolver?.(command);
  if (resolved) {
    return resolved;
  }
  if ((command.includes("/") || command.includes("\\")) && existsSync(command)) {
    return command;
  }
  const providerResolved = adapterId ? resolveProviderCommandPath(adapterId, command, options) : undefined;
  if (providerResolved) {
    return providerResolved;
  }
  const lookupCommand = process.platform === "win32" ? ["where", command] : ["which", command];
  const result = spawnModelDiscoveryCommand(lookupCommand, options.timeoutMs, adapterId);
  if (result.status !== 0) {
    return undefined;
  }
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
}

function resolveProviderCommandPath(
  adapterId: string,
  command: string,
  options: AdapterModelDiscoveryOptions,
): string | undefined {
  if (options.providerToolDiscovery === false) {
    return undefined;
  }
  let adapter;
  try {
    adapter = lookupRuntimeAdapter(adapterId);
  } catch {
    return undefined;
  }
  if (adapter.command !== command) {
    return undefined;
  }
  const agent: AgentConfig = {
    id: adapter.id,
    label: adapter.label,
    adapter: adapter.id,
    command: adapter.command,
    args: [...adapter.args],
    env: [],
  };
  const resolution = resolveProviderTool(agent, {
    ...(options.providerToolDiscovery ?? {}),
    enabled: options.providerToolDiscovery?.enabled ?? true,
    workspace: options.providerToolDiscovery?.workspace ?? process.cwd(),
  });
  return resolution.path;
}

function readTextFile(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function isModelId(value: string): boolean {
  return /^[a-z0-9][a-z0-9._/-]*$/i.test(value);
}

function isExplicitModelId(value: string): boolean {
  return isModelId(value) && /[0-9._/-]/.test(value);
}

export function modelDiscoveryHook(adapterIdOrAlias: string): AdapterModelDiscoveryHook {
  const adapterId = normalizeRuntimeAdapterId(adapterIdOrAlias);
  return CLI_MODEL_DISCOVERY_HOOKS[adapterId] ?? unsupportedHook(
    adapterId,
    `adapter ${adapterId} does not provide model discovery`,
    [],
  );
}

export function resolveAdapterModel(
  adapterIdOrAlias: string,
  userInput: string,
  discoveredModels: string[],
): ModelResolution;
export function resolveAdapterModel(
  userInput: string,
  discoveredModels: string[],
): ModelResolution;
export function resolveAdapterModel(
  adapterOrUserInput: string,
  userInputOrDiscoveredModels: string | string[],
  maybeDiscoveredModels?: string[],
): ModelResolution {
  const userInput = Array.isArray(userInputOrDiscoveredModels)
    ? adapterOrUserInput
    : userInputOrDiscoveredModels;
  const adapterId = Array.isArray(userInputOrDiscoveredModels)
    ? undefined
    : normalizeRuntimeAdapterId(adapterOrUserInput);
  const discoveredModels = maybeDiscoveredModels ?? (
    Array.isArray(userInputOrDiscoveredModels) ? userInputOrDiscoveredModels : []
  );
  const input = userInput.trim();
  if (!input) {
    return { status: "not_found", input: userInput };
  }
  const models = uniqueSorted(discoveredModels.map((model) => model.trim()).filter(Boolean));
  const exact = models.find((model) => model.toLowerCase() === input.toLowerCase());
  if (exact) {
    return { status: "resolved", canonicalModel: exact };
  }

  const inputKey = normalizeModelKey(input);
  if (!inputKey) {
    return { status: "not_found", input };
  }
  const inputCompactKey = compactModelKey(input);
  const exactKeyMatches = models.filter((model) => {
    const keys = modelAliasKeys(model);
    return keys.includes(inputKey) || Boolean(inputCompactKey && keys.includes(inputCompactKey));
  });
  if (exactKeyMatches.length === 1) {
    return { status: "resolved", canonicalModel: exactKeyMatches[0] };
  }
  if (exactKeyMatches.length > 1) {
    return ambiguous(input, exactKeyMatches);
  }

  const prefixMatches = models.filter((model) => modelAliasKeys(model).some((key) =>
    key.startsWith(inputKey) || Boolean(inputCompactKey && key.startsWith(inputCompactKey))
  ));
  if (prefixMatches.length === 1) {
    return { status: "resolved", canonicalModel: prefixMatches[0] };
  }
  if (prefixMatches.length > 1) {
    return ambiguous(input, prefixMatches);
  }

  return { status: "not_found", input };
}

export function normalizeModelKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-+/g, "-");
}

export function modelSlugSegment(canonicalModel: string): string {
  const segment = canonicalModel.split("/").filter(Boolean).at(-1) ?? canonicalModel;
  return segment
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-+/g, "-");
}

function modelAliasKeys(model: string): string[] {
  const finalSegment = model.split("/").filter(Boolean).at(-1) ?? model;
  const normalized = normalizeModelKey(model);
  const normalizedSegment = normalizeModelKey(finalSegment);
  return uniqueSorted([
    normalized,
    compactModelKey(model),
    normalizedSegment,
    compactModelKey(finalSegment),
  ].filter(Boolean));
}

function compactModelKey(value: string): string {
  return normalizeModelKey(value).replace(/-/g, "");
}

function ambiguous(input: string, candidates: string[]): ModelResolution {
  return {
    status: "ambiguous",
    input,
    candidates: uniqueSorted(candidates),
  };
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function unsupportedHook(
  adapterId: string,
  reason: string,
  calibratedBy: string[],
): AdapterModelDiscoveryHook {
  return {
    status: "unsupported",
    adapterId,
    source: "unsupported",
    reason,
    calibratedBy,
  };
}
