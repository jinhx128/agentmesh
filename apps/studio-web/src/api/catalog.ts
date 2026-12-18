import type { StudioApiClient } from "./client.js";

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
  disabled?: boolean;
  status?: "enabled" | "disabled";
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
  reviewSessionMode?: string;
  copyOf?: string;
  assignments?: Record<string, string[]>;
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
  target: "agents" | "workflows" | "mcp" | "catalog";
  message: string;
}

export function loadStudioCatalog(client: StudioApiClient): Promise<StudioCatalog> {
  return client.getJson<StudioCatalog>("/api/catalog");
}
