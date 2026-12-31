import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { activityAuthority, callsDirectory } from "../packet/location.js";

import {
  type ActivitySummary,
  type ContextLevel,
  type SummaryStatus,
} from "@agentmesh/core";
import type { AgentCallResult } from "../adapters.js";
import { boundSummaryWarning, buildActivitySummary, normalizeSummaryContent } from "../summary.js";
import { formatLocalTimestamp, reserveTimestampedId } from "../generated-id.js";
import { writeFileAtomic } from "../packet/io.js";
import { resolveDisplayTitle } from "../display-title.js";
import type { CallUsage } from "./usage.js";
import { stageAttachments, type StagedAttachment } from "../attachments.js";

export const CALL_RECORD_SCHEMA_VERSION = 2 as const;
export const CALLS_RELATIVE_DIR = path.join(".agentmesh", "calls");
const STALE_RUNNING_MS = 2 * 60 * 60 * 1000;

export type CallRecordStatus =
  | "running"
  | "success"
  | "failed"
  | "aborted"
  | "timeout"
  | "stale";
export type CallErrorKind =
  | "none"
  | "adapter_error"
  | "provider_auth"
  | "provider_missing"
  | "network"
  | "timeout"
  | "schema"
  | "user_aborted"
  | "internal"
  | "unknown";
export type CallPromptSource = "inline" | "stdin" | "file" | "generated" | "unknown";
export type CallResultStatus = "unprocessed" | "accepted" | "rejected" | "superseded";
export type FinalCallResultStatus = Exclude<CallResultStatus, "unprocessed">;

export interface CallArtifactRef {
  kind: "file";
  path: string;
  sha256: string | null;
  redaction_state: string;
  authoritative: boolean;
}

export interface DirectCallRecord {
  schema_version: number;
  id: string;
  title?: string;
  agent_id: string | null;
  adapter: string;
  model: string | null;
  context_level?: ContextLevel;
  status: CallRecordStatus;
  cwd: string;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  duration_ms: number | null;
  heartbeat_at: string | null;
  prompt_source: CallPromptSource;
  prompt_ref: CallArtifactRef | null;
  output_ref: CallArtifactRef | null;
  output_path: string | null;
  exit_code: number | null;
  error_kind: CallErrorKind;
  error_summary: string | null;
  redaction_state: string;
  redactions_applied: string[];
  attachments?: StagedAttachment[];
  related_files: string[];
  related_run_ids: string[];
  related_call_ids: string[];
  tokens_in: number | null;
  tokens_out: number | null;
  usage?: CallUsage | null;
  result_status: CallResultStatus;
  summary?: ActivitySummary;
  summary_warning?: string;
  comparison_group_id: string | null;
  replaced_by_call_id: string | null;
  read_only?: boolean;
  schema_warning?: string;
}

export interface CallResultEvent {
  schema_version: number;
  call_id: string;
  previous_status: CallResultStatus;
  status: FinalCallResultStatus;
  updated_at: string;
  updated_by_entrypoint: string;
  reason: string | null;
  replaced_by_call_id: string | null;
}

export interface CreateCallRecordInput {
  workspace: string;
  cwd: string;
  agentId: string | null;
  adapter: string;
  model?: string | null;
  title?: string;
  promptSource: CallPromptSource;
  promptContent?: string;
  createdAt?: Date | string;
  comparisonGroupId?: string;
  contextLevel?: ContextLevel;
  /** Caller files to stage into the call record and deliver with the prompt. */
  attachmentFiles?: string[];
  /** Short-lived imported attachment handles staged like --file inputs. */
  attachmentIds?: string[];
}

export interface CreatedCallRecord {
  callDir: string;
  /** Workspace root for containment checks; records may live under a private authority root instead. */
  workspace: string;
  record: DirectCallRecord;
}

export interface CompleteCallRecordInput {
  status: Exclude<CallRecordStatus, "running" | "stale">;
  result?: AgentCallResult;
  stdout?: string;
  stderr?: string;
  outputFile?: string;
  errorKind?: CallErrorKind;
  errorSummary?: string;
  usage?: CallUsage | null;
}

export interface MarkCallResultInput {
  callDir: string;
  status: "accepted" | "rejected";
  updatedByEntrypoint: string;
  reason?: string;
  updatedAt?: string;
  summaryContent?: unknown;
  summaryWarning?: string;
}

export interface SelectCallResultInput {
  callDir: string;
  updatedByEntrypoint: string;
  reason?: string;
  updatedAt?: string;
  summaryContent?: unknown;
  summaryWarning?: string;
}

