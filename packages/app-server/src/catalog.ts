import { listAgents, listWorkflows } from "@agentmesh/sdk";
import { loadConfigWithSources } from "@agentmesh/runtime/src/config.js";
import { realpathSync } from "node:fs";
import path from "node:path";

export interface StudioCatalogOptions {
  cwd?: string;
  configPath?: string;
}

export interface StudioCatalog {
  agents: StudioCatalogAgent[];
  workflows: StudioCatalogWorkflow[];
  mcpServers: StudioCatalogMcpServer[];
  diagnostics: StudioCatalogDiagnostic[];
}

export interface StudioCatalogAgent {
  id: string;
  label: string;
  adapter: string;
  capabilities: string[];
  model?: string;
  reasoning_effort?: string;
  disabled: boolean;
  status: "enabled" | "disabled";
  source_layer?: string;
}

export interface StudioCatalogWorkflow {
  workflowId: string;
  name: string;
  source: string;
  version?: string;
  stages: string[];
  requirements?: string[];
  supportedRequirements?: string[];
  enforcedRequirements?: string[];
  releaseGate?: boolean;
  assignments?: Record<string, string[]>;
  reviewSessionMode?: string;
  copyOf?: string;
  failurePolicy?: Record<string, unknown>;
  fallback?: Record<string, unknown>;
  description?: string;
  whenToUse?: string[];
  packetArtifacts?: string[];
  qualityGates?: string[];
  path?: string;
}

export interface StudioCatalogMcpServer {
  id: string;
  command: string;
  args: string[];
  resource_hints: string[];
  source_layer?: string;
  source_path?: string;
}

export interface StudioCatalogDiagnostic {
  target: "agents" | "workflows" | "mcp";
  message: string;
}

export function readStudioCatalog(options: StudioCatalogOptions = {}): StudioCatalog {
  const cwd = options.cwd ?? process.cwd();
  const readOptions = {
    cwd,
    ...(options.configPath ? { configPath: options.configPath } : {}),
  };
  const agentResult = readSdkJsonArray("agents", () => listAgents(readOptions));
  const workflowResult = readSdkJsonArray("workflows", () => listWorkflows(readOptions));
  const mcpResult = readMcpConfig(readOptions);
  const agents = agentResult.items
    .map(catalogAgent)
    .filter((agent): agent is StudioCatalogAgent => agent !== undefined);
  const workflows = workflowResult.items
    .map(catalogWorkflow)
    .filter((workflow): workflow is StudioCatalogWorkflow => workflow !== undefined);
  const mcpServers = mcpResult.items
    .map(catalogMcpServer)
    .filter((server): server is StudioCatalogMcpServer => server !== undefined);
  return {
    agents,
    workflows,
    mcpServers,
    diagnostics: [
      ...agentResult.diagnostics,
      ...workflowResult.diagnostics,
      ...mcpResult.diagnostics,
    ],
  };
}

function readMcpConfig(
  options: { cwd: string; configPath?: string },
): { items: unknown[]; diagnostics: StudioCatalogDiagnostic[] } {
  try {
    const loaded = loadConfigWithSources(options.configPath, options.cwd);
    return {
      items: Object.entries(loaded.config.mcp_servers)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([id, config]) => ({
          id,
          command: stringValue(config.command) ?? "",
          args: stringArray(config.args),
          resource_hints: stringArray(config.resource_hints),
          ...(loaded.mcpServerSources[id]?.source ? { source_layer: loaded.mcpServerSources[id].source } : {}),
          ...(sourcePath(loaded.mcpServerSources[id]?.path)
            ? { source_path: sourcePath(loaded.mcpServerSources[id]?.path) }
            : {}),
        })),
      diagnostics: [],
    };
  } catch (error) {
    if (shouldTreatNoConfigAsEmpty(error, options.configPath)) {
      return { items: [], diagnostics: [] };
    }
    return {
      items: [],
      diagnostics: [{
        target: "mcp",
        message: error instanceof Error ? error.message : String(error),
      }],
    };
  }
}

function shouldTreatNoConfigAsEmpty(error: unknown, configPath?: string): boolean {
  return isNoConfigFoundError(error) && !hasExplicitConfigOverlay(configPath);
}

function isNoConfigFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith("no config found; searched:");
}

