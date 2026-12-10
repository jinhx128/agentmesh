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
  command_line_tool: {
    supported: boolean;
    package_name: "@jinhx128/agentmesh";
    installed: boolean;
    path?: string;
    source: ProviderCliResolutionSource;
    /** True when the PATH-visible command is the shim AgentMesh.app installed. */
    app_managed: boolean;
    installed_version: string;
    latest_version: string;
    status: "missing" | "current" | "update_available" | "unknown";
    diagnostics: string[];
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

export interface InstallCommandLineToolResponse extends StudioIntegrationsReport {
  operation: {
    tool: "app";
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

export interface InstallCommandLineToolRequest {
  /** "install" (default) writes the app shim; "uninstall" removes it when the app owns it. */
  action?: "install" | "uninstall";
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