export function isAgentMeshWorkspace(cwd: string): boolean {
  // agentmesh.toml is no longer loaded as project config; it remains a legacy workspace marker.
  return existsSync(path.join(cwd, "agentmesh.toml")) || existsSync(path.join(cwd, ".agentmesh"));
}

export function assertAgentMeshWorkspace(cwd: string): void {
  if (activityAuthority()) return;
  if (!isAgentMeshWorkspace(cwd)) {
    throw new Error(
      `not an AgentMesh workspace: ${cwd}. Run from an AgentMesh workspace.`,
    );
  }
}

export function validateWorkspaceOutputPath(workspace: string, outputFile: string): string {
  return workspaceRelativePath(workspace, outputFile, "output file");
}

export function createCallRecord(input: CreateCallRecordInput): CreatedCallRecord {
  const createdAt = input.createdAt === undefined ? new Date() : new Date(input.createdAt);
  const explicitId = activityAuthority() ? process.env.AGENTMESH_CALL_ID : undefined;
  if (explicitId && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(explicitId)) throw new Error("Invalid runtime call id.");
  const reservation = explicitId ? { id: explicitId, path: path.join(callsDirectory(input.workspace), explicitId) }
    : reserveTimestampedId("call", callsDirectory(input.workspace), createdAt);
  if (explicitId) { mkdirSync(callsDirectory(input.workspace), { recursive: true, mode: 0o700 }); mkdirSync(reservation.path, { mode: 0o700 }); }
  const id = reservation.id;
  const callDir = reservation.path;
  const now = createdAt.toISOString();
  const attachments = stageAttachments(input.attachmentFiles ?? [], input.cwd, callDir, input.attachmentIds ?? []);

  let promptRef: CallArtifactRef | null = null;
  if (input.promptContent !== undefined) {
    const promptPath = path.join(callDir, "prompt.md");
    writeFileAtomic(promptPath, input.promptContent);
    promptRef = localRef("prompt.md", promptPath, true);
  }

  const record: DirectCallRecord = {
    schema_version: CALL_RECORD_SCHEMA_VERSION,
    id,
    title: resolveDisplayTitle({
      title: input.title,
      workspace: input.workspace,
      summaries: [input.promptContent],
      createdAt,
    }),
    agent_id: input.agentId,
    adapter: input.adapter,
    model: input.model ?? null,
    ...(input.contextLevel ? { context_level: input.contextLevel } : {}),
    status: "running",
    cwd: input.cwd,
    created_at: now,
    started_at: now,
    completed_at: null,
    duration_ms: null,
    heartbeat_at: now,
    prompt_source: input.promptSource,
    prompt_ref: promptRef,
    output_ref: null,
    output_path: null,
    exit_code: null,
    error_kind: "none",
    error_summary: null,
    redaction_state: "not_applied",
    redactions_applied: [],
    ...(attachments.length ? { attachments } : {}),
    related_files: [],
    related_run_ids: [],
    related_call_ids: [],
    tokens_in: null,
    tokens_out: null,
    usage: null,
    result_status: "unprocessed",
    comparison_group_id: input.comparisonGroupId ?? null,
    replaced_by_call_id: null,
  };
  writeCallRecord(callDir, record);
  return { callDir, workspace: input.workspace, record };
}

/** Rewrites the recorded prompt after staged attachments are appended for the provider. */
export function updateCallPrompt(created: CreatedCallRecord, promptContent: string): DirectCallRecord {
  const promptPath = path.join(created.callDir, "prompt.md");
  writeFileAtomic(promptPath, promptContent);
  created.record.prompt_ref = localRef("prompt.md", promptPath, true);
  writeCallRecord(created.callDir, created.record);
  return created.record;
}

export function formatCallIdTimestamp(date: Date): string {
  return formatLocalTimestamp(date);
}