function hasExplicitConfigOverlay(configPath?: string): boolean {
  return Boolean(configPath || process.env.AGENTMESH_CONFIG);
}

function sourcePath(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  try {
    return realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

function readSdkJsonArray(
  target: "agents" | "workflows",
  reader: () => unknown[],
): { items: unknown[]; diagnostics: StudioCatalogDiagnostic[] } {
  try {
    return { items: reader(), diagnostics: [] };
  } catch (error) {
    return {
      items: [],
      diagnostics: [{ target, message: error instanceof Error ? error.message : String(error) }],
    };
  }
}

function catalogAgent(value: unknown): StudioCatalogAgent | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const id = stringValue(value.id);
  const label = stringValue(value.label);
  const adapter = stringValue(value.adapter);
  if (!id || !label || !adapter) {
    return undefined;
  }
  return {
    id,
    label,
    adapter,
    capabilities: stringArray(value.capabilities),
    disabled: value.disabled === true,
    status: value.disabled === true ? "disabled" : stringValue(value.status) === "disabled" ? "disabled" : "enabled",
    ...(stringValue(value.model) ? { model: stringValue(value.model) } : {}),
    ...(stringValue(value.reasoning_effort) ? { reasoning_effort: stringValue(value.reasoning_effort) } : {}),
    ...(stringValue(value.source_layer) ? { source_layer: stringValue(value.source_layer) } : {}),
  };
}

function catalogWorkflow(value: unknown): StudioCatalogWorkflow | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const workflowId = stringValue(value.workflowId);
  const name = stringValue(value.name);
  const source = stringValue(value.source);
  if (!workflowId || !name || !source) {
    return undefined;
  }
  return {
    workflowId,
    name,
    source,
    ...(stringValue(value.version) ? { version: stringValue(value.version) } : {}),
    stages: stringArray(value.stages),
    ...(stringArray(value.requirements).length ? { requirements: stringArray(value.requirements) } : {}),
    ...(stringArray(value.supportedRequirements).length ? { supportedRequirements: stringArray(value.supportedRequirements) } : {}),
    ...(stringArray(value.enforcedRequirements).length ? { enforcedRequirements: stringArray(value.enforcedRequirements) } : {}),
    ...(typeof value.releaseGate === "boolean" ? { releaseGate: value.releaseGate } : {}),
    ...(isRecord(value.assignments) ? { assignments: stringArrayRecord(value.assignments) } : {}),
    ...(isRecord(value.failurePolicy) ? { failurePolicy: value.failurePolicy } : {}),
    ...(isRecord(value.fallback) ? { fallback: value.fallback } : {}),
    ...(stringValue(value.reviewSessionMode) ? { reviewSessionMode: stringValue(value.reviewSessionMode) } : {}),
    ...(stringValue(value.copyOf) ? { copyOf: stringValue(value.copyOf) } : {}),
    ...(stringValue(value.description) ? { description: stringValue(value.description) } : {}),
    ...(stringArray(value.whenToUse).length > 0 ? { whenToUse: stringArray(value.whenToUse) } : {}),
    ...(stringArray(value.packetArtifacts).length > 0 ? { packetArtifacts: stringArray(value.packetArtifacts) } : {}),
    ...(stringArray(value.qualityGates).length > 0 ? { qualityGates: stringArray(value.qualityGates) } : {}),
    ...(stringValue(value.path) ? { path: sourcePath(stringValue(value.path)) } : {}),
  };
}

function titleFromId(value: string): string {
  return value
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

function catalogMcpServer(value: unknown): StudioCatalogMcpServer | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const id = stringValue(value.id);
  const command = stringValue(value.command);
  if (!id || !command) {
    return undefined;
  }
  return {
    id,
    command,
    args: stringArray(value.args),
    resource_hints: stringArray(value.resource_hints),
    ...(stringValue(value.source_layer) ? { source_layer: stringValue(value.source_layer) } : {}),
    ...(stringValue(value.source_path) ? { source_path: stringValue(value.source_path) } : {}),
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function stringArrayRecord(value: unknown): Record<string, string[]> {
  if (!isRecord(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value)
      .map(([key, entry]) => [key, stringArray(entry)] as const)
      .filter(([, entry]) => entry.length > 0),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
