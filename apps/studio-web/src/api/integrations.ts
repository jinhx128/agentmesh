import type { CliAction, CliInventory } from "@agentmesh/core";
import type { StudioApiClient, StudioApiJsonResponse } from "./client.js";

export type AgentMeshSkillTarget = "codex" | "antigravity" | "opencode" | "claude";
export type ProviderCliTool = "codex" | "claude" | "antigravity" | "opencode";
export type ProviderCliResolutionSource =
  | "configured_path"
  | "path"
  | "app_preference"
  | "well_known"
  | "login_shell_probe"
  | "missing";

export interface StudioIntegrationsReport {
  schema_version: 1;
  entrypoint: string;
  workspace: string;
  command_line_tool: CliInventory & {
    supported: boolean;
    package_name: "@jinhx128/agentmesh";
    installed: boolean;
    source: ProviderCliResolutionSource;
    app_managed: boolean;
  };
  provider_clis: {
    tools: StudioProviderCliToolReport[];
  };
  skills: {
    targets: StudioSkillTargetReport[];
  };
}

export interface StudioProviderCliToolReport {
  tool: ProviderCliTool;
  adapter: string;
  label: string;
  command: string;
  found: boolean;
  source: ProviderCliResolutionSource;
  path?: string;
  version: string;
  diagnostics: string[];
  diagnostic?: string;
}

export interface StudioSkillTargetReport {
  target: AgentMeshSkillTarget;
  expected_path: string;
  status: "ok" | "missing" | "unreadable" | "content_mismatch" | "failed";
  ok: boolean;
  expected: boolean;
  hint?: string;
}

export interface InstallCommandLineToolResponse {
  command_line_tool: StudioIntegrationsReport["command_line_tool"];
  operation: {
    tool: "app" | "npm";
    path: string;
    active: boolean;
    uninstalled?: boolean;
    path_warning?: string;
  };
}

export interface InstallAgentSkillsResponse extends StudioIntegrationsReport {
  installed_targets: Array<{
    target: AgentMeshSkillTarget;
    ok: boolean;
    files: StudioSkillTargetReport[];
    error?: string;
  }>;
}

export type InstallCommandLineToolRequest = CliAction;

export function loadCommandLineTool(client: StudioApiClient, checkCli: boolean) {
  return client.getJson<StudioIntegrationsReport["command_line_tool"]>(
    "/api/desktop/integrations/command-line-tool?checkCli=" + checkCli,
  );
}

export interface InstallAgentSkillsRequest {
  targets: AgentMeshSkillTarget[];
  force: boolean;
}

/** Pass checkCli=false to skip the npm registry lookup for the CLI's latest version. */
export function loadStudioIntegrations(
  client: StudioApiClient,
  options: { checkCli?: boolean } = {},
): Promise<StudioIntegrationsReport> {
  const path = options.checkCli === false
    ? "/api/desktop/integrations?checkCli=false"
    : "/api/desktop/integrations";
  return client.getJson<StudioIntegrationsReport>(path);
}

export function installCommandLineTool(
  client: StudioApiClient,
  request: InstallCommandLineToolRequest,
): Promise<StudioApiJsonResponse<InstallCommandLineToolResponse | { error: string }>> {
  return client.postJsonWithStatus<InstallCommandLineToolResponse | { error: string }>(
    "/api/desktop/integrations/command-line-tool",
    request,
  );
}

export function installAgentSkills(
  client: StudioApiClient,
  request: InstallAgentSkillsRequest,
): Promise<StudioApiJsonResponse<InstallAgentSkillsResponse | { error: string }>> {
  return client.postJsonWithStatus<InstallAgentSkillsResponse | { error: string }>(
    "/api/desktop/integrations/skills",
    request,
  );
}