export function completeCallRecord(
  created: CreatedCallRecord,
  input: CompleteCallRecordInput,
): DirectCallRecord {
  const completedAt = new Date().toISOString();
  const stdout = input.stdout ?? input.result?.stdout ?? "";
  const stderr = input.stderr ?? input.result?.stderr ?? "";
  let outputRef: CallArtifactRef | null = null;
  let outputPath: string | null = null;

  if (input.outputFile) {
    outputPath = workspaceRelativePath(
      created.workspace,
      input.outputFile,
      "output file",
    );
    outputRef = externalRef(outputPath, input.outputFile, true);
  } else {
    const outputFile = path.join(created.callDir, "output.md");
    writeFileAtomic(outputFile, stdout);
    outputRef = localRef("output.md", outputFile, true);
  }

  if (stderr.trim().length > 0 || input.status !== "success") {
    writeFileAtomic(path.join(created.callDir, "stderr.txt"), stderr);
  }

  const record: DirectCallRecord = {
    ...created.record,
    status: input.status,
    completed_at: completedAt,
    duration_ms: Date.parse(completedAt) - Date.parse(created.record.started_at ?? completedAt),
    heartbeat_at: completedAt,
    output_ref: outputRef,
    output_path: outputPath,
    exit_code: input.result?.exitCode ?? null,
    error_kind: input.errorKind ?? (input.status === "success" ? "none" : "adapter_error"),
    error_summary:
      input.errorSummary
      ?? (input.status === "success" ? null : boundedSummary(stderr || stdout)),
    usage: input.result?.usage ?? input.usage ?? created.record.usage ?? null,
    tokens_in: usableInputTotal(input.result?.usage ?? input.usage ?? created.record.usage) ?? null,
    tokens_out: usableOutputTotal(input.result?.usage ?? input.usage ?? created.record.usage) ?? null,
  };
  record.summary = runtimeCallSummary(record, completedAt);
  writeCallRecord(created.callDir, record);
  return record;
}

function runtimeCallSummary(record: DirectCallRecord, generatedAt: string): ActivitySummary {
  const agent = record.agent_id ?? record.adapter;
  const task = clipSummaryText(record.title?.trim() || `调用 ${agent || record.id}`, 100);
  let outcome: string;
  if (record.status === "success") {
    outcome = "已完成，详见输出";
  } else if (record.status === "stale") {
    outcome = "未产出：执行中断（心跳超时）";
  } else if (record.status === "timeout") {
    outcome = "未产出：执行超时";
  } else if (record.status === "aborted" || record.error_kind === "user_aborted") {
    outcome = "未产出：执行中止";
  } else if (typeof record.exit_code === "number") {
    outcome = `未产出：退出码 ${record.exit_code}`;
  } else if (record.error_kind !== "none") {
    outcome = `未产出：执行失败（${record.error_kind}）`;
  } else {
    outcome = "未产出：执行失败";
  }
  const facts: string[] = [];
  if (record.status === "stale") {
    facts.push("超过 2 小时无心跳更新");
  }
  if (typeof record.duration_ms === "number" && Number.isFinite(record.duration_ms) && record.duration_ms >= 0) {
    facts.push(`耗时 ${record.duration_ms < 1000 ? `${Math.round(record.duration_ms)}ms` : `${(record.duration_ms / 1000).toFixed(1)}s`}`);
  }
  if (typeof record.exit_code === "number") {
    facts.push(`退出码 ${record.exit_code}`);
  }
  if (record.error_kind !== "none") {
    facts.push(`错误类型 ${record.error_kind}`);
  }
  const process = facts.length ? clipSummaryText(facts.join("，"), 200) : undefined;
  return buildActivitySummary({
    task,
    outcome: clipSummaryText(outcome, 300),
    ...(process ? { process } : {}),
  }, {
    source: "runtime",
    origin: "runtime",
    status: callSummaryStatus(record.status),
    sourceRef: null,
    generatedAt,
  });
}

function usableInputTotal(usage: CallUsage | null | undefined): number | undefined {
  return usage?.coverage.input_total === "complete" && usage.input_total !== null ? usage.input_total : undefined;
}
function usableOutputTotal(usage: CallUsage | null | undefined): number | undefined {
  return usage?.coverage.output_total === "complete" && usage.output_total !== null ? usage.output_total : undefined;
}

export function readCallRecord(callDir: string): DirectCallRecord {
  const record = parseCallRecord(
    JSON.parse(readFileSync(path.join(callDir, "call.json"), "utf-8")),
    path.join(callDir, "call.json"),
  );
  if (record.status === "running" && isStale(record.heartbeat_at)) {
    const stale: DirectCallRecord = { ...record, status: "stale" };
    if (!stale.summary) {
      stale.summary = runtimeCallSummary(stale, stale.heartbeat_at || stale.created_at || new Date().toISOString());
    }
    return stale;
  }
  return record;
}

