import type { StudioApiClient } from "./client.js";

export type StudioConfigSource = "user" | "explicit";

export interface StudioConfigSourceRef {
  source: StudioConfigSource;
  path: string;
}

export interface StudioRunDefaultsConfig {
  adapter_timeout_secs?: number;
}

export interface StudioExecutionPolicyConfig {
  max_fanout_concurrency?: number;
  max_retry_attempts?: number;
  require_user_gate?: boolean;
  allow_auto_dispatch?: boolean;
}

export interface StudioAdvancedSettingsConfig {
  run_defaults: StudioRunDefaultsConfig;
  execution_policy: StudioExecutionPolicyConfig;
  model_aliases: Record<string, { adapter: string; model: string }>;
  capability_profile_preferences: Record<string, { agents: string[] }>;
}

export interface StudioAdvancedSettingsPayload {
  user_config_path: string;
  layers: StudioConfigSourceRef[];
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

export function loadStudioAdvancedSettings(client: StudioApiClient): Promise<StudioAdvancedSettingsPayload> {
  return client.getJson<StudioAdvancedSettingsPayload>("/api/v1/settings/advanced");
}

export function updateStudioAdvancedSettings(
  client: StudioApiClient,
  request: StudioAdvancedSettingsUpdateRequest,
): Promise<StudioAdvancedSettingsPayload> {
  return client.putJson<StudioAdvancedSettingsPayload>("/api/v1/settings/advanced", request);
}
