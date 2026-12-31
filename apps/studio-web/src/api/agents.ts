import type { ContextLevel } from "@agentmesh/core";
import type {
  StudioApiClient,
  StudioApiJsonResponse,
} from "./client.js";

export interface StudioAgentSummary {
  id: string;
  label: string;
  adapter: string;
  command: string;
  args: string[];
  env: string[];
  model?: string;
  reasoning_effort?: string;
  timeout_seconds?: number;
  context_level?: ContextLevel;
  source_layer?: string;
  source_path?: string;
}

export interface StudioAgentListPayload {
  agents: StudioAgentSummary[];
}

export interface StudioAgentModelListPayload {
  adapter_id: string;
  status: "discovered" | "unsupported";
  source: "adapter-cli" | "unsupported";
  models: string[];
  modelLabels?: Record<string, string>;
  modelReasoningEfforts?: Record<string, string[]>;
  command?: string[];
  reason?: string;
}

export type StudioAgentLifecycleAction = "create" | "update" | "delete";

export interface StudioAgentCreateRequest {
  adapter: string;
  model: string;
  label?: string;
  reasoning_effort?: string;
  timeout_seconds?: number;
  context_level?: ContextLevel;
  command?: string;
  args?: string[];
  env?: string[];
}

export interface StudioAgentUpdateRequest {
  adapter: string;
  model: string;
  label?: string;
  reasoning_effort?: string;
  timeout_seconds?: number | null;
  context_level?: ContextLevel;
  command?: string;
  args?: string[];
  env?: string[];
}

export interface StudioAgentLifecycleOperation {
  operation_id: string;
  action: StudioAgentLifecycleAction;
  status: "running" | "succeeded" | "failed" | "conflict";
  command: string[];
  exit_code: number | null;
  stdout: string;
  stderr: string;
  started_at: string;
  completed_at?: string;
  duration_ms?: number;
  agent_id?: string;
}

export type StudioAgentLifecycleResponse = StudioApiJsonResponse<StudioAgentLifecycleOperation>;

const AGENT_MODEL_CACHE_TTL_MS = 15_000;
const agentModelRequests = new WeakMap<StudioApiClient, Map<string, {
  expiresAt: number;
  promise: Promise<StudioAgentModelListPayload>;
}>>();

export type StudioAgentLifecycleSubmit =
  | { action: "create"; request: StudioAgentCreateRequest }
  | { action: "update"; agentId: string; request: StudioAgentUpdateRequest }
  | { action: "delete"; agentId: string };

export function loadStudioAgents(client: StudioApiClient): Promise<StudioAgentListPayload> {
  return client.getJson<StudioAgentListPayload>("/api/v1/agents");
}

export function loadStudioAgentModels(
  client: StudioApiClient,
  adapter: string,
): Promise<StudioAgentModelListPayload> {
  const now = Date.now();
  const requests = agentModelRequests.get(client) ?? new Map();
  agentModelRequests.set(client, requests);
  const cached = requests.get(adapter);
  if (cached && cached.expiresAt > now) {
    return cached.promise;
  }
  const promise = client.getJson<StudioAgentModelListPayload>(
    `/api/v1/agents/models?adapter=${encodeURIComponent(adapter)}`,
  );
  requests.set(adapter, {
    expiresAt: now + AGENT_MODEL_CACHE_TTL_MS,
    promise,
  });
  void promise.catch(() => {
    if (requests.get(adapter)?.promise === promise) {
      requests.delete(adapter);
    }
  });
  return promise;
}

export function submitStudioAgentLifecycleOperation(
  client: StudioApiClient,
  submit: StudioAgentLifecycleSubmit,
): Promise<StudioAgentLifecycleResponse> {
  if (submit.action === "create") {
    return client.postJsonWithStatus<StudioAgentLifecycleOperation>("/api/v1/agents", submit.request);
  }
  if (submit.action === "delete") {
    return client.deleteJsonWithStatus<StudioAgentLifecycleOperation>(
      `/api/v1/agents/${encodeURIComponent(submit.agentId)}`,
    );
  }
  if (submit.action === "update") {
    return client.putJsonWithStatus<StudioAgentLifecycleOperation>(
      `/api/v1/agents/${encodeURIComponent(submit.agentId)}`,
      submit.request,
    );
  }
  throw new Error("unsupported agent lifecycle action");
}