export function listCallRecords(workspace: string): DirectCallRecord[] {
  const callsDir = callsDirectory(workspace);
  if (!existsSync(callsDir)) {
    return [];
  }
  return readdirSync(callsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(callsDir, entry.name))
    .filter((callDir) => existsSync(path.join(callDir, "call.json")))
    .map((callDir) => readCallRecord(callDir))
    .sort((left, right) => right.created_at.localeCompare(left.created_at));
}

export function markCallResult(input: MarkCallResultInput): DirectCallRecord {
  validateResultInput(input);
  const record = readCallRecord(input.callDir);
  if (record.read_only) {
    throw new Error("cannot mutate result status for newer call record schema");
  }
  return appendResultEvent(input.callDir, record, {
    status: input.status,
    updatedByEntrypoint: input.updatedByEntrypoint,
    reason: input.reason,
    updatedAt: input.updatedAt ?? new Date().toISOString(),
    summaryContent: input.summaryContent,
    summaryWarning: input.summaryWarning,
  });
}

export function selectCallResult(input: SelectCallResultInput): DirectCallRecord {
  validateResultInput(input);
  const current = readCallRecord(input.callDir);
  if (current.read_only) {
    throw new Error("cannot mutate result status for newer call record schema");
  }
  if (!current.comparison_group_id) {
    throw new Error("call does not belong to a comparison group");
  }
  const updatedAt = input.updatedAt ?? new Date().toISOString();
  const previousAccepted = listCallRecords(workspaceFromCallDir(input.callDir)).filter((previous) => previous.id !== current.id
    && previous.comparison_group_id === current.comparison_group_id
    && previous.result_status === "accepted");
  for (const previous of previousAccepted) {
    if (previous.read_only) {
      throw new Error("cannot mutate result status for newer call record schema");
    }
  }
  for (const previous of previousAccepted) {
    appendResultEvent(resolveSiblingCallDirectory(input.callDir, previous.id), previous, {
      status: "superseded",
      updatedByEntrypoint: input.updatedByEntrypoint,
      reason: input.reason,
      replacedByCallId: current.id,
      updatedAt,
      clearSummary: true,
    });
  }
  const currentUpdated = appendResultEvent(input.callDir, current, {
    status: "accepted",
    updatedByEntrypoint: input.updatedByEntrypoint,
    reason: input.reason,
    updatedAt,
    summaryContent: input.summaryContent,
    summaryWarning: input.summaryWarning,
  });
  return currentUpdated;
}

function appendResultEvent(
  callDir: string,
  record: DirectCallRecord,
  input: {
    status: FinalCallResultStatus;
    updatedByEntrypoint: string;
    reason?: string;
    replacedByCallId?: string;
    updatedAt: string;
    summaryContent?: unknown;
    summaryWarning?: string;
    clearSummary?: boolean;
  },
): DirectCallRecord {
  const event: CallResultEvent = {
    schema_version: CALL_RECORD_SCHEMA_VERSION,
    call_id: record.id,
    previous_status: record.result_status,
    status: input.status,
    updated_at: input.updatedAt,
    updated_by_entrypoint: input.updatedByEntrypoint,
    reason: input.reason ?? null,
    replaced_by_call_id: input.replacedByCallId ?? null,
  };
  appendFileSync(path.join(callDir, "result-events.jsonl"), `${JSON.stringify(event)}\n`, { encoding: "utf-8" });
  let updated: DirectCallRecord = {
    ...record,
    result_status: input.status,
    replaced_by_call_id: input.replacedByCallId ?? record.replaced_by_call_id,
  };
  if (input.clearSummary) {
    delete updated.summary;
    delete updated.summary_warning;
  } else {
    updated = applyCallSummary(updated, input, input.updatedAt);
  }
  writeCallRecord(callDir, updated);
  return updated;
}

function applyCallSummary(
  record: DirectCallRecord,
  input: { summaryContent?: unknown; summaryWarning?: string },
  generatedAt: string,
): DirectCallRecord {
  const updated = { ...record };
  if (input.summaryContent !== undefined) {
    const parsed = normalizeSummaryContent(input.summaryContent);
    if (parsed.content) {
      updated.summary = buildActivitySummary(parsed.content, {
        source: "caller",
        origin: "caller",
        status: callSummaryStatus(record.status),
        sourceRef: record.output_ref?.path ?? record.output_path ?? null,
        generatedAt,
      });
      delete updated.summary_warning;
    } else {
      if (record.status === "running") delete updated.summary;
      else updated.summary = runtimeCallSummary(record, generatedAt);
      updated.summary_warning = boundSummaryWarning(parsed.warning ?? "invalid summary");
    }
  } else if (input.summaryWarning) {
    if (record.status === "running") delete updated.summary;
    else updated.summary = runtimeCallSummary(record, generatedAt);
    updated.summary_warning = boundSummaryWarning(input.summaryWarning);
  }
  return updated;
}

