import type { StudioApiClient, StudioApiJsonResponse } from "./client.js";

export type StudioCallStatus = "running" | "success" | "failed" | "aborted" | "timeout" | "stale";
export type StudioCallResultStatus = "unprocessed" | "accepted" | "rejected" | "superseded";

export interface StudioCallArtifactRef {
  kind: "file";
  path: string;
  sha256: string | null;
  redaction_state: string;
  authoritative: boolean;
}

export interface StudioCallWarning {
  code: string;
  message: string;
  path?: string;
}

export interface StudioWorkspaceRef {
  id: string;
  label: string;
  path: string;
  current: boolean;
}

export interface StudioCallDiagnostic {
  code: string;
  message: string;
  workspace?: StudioWorkspaceRef;
}

export interface StudioCallSummary {
  schema_version: number;
  id: string;
  title?: string;
  workspace: StudioWorkspaceRef;
  agent_id: string | null;
  adapter: string;
  model: string | null;
  status: StudioCallStatus;
  cwd: string;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  duration_ms: number | null;
  heartbeat_at: string | null;
  prompt_source: string;
  prompt_ref: StudioCallArtifactRef | null;
  output_ref: StudioCallArtifactRef | null;
  output_path: string | null;
  exit_code: number | null;
  error_kind: string;
  error_summary: string | null;
  redaction_state: string;
  redactions_applied: string[];
  related_files: string[];
  attachments?: Array<{ name?: string; path?: string; mime_type?: string; size?: number; sha256?: string }>;
  related_run_ids: string[];
  related_call_ids: string[];
  tokens_in: number | null;
  tokens_out: number | null;
  result_status: StudioCallResultStatus;
  comparison_group_id: string | null;
  replaced_by_call_id: string | null;
  read_only?: boolean;
  schema_warning?: string;
  unsupported_schema: boolean;
  warnings: StudioCallWarning[];
}

export interface StudioCallGroup {
  date: string;
  calls: StudioCallSummary[];
}

export interface StudioCallsPayload {
  schema_version: 1;
  total: number;
  calls: StudioCallSummary[];
  groups: StudioCallGroup[];
  workspaces: StudioWorkspaceRef[];
  diagnostics: StudioCallDiagnostic[];
}

export interface StudioCallPreview {
  present: boolean;
  path: string | null;
  content: string;
  truncated: boolean;
  sha256: string | null;
  redaction_state: string | null;
  authoritative: boolean | null;
}

export interface StudioCallResultEvent {
  schema_version: number;
  call_id: string;
  previous_status: StudioCallResultStatus;
  status: Exclude<StudioCallResultStatus, "unprocessed">;
  updated_at: string;
  updated_by_entrypoint: string;
  reason: string | null;
  replaced_by_call_id: string | null;
}

export interface StudioCallDetail {
  schema_version: 1;
  call: StudioCallSummary;
  prompt: StudioCallPreview;
  output: StudioCallPreview;
  stderr: StudioCallPreview;
  result_events: StudioCallResultEvent[];
  warnings: StudioCallWarning[];
}

export interface StudioCallDeletePayload {
  deleted: true;
  kind: "call";
  id: string;
  workspace_id: string;
}

export interface StudioCallDeleteError {
  error: string;
}

export type StudioCallDeleteResponse = StudioApiJsonResponse<
  StudioCallDeletePayload | StudioCallDeleteError
>;

export function loadStudioCalls(client: StudioApiClient): Promise<StudioCallsPayload> {
  return client.getJson<StudioCallsPayload>("/api/calls");
}

export function deleteStudioCall(
  client: StudioApiClient,
  callId: string,
  workspaceId: string,
): Promise<StudioCallDeleteResponse> {
  return client.deleteJsonWithStatus<StudioCallDeletePayload | StudioCallDeleteError>(
    withWorkspaceId(`/api/calls/${encodeURIComponent(callId)}`, workspaceId),
  );
}

export function loadStudioCallDetail(
  client: StudioApiClient,
  callId: string,
  workspaceId?: string,
  options: { full?: boolean } = {},
): Promise<StudioCallDetail> {
  const url = withWorkspaceId(`/api/calls/${encodeURIComponent(callId)}`, workspaceId);
  return client.getJson<StudioCallDetail>(
    options.full ? `${url}${url.includes("?") ? "&" : "?"}full=1` : url,
  );
}

export function studioCallKey(call: StudioCallSummary): string {
  return `${call.workspace.id}:${call.id}`;
}

export function nextSelectedCallKey(
  calls: StudioCallSummary[],
  currentCallKey: string | undefined,
): string | undefined {
  if (currentCallKey && calls.some((call) => studioCallKey(call) === currentCallKey)) {
    return currentCallKey;
  }
  return calls[0] ? studioCallKey(calls[0]) : undefined;
}

export const nextSelectedCallId = nextSelectedCallKey;

function withWorkspaceId(url: string, workspaceId: string | undefined): string {
  if (!workspaceId) {
    return url;
  }
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}workspace_id=${encodeURIComponent(workspaceId)}`;
}