function callSummaryStatus(status: CallRecordStatus): SummaryStatus {
  if (status === "success") return "completed";
  if (status === "timeout") return "timed_out";
  if (status === "running") return "not_run";
  return "failed";
}

function validateResultInput(input: { updatedByEntrypoint: string; reason?: string }): void {
  validateResultToken(input.updatedByEntrypoint, "entrypoint");
  validateResultText(input.reason);
}

function validateResultToken(value: string, label: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new Error(`invalid ${label}: ${value}`);
  }
}

function validateResultText(value: string | undefined): void {
  if (value?.includes("\0")) {
    throw new Error("text values cannot contain null bytes");
  }
}

export function listCallResultEvents(callDir: string): CallResultEvent[] {
  const eventsPath = path.join(callDir, "result-events.jsonl");
  if (!existsSync(eventsPath)) {
    return [];
  }
  return readFileSync(eventsPath, "utf-8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line, index) => parseCallResultEvent(line, `${eventsPath}:${index + 1}`));
}

function writeCallRecord(callDir: string, record: DirectCallRecord): void {
  writeFileAtomic(path.join(callDir, "call.json"), `${JSON.stringify(record, null, 2)}\n`);
}

function parseCallRecord(value: unknown, label: string): DirectCallRecord {
  if (!isRecord(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  const record = value as unknown as DirectCallRecord;
  if (record.schema_version > CALL_RECORD_SCHEMA_VERSION) {
    return {
      ...record,
      read_only: true,
      schema_warning:
        `${label}.schema_version ${record.schema_version} is newer than supported version ${CALL_RECORD_SCHEMA_VERSION}`,
    };
  }
  return record;
}

function parseCallResultEvent(line: string, label: string): CallResultEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error(`${label} invalid JSON`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed as unknown as CallResultEvent;
}

function resolveSiblingCallDirectory(callDir: string, callId: string): string {
  validateResultToken(callId, "selected-call-id");
  const callsDir = path.dirname(callDir);
  const selectedDir = path.resolve(callsDir, callId);
  const relative = path.relative(callsDir, selectedDir);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`invalid selected call id: ${callId}`);
  }
  if (!existsSync(path.join(selectedDir, "call.json"))) {
    throw new Error(`selected call not found: ${callId}`);
  }
  return selectedDir;
}

function addUnique(values: string[], value: string | undefined): string[] {
  if (!value || values.includes(value)) {
    return values;
  }
  return [...values, value];
}

function localRef(pathValue: string, filePath: string, authoritative: boolean): CallArtifactRef {
  return {
    kind: "file",
    path: pathValue,
    sha256: fileSha256(filePath),
    redaction_state: "not_applied",
    authoritative,
  };
}

function externalRef(pathValue: string, filePath: string, authoritative: boolean): CallArtifactRef {
  return {
    kind: "file",
    path: pathValue,
    sha256: existsSync(filePath) ? fileSha256(filePath) : null,
    redaction_state: "not_applied",
    authoritative,
  };
}

function workspaceRelativePath(workspace: string, filePath: string, label: string): string {
  const resolvedWorkspace = canonicalContainmentPath(workspace);
  const resolved = canonicalContainmentPath(filePath);
  const relative = path.relative(resolvedWorkspace, resolved);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`${label} escapes workspace: ${filePath}`);
  }
  return relative.split(path.sep).join("/");
}

function canonicalContainmentPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    try {
      return path.join(realpathSync(parent), path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

function workspaceFromCallDir(callDir: string): string {
  return path.dirname(path.dirname(path.dirname(path.resolve(callDir))));
}

function fileSha256(filePath: string): string {
  return `sha256:${createHash("sha256").update(readFileSync(filePath)).digest("hex")}`;
}

function clipSummaryText(value: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= max) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(0, max - 1))}…`;
}

function boundedSummary(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 500 ? `${trimmed.slice(0, 500)}...` : trimmed;
}

function isStale(heartbeatAt: string | null): boolean {
  if (!heartbeatAt) {
    return true;
  }
  const parsed = Date.parse(heartbeatAt);
  return !Number.isFinite(parsed) || Date.now() - parsed > STALE_RUNNING_MS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
