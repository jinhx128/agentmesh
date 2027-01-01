import { ActionIcon, Alert, Badge, Button, Drawer, Group, Loader, Modal, SegmentedControl, Stack, Text, TextInput } from "@mantine/core";
import { Fragment, createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { StudioApiClient } from "../../api/client.js";
import { normalizeStudioApiError, StudioApiError } from "../../api/client.js";
import { loadStudioCatalog } from "../../api/catalog.js";
import { renderMarkdownBlocks } from "../../app/markdown.js";
import { filePreviewHref } from "../../app/web-links.js";
import { showStudioError } from "../../app/mutation-feedback.js";
import { FilePreviewContent, FileTabIcon, filePreviewBodyClass, type WorkspaceFilePreviewData } from "./WorkspaceFilePreview.js";
import { parse as parseToml } from "smol-toml";
import { workflowStageDescription, workflowStageLabel } from "../../app/stages.js";
import { callErrorKindLabel, callResultStatusLabel, callStatusLabel, releaseVerdictLabel, runStatusLabel } from "../../app/status-labels.js";
import { formatLocalDate, formatLocalDateTime, formatLocalTime } from "../../app/time.js";
import { AttachmentIcon, ChevronIcon, RefreshIcon, TrashIcon } from "./WorkspaceIcons.js";
import { WorkspaceBrand } from "./WorkspaceNavigation.js";
import { clampFilePreviewWidth, FILE_PREVIEW_DEFAULT_WIDTH, FILE_PREVIEW_MAX_WIDTH, FILE_PREVIEW_MIN_WIDTH, NAVIGATION_DEFAULT_WIDTH, NAVIGATION_MAX_WIDTH, NAVIGATION_MIN_WIDTH, clampNavigationWidth, WORKSPACE_RESIZER_WIDTH } from "./storage.js";
import { formatTokens } from "./context-usage.js";
import { useSidebarWidth } from "./sidebar-width.js";
import { formatDurationMs } from "./elapsed.js";

export interface ActivityRecordView {
  id: string;
  kind: "call" | "run";
  workspaceId: string;
  conversationId: string | null;
  status: string;
  title?: string;
  createdAt?: string;
  outcome?: { status?: string; exitCode?: number | null };
  workspaceLabel?: string;
  workspacePath?: string;
  agentLabel?: string;
  result?: { stdout: string; stderr: string; exitCode: number | null; code?: string };
}

export const allActivityRecordRoutes = ["/api/v1/calls", "/api/v1/runs"] as const;

export async function loadAllActivityRecords(client: StudioApiClient): Promise<ActivityRecordView[]> {
  const [calls, runs] = await Promise.all([
    client.getJson<{ records: ActivityRecordView[] }>(allActivityRecordRoutes[0]),
    client.getJson<{ records: ActivityRecordView[] }>(allActivityRecordRoutes[1]),
  ]);
  return [...calls.records, ...runs.records].sort((left, right) => (right.createdAt ?? "").localeCompare(left.createdAt ?? ""));
}

interface LoadedArtifact { text: string; truncated: boolean; size?: number }

/** Metadata the CLI also persists next to a recorded call's prompt/output artifacts. */
interface ModernCallRecord {
  title?: string; agent_id?: string | null; adapter?: string; model?: string | null;
  status?: string; cwd?: string; created_at?: string; started_at?: string | null; completed_at?: string | null;
  duration_ms?: number | null; exit_code?: number | null; error_kind?: string; error_summary?: string | null;
  prompt_source?: string; result_status?: string; tokens_in?: number | null; tokens_out?: number | null;
  comparison_group_id?: string | null; output_path?: string | null; redaction_state?: string; redactions_applied?: string[]; heartbeat_at?: string | null;
  prompt_ref?: { path?: string; sha256?: string | null } | null; output_ref?: { path?: string; sha256?: string | null } | null;
  related_files?: string[]; related_run_ids?: string[]; related_call_ids?: string[];
  attachments?: Array<{ name?: string; path?: string; mime_type?: string; size?: number; sha256?: string }>;
  summary?: ModernActivitySummary; summary_warning?: string;
}
interface ModernActivitySummary {
  version?: number; task?: string; outcome?: string; process?: string;
  source?: string; origin?: string; status?: string; lane_id?: string; attempt?: number;
  generated_at?: string; source_ref?: string | null; node_id?: string; agent_id?: string | null;
}
interface ModernStageTiming { duration_ms?: number; attempt_count?: number; started_at?: string; completed_at?: string; failed_at?: string; exit_code?: number | null }
interface ModernStageAttempt {
  lane_id?: string; primary_agent?: string; actual_agent?: string; attempt?: number; lane_attempt?: number;
  status?: string; started_at?: string; completed_at?: string; exit_code?: number | null;
  error_kind?: string; permit_wait_ms?: number;
  usage?: { input_total?: number | null; output_total?: number | null; cache_read?: number | null; source?: string };
}
type StudioRunEvent = { event?: string; timestamp?: string; stage?: string; agent?: string; [key: string]: unknown };
interface ModernRunStatus {
  run_status?: string; current_stage?: string; title?: string; workflow?: string; created_at?: string; updated_at?: string;
  stages?: string[]; stage_nodes?: Array<{ id?: string; type?: string; occurrence?: number }>; stage_status?: Record<string, string>;
  stage_timing?: Record<string, ModernStageTiming>;
  stage_assignments?: Record<string, string[]>;
  stage_lane_modes?: Record<string, Record<string, string>>;
  stage_attempts?: Record<string, ModernStageAttempt[]>; user_gate?: boolean;
  release_verdict?: { value?: string | null; diagnostic?: string | null } | null;
  usage_summary?: { recorded_attempts?: number; measured_attempts?: number; input_total?: number | null; output_total?: number | null; input_coverage?: string; output_coverage?: string };
  attachments?: Array<{ name?: string; path?: string; mime_type?: string; size?: number; sha256?: string }>;
  summary?: ModernActivitySummary; summary_warning?: string;
  stage_summaries?: Record<string, ModernActivitySummary[]>;
  stage_results?: Record<string, ModernActivitySummary>;
  stage_summary_warnings?: Record<string, string>;
}
const promptSources: Record<string, string> = { inline: "直接输入", stdin: "标准输入", file: "文件", generated: "自动生成", unknown: "未知" };
export function promptSourceLabel(value: string | undefined): string {
  return value ? promptSources[value] ?? value : "";
}
const tokenNumber = new Intl.NumberFormat("en-US");
export function tokenUsageLabel(input: number | null | undefined, output: number | null | undefined): string {
  const value = (count: number | null | undefined) => count == null ? "未知" : `${tokenNumber.format(count)} Token`;
  return `输入 ${value(input)}\u00a0\u00a0输出 ${value(output)}`;
}
function usageLabel(value: ModernRunStatus["usage_summary"]): string {
  if (!value || value.measured_attempts === 0) return "未知";
  if (value.input_coverage !== "complete" || value.input_total == null || value.output_total == null) return `部分覆盖（${value.measured_attempts}/${value.recorded_attempts ?? 0} 次记录）`;
  return tokenUsageLabel(value.input_total, value.output_total);
}

type RunTokenFacts = { input?: number; output?: number; note?: string; partial?: boolean };

/** Run token facts follow the Call summary: separate compact 输入/输出 values with exact totals in the title. */
function runUsageTokenFacts(value: ModernRunStatus["usage_summary"]): RunTokenFacts | undefined {
  if (!value) return undefined;
  if (value.measured_attempts === 0) return { note: "未知" };
  if (value.input_coverage !== "complete" || value.input_total == null || value.output_total == null) {
    return { note: `部分覆盖（${value.measured_attempts}/${value.recorded_attempts ?? 0} 次记录）`, partial: true };
  }
  return { input: value.input_total, output: value.output_total };
}

export interface RunArtifactItem { key: string; name: string; path: string; kind: string; stage?: string; agent?: string }

export interface ModernRecordDetail {
  call?: ModernCallRecord;
  prompt?: LoadedArtifact;
  output?: LoadedArtifact;
  stderr?: LoadedArtifact;
  runStatus?: ModernRunStatus;
  artifacts?: RunArtifactItem[];
  events?: StudioRunEvent[];
}

export type DetailState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; modern?: ModernRecordDetail; refreshError?: string }
  | { status: "error"; message: string };

const recordKey = (record: ActivityRecordView) => `${record.kind}:${record.workspaceId}:${record.id}:${record.createdAt ?? ""}`;

/** Attachments of the selected record in manifest order, used to fill the right preview column. */
export function recordDetailAttachments(record: ActivityRecordView, state: DetailState): CallAttachmentMeta[] {
  if (state.status !== "ready" || !state.modern) return [];
  const list = record.kind === "call" ? state.modern.call?.attachments : state.modern.runStatus?.attachments;
  return (list ?? []).filter((item): item is CallAttachmentMeta => !!(item?.name || item?.path));
}

const recordAttachmentKey = (record: AttachmentRecordIdentity, attachment: CallAttachmentMeta) =>
  `${record.workspaceId}:${record.kind}:${record.id}:${record.createdAt ?? ""}:${attachment.sha256 ?? ""}:${attachment.size ?? ""}:${attachment.path ?? attachment.name ?? attachmentDisplayName(attachment)}`;

const attachmentCachePrefix = (record: Pick<ActivityRecordView, "workspaceId" | "kind" | "id">) =>
  `${record.workspaceId}:${record.kind}:${record.id}:`;

/** The artifact read by the detail pane is fresher than the list snapshot; reuse it to update the row status dot. */
export function detailArtifactStatus(record: ActivityRecordView, value: { modern?: ModernRecordDetail }): string | undefined {
  const status = value.modern ? (record.kind === "call" ? value.modern.call?.status : value.modern.runStatus?.run_status) : undefined;
  return typeof status === "string" && status.trim() ? status : undefined;
}

function recordTitle(record: ActivityRecordView): string {
  return record.title?.trim() || (record.kind === "call" ? "独立调用" : "工作流运行");
}

const RECORD_GROUP_PREVIEW = 5;
const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** Groups records by their local calendar day, newest day first; undated records go last. */
function groupRecordsByDate(records: ActivityRecordView[]): Array<{ key: string; label: string; records: ActivityRecordView[] }> {
  const groups = new Map<string, ActivityRecordView[]>();
  for (const record of records) {
    const key = record.createdAt ? formatLocalDate(record.createdAt) : "";
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => (left && right ? right.localeCompare(left) : left ? -1 : right ? 1 : 0))
    .map(([key, items]) => ({ key, label: recordDateLabel(key), records: [...items].sort((left, right) => (right.createdAt ?? "").localeCompare(left.createdAt ?? "")) }));
}

function recordDateLabel(key: string): string {
  if (!key) return "未知日期";
  const date = new Date(`${key}T00:00:00`);
  return Number.isNaN(date.getTime()) ? key : `${key} ${WEEKDAY_LABELS[date.getDay()]}`;
}


async function deleteActivityRecord(client: StudioApiClient, record: ActivityRecordView): Promise<void> {
  const path = `/api/v1/${record.kind === "run" ? "runs" : "calls"}/${encodeURIComponent(record.id)}?workspaceId=${encodeURIComponent(record.workspaceId)}`;
  const response = await client.deleteJsonWithStatus<{ deleted?: boolean; code?: string; error?: string }>(path);
  if (!response.ok) {
    const payload = response.payload;
    const message = payload.code === "ACTIVITY_RUNNING" ? "记录仍在运行，无法删除。"
      : payload.code === "ACTIVITY_NOT_FOUND" || response.status === 404 ? "记录不存在或已被删除。"
      : payload.error ?? "删除失败，请重试。";
    throw new StudioApiError({ kind: "http", status: response.status, message, url: path });
  }
}

type StatusTone = "success" | "danger" | "warning" | "info" | "muted";
type MetricTone = StatusTone | "identity" | "timing";

function statusTone(status: string | undefined): StatusTone {
  switch (status) {
    case "success": case "completed": case "accepted": return "success";
    case "failed": case "timeout": case "timed_out": case "aborted": case "stale": case "cancelled": return "danger";
    case "pending": case "planned": case "awaiting_current": case "needs_decision": case "handoff_ready":
    case "unprocessed": case "rejected": case "superseded": case "not_spawned": case "partial": return "warning";
    case "running": case "starting": return "info";
    default: return "muted";
  }
}

function statusColor(status: string): string {
  return ({ success: "green", danger: "red", warning: "orange", info: "blue", muted: "gray" } as const)[statusTone(status)];
}

const callStatuses = new Set(["aborted", "failed", "running", "stale", "success", "timeout"]);
const runStatuses = new Set(["aborted", "completed", "failed", "awaiting_current", "pending", "running", "timed_out"]);

function recordListSignature(record: ActivityRecordView): string {
  return `${record.status}\u0000${record.outcome?.status ?? ""}`;
}

function businessStatus(kind: ActivityRecordView["kind"], status: string): string {
  if (kind === "call") return status === "timed_out" ? "timeout" : callStatuses.has(status) ? status : "unknown";
  return runStatuses.has(status) ? status : "unknown";
}

/** Modern activity journals describe the CLI worker. Only the artifact describes the Call or Run outcome. */
function recordStatus(record: ActivityRecordView, artifactStatus?: string): string {
  const raw = (typeof artifactStatus === "string" ? artifactStatus.trim() : "") || record.outcome?.status?.trim();
  if (!raw) {
    if (record.status === "running") return "starting";
    return record.status === "not_spawned" ? "not_spawned" : "unknown";
  }
  const status = businessStatus(record.kind, raw);
  // A Run can keep running after its creation worker exits.
  return record.kind === "call" && status === "running" && record.status !== "running" ? "unknown" : status;
}

function recordStatusLabel(kind: ActivityRecordView["kind"], status: string): string {
  if (status === "starting") return kind === "run" ? "创建中" : "启动中";
  if (status === "not_spawned") return "未启动";
  if (status === "unknown") return "结果未知";
  if (kind === "call") {
    return callStatusLabel(status as Parameters<typeof callStatusLabel>[0]);
  }
  return runStatusLabel(status);
}

function stageStatusLabel(status: string): string {
  return {
    pending: "待执行", planned: "待执行", running: "运行中", completed: "完成", failed: "失败", timed_out: "超时",
    skipped: "跳过", needs_decision: "待决策", handoff_ready: "待交接",
  }[status] ?? status;
}

const ANSI_ESCAPE_SEQUENCE = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d\/#&.:=?%@~_]+)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE_SEQUENCE, "");
}

function isMarkdownPath(value?: string | null): boolean {
  return !!value && /\.(?:md|markdown)$/i.test(value);
}

/** `agentmesh call --json` prints a metadata envelope around the provider output; unwrap only that exact shape. */
export function unwrapCallOutput(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return value;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return value;
    if (!["schema_version", "call_id", "status", "result_status", "exit_code", "output"].every(key => Object.prototype.hasOwnProperty.call(parsed, key))) return value;
    if (typeof parsed.schema_version !== "number" || typeof parsed.output !== "string" || typeof parsed.status !== "string") return value;
    if (!(parsed.call_id === null || typeof parsed.call_id === "string") || !(parsed.result_status === null || typeof parsed.result_status === "string") || !(parsed.exit_code === null || typeof parsed.exit_code === "number")) return value;
    return parsed.output;
  } catch { /* plain-text or business JSON output */ }
  return value;
}

function durationBetween(startedAt?: string, completedAt?: string): string {
  if (!startedAt || !completedAt) return "";
  const start = Date.parse(startedAt), end = Date.parse(completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return "";
  return formatDurationMs(end - start);
}

function listText(values: string[] | undefined): string {
  return Array.isArray(values) ? values.filter(value => typeof value === "string" && value).join("、") : "";
}

function textBytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

function formatByteSize(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value < 0) return "";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** Reads a call.json / status.json / prompt.md style file through the record's artifact route. */
async function readRecordArtifact(client: StudioApiClient, record: ActivityRecordView, relative: string, options: { full?: boolean } = {}): Promise<LoadedArtifact | undefined> {
  const kind = record.kind === "call" ? "calls" : "runs";
  try {
    return await client.getJson<LoadedArtifact>(`/api/v1/${kind}/${encodeURIComponent(record.id)}/artifacts?workspaceId=${encodeURIComponent(record.workspaceId)}&path=${encodeURIComponent(relative)}${options.full ? "&full=1" : ""}`);
  } catch {
    return undefined;
  }
}

function parseJsonArtifact<T>(artifact: LoadedArtifact | undefined): T | undefined {
  if (!artifact) return undefined;
  try {
    const value: unknown = JSON.parse(artifact.text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as T : undefined;
  } catch { return undefined; }
}

function parseEventLines(artifact: LoadedArtifact | undefined): StudioRunEvent[] | undefined {
  if (!artifact) return undefined;
  let unreadable = false;
  const events = artifact.text.split("\n").flatMap(line => {
    if (!line.trim()) return [];
    const event = parseJsonArtifact<StudioRunEvent>({ text: line, truncated: false });
    if (event && [event.event, event.timestamp, event.stage, event.agent].some(value => typeof value === "string")
      && [event.event, event.timestamp, event.stage, event.agent].every(value => value === undefined || typeof value === "string")) return [event];
    unreadable = true;
    return [];
  });
  return unreadable && events.length === 0 ? undefined : events;
}

/** Parses the packet's artifacts.toml manifest into the entries the detail pane can preview. */
function parseArtifactManifest(artifact: LoadedArtifact | undefined): RunArtifactItem[] | undefined {
  if (!artifact) return undefined;
  try {
    const manifest = parseToml(artifact.text) as { artifacts?: Record<string, { path?: unknown; kind?: unknown; stage?: unknown; agent?: unknown }> };
    if (manifest.artifacts !== undefined && (typeof manifest.artifacts !== "object" || Array.isArray(manifest.artifacts))) return undefined;
    return Object.entries(manifest.artifacts ?? {}).flatMap(([name, entry]) => typeof entry?.path === "string" && entry.path
      ? [{ key: name, name, path: entry.path, kind: typeof entry.kind === "string" ? entry.kind : "", stage: typeof entry.stage === "string" ? entry.stage : undefined, agent: typeof entry.agent === "string" ? entry.agent : undefined }]
      : []);
  } catch { return undefined; }
}

async function loadModernDetail(client: StudioApiClient, record: ActivityRecordView): Promise<ModernRecordDetail> {
  if (record.kind === "call") {
    const [callFile, prompt, output, stderr] = await Promise.all([
      readRecordArtifact(client, record, "call.json"),
      readRecordArtifact(client, record, "prompt.md"),
      readRecordArtifact(client, record, "output.md"),
      readRecordArtifact(client, record, "stderr.txt", { full: true }),
    ]);
    return { call: parseJsonArtifact<ModernCallRecord>(callFile), prompt, output, stderr };
  }
  const [statusFile, eventsFile, artifactsFile] = await Promise.all([
    readRecordArtifact(client, record, "status.json"),
    readRecordArtifact(client, record, "events.jsonl"),
    readRecordArtifact(client, record, "artifacts.toml"),
  ]);
  return { runStatus: parseJsonArtifact<ModernRunStatus>(statusFile), events: parseEventLines(eventsFile), artifacts: parseArtifactManifest(artifactsFile) };
}

export function WorkspaceActivityRecords({ client, records, loading = false, error, onRefresh, onOpenConversation, onDeleted, modeTabs }: {
  client: StudioApiClient;
  records: ActivityRecordView[];
  loading?: boolean;
  error?: string;
  /** Reloads the record list without clearing it, so the list stays readable while refreshing. */
  onRefresh?: () => Promise<void> | void;
  onOpenConversation: (workspaceId: string, conversationId: string) => void;
  /** Lets the owner drop a record from its list once the backend confirms deletion. */
  onDeleted?: (record: ActivityRecordView) => void;
  /** History/recovery switch rendered with the list title instead of a separate page bar. */
  modeTabs?: ReactNode;
}) {
  const [query, setQuery] = useState(""), [kind, setKind] = useState<"call" | "run">("call");
  const [selected, setSelected] = useState<ActivityRecordView>(), [detail, setDetail] = useState<DetailState>({ status: "idle" });
  const [resolvedStatuses, setResolvedStatuses] = useState<Record<string, { status: string; signature: string }>>({});
  const [pendingDelete, setPendingDelete] = useState<ActivityRecordView>(), [deleteBusy, setDeleteBusy] = useState(false), [deleteError, setDeleteError] = useState<string>();
  const [sidebarWidth, setSidebarWidth] = useSidebarWidth();
  const [resizing, setResizing] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [closedAttachmentKeys, setClosedAttachmentKeys] = useState<string[]>([]);
  const [activeAttachmentKey, setActiveAttachmentKey] = useState<string>();
  const [attachmentPreviews, setAttachmentPreviews] = useState<Record<string, AttachmentPreviewState>>({});
  const [previewWidth, setPreviewWidth] = useState(FILE_PREVIEW_DEFAULT_WIDTH);
  const [resizingPreview, setResizingPreview] = useState(false);
  const [expandedDates, setExpandedDates] = useState<string[]>([]), [viewportWidth, setViewportWidth] = useState(1200);
  const [collapsedDates, setCollapsedDates] = useState<string[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const shell = useRef<HTMLDivElement>(null), resizeOrigin = useRef<{ x: number; width: number } | undefined>(undefined), previewResizeOrigin = useRef<{ x: number; width: number } | undefined>(undefined);
  const detailKeyRef = useRef<string | undefined>(undefined);
  const attachmentRequests = useRef(new Set<string>());
  const attachmentEpoch = useRef(0);
  const onRefreshRef = useRef(onRefresh);
  useEffect(() => { onRefreshRef.current = onRefresh; }, [onRefresh]);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return records.filter(record => record.kind === kind && (!needle || [recordTitle(record), record.workspaceLabel, record.workspacePath, record.agentLabel, record.id].some(value => value?.toLowerCase().includes(needle))));
  }, [records, kind, query]);
  const groups = useMemo(() => groupRecordsByDate(filtered), [filtered]);
  // The detail column stays beside the list, so the page reads as master-detail like a conversation.
  const detailVisible = !!selected || viewportWidth >= 900;
  // A new search or filter starts from the first screenful again.
  useEffect(() => { setExpandedDates([]); }, [kind, query]);
  // Master-detail: whenever the detail column is shown, it opens on the first row of the current filter.
  // Records that a refresh or a new query removed no longer hold the selection.
  useEffect(() => {
    if (viewportWidth < 900) return;
    if (!filtered.length) { if (selected) setSelected(undefined); return; }
    const match = selected ? filtered.find(record => recordKey(record) === recordKey(selected)) : undefined;
    if (match) { if (match !== selected) setSelected(match); return; }
    setSelected(filtered[0]);
  }, [filtered, selected, viewportWidth]);
  const toggleDate = (key: string) => setCollapsedDates(current => current.includes(key) ? current.filter(item => item !== key) : [...current, key]);
  const refresh = async () => {
    if (!onRefresh || refreshing) return;
    setRefreshing(true);
    try { await onRefresh(); } finally { setRefreshing(false); }
  };
  // Detail status overrides the list only until the list itself reports a new state.
  useEffect(() => {
    setResolvedStatuses(current => {
      const entries = Object.entries(current);
      if (!entries.length) return current;
      const byKey = new Map(records.map(record => [recordKey(record), recordListSignature(record)]));
      let changed = false;
      const next = { ...current };
      for (const [key, value] of entries) {
        if (byKey.get(key) !== value.signature) { delete next[key]; changed = true; }
      }
      return changed ? next : current;
    });
  }, [records]);
  // CLI-created calls/runs appear in the shared activity store without pushing to this window.
  // Pause in the background and back off while idle so a long list is not rescanned every 5 seconds.
  useEffect(() => {
    const active = () => !!shell.current && shell.current.clientWidth > 0 && document.visibilityState !== "hidden";
    let timer: number | undefined;
    let stopped = false;
    let delay = 5000;
    let sequence = 0;
    const clear = () => { if (timer !== undefined) { window.clearTimeout(timer); timer = undefined; } };
    const schedule = () => {
      if (stopped) return;
      clear();
      timer = window.setTimeout(() => { void tick(); }, delay);
    };
    const tick = async () => {
      const current = ++sequence;
      if (active()) {
        try { await onRefreshRef.current?.(); } catch { /* Keep polling after a failed refresh. */ }
        if (current === sequence) delay = active() ? Math.min(30000, Math.round(delay * 1.5)) : 30000;
      } else {
        delay = 30000;
      }
      if (current === sequence) schedule();
    };
    const refreshNow = () => {
      if (!active()) return;
      delay = 5000;
      clear();
      void tick();
    };
    const onVisibility = () => { if (document.visibilityState === "visible") refreshNow(); };
    schedule();
    window.addEventListener("focus", refreshNow);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      clear();
      window.removeEventListener("focus", refreshNow);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
  const selectedRecordKey = selected ? recordKey(selected) : undefined;
  const selectedAttachmentRecord: AttachmentRecordRef | undefined = selected
    ? { id: selected.id, kind: selected.kind, workspaceId: selected.workspaceId, createdAt: selected.createdAt }
    : undefined;
  const selectedAttachments = selected && detailKeyRef.current === selectedRecordKey ? recordDetailAttachments(selected, detail) : [];
  const allAttachmentTabs: RecordAttachmentPreviewTab[] = selectedAttachmentRecord
    ? selectedAttachments.map(attachment => {
      const key = recordAttachmentKey(selectedAttachmentRecord, attachment);
      const loaded = attachmentPreviews[key];
      return { key, title: attachmentDisplayName(attachment), record: selectedAttachmentRecord, attachment, state: loaded?.state ?? "loading", preview: loaded?.preview, error: loaded?.error };
    })
    : [];
  const attachmentTabs = allAttachmentTabs.filter(tab => !closedAttachmentKeys.includes(tab.key));
  const activeTabKey = attachmentTabs.some(tab => tab.key === activeAttachmentKey) ? activeAttachmentKey : attachmentTabs[0]?.key;
  const attachmentPreviewVisible = detailVisible && previewOpen && attachmentTabs.length > 0;
  useEffect(() => { setClosedAttachmentKeys([]); setActiveAttachmentKey(undefined); }, [selectedRecordKey]);
  useEffect(() => {
    if (!previewOpen || !activeTabKey) return;
    const tab = attachmentTabs.find(item => item.key === activeTabKey);
    if (!tab || attachmentRequests.current.has(tab.key)) return;
    const epoch = attachmentEpoch.current;
    attachmentRequests.current.add(tab.key);
    setAttachmentPreviews(current => current[tab.key]?.state === "ready" ? current : withAttachmentPreviewEntry(current, tab.key, { state: "loading" }));
    const current = () => attachmentEpoch.current === epoch && attachmentRequests.current.has(tab.key);
    void loadRecordAttachmentPreview(client, tab.record, tab.attachment)
      .then(preview => { if (current()) setAttachmentPreviews(state => withAttachmentPreviewEntry(state, tab.key, { state: "ready", preview })); })
      .catch(error => {
        if (!current()) return;
        attachmentRequests.current.delete(tab.key);
        setAttachmentPreviews(current => withAttachmentPreviewEntry(current, tab.key, { state: "error", error: attachmentErrorMessage(error, "读取附件失败。") }));
      });
  }, [previewOpen, activeTabKey, selectedRecordKey, detail, client, closedAttachmentKeys]);
  const fittedListWidth = Math.max(NAVIGATION_MIN_WIDTH, Math.min(sidebarWidth, Math.max(NAVIGATION_MIN_WIDTH, viewportWidth - 360 - WORKSPACE_RESIZER_WIDTH)));
  const fittedPreviewWidth = clampFilePreviewWidth(Math.min(previewWidth, Math.max(FILE_PREVIEW_MIN_WIDTH, viewportWidth - fittedListWidth - 360 - WORKSPACE_RESIZER_WIDTH)));
  const previewInGrid = attachmentPreviewVisible && viewportWidth >= 1000;
  const shellColumns = detailVisible
    ? previewInGrid ? `${fittedListWidth}px minmax(0,1fr) ${fittedPreviewWidth}px` : `${fittedListWidth}px minmax(0,1fr)`
    : "minmax(0,1fr)";
  const openAttachment = useCallback((record: AttachmentRecordRef, attachment: CallAttachmentMeta) => {
    const key = recordAttachmentKey(record, attachment);
    setClosedAttachmentKeys(current => current.filter(item => item !== key));
    setActiveAttachmentKey(key);
    setPreviewOpen(true);
  }, []);
  const closeAttachmentTab = (key: string) => {
    const index = attachmentTabs.findIndex(tab => tab.key === key), next = attachmentTabs.filter(tab => tab.key !== key);
    setClosedAttachmentKeys(current => current.includes(key) ? current : [...current, key]);
    if (activeTabKey === key) setActiveAttachmentKey(next[Math.min(index, next.length - 1)]?.key);
  };
  const toggleAttachmentPreview = () => {
    if (!selectedAttachments.length) return;
    if (attachmentPreviewVisible) { setPreviewOpen(false); return; }
    setClosedAttachmentKeys([]);
    setPreviewOpen(true);
  };
  const attachmentToggle = selected ? <button
    type="button"
    className="workspace-topbar-action workspace-topbar-icon record-attachment-toggle"
    aria-label={attachmentPreviewVisible ? "收起附件预览" : "展开附件预览"}
    title={!selectedAttachments.length ? "当前记录没有附件" : attachmentPreviewVisible ? "收起附件预览" : "展开附件预览"}
    aria-expanded={attachmentPreviewVisible}
    disabled={!selectedAttachments.length}
    onClick={toggleAttachmentPreview}
  ><AttachmentIcon size={16}/></button> : null;
  useEffect(() => {
    const element = shell.current;
    if (!element) return;
    // Hidden page panels collapse to 0px; keep the last visible width so selection survives page switches.
    const update = () => { const width = element.clientWidth; if (width > 0) setViewportWidth(width); }; update();
    const observer = new ResizeObserver(update); observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!resizing && !resizingPreview) return;
    const cursor = document.body.style.cursor, select = document.body.style.userSelect;
    document.body.style.cursor = "col-resize"; document.body.style.userSelect = "none";
    return () => { document.body.style.cursor = cursor; document.body.style.userSelect = select; };
  }, [resizing, resizingPreview]);
  useEffect(() => {
    if (!selected) { detailKeyRef.current = undefined; setDetail({ status: "idle" }); return; }
    let live = true;
    const key = recordKey(selected);
    const sameRecord = detailKeyRef.current === key;
    detailKeyRef.current = key;
    if (!sameRecord) setDetail({ status: "loading" });
    const promise: Promise<{ modern?: ModernRecordDetail }> = loadModernDetail(client, selected).then(modern => ({ modern }));
    void promise.then(value => {
      if (!live) return;
      setDetail({ status: "ready", ...value });
      const artifactStatus = detailArtifactStatus(selected, value);
      if (artifactStatus) {
        const signature = recordListSignature(selected);
        setResolvedStatuses(current => current[key]?.status === artifactStatus && current[key]?.signature === signature
          ? current
          : { ...current, [key]: { status: artifactStatus, signature } });
      }
    }).catch(error => {
      if (!live) return;
      const message = normalizeStudioApiError(error).message;
      if (!sameRecord) setDetail({ status: "error", message });
      else setDetail(current => current.status === "ready" ? { ...current, refreshError: message } : current);
    });
    return () => { live = false; };
  }, [client, selected?.workspaceId, selected?.kind, selected?.id, selected?.createdAt, selected?.status, selected?.outcome?.status]);
  const resize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = resizeOrigin.current;
    if (origin) setSidebarWidth(clampNavigationWidth(origin.width + event.clientX - origin.x));
  };
  const stop = (event: ReactPointerEvent<HTMLDivElement>) => {
    resizeOrigin.current = undefined; setResizing(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const resizePreview = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = previewResizeOrigin.current;
    if (origin) setPreviewWidth(clampFilePreviewWidth(origin.width + origin.x - event.clientX));
  };
  const stopPreviewResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    previewResizeOrigin.current = undefined; setResizingPreview(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const select = (record: ActivityRecordView) => { setSelected(record); };
  const confirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleteBusy(true); setDeleteError(undefined);
    try {
      const record = pendingDelete;
      await deleteActivityRecord(client, record);
      const prefix = attachmentCachePrefix(record);
      attachmentEpoch.current += 1;
      for (const key of recordAttachmentImageCache.keys()) if (key.startsWith(prefix)) recordAttachmentImageCache.delete(key);
      for (const key of attachmentRequests.current) if (key.startsWith(prefix)) attachmentRequests.current.delete(key);
      setAttachmentPreviews(current => {
        const entries = Object.entries(current).filter(([key]) => !key.startsWith(prefix));
        return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries);
      });
      if (selected?.id === record.id && selected.kind === record.kind && selected.workspaceId === record.workspaceId) setSelected(undefined);
      onDeleted?.(record);
      setPendingDelete(undefined);
    } catch (error) {
      setDeleteError(normalizeStudioApiError(error).message);
    } finally {
      setDeleteBusy(false);
    }
  };
  return <div
    ref={shell}
    className={`workspace-record-shell ${detailVisible ? "has-detail" : ""}${attachmentPreviewVisible ? " has-preview" : ""}`}
    style={{ gridTemplateColumns: shellColumns }}
  >
    <section className="workspace-record-list-column" aria-label="运行记录列表">
      <header className="workspace-record-list-header">
        <WorkspaceBrand />
        {modeTabs}
        <TextInput className="workspace-record-search" aria-label="搜索运行记录" placeholder="搜索标题、工作空间、Agent 或 ID" value={query} onChange={event => setQuery(event.currentTarget.value)}/>
      </header>
      <Group justify="space-between" className="workspace-record-tools" gap="sm">
        <SegmentedControl className="workspace-record-kind-control" value={kind} onChange={value => setKind(value === "run" ? "run" : "call")} data={[{ value: "call", label: "Call" }, { value: "run", label: "Run" }]} />
        <Group gap="xs" align="center" wrap="nowrap">
          <Text size="xs" c="dimmed">共 {filtered.length} 条</Text>
          <ActionIcon size={28} variant="default" aria-label="刷新运行记录" title="刷新运行记录" disabled={!onRefresh || refreshing || loading} onClick={() => void refresh()}>{refreshing ? <Loader size={15} color="currentColor"/> : <RefreshIcon size={15}/>}</ActionIcon>
        </Group>
      </Group>
      <Stack gap={0} className="workspace-record-list">
        {error && <Alert color="red">{error}</Alert>}
        {loading && <Group className="workspace-record-loading" justify="center"><Loader size="sm"/><Text size="sm" c="dimmed">读取运行记录…</Text></Group>}
        {groups.map(group => {
          const expanded = expandedDates.includes(group.key), folded = collapsedDates.includes(group.key);
          const rows = expanded ? group.records : group.records.slice(0, RECORD_GROUP_PREVIEW);
          return <section key={group.key || "undated"} className={`workspace-record-date-group ${folded ? "is-folded" : ""}`}>
            <div className="workspace-record-date-header">
              <button type="button" className="workspace-record-date-toggle" aria-expanded={!folded} onClick={() => toggleDate(group.key)}>
                <ChevronIcon size={14} open={!folded}/><span>{group.label}</span><small>{group.records.length}</small>
              </button>
            </div>
            {!folded && <div className="workspace-record-date-rows">
              {rows.map(record => {
                const active = selected?.id === record.id && selected.kind === record.kind;
                const resolved = resolvedStatuses[recordKey(record)];
                const status = recordStatus(record, resolved?.signature === recordListSignature(record) ? resolved.status : undefined);
                return <div key={recordKey(record)} className={`workspace-record-row-wrap ${active ? "is-selected" : ""}`}>
                  <button type="button" className={`workspace-record-row ${active ? "is-selected" : ""}`} title={`${recordTitle(record)} · ${recordStatusLabel(record.kind, status)}`} onClick={() => select(record)}>
                    <span className="workspace-record-row-leading">
                      <span className={`workspace-record-status-dot is-${statusColor(status)}`} aria-hidden="true"/>
                      <span className="workspace-record-row-title">{recordTitle(record)}</span>
                      <small className="workspace-record-row-time">{record.createdAt ? formatLocalTime(record.createdAt) : ""}</small>
                    </span>
                  </button>
                  <button type="button" className="workspace-record-delete" aria-label={`删除运行记录 ${recordTitle(record)}`} title="删除这条记录" onClick={() => { setDeleteError(undefined); setPendingDelete(record); }}><TrashIcon size={15}/></button>
                </div>;
              })}
              {group.records.length > RECORD_GROUP_PREVIEW && <button type="button" className="workspace-record-date-more" aria-expanded={expanded} onClick={() => setExpandedDates(current => expanded ? current.filter(key => key !== group.key) : [...current, group.key])}>{expanded ? "只显示前 5 条" : `展开余下 ${group.records.length - RECORD_GROUP_PREVIEW} 条`}</button>}
            </div>}
          </section>;
        })}
        {!loading && !error && !filtered.length && <Text c="dimmed" className="workspace-record-empty">没有匹配的运行记录。</Text>}
      </Stack>
    </section>
    {detailVisible && <div
      className="workspace-file-resizer"
      role="separator"
      tabIndex={0}
      style={{ position: "absolute", left: fittedListWidth - WORKSPACE_RESIZER_WIDTH / 2, top: 0, bottom: 0, width: WORKSPACE_RESIZER_WIDTH }}
      aria-label="拖动调整运行记录列表宽度，双击恢复默认宽度"
      aria-orientation="vertical"
      aria-valuemin={NAVIGATION_MIN_WIDTH}
      aria-valuemax={NAVIGATION_MAX_WIDTH}
      aria-valuenow={fittedListWidth}
      title={`拖动调整列表宽度，双击恢复 ${NAVIGATION_DEFAULT_WIDTH}px`}
      onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); resizeOrigin.current = { x: event.clientX, width: fittedListWidth }; setResizing(true); }}
      onPointerMove={resize}
      onPointerUp={stop}
      onPointerCancel={stop}
      onDoubleClick={() => setSidebarWidth(NAVIGATION_DEFAULT_WIDTH)}
      onKeyDown={event => { const next = event.key === "Home" ? NAVIGATION_MIN_WIDTH : event.key === "End" ? NAVIGATION_MAX_WIDTH : event.key === "ArrowLeft" ? fittedListWidth - 20 : event.key === "ArrowRight" ? fittedListWidth + 20 : undefined; if (next !== undefined) { event.preventDefault(); setSidebarWidth(clampNavigationWidth(next)); } }}
    />}
    {detailVisible && (selected ? <ActivityRecordDetail client={client} record={selected} state={detail} onOpenConversation={onOpenConversation} onOpenAttachment={openAttachment} previewToggle={attachmentPreviewVisible ? undefined : attachmentToggle}/>
      : <aside className="workspace-record-detail-column workspace-record-detail-empty" aria-label="记录详情面板"><Text c="dimmed" size="sm">从左侧选择一条记录查看详情。</Text></aside>)}
    {previewInGrid && <div
      className="workspace-file-resizer"
      role="separator"
      tabIndex={0}
      style={{ position: "absolute", right: fittedPreviewWidth - WORKSPACE_RESIZER_WIDTH / 2, top: 0, bottom: 0, width: WORKSPACE_RESIZER_WIDTH }}
      aria-label="拖动调整附件预览宽度，双击恢复默认宽度"
      aria-orientation="vertical"
      aria-valuemin={FILE_PREVIEW_MIN_WIDTH}
      aria-valuemax={FILE_PREVIEW_MAX_WIDTH}
      aria-valuenow={fittedPreviewWidth}
      title={`拖动调整预览宽度，双击恢复 ${FILE_PREVIEW_DEFAULT_WIDTH}px`}
      onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); previewResizeOrigin.current = { x: event.clientX, width: fittedPreviewWidth }; setResizingPreview(true); }}
      onPointerMove={resizePreview}
      onPointerUp={stopPreviewResize}
      onPointerCancel={stopPreviewResize}
      onDoubleClick={() => setPreviewWidth(FILE_PREVIEW_DEFAULT_WIDTH)}
      onKeyDown={event => { const next = event.key === "Home" ? FILE_PREVIEW_MIN_WIDTH : event.key === "End" ? FILE_PREVIEW_MAX_WIDTH : event.key === "ArrowLeft" ? fittedPreviewWidth + 20 : event.key === "ArrowRight" ? fittedPreviewWidth - 20 : undefined; if (next !== undefined) { event.preventDefault(); setPreviewWidth(clampFilePreviewWidth(next)); } }}
    />}
    {attachmentPreviewVisible && <RecordAttachmentPreviewPanel client={client} headerAction={attachmentToggle} tabs={attachmentTabs} activeKey={activeTabKey} onActivate={setActiveAttachmentKey} onClose={closeAttachmentTab}/>}
    <Modal opened={!!pendingDelete} onClose={() => { if (!deleteBusy) setPendingDelete(undefined); }} title="删除运行记录" centered size="sm">
      <Stack gap="md">
        <Text size="sm">确定删除「{pendingDelete ? recordTitle(pendingDelete) : ""}」？这条记录的执行状态、输出和相关产物会一并删除，无法恢复。</Text>
        {deleteError && <Alert color="red">{deleteError}</Alert>}
        <Group justify="flex-end"><Button variant="default" disabled={deleteBusy} onClick={() => setPendingDelete(undefined)}>取消</Button><Button color="red" loading={deleteBusy} onClick={() => void confirmDelete()}>删除</Button></Group>
      </Stack>
    </Modal>
  </div>;
}

/** Loading/error states keep the same title/status headline as CallSummary and RunSummary, so the first paint never jumps into the loaded layout. */
function PendingSummary({ record, action }: { record: ActivityRecordView; action?: ReactNode }) {
  const title = recordTitle(record);
  if (record.kind === "call") return <section className="call-summary">
    <dl className="call-summary-headline">
      <div className="call-summary-title"><dt>标题</dt><dd title={title}>{title || "—"}</dd></div>
      <div className="call-summary-actions">
        {action}
      </div>
    </dl>
  </section>;
  return <section className="run-summary">
    <dl className="run-summary-headline">
      <div className="run-summary-title"><dt>标题</dt><dd title={title}>{title || "—"}</dd></div>
      <div className="run-summary-actions">
        {action}
      </div>
    </dl>
  </section>;
}

export function ActivityRecordDetail({ client, record, state, onOpenConversation, onOpenAttachment, previewToggle }: {
  client: StudioApiClient;
  record: ActivityRecordView;
  state: DetailState;
  onOpenConversation: (workspaceId: string, conversationId: string) => void;
  /** Opens the attachment in the right-side preview column instead of a modal. */
  onOpenAttachment?: (record: AttachmentRecordRef, attachment: CallAttachmentMeta) => void;
  /** Attachment preview toggle rendered in the detail header while the preview column is closed. */
  previewToggle?: ReactNode;
}) {
  const conversationAction = record.conversationId
    ? <Button size="compact-xs" variant="light" onClick={() => onOpenConversation(record.workspaceId, record.conversationId!)}>关联会话</Button>
    : undefined;
  const action = conversationAction || previewToggle ? <>{conversationAction}{previewToggle}</> : undefined;
  const catalog = useDetailCatalog(client);
  return <aside className="workspace-record-detail-column" aria-label="运行记录详情">
    <DetailCatalogContext.Provider value={catalog}>
      <div className="workspace-record-detail-body">
        {state.status === "loading" && <>
          <PendingSummary record={record} action={action}/>
          <Group className="workspace-record-detail-loading"><Loader size="sm"/><Text size="sm">读取详情…</Text></Group>
        </>}
        {state.status === "error" && <>
          <PendingSummary record={record} action={action}/>
          <Alert color="red">{state.message}</Alert>
        </>}
        {state.status === "ready" && state.refreshError && <Alert color="red" role="alert">刷新详情失败：{state.refreshError}</Alert>}
        {state.status === "ready" && state.modern && <ModernRecordDetail client={client} record={record} detail={state.modern} action={action} onOpenAttachment={onOpenAttachment}/>}
      </div>
    </DetailCatalogContext.Provider>
  </aside>;
}

type MetricItem = [label: string, value: string, span?: number, tone?: MetricTone, nowrap?: boolean];

function exitCodeTone(value: string): MetricTone {
  if (value === "0") return "success";
  if (!value || value === "未记录") return "muted";
  return "danger";
}

function tokenTone(value: string): MetricTone {
  if (!value) return "muted";
  if (/部分覆盖/.test(value)) return "warning";
  if (/未知/.test(value)) return "muted";
  return "info";
}

type CallSummaryProps = {
  title: string;
  statusText: string;
  statusTone: StatusTone;
  agent: string;
  cliTool?: string;
  model: string;
  workspace: string;
  attachmentCount?: number;
  startedAt: string;
  completedAt: string;
  duration: string;
  resultStatus?: string;
  resultStatusTone?: MetricTone;
  tokensIn?: number | null;
  tokensOut?: number | null;
  error?: { text: string; tone: MetricTone };
  overviewRows: Array<{ label: string; text: string }>;
  overviewBadge?: string;
  action?: ReactNode;
  more: MetricItem[];
};

function CallSummary({ title, statusText, statusTone, agent, cliTool, model, workspace, attachmentCount = 0, startedAt, completedAt, duration, resultStatus, resultStatusTone, tokensIn, tokensOut, error, overviewRows, overviewBadge, action, more }: CallSummaryProps) {
  const value = (text: string | undefined) => text?.trim() || "—";
  const tokenText = (count: number | null | undefined) => count == null ? "—" : `${formatTokens(count)} Token`;
  const tokenTitle = (count: number | null | undefined) => count == null ? undefined : tokenNumber.format(count);
  return <section className="call-summary">
    <dl className="call-summary-headline">
      <div className="call-summary-title"><dt>标题</dt><dd title={title}>{value(title)}</dd></div>
      <div className="call-summary-actions">
        <div className="call-summary-status"><dt>状态</dt><dd title={statusText} data-tone={statusTone}>{statusText}</dd></div>
        {action}
      </div>
    </dl>
    <div className="call-summary-facts">
      <dl className="call-summary-row">
        <div><dt>Agent</dt><dd>{value(agent)}</dd></div>
        <div><dt>CLI 工具</dt><dd>{value(cliTool)}</dd></div>
        <div className="is-model"><dt>模型</dt><dd>{value(model)}</dd></div>
        <div className="is-wide"><dt>工作空间</dt><dd title={workspace || undefined}>{value(workspace)}</dd></div>
        {attachmentCount > 0 && <div className="call-summary-attachments"><dt>附件</dt><dd>{attachmentCount} 个</dd></div>}
        <div className="call-summary-result"><dd data-tone={resultStatusTone}>{value(resultStatus)}</dd></div>
      </dl>
      <dl className="call-summary-row">
        <div><dt>开始</dt><dd>{value(startedAt)}</dd></div>
        <div><dt>完成</dt><dd>{value(completedAt)}</dd></div>
        <div className="is-duration"><dt>耗时</dt><dd>{value(duration)}</dd></div>
        <div><dt>输入</dt><dd title={tokenTitle(tokensIn)}>{tokenText(tokensIn)}</dd></div>
        <div><dt>输出</dt><dd title={tokenTitle(tokensOut)}>{tokenText(tokensOut)}</dd></div>
        <div className="call-summary-more-slot"><CallSummaryMore items={more}/></div>
      </dl>
      <DetailBrief ariaLabel="调用概览" rows={overviewRows} badge={overviewBadge}/>
    </div>
    {error?.text && <dl className="call-summary-error" role="alert"><div><dt>错误</dt><dd title={error.text} data-tone={error.tone}>{error.text}</dd></div></dl>}
  </section>;
}

function CallSummaryMore({ items }: { items: MetricItem[] }) {
  const [opened, setOpened] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!opened) return;
    const close = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpened(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpened(false); };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", escape); };
  }, [opened]);
  const visible = items.filter(([, text]) => typeof text === "string" && text.length > 0);
  if (!visible.length) return null;
  return <div className="call-summary-more" ref={root}>
    <button type="button" className="call-summary-more-trigger" aria-expanded={opened} onClick={() => setOpened(value => !value)}>
      更多信息
    </button>
    <div className={`call-summary-more-popover${opened ? " is-open" : ""}`} role="dialog" aria-label="更多信息" aria-hidden={!opened}>
      <strong>更多信息</strong>
      <dl className="call-summary-more-list">
        {visible.map(([label, text, , tone, nowrap]) => <div key={label}>
          <dt>{label}</dt>
          <dd title={text} data-tone={tone} className={nowrap ? "is-nowrap" : undefined}>{text}</dd>
        </div>)}
      </dl>
    </div>
  </div>;
}

function stageNodeLabel(node: { id: string; type: string }): string {
  const baseLabel = workflowStageLabel(node.type);
  const suffix = /^(.+)_(\d+)$/.exec(node.id);
  return suffix && node.id !== node.type ? `${baseLabel} · 第 ${suffix[2]} 次` : baseLabel;
}

type DetailBriefProps = { ariaLabel: string; rows: Array<{ label: string; text: string }>; title?: string; badge?: string; panel?: boolean };

function DetailBrief({ ariaLabel, rows, title, badge, panel }: DetailBriefProps) {
  if (!rows.length) return null;
  return <section className={`wsc-run-brief${panel ? " is-panel" : ""}`} aria-label={ariaLabel}>
    {title || badge ? <div className={`wsc-run-brief-head${panel || (!title && badge) ? " is-panel" : ""}`}>
      {title ? <h3>{title}</h3> : null}
      {badge ? <span className="wsc-run-brief-badges">
        <span className="wsc-run-brief-badge">{badge}</span>
      </span> : null}
    </div> : null}
    <dl className="wsc-run-brief-rows">
      {rows.map(row => <div key={row.label}><dt>{row.label}</dt><dd title={row.text}>{row.text}</dd></div>)}
    </dl>
  </section>;
}

type SummaryFallback = { task?: string; process?: string; outcome?: string };

function clipSummaryField(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

function summaryRows(summary: ModernActivitySummary | undefined, fallback: SummaryFallback): Array<{ label: string; text: string }> {
  const valid = summary && summary.version === 1 ? summary : undefined;
  const field = (value: unknown, max: number) => typeof value === "string" ? clipSummaryField(value, max) : "";
  const task = field(valid?.task, 100) || clipSummaryField(fallback.task ?? "", 100) || "未记录任务";
  const process = field(valid?.process, 200) || clipSummaryField(fallback.process ?? "", 200) || "未记录执行过程";
  const outcome = field(valid?.outcome, 300) || clipSummaryField(fallback.outcome ?? "", 300) || "暂无结果";
  return [
    { label: "任务", text: task },
    { label: "过程", text: process },
    { label: "结果", text: outcome },
  ];
}

function callOutcomeFallback(status: string, errorText = ""): string {
  if (status === "success") return "已完成，详见输出";
  if (status === "timeout") return "未产出：执行超时";
  if (status === "aborted") return "未产出：执行中止";
  if (status === "stale") return "未产出：执行中断（心跳超时）";
  if (status === "failed") return errorText ? `未产出：${errorText}` : "未产出：执行失败";
  if (status === "running" || status === "starting") return "执行中";
  if (status === "not_spawned") return "未启动";
  return "暂无结果";
}

function callSummaryFallback(title: string, call: { duration_ms?: number | null; exit_code?: number | null } | undefined, status: string, errorText = ""): SummaryFallback {
  const facts: string[] = [];
  if (call?.duration_ms != null) facts.push(`耗时 ${formatDurationMs(call.duration_ms)}`);
  if (call?.exit_code != null) facts.push(`退出码 ${call.exit_code}`);
  return {
    task: title || "独立调用",
    process: facts.join("，") || (status === "running" || status === "starting" ? "执行中" : "未记录执行过程"),
    outcome: callOutcomeFallback(status, errorText),
  };
}

function runOutcomeFallback(status: string, lastOutcome = ""): string {
  if (status === "completed") return lastOutcome || "已完成，详见各阶段产物";
  if (status === "failed" || status === "timed_out") return `未完成：${recordStatusLabel("run", status)}`;
  if (status === "running") return "执行中";
  if (status === "awaiting_current") return "等待确认";
  if (status === "pending" || status === "planned") return "尚未开始";
  if (status === "aborted") return "已中止";
  return "暂无结果";
}

function runSummaryFallback(input: { title: string; status: string; progress?: RunProgress; lastOutcome?: string }): SummaryFallback {
  const process = input.progress?.total ? `阶段进度 ${input.progress.completed}/${input.progress.total}` : input.status === "running" ? "执行中" : "";
  return {
    task: input.title || "工作流运行",
    process: process || "未记录执行过程",
    outcome: runOutcomeFallback(input.status, input.lastOutcome ?? ""),
  };
}

function stageResultOf<T>(
  status: { stage_results?: Record<string, T | undefined>; stage_summaries?: Record<string, T[] | undefined> },
  nodeId: string,
): T | undefined {
  const direct = status.stage_results?.[nodeId];
  if (direct !== undefined) return direct;
  const members = status.stage_summaries?.[nodeId];
  return Array.isArray(members) && members.length === 1 ? members[0] : undefined;
}

function validStageSummary(value: unknown): ModernActivitySummary | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const summary = value as Record<string, unknown>;
  if (summary.version !== 1 || summary.source !== "stage") return undefined;
  const task = clipSummaryField(typeof summary.task === "string" ? summary.task : "", 100);
  const outcome = clipSummaryField(typeof summary.outcome === "string" ? summary.outcome : "", 300);
  if (!task || !outcome) return undefined;
  const process = clipSummaryField(typeof summary.process === "string" ? summary.process : "", 200);
  const agentValue = summary.agent_id;
  if (agentValue !== undefined && agentValue !== null && typeof agentValue !== "string") return undefined;
  const agentId = typeof agentValue === "string" ? agentValue.trim() : "";
  const originValue = summary.origin;
  if (originValue !== undefined && typeof originValue !== "string") return undefined;
  const origin = typeof originValue === "string" ? originValue.trim() : "";
  const statusValue = summary.status;
  if (statusValue !== undefined && typeof statusValue !== "string") return undefined;
  const status = typeof statusValue === "string" ? statusValue.trim() : "";
  const laneValue = summary.lane_id;
  if (laneValue !== undefined && typeof laneValue !== "string") return undefined;
  const laneId = typeof laneValue === "string" ? laneValue.trim() : "";
  const attemptValue = summary.attempt;
  if (attemptValue !== undefined && (!Number.isInteger(attemptValue) || (attemptValue as number) < 1)) return undefined;
  return {
    version: 1, task, outcome, process, source: "stage",
    ...(agentId ? { agent_id: agentId } : {}),
    ...(origin ? { origin } : {}),
    ...(status ? { status } : {}),
    ...(laneId ? { lane_id: laneId } : {}),
    ...(typeof attemptValue === "number" ? { attempt: attemptValue } : {}),
  };
}

function validStageSummaries(value: unknown): ModernActivitySummary[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => {
    const summary = validStageSummary(item);
    return summary ? [summary] : [];
  });
}

export function formatAgentLabel(agentId: string, labels: Record<string, string> = {}): string {
  const label = labels[agentId]?.trim();
  return label && label !== agentId ? label : agentId;
}

export function formatAgentDisplayName(agentId: string, labels: Record<string, string> = {}): string {
  const label = formatAgentLabel(agentId, labels);
  return label !== agentId ? `${label} (${agentId})` : agentId;
}

function formatStageAgentName(agentId: string, labels: Record<string, string> = {}): string {
  return agentId === "current" ? "主 Agent" : formatAgentDisplayName(agentId, labels);
}

export function formatWorkflowDisplayName(workflowId: string | undefined, names: Record<string, string> = {}): string {
  return workflowId ? names[workflowId]?.trim() ?? "" : "";
}

function formatStageAgents(value: string, labels: Record<string, string> = {}): string {
  return value.split("、").map(part => part.trim()).filter(Boolean).map(agentId => formatStageAgentName(agentId, labels)).join("、");
}

type RunParticipant = { id: string; label: string; title: string };

function runParticipantIds(
  nodes: Array<{ id: string }>,
  assignments: Record<string, string[]> | undefined,
  attempts: Record<string, ModernStageAttempt[]> | undefined,
  summaries?: Record<string, ModernActivitySummary[]>,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | undefined) => {
    const id = value?.trim();
    if (id && !seen.has(id)) { seen.add(id); ids.push(id); }
  };
  for (const node of nodes) {
    for (const agent of assignments?.[node.id] ?? []) add(agent);
    for (const attempt of attempts?.[node.id] ?? []) {
      if (attempt.lane_id?.endsWith(":stage-summary") || attempt.lane_id?.endsWith(":synthesis")) continue;
      add(attempt.actual_agent || attempt.primary_agent);
    }
    for (const summary of summaries?.[node.id] ?? []) add(summary.agent_id ?? undefined);
  }
  return ids;
}

function runParticipants(ids: string[], labels: Record<string, string>): RunParticipant[] {
  const ordered = ids.includes("current") ? ["current", ...ids.filter(id => id !== "current")] : ids;
  return ordered.map(id => id === "current"
    ? { id, label: "主 Agent", title: "current（入口 Agent）" }
    : { id, label: formatAgentLabel(id, labels), title: formatAgentDisplayName(id, labels) });
}

type DetailCatalog = { agents: Record<string, string>; workflows: Record<string, string> };
const DetailCatalogContext = createContext<DetailCatalog>({ agents: {}, workflows: {} });

function useDetailCatalog(client: StudioApiClient): DetailCatalog {
  const [catalog, setCatalog] = useState<DetailCatalog>({ agents: {}, workflows: {} });
  useEffect(() => {
    let live = true;
    void loadStudioCatalog(client).then(value => {
      if (!live) return;
      const agents: Record<string, string> = {}, workflows: Record<string, string> = {};
      for (const agent of value.agents) if (agent.id && agent.label) agents[agent.id] = agent.label;
      for (const workflow of value.workflows) if (workflow.workflowId && workflow.name) workflows[workflow.workflowId] = workflow.name;
      setCatalog({ agents, workflows });
    }).catch(() => {});
    return () => { live = false; };
  }, [client]);
  return catalog;
}

type RunSummaryProps = {
  title: string;
  statusText: string;
  statusTone: StatusTone;
  progress?: RunProgress;
  currentStage?: string;
  nextStage?: string;
  workspace?: string;
  attachmentCount?: number;
  userGate?: boolean;
  verdict?: { text: string; tone: MetricTone; title?: string };
  createdAt?: string;
  updatedAt?: string;
  duration?: string;
  participants?: RunParticipant[];
  tokens?: RunTokenFacts;
  action?: ReactNode;
  overviewRows: Array<{ label: string; text: string }>;
  more: MetricItem[];
};

/** Run headline mirrors CallSummary: identity and outcome first, execution facts second, metadata in More. */
function RunSummary({ title, statusText, statusTone: tone, progress, currentStage, nextStage, workspace, attachmentCount = 0, userGate, verdict, createdAt, updatedAt, duration, participants, tokens, action, overviewRows, more }: RunSummaryProps) {
  const percent = progress && progress.total > 0 ? Math.min(100, Math.round(progress.completed / progress.total * 100)) : 0;
  const hasPrimary = !!progress?.text || !!currentStage || !!nextStage || !!workspace || !!attachmentCount || !!userGate || !!verdict;
  const hasSecondary = !!createdAt || !!updatedAt || !!duration || !!tokens?.note || tokens?.input !== undefined || tokens?.output !== undefined || more.some(([, value]) => typeof value === "string" && value.length > 0);
  return <section className="run-summary">
    <dl className="run-summary-headline">
      <div className="run-summary-title"><dt>标题</dt><dd title={title || undefined}>{title || "—"}</dd></div>
      <div className="run-summary-actions">
        <div className="run-summary-status"><dt>运行状态</dt><dd title={statusText} data-tone={tone}>{statusText}</dd></div>
        {action}
      </div>
    </dl>
    <div className="run-summary-facts">
      {hasPrimary && <dl className="run-facts-row">
        {currentStage && <div><dt>当前阶段</dt><dd title={currentStage}>{currentStage}</dd></div>}
        {nextStage && <div><dt>下一阶段</dt><dd title={nextStage} data-tone={nextStage === "无" ? "muted" : undefined}>{nextStage}</dd></div>}
        {userGate && <div><dt>用户门禁</dt><dd data-tone="info">启用</dd></div>}
        {verdict && <div><dt>发布结论</dt><dd title={verdict.title ?? verdict.text} data-tone={verdict.tone}>{verdict.text}</dd></div>}
        {progress?.text && <div className="run-summary-progress"><dt>阶段进度</dt><dd title={progress.text} data-tone={progress.tone}>{progress.text}<span className="run-progress-track" aria-hidden="true"><span style={{ width: `${percent}%` }}/></span></dd></div>}
        {workspace && <div><dt>工作空间</dt><dd title={workspace}>{workspace}</dd></div>}
        {attachmentCount > 0 && <div><dt>附件</dt><dd>{attachmentCount} 个</dd></div>}
      </dl>}
      {!!participants?.length && <dl className="run-facts-row run-facts-members">
        <div>
          <dt>成员</dt>
          <dd>{participants.map(item => <span className="run-participant" key={item.id} title={item.title}>{item.label}</span>)}</dd>
        </div>
      </dl>}
      {hasSecondary && <dl className="run-facts-row run-facts-meta">
        {createdAt && <div><dt>创建</dt><dd>{createdAt}</dd></div>}
        {updatedAt && <div><dt>更新</dt><dd>{updatedAt}</dd></div>}
        {duration && <div className="is-duration"><dt>耗时</dt><dd>{duration}</dd></div>}
        {tokens?.input !== undefined && <div><dt>输入</dt><dd title={tokenNumber.format(tokens.input)}>{formatTokens(tokens.input)} Token</dd></div>}
        {tokens?.output !== undefined && <div><dt>输出</dt><dd title={tokenNumber.format(tokens.output)}>{formatTokens(tokens.output)} Token</dd></div>}
        {tokens?.note && <div><dt>Token</dt><dd data-tone={tokens.partial ? "warning" : "muted"}>{tokens.note}</dd></div>}
        <div className="run-summary-more-slot"><CallSummaryMore items={more}/></div>
      </dl>}
      <DetailBrief panel ariaLabel="运行概览" rows={overviewRows}/>
    </div>
  </section>;
}

function stageStatusGlyph(status: string): string {
  if (status === "completed") return "✓";
  if (status === "failed" || status === "timed_out") return "✕";
  if (status === "running") return "●";
  if (status === "needs_decision" || status === "handoff_ready") return "!";
  if (status === "skipped") return "–";
  return "○";
}

function defaultStageSelection(nodes: Array<{ id: string; type: string }>): string | undefined {
  return nodes[0]?.id;
}

type StageView = {
  id: string; label: string; purpose: string; summaries: ModernActivitySummary[]; result?: ModernActivitySummary; state: string; tone: StatusTone; timing?: ModernStageTiming; attempts: ModernStageAttempt[];
  agents: string; agentCount: number; participants: RunParticipant[]; memberCount?: number; attemptCount: number; startedAt?: string; endedAt?: string; durationText: string;
  artifacts: RunArtifactItem[]; events: StudioRunEvent[]; recentEvents: StudioRunEvent[];
};

type RunArtifactLoader = (item: RunArtifactItem) => Promise<{ content: string; truncated?: boolean; path?: string; size?: number }>;

type StageMemberEntry = { key: string; agent?: string; attempt?: number; status?: string; startedAt?: string; card: ReactNode };
type StageMemberTab = { key: string; label: string; status?: string; tone: StatusTone; card: ReactNode };

type StageArtifactPreviewState = {
  status: "loading" | "ready" | "error";
  key: string;
  item: RunArtifactItem;
  content?: string;
  truncated?: boolean;
  path?: string;
  size?: number;
  message?: string;
};

type RunSectionNavigation = {
  openArtifact: (key: string) => void;
  openLogs: () => void;
  artifactTarget?: { key: string; seq: number };
};

const RunSectionNavigationContext = createContext<RunSectionNavigation | undefined>(undefined);

function StageArtifactDrawer({ state, stageArtifacts, stageLabel, onSelect, onClose, onOpenAll }: {
  state: StageArtifactPreviewState | null;
  stageArtifacts: RunArtifactItem[];
  stageLabel: string;
  onSelect: (item: RunArtifactItem) => void;
  onClose: () => void;
  onOpenAll?: (item: RunArtifactItem) => void;
}) {
  const item = state?.item;
  const { agents: agentLabels } = useContext(DetailCatalogContext);
  const caption = item ? [artifactCaption(item, agentLabels), state?.path ?? item.path, state?.truncated ? "已截断" : ""].filter(Boolean).join(" · ") : "";
  return <Drawer
    opened={!!state}
    onClose={onClose}
    position="right"
    size="min(880px, 100vw)"
    withCloseButton={false}
    padding={0}
    zIndex={300}
    classNames={{ content: "stage-artifact-drawer-content", body: "stage-artifact-drawer-body-slot", overlay: "stage-artifact-drawer-overlay" }}
  >
    {state && item && <div className="stage-artifact-drawer">
      <header className="stage-artifact-drawer-head">
        <div className="stage-artifact-drawer-title">
          <strong title={item.name}>{item.name}</strong>
          <span title={caption}>{caption}</span>
        </div>
        <button type="button" className="stage-artifact-drawer-close" onClick={onClose} aria-label="关闭产物预览">关闭</button>
      </header>
      {stageArtifacts.length > 1 && <div className="stage-artifact-drawer-switch" role="group" aria-label="同阶段产物">
        {stageArtifacts.map(artifact => <button
          type="button"
          key={artifact.key}
          className={artifact.key === state.key ? "is-active" : ""}
          aria-pressed={artifact.key === state.key}
          title={artifact.path}
          onClick={() => onSelect(artifact)}
        >{artifact.name}</button>)}
      </div>}
      <div className="stage-artifact-drawer-body">
        {state.status === "loading" && <div className="wsc-stage-artifact-state"><Loader size="xs"/><span>读取产物…</span></div>}
        {state.status === "error" && <div className="wsc-stage-artifact-state is-error" role="alert">
          <span>{state.message ?? "无法读取该产物。"}</span>
          <button type="button" className="wsc-stage-link-button" onClick={() => onSelect(item)}>重试</button>
        </div>}
        {state.status === "ready" && <ArtifactBlock bare title={item.name} path={state.path ?? item.path} content={state.content ?? ""} truncated={state.truncated} emptyText="产物为空。" size={state.size}/>}
      </div>
      {onOpenAll && <footer className="stage-artifact-drawer-foot">
        <span className="stage-artifact-drawer-stage">{stageLabel}</span>
        <button type="button" className="stage-artifact-drawer-open-all" onClick={() => onOpenAll(item)}>在全部产物中查看</button>
      </footer>}
    </div>}
  </Drawer>;
}

type StageAttemptFacts = {
  key: string; agent: string; attempt?: number; laneId?: string; laneAttempt?: number; status?: string; startedAt?: string; completedAt?: string; durationText: string; exitCode?: number | null; usageText: string;
  laneMode?: string; permitWaitMs?: number;
};

function laneModeForAttempt(stageModes: Record<string, Record<string, string>> | undefined, stageId: string, attempt: ModernStageAttempt): string | undefined {
  const lanes = stageModes?.[stageId];
  if (!lanes) return undefined;
  for (const agent of [attempt.actual_agent, attempt.primary_agent, attempt.lane_id]) {
    if (agent && lanes[agent]) return lanes[agent];
  }
  return undefined;
}

function stageAttemptFacts(attempt: ModernStageAttempt, index: number, laneMode?: string): StageAttemptFacts {
  const agent = attempt.actual_agent || attempt.primary_agent || attempt.lane_id || "—";
  const startedAt = attempt.started_at ? Date.parse(attempt.started_at) : NaN;
  const completedAt = attempt.completed_at ? Date.parse(attempt.completed_at) : NaN;
  const duration = Number.isFinite(startedAt) && Number.isFinite(completedAt) ? completedAt - startedAt : undefined;
  const inputTotal = attempt.usage?.input_total;
  const outputTotal = attempt.usage?.output_total;
  return {
    key: attempt.lane_id ? `${attempt.lane_id}:${attempt.attempt ?? index}` : String(index),
    agent,
    attempt: attempt.attempt,
    laneId: attempt.lane_id,
    laneAttempt: attempt.lane_attempt,
    status: attempt.status,
    startedAt: attempt.started_at,
    completedAt: attempt.completed_at,
    durationText: duration !== undefined && duration >= 0 ? formatDurationMs(duration) : "",
    exitCode: attempt.exit_code,
    usageText: typeof inputTotal === "number" && typeof outputTotal === "number"
      ? `输入 ${formatTokens(inputTotal)} Token\u00a0\u00a0输出 ${formatTokens(outputTotal)} Token`
      : "",
    laneMode,
    permitWaitMs: attempt.permit_wait_ms,
  };
}

function StageAttemptFactsLine({ facts, agentLabels, showAgent }: { facts: StageAttemptFacts; agentLabels: Record<string, string>; showAgent: boolean }) {
  const started = facts.startedAt ? formatLocalTime(facts.startedAt) : "";
  const ended = facts.completedAt ? formatLocalTime(facts.completedAt) : "";
  const timeRange = started && ended ? `${started} – ${ended}` : started || ended;
  const timeTitle = [facts.startedAt, facts.completedAt].filter(Boolean).map(value => formatLocalDateTime(value!)).join(" – ");
  return <div className="run-stage-attempt">
    {showAgent && <code className="run-stage-attempt-agent" title={facts.agent}>{formatStageAgentName(facts.agent, agentLabels)}</code>}
    {facts.laneMode && <span className="run-stage-attempt-mode" data-mode={facts.laneMode} title={facts.laneMode === "read" ? "共享只读许可，可与其他只读 lane 并行" : "独占写入许可，与其他 lane 串行"}>{facts.laneMode === "read" ? "只读并行" : "独占写入"}</span>}
    {facts.attempt && facts.attempt > 1 && <span>第 {facts.attempt} 次尝试</span>}
    {timeRange && <span className="run-stage-attempt-time" title={timeTitle}>时间 {timeRange}</span>}
    {facts.durationText && <span className="run-stage-attempt-time">耗时 {facts.durationText}</span>}
    {facts.usageText && <span className="run-stage-attempt-usage">{facts.usageText}</span>}
    {facts.status && <span className="run-stage-attempt-state" data-tone={statusTone(facts.status)}>{stageStatusLabel(facts.status)}</span>}
  </div>;
}

function stageAttemptProcess(facts: StageAttemptFacts | undefined): string {
  if (!facts) return "";
  return [
    facts.status ? stageStatusLabel(facts.status) : "",
    facts.attempt && facts.attempt > 1 ? `第 ${facts.attempt} 次尝试` : "",
    facts.durationText ? `耗时 ${facts.durationText}` : "",
    facts.exitCode !== null && facts.exitCode !== undefined ? `退出码 ${facts.exitCode}` : "",
  ].filter(Boolean).join("，");
}

function stageAttemptOutcome(status: string | undefined, exitCode?: number | null): string {
  if (status === "completed") return "已完成，详见产物";
  if (status === "failed") return typeof exitCode === "number" ? `未产出：退出码 ${exitCode}` : "未产出：执行失败";
  if (status === "timed_out") return "未产出：执行超时";
  if (status === "running") return "执行中";
  if (status === "skipped") return "已跳过";
  return "暂无结果";
}

/** An attempt without a stage summary still renders as the same module card with task/process/outcome rows. */
function StageAttemptCard({ facts, agentLabels, purpose }: { facts: StageAttemptFacts; agentLabels: Record<string, string>; purpose: string }) {
  const rows = summaryRows(undefined, {
    task: purpose,
    process: stageAttemptProcess(facts),
    outcome: stageAttemptOutcome(facts.status, facts.exitCode),
  });
  return <div className="wsc-stage-summary is-attempt">
    <div className="wsc-stage-summary-head">
      <span className="wsc-stage-summary-agent">{formatStageAgentName(facts.agent, agentLabels)}</span>
      <StageAttemptFactsLine facts={facts} agentLabels={agentLabels} showAgent={false}/>
    </div>
    <dl className="wsc-stage-summary-rows">
      {rows.map(row => <div key={row.label}><dt>{row.label}</dt><dd>{row.text}</dd></div>)}
    </dl>
  </div>;
}

/** A stage summary card; its task/process/outcome rows are always shown. */
function StageSummaryCard({ summary, facts, agentLabels, purpose }: { summary: ModernActivitySummary; facts?: StageAttemptFacts; agentLabels: Record<string, string>; purpose: string }) {
  const rows = summaryRows(summary, {
    task: purpose,
    process: stageAttemptProcess(facts),
    outcome: facts ? stageAttemptOutcome(facts.status, facts.exitCode) : "",
  });
  return <div className="wsc-stage-summary">
    <div className="wsc-stage-summary-head">
      {summary.agent_id && <span className="wsc-stage-summary-agent">{formatStageAgentName(summary.agent_id, agentLabels)}</span>}
      {facts && <StageAttemptFactsLine facts={facts} agentLabels={agentLabels} showAgent={!summary.agent_id}/>}
    </div>
    <dl className="wsc-stage-summary-rows">
      {rows.map(row => <div key={row.label}><dt>{row.label}</dt><dd>{row.text}</dd></div>)}
    </dl>
  </div>;
}

/** A member card without a summary or attempt yet; rows fall back to whatever stage facts are available. */
function StageMemberCard({ agent, task, process, outcome, agentLabels }: { agent: string; task: string; process: string; outcome: string; agentLabels: Record<string, string> }) {
  const rows = summaryRows(undefined, { task, process, outcome });
  return <div className="wsc-stage-summary is-member">
    <div className="wsc-stage-summary-head">
      <span className="wsc-stage-summary-agent">{formatStageAgentName(agent, agentLabels)}</span>
    </div>
    <dl className="wsc-stage-summary-rows">
      {rows.map(row => <div key={row.label}><dt>{row.label}</dt><dd>{row.text}</dd></div>)}
    </dl>
  </div>;
}

function RunStageList({ nodes, stageStatus, stageTiming, stageAssignments, stageLaneModes, stageAttempts, stageSummaries, stageResults, artifacts, events, loadArtifact }: {
  nodes: Array<{ id: string; type: string }>;
  stageStatus?: Record<string, string>;
  stageTiming?: Record<string, ModernStageTiming>;
  stageAssignments?: Record<string, string[]>;
  stageLaneModes?: Record<string, Record<string, string>>;
  stageAttempts?: Record<string, ModernStageAttempt[]>;
  stageSummaries?: Record<string, ModernActivitySummary[]>;
  stageResults?: Record<string, ModernActivitySummary>;
  artifacts?: RunArtifactItem[];
  events?: StudioRunEvent[];
  loadArtifact?: RunArtifactLoader;
}) {
  const id = useId();
  const { agents: agentLabels } = useContext(DetailCatalogContext);
  const nav = useContext(RunSectionNavigationContext);
  const nodeKey = nodes.map(node => node.id).join("|");
  const [selectedId, setSelectedId] = useState<string | undefined>(() => defaultStageSelection(nodes) ?? nodes[0]?.id);
  const [selectedMembers, setSelectedMembers] = useState<Record<string, string>>({});
  const stageTabs = useRef(new Map<string, HTMLButtonElement>());
  const memberTabRefs = useRef(new Map<string, HTMLButtonElement>());
  const artifactRequest = useRef(0);
  const [artifactPreview, setArtifactPreview] = useState<StageArtifactPreviewState | null>(null);
  useEffect(() => {
    setSelectedId(current => current && nodes.some(node => node.id === current) ? current : defaultStageSelection(nodes) ?? nodes[0]?.id);
  }, [nodeKey]);
  useEffect(() => {
    artifactRequest.current += 1;
    setArtifactPreview(null);
  }, [selectedId, nodeKey]);
  const openArtifactPreview = async (item: RunArtifactItem) => {
    if (!loadArtifact) return;
    if (artifactPreview?.key === item.key && artifactPreview.status !== "error") return;
    const request = ++artifactRequest.current;
    setArtifactPreview({ status: "loading", key: item.key, item });
    try {
      const result = await loadArtifact(item);
      if (artifactRequest.current !== request) return;
      setArtifactPreview({ status: "ready", key: item.key, item, content: result.content, truncated: result.truncated, path: result.path, size: result.size });
    } catch (error) {
      if (artifactRequest.current !== request) return;
      setArtifactPreview({ status: "error", key: item.key, item, message: normalizeStudioApiError(error).message || "无法读取该产物。" });
    }
  };
  const closeArtifactPreview = () => {
    artifactRequest.current += 1;
    setArtifactPreview(null);
  };
  useEffect(() => {
    if (!selectedId) return;
    stageTabs.current.get(selectedId)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selectedId, nodeKey]);
  const views: StageView[] = nodes.map(node => {
    const state = stageStatus?.[node.id] ?? "pending";
    const timing = stageTiming?.[node.id];
    const attempts = (stageAttempts?.[node.id] ?? []).filter(attempt =>
      attempt.lane_id !== `${node.id}:stage-summary`
      && !(attempt.lane_id === `${node.id}:synthesis` && attempt.status === "completed"));
    const agentList = stageAssignments?.[node.id];
    const attemptAgents = attempts.map(attempt => attempt.actual_agent || attempt.primary_agent || attempt.lane_id).filter((value): value is string => typeof value === "string" && value.length > 0);
    const agents = listText(agentList) || [...new Set(attemptAgents)].join("、");
    const agentCount = Array.isArray(agentList) ? agentList.length : attempts.length;
    const attemptCount = attempts.length > 0 ? attempts.length : (timing?.attempt_count ?? 0);
    const endedAt = timing?.completed_at ?? timing?.failed_at;
    const label = stageNodeLabel(node);
    const suffix = node.id.startsWith(`${node.type}_`) ? Number(node.id.slice(node.type.length + 1)) : 1;
    const occurrence = Number.isInteger(suffix) && suffix > 0 ? suffix : 1;
    const purpose = workflowStageDescription(node.type, occurrence);
    const summaries = validStageSummaries(stageSummaries?.[node.id]);
    const participants = runParticipants(runParticipantIds([node], stageAssignments, stageAttempts, { [node.id]: summaries }), agentLabels);
    const result = validStageSummary(stageResultOf<unknown>(
      { stage_results: stageResults, stage_summaries: stageSummaries },
      node.id,
    ));
    const memberCount = Array.isArray(agentList) && agentList.length > 0 ? agentList.length : undefined;
    const stageEvents = (events ?? []).filter(event => event.stage === node.id)
      .sort((left, right) => (right.timestamp ?? "").localeCompare(left.timestamp ?? ""));
    return {
      id: node.id, label, purpose, summaries, result, state, tone: statusTone(state), timing, attempts, agents, agentCount, participants, memberCount, attemptCount,
      startedAt: timing?.started_at, endedAt, durationText: timing?.duration_ms === undefined ? "" : formatDurationMs(timing.duration_ms),
      artifacts: (artifacts ?? []).filter(item => item.stage === node.id),
      events: stageEvents, recentEvents: stageEvents.slice(0, 10),
    };
  });
  const selectedView = views.find(view => view.id === selectedId) ?? views[0];
  if (!views.length) return null;
  const selectStage = (stageId: string, focus = false) => {
    setSelectedId(stageId);
    const button = stageTabs.current.get(stageId);
    if (focus) button?.focus();
    button?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  };
  const selectMember = (stageId: string, memberKey: string, focus = false) => {
    setSelectedMembers(current => ({ ...current, [stageId]: memberKey }));
    if (focus) memberTabRefs.current.get(`${stageId}:${memberKey}`)?.focus();
  };
  const onStageKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (index + 1) % views.length;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (index - 1 + views.length) % views.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = views.length - 1;
    if (next === undefined) return;
    event.preventDefault();
    selectStage(views[next].id, true);
  };
  const drawerOpen = !!artifactPreview;
  return <>
    <div className="wsc-stage-flow-wrap">
      <div className="wsc-stage-flow-scroll">
        <div className="wsc-stage-flow" role="tablist" aria-label="运行阶段" aria-orientation="horizontal">
          {views.map((view, index) => {
            const selected = view.id === selectedView?.id;
            const buttonId = `${id}-stage-tab-${index}`;
            const panelId = `${id}-stage-panel-${index}`;
            const metaParts = [
              view.attemptCount > 1 ? `${view.attemptCount} 次尝试` : "",
              view.artifacts.length ? `${view.artifacts.length} 个产物` : "暂无产物",
            ].filter(Boolean);
            return <Fragment key={view.id}>
              {index > 0 && <span className="wsc-stage-flow-link" data-link={views[index - 1]?.state === "completed" ? "done" : "pending"} aria-hidden="true"/>}
              <button
                type="button"
                role="tab"
                id={buttonId}
                aria-selected={selected}
                aria-controls={panelId}
                aria-current={view.state === "running" ? "step" : undefined}
                tabIndex={selected ? 0 : -1}
                data-stage-id={view.id}
                data-status={view.state}
                className={`wsc-stage-flow-node${selected ? " is-selected" : ""}`}
                data-tone={view.tone}
                ref={element => {
                  if (element) stageTabs.current.set(view.id, element);
                  else stageTabs.current.delete(view.id);
                }}
                onClick={() => selectStage(view.id)}
                onKeyDown={event => onStageKeyDown(event, index)}
              >
                <span className="wsc-stage-flow-top">
                  <span className="wsc-stage-flow-heading">
                    <span className="wsc-stage-flow-name" title={view.label}>{view.label}</span>
                  </span>
                  {view.durationText && <span className="wsc-stage-flow-duration">{view.durationText}</span>}
                  <span className="wsc-stage-flow-state" data-tone={view.tone}>
                    <span className="wsc-stage-flow-glyph" aria-hidden="true">{stageStatusGlyph(view.state)}</span>{stageStatusLabel(view.state)}
                  </span>
                </span>
                <span className="wsc-stage-flow-meta" title={[view.label, ...metaParts].join(" · ")}>
                  {metaParts.join(" · ")}
                </span>
              </button>
            </Fragment>;
          })}
        </div>
      </div>
      {views.map((view, index) => {
        const started = view.startedAt ? formatLocalTime(view.startedAt) : "";
        const ended = view.endedAt ? formatLocalTime(view.endedAt) : "";
        const timeRange = started && ended ? `${started} – ${ended}` : started || ended;
        const timeTitle = [view.startedAt, view.endedAt].filter(Boolean).map(value => formatLocalDateTime(value!)).join(" – ");
        const agentNames = formatStageAgents(view.agents, agentLabels);
        const showMemberSection = view.summaries.length > 0 || view.attempts.length > 0 || !!agentNames;
        const showAttemptMeta = view.summaries.length === 0 && (view.attemptCount > 1 || view.attempts.length > 1);
        const stageTask = view.purpose || view.result?.task || view.label;
        const stageProcess = [
          view.agentCount > 1 ? `${view.agentCount} 个成员` : "",
          view.attemptCount > 0 ? `尝试 ${view.attemptCount} 次` : "",
          view.durationText ? `耗时 ${view.durationText}` : "",
        ].filter(Boolean).join("，");
        const stageOutcome = view.result?.outcome
          || (view.summaries.length === 1 ? view.summaries[0]?.outcome : "")
          || (view.state === "completed" ? "已完成，详见阶段产物"
            : view.state === "failed" || view.state === "timed_out" ? `未产出：${stageStatusLabel(view.state)}`
              : view.state === "running" ? "执行中" : "尚未开始");
        const stageBriefSummary = view.result ? { ...view.result, task: stageTask } : undefined;
        const stageRows = summaryRows(stageBriefSummary, {
          task: stageTask,
          process: stageProcess,
          outcome: stageOutcome,
        });
        const attemptFacts = view.attempts.map((attempt, attemptIndex) =>
          stageAttemptFacts(attempt, attemptIndex, laneModeForAttempt(stageLaneModes, view.id, attempt)));
        const rawMembers: StageMemberEntry[] = [];
        const matchedAttempts = new Set<number>();
        if (view.summaries.length > 0) {
          view.summaries.forEach((summary, summaryIndex) => {
            let candidates: number[] = [];
            if (summary.lane_id) {
              candidates = attemptFacts.flatMap((item, index) =>
                !matchedAttempts.has(index) && item.laneId === summary.lane_id
                  && (summary.attempt === undefined || item.attempt === summary.attempt) ? [index] : []);
            }
            if (!candidates.length && summary.agent_id) {
              const agentId = summary.agent_id;
              candidates = attemptFacts.flatMap((item, index) =>
                !matchedAttempts.has(index) && (item.agent === agentId || item.agent.startsWith(`${agentId}:`)) ? [index] : []);
            } else if (!summary.agent_id && !candidates.length && attemptFacts.length === 1 && !matchedAttempts.has(0)) {
              candidates = [0];
            }
            const completed = candidates.filter(index => attemptFacts[index]?.status === "completed");
            const attemptIndex = completed.at(-1) ?? candidates.at(-1) ?? -1;
            if (attemptIndex >= 0) matchedAttempts.add(attemptIndex);
            const facts = attemptIndex >= 0 ? attemptFacts[attemptIndex] : undefined;
            rawMembers.push({
              key: `summary:${summary.agent_id ?? "stage"}:${summaryIndex}`,
              agent: summary.agent_id ?? facts?.agent,
              attempt: facts?.attempt ?? summary.attempt,
              status: facts?.status ?? summary.status,
              startedAt: facts?.startedAt ?? summary.generated_at,
              card: <StageSummaryCard summary={summary} facts={facts} purpose={view.purpose || view.label} agentLabels={agentLabels}/>,
            });
          });
        }
        attemptFacts.forEach((facts, index) => {
          if (matchedAttempts.has(index)) return;
          rawMembers.push({
            key: facts.key,
            agent: facts.agent,
            attempt: facts.attempt,
            status: facts.status,
            startedAt: facts.startedAt,
            card: <StageAttemptCard facts={facts} purpose={view.purpose || view.label} agentLabels={agentLabels}/>,
          });
        });
        const memberCovered = (agentId: string) => rawMembers.some(entry =>
          !!entry.agent && (entry.agent === agentId || entry.agent.startsWith(`${agentId}:`)));
        view.participants.forEach(item => {
          if (memberCovered(item.id)) return;
          const pending = view.state === "running" || view.state === "pending" || view.state === "planned";
          rawMembers.push({
            key: `member:${item.id}`,
            agent: item.id,
            status: pending ? "pending" : view.state,
            card: <StageMemberCard
              agent={item.id}
              agentLabels={agentLabels}
              task={stageRows[0]?.text ?? ""}
              process={pending ? "尚未开始" : stageRows[1]?.text ?? ""}
              outcome={pending ? "尚未开始" : stageRows[2]?.text ?? ""}
            />,
          });
        });
        const defaultMemberKey = rawMembers[0]?.key;
        rawMembers.sort((left, right) => {
          const l = left.startedAt ? Date.parse(left.startedAt) : NaN, r = right.startedAt ? Date.parse(right.startedAt) : NaN;
          const lTimed = Number.isFinite(l), rTimed = Number.isFinite(r);
          if (lTimed && rTimed) return l - r;
          if (lTimed !== rTimed) return lTimed ? -1 : 1;
          return 0;
        });
        const memberBaseLabels = rawMembers.map(entry => entry.agent === "current"
          ? "主 Agent"
          : entry.agent ? formatAgentLabel(entry.agent, agentLabels) : "阶段汇总");
        const memberLabelCounts = new Map<string, number>();
        for (const label of memberBaseLabels) memberLabelCounts.set(label, (memberLabelCounts.get(label) ?? 0) + 1);
        const memberTabs: StageMemberTab[] = rawMembers.map((entry, index) => {
          const base = memberBaseLabels[index] ?? "阶段汇总";
          const duplicated = (memberLabelCounts.get(base) ?? 0) > 1;
          const label = duplicated
            ? (entry.attempt !== undefined ? `${base} · 第 ${entry.attempt} 次` : `${base} · ${index + 1}`)
            : base;
          return { key: entry.key, label, status: entry.status, tone: statusTone(entry.status), card: entry.card };
        });
        const activeMemberKey = memberTabs.find(entry => entry.key === selectedMembers[view.id])?.key
          ?? memberTabs.find(entry => entry.key === defaultMemberKey)?.key ?? memberTabs[0]?.key;
        const memberTabBase = `${id}-${view.id}-member`;
        const onMemberTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, memberIndex: number) => {
          let next: number | undefined;
          if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (memberIndex + 1) % memberTabs.length;
          else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (memberIndex - 1 + memberTabs.length) % memberTabs.length;
          else if (event.key === "Home") next = 0;
          else if (event.key === "End") next = memberTabs.length - 1;
          if (next === undefined) return;
          event.preventDefault();
          const target = memberTabs[next];
          if (target) selectMember(view.id, target.key, true);
        };
        return <div
          key={view.id}
          className="wsc-stage-detail"
          role="tabpanel"
          id={`${id}-stage-panel-${index}`}
          aria-labelledby={`${id}-stage-tab-${index}`}
          data-stage-id={view.id}
          hidden={view.id !== selectedView?.id}
        >
          <div className="wsc-stage-detail-head">
            <div className="wsc-stage-detail-title">
              <span className="wsc-stage-detail-name" title={view.label}>{view.label}</span>
            </div>
            <div className="wsc-stage-detail-aside">
              {timeRange && <span className="wsc-stage-detail-time" title={timeTitle}>时间 {timeRange}</span>}
              {view.durationText && <span className="wsc-stage-detail-duration">耗时 {view.durationText}</span>}
              <span className="run-stage-status" data-tone={view.tone}>{stageStatusLabel(view.state)}</span>
            </div>
          </div>
          <dl className="wsc-stage-detail-brief">
            <div><dt>任务</dt><dd className="wsc-stage-detail-purpose">{stageRows[0]?.text}</dd></div>
            <div><dt>过程</dt><dd className="wsc-stage-detail-process">{stageRows[1]?.text}</dd></div>
            <div><dt>结果</dt><dd className="wsc-stage-detail-result">{stageRows[2]?.text}</dd></div>
          </dl>
          {showMemberSection && <section className="wsc-stage-section wsc-stage-members">
            <div className="wsc-stage-section-head">
              <h4>成员</h4>
              {view.memberCount !== undefined && <span>{view.memberCount} 个成员</span>}
            </div>
            <div className="wsc-stage-members-list">
              {memberTabs.length > 0 && <div className="wsc-stage-member-tabs" role="tablist" aria-label="成员" aria-orientation="horizontal">
                {memberTabs.map((entry, memberIndex) => {
                  const selected = entry.key === activeMemberKey;
                  const tabKey = `${view.id}:${entry.key}`;
                  return <button
                    type="button"
                    role="tab"
                    key={entry.key}
                    id={`${memberTabBase}-tab-${memberIndex}`}
                    aria-selected={selected}
                    aria-controls={`${memberTabBase}-panel-${memberIndex}`}
                    tabIndex={selected ? 0 : -1}
                    data-tone={entry.tone}
                    data-status={entry.status || undefined}
                    className={`wsc-stage-member-tab${selected ? " is-active" : ""}`}
                    title={entry.status ? `${entry.label} · ${stageStatusLabel(entry.status)}` : entry.label}
                    ref={element => {
                      if (element) memberTabRefs.current.set(tabKey, element);
                      else memberTabRefs.current.delete(tabKey);
                    }}
                    onClick={() => selectMember(view.id, entry.key)}
                    onKeyDown={event => onMemberTabKeyDown(event, memberIndex)}
                  ><span>{entry.label}</span></button>;
                })}
              </div>}
              {memberTabs.length > 0 && <div className="wsc-stage-summary-list">
                {memberTabs.map((entry, memberIndex) => {
                  const selected = entry.key === activeMemberKey;
                  return <div
                    key={entry.key}
                    className="wsc-stage-member-panel"
                    role="tabpanel"
                    id={`${memberTabBase}-panel-${memberIndex}`}
                    aria-labelledby={`${memberTabBase}-tab-${memberIndex}`}
                    hidden={!selected}
                  >{entry.card}</div>;
                })}
              </div>}
              {memberTabs.length === 0 && (view.participants.length > 0
                ? <div className="wsc-stage-members-names">{view.participants.map(item => <span className="run-participant" key={item.id} title={item.title}>{item.label}</span>)}</div>
                : <div className="wsc-stage-members-names" title={view.agents}><span>{agentNames}</span></div>)}
            </div>
          </section>}
          {showAttemptMeta && <div className="run-stage-meta wsc-stage-meta-line">
            <span><em>尝试</em>{Math.max(view.attemptCount, view.attempts.length)} 次</span>
          </div>}
          <div className="wsc-stage-section wsc-stage-artifacts">
            <div className="wsc-stage-section-head"><h4>产物</h4><span>{view.artifacts.length} 个</span></div>
            {view.artifacts.length > 0
              ? <div className="wsc-stage-artifact-list">
                {view.artifacts.map(item => loadArtifact
                  ? <button
                    type="button"
                    className={`wsc-stage-artifact-card${artifactPreview?.key === item.key ? " is-active" : ""}`}
                    key={item.key}
                    title={`查看产物 ${item.path}`}
                    aria-haspopup="dialog"
                    aria-expanded={drawerOpen && artifactPreview?.key === item.key}
                    onClick={() => void openArtifactPreview(item)}
                  >
                    <span className="wsc-stage-artifact-icon" aria-hidden="true"/>
                    <span className="wsc-stage-artifact-name">{item.name}</span>
                    <span className="wsc-stage-artifact-open" aria-hidden="true">↗</span>
                  </button>
                  : <span className="wsc-stage-artifact-card is-static" key={item.key} title={item.path}>
                    <span className="wsc-stage-artifact-icon" aria-hidden="true"/>
                    <span className="wsc-stage-artifact-name">{item.name}</span>
                  </span>)}
              </div>
              : <div className="wsc-stage-empty-note">暂无阶段产物</div>}
          </div>
          <div className="wsc-stage-section wsc-stage-events-section">
            <div className="wsc-stage-section-head"><h4>事件</h4><span>{view.events.length} 条</span></div>
            <div className="wsc-stage-events">
              {view.recentEvents.map((event, eventIndex) => <div className="wsc-stage-event" key={`${event.timestamp ?? "event"}:${eventIndex}`}>
                {event.timestamp && <span className="wsc-stage-event-time">{formatLocalTime(event.timestamp)}</span>}
                <code className="wsc-stage-event-name">{event.event ?? "event"}</code>
                {event.agent && <span className="wsc-stage-event-agent">{formatStageAgentName(event.agent, agentLabels)}</span>}
              </div>)}
              {view.events.length === 0 && <div className="wsc-stage-empty-note">暂无阶段事件</div>}
              {(view.events.length > view.recentEvents.length || nav) && <div className="wsc-stage-events-foot">
                {view.events.length > view.recentEvents.length && <span className="wsc-stage-events-more">另有 {view.events.length - view.recentEvents.length} 条</span>}
                {nav && <button type="button" className="wsc-stage-link-button" onClick={() => nav.openLogs()}>查看日志</button>}
              </div>}
            </div>
          </div>
        </div>;
      })}
    </div>
    <StageArtifactDrawer
      state={artifactPreview}
      stageArtifacts={selectedView?.artifacts ?? []}
      stageLabel={selectedView?.label ?? ""}
      onSelect={item => void openArtifactPreview(item)}
      onClose={closeArtifactPreview}
      onOpenAll={nav ? item => { closeArtifactPreview(); nav.openArtifact(item.key); } : undefined}
    />
  </>;
}
function RunDisclosure({ title, meta, defaultOpen = false, children }: { title: string; meta?: string; defaultOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen);
  return <div className="run-disclosure">
    <button type="button" className="run-disclosure-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <span className="run-disclosure-chevron" aria-hidden="true"/>
      <span>{title}</span>
      {meta && <span className="run-disclosure-meta">{meta}</span>}
    </button>
    <div className="run-disclosure-body" hidden={!open}>{children}</div>
  </div>;
}

function RunDiagnostics({ stdout, stderr, stdoutEmpty, stderrEmpty, events, eventsEmpty }: {
  stdout?: { text: string; truncated?: boolean; size?: number };
  stderr?: { text: string; truncated?: boolean; size?: number };
  stdoutEmpty: string;
  stderrEmpty: string;
  events: StudioRunEvent[];
  eventsEmpty: string;
}) {
  const stdoutText = stdout?.text ?? "", stderrText = stderr?.text ?? "";
  const eventMeta = events.length ? `${events.length} 条` : undefined;
  return <div className="run-diagnostics-list">
    <RunDisclosure title="事件" meta={eventMeta} defaultOpen>
      <EventList events={events} emptyText={eventsEmpty}/>
    </RunDisclosure>
    <RunDisclosure title="标准输出 stdout" meta={stdoutText ? formatByteSize(stdout?.size ?? textBytes(stdoutText)) : undefined} defaultOpen>
      <ArtifactBlock bare title="stdout" content={stdoutText} truncated={stdout?.truncated} present={!!stdoutText} emptyText={stdoutEmpty} size={stdout?.size}/>
    </RunDisclosure>
    <RunDisclosure title="错误输出 stderr" meta={stderrText ? formatByteSize(stderr?.size ?? textBytes(stderrText)) : undefined} defaultOpen>
      <ArtifactBlock bare title="stderr" content={stderrText} truncated={stderr?.truncated} present={!!stderrText} error log emptyText={stderrEmpty} size={stderr?.size}/>
    </RunDisclosure>
  </div>;
}

type RunDetailTab = { key: "artifacts" | "stages" | "logs"; label: string; meta?: string; panel: ReactNode };

function RunDetailTabs({ tabs }: { tabs: RunDetailTab[] }) {
  const id = useId();
  const [activeKey, setActiveKey] = useState<RunDetailTab["key"]>(() => tabs[0]?.key ?? "artifacts");
  const [artifactTarget, setArtifactTarget] = useState<{ key: string; seq: number } | undefined>();
  const artifactSeq = useRef(0);
  const active = tabs.find(tab => tab.key === activeKey) ?? tabs[0];
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const openArtifact = useCallback((key: string) => {
    artifactSeq.current += 1;
    setArtifactTarget({ key, seq: artifactSeq.current });
    setActiveKey("artifacts");
  }, []);
  const openLogs = useCallback(() => setActiveKey("logs"), []);
  const navigation = useMemo<RunSectionNavigation>(() => ({ openArtifact, openLogs, artifactTarget }), [openArtifact, openLogs, artifactTarget]);
  if (!active) return null;
  const focusTab = (key: string) => {
    setActiveKey(key as RunDetailTab["key"]);
    buttons.current.get(key)?.focus();
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number | undefined;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    if (next === undefined) return;
    event.preventDefault();
    focusTab(tabs[next].key);
  };
  return <div className="run-section-tabs-wrap">
    <div className="workspace-record-artifact-tabs run-section-tabs" role="tablist" aria-label="运行详情">
      {tabs.map((tab, index) => <button
        type="button"
        role="tab"
        key={tab.key}
        id={`${id}-${tab.key}-tab`}
        aria-selected={tab.key === active.key}
        aria-controls={`${id}-${tab.key}-panel`}
        tabIndex={tab.key === active.key ? 0 : -1}
        className={tab.key === active.key ? "is-active" : ""}
        ref={element => {
          if (element) buttons.current.set(tab.key, element);
          else buttons.current.delete(tab.key);
        }}
        onClick={() => setActiveKey(tab.key)}
        onKeyDown={event => onKeyDown(event, index)}
      ><strong>{tab.label}</strong>{tab.meta && <small>{tab.meta}</small>}</button>)}
    </div>
    <RunSectionNavigationContext.Provider value={navigation}>
      {tabs.map(tab => <div
        key={tab.key}
        className="run-section-panel"
        role="tabpanel"
        id={`${id}-${tab.key}-panel`}
        aria-labelledby={`${id}-${tab.key}-tab`}
        hidden={tab.key !== active.key}
      >{tab.panel}</div>)}
    </RunSectionNavigationContext.Provider>
  </div>;
}

function callErrorText(kind: string | undefined, summary: string | null | undefined): string {
  const description = typeof summary === "string" ? summary.trim() : "";
  const label = kind && (kind !== "none" || !description) ? callErrorKindLabel(kind) : "";
  return description === label ? label : [label, description].filter(Boolean).join(" · ");
}

function callErrorTone(kind: string | undefined, summary: string | null | undefined): MetricTone {
  if (typeof summary === "string" && summary.trim()) return "danger";
  return kind === "none" ? "success" : kind ? "danger" : "muted";
}

function releaseTone(value: string | null | undefined): MetricTone {
  return value === "ready" ? "success" : value === "needs_decision" ? "warning" : value ? "danger" : "muted";
}

function exitCodeValue(value: number | null | undefined): string {
  return value === undefined ? "" : Number.isInteger(value) ? String(value) : "未记录";
}

function workerMetrics(record: ActivityRecordView): MetricItem[] {
  const status = record.status;
  const label = new Map([
    ["running", "运行中"], ["completed", "已退出"], ["cancelled", "已取消"], ["not_spawned", "未启动"],
  ]).get(status) ?? "未知";
  const exitCode = exitCodeValue(record.result?.exitCode);
  const codeLabel = status === "cancelled" || status === "unknown" || record.result?.code
    ? "CLI 返回码" : "CLI Worker 退出码";
  return [
    ["CLI Worker 状态", label, undefined, status === "completed" ? "muted" : statusTone(status)],
    [codeLabel, exitCode, undefined, exitCodeTone(exitCode)],
  ];
}

/** The worker status stays useful; its exit code only matters when it differs from the Call's own exit code. */
function callWorkerMetrics(record: ActivityRecordView, callExitCode: string): MetricItem[] {
  const items = workerMetrics(record);
  const [, code] = items;
  const sameExit = record.status === "completed" && callExitCode !== "" && code?.[1] === callExitCode;
  return sameExit ? [items[0]] : items;
}

function redactionLabel(applied: string[] | undefined, state: string | undefined): string {
  if (applied?.length) return `已处理 ${applied.length} 处：${applied.join("、")}`;
  return state === "applied" ? "已脱敏" : "";
}

function queuedLabel(createdAt: string | undefined, startedAt: string | null | undefined): string {
  const queued = Date.parse(startedAt ?? "") - Date.parse(createdAt ?? "");
  if (!Number.isFinite(queued) || queued < 0) return "";
  return queued < 1000 ? "0s" : formatDurationMs(queued);
}

function heartbeatLabel(heartbeatAt: string | null | undefined): string {
  const elapsed = Date.now() - Date.parse(heartbeatAt ?? "");
  if (!heartbeatAt || !Number.isFinite(elapsed)) return "";
  const seconds = Math.max(0, Math.round(elapsed / 1000));
  const relative = seconds < 60 ? `${seconds} 秒前` : seconds < 3600 ? `${Math.floor(seconds / 60)} 分钟前` : seconds < 86400 ? `${Math.floor(seconds / 3600)} 小时前` : `${Math.floor(seconds / 86400)} 天前`;
  return `${relative}（${formatLocalDateTime(heartbeatAt)}）`;
}

const heartbeatStatuses = new Set(["running", "starting", "unknown"]);

function shortHash(value: string | null | undefined): string {
  if (!value) return "";
  const hex = value.replace(/^sha256:/, "");
  return hex.length > 16 ? `${hex.slice(0, 16)}…` : hex;
}

type RunProgress = { completed: number; total: number; text: string; tone: MetricTone };

function stageProgressState(stages: string[], stageStatus: Record<string, string> | undefined): RunProgress {
  const states = stages.map(stage => stageStatus?.[stage] ?? "pending");
  const completed = states.filter(status => status === "completed").length;
  const tone: MetricTone = states.some(status => statusTone(status) === "danger") ? "danger"
    : stages.length > 0 && completed === stages.length ? "success"
      : states.some(status => status === "running") ? "info" : "warning";
  return { completed, total: stages.length, text: stages.length ? `${completed}/${stages.length}` : "", tone };
}

function runStageNodes(stages: string[], status: Pick<ModernRunStatus, "stage_nodes"> | undefined): Array<{ id: string; type: string }> {
  const nodes = Array.isArray(status?.stage_nodes)
    ? status.stage_nodes.filter((node): node is { id: string; type?: string } => !!node && typeof node.id === "string" && node.id.trim().length > 0)
    : [];
  if (nodes.length) return nodes.map(node => ({ id: node.id, type: typeof node.type === "string" && node.type.trim() ? node.type : node.id }));
  return stages.map(stage => ({ id: stage, type: stage }));
}

/** Prefer the active/declared stage; finished runs point at their last completed stage and have no next stage. */
function runStagePositions(nodes: Array<{ id: string; type: string }>, stageStatus: Record<string, string> | undefined, currentStage: string | undefined): { currentId?: string; nextId?: string } {
  const ids = nodes.map(node => node.id);
  if (!ids.length) return {};
  const explicit = currentStage && ids.includes(currentStage) ? currentStage : undefined;
  const currentId = explicit ?? ids.find(id => stageStatus?.[id] !== "completed") ?? ids[ids.length - 1];
  const index = ids.indexOf(currentId);
  return { currentId, nextId: ids[index + 1] };
}

function DetailGroup({ title, meta, children }: { title: string; meta?: ReactNode; children: ReactNode }) {
  return <section className="workspace-record-group">
    {meta ? <div className="workspace-record-group-head"><Text className="workspace-record-group-title">{title}</Text><span className="workspace-record-group-meta">{meta}</span></div>
      : <Text className="workspace-record-group-title">{title}</Text>}
    {children}
  </section>;
}

function Warnings({ warnings }: { warnings: Array<{ code: string; message: string; path?: string }> }) {
  if (!warnings.length) return null;
  return <Stack gap="xs">{warnings.map(warning => <Alert color="yellow" variant="light" key={`${warning.code}:${warning.path ?? warning.message}`}><Text fw={700} size="sm">{warning.code}</Text><Text size="sm">{warning.message}</Text>{warning.path && <Text size="xs" c="dimmed">{warning.path}</Text>}</Alert>)}</Stack>;
}

function RelatedList({ values, label }: { values: string[] | undefined; label: string }) {
  const text = listText(values);
  if (!text) return null;
  return <div className="workspace-record-related"><span>{label}</span><code>{text}</code></div>;
}

function logLine(line: string): { level?: "warning" | "error"; token?: string; time?: string; before?: string; after: string } {
  const match = /\b(WARN(?:ING)?|ERROR|FATAL|PANIC)\b/i.exec(line);
  if (!match) return { after: line };
  const upper = match[1].toUpperCase();
  const level = upper.startsWith("WARN") ? "warning" : "error";
  const before = line.slice(0, match.index);
  const after = line.slice(match.index + match[0].length);
  return /^\d{4}-\d{2}-\d{2}T\S+\s*$/.test(before)
    ? { level, token: match[1], time: before.trim(), after }
    : { level, token: match[1], before, after };
}

function LogBlock({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const visible = expanded ? lines : lines.slice(0, 1000);
  return <div className="workspace-record-log" role="log">
    {visible.map((line, index) => {
      const parsed = logLine(line);
      return <div className={`workspace-record-log-line${parsed.level ? ` is-${parsed.level}` : ""}`} key={index}>
        <span className="workspace-record-log-no" aria-hidden="true">{index + 1}</span>
        <span className="workspace-record-log-text">
          {parsed.time && <span className="workspace-record-log-time">{parsed.time}</span>}
          {parsed.before}
          {parsed.token && <span className="workspace-record-log-level">{parsed.token}</span>}
          {parsed.after || " "}
        </span>
      </div>;
    })}
    {lines.length > visible.length && <div className="workspace-record-log-more">
      <span>已显示前 {visible.length} 行，共 {lines.length} 行</span>
      <button type="button" onClick={() => setExpanded(true)}>展开全部</button>
    </div>}
  </div>;
}

function incompleteOutputNote(status: string): string | undefined {
  if (status === "timeout") return "调用超时，以下为超时前捕获的部分输出，可能不完整。";
  if (status === "failed") return "调用失败，以下为结束前捕获的部分输出，可能不完整。";
  if (status === "aborted") return "调用已中止，以下为中止前捕获的部分输出，可能不完整。";
  return undefined;
}

function ArtifactBlock({ title, path, content, truncated = false, present = true, error = false, log = false, note, emptyText, size, caption, bare = false, onFileLink }: {
  title: string; path?: string | null; content: string; truncated?: boolean; present?: boolean; error?: boolean; log?: boolean; note?: string; emptyText: string; size?: number; caption?: string; bare?: boolean; onFileLink?: (href: string) => void;
}) {
  const text = present ? stripAnsi(content) : "";
  const byteSize = present ? size ?? textBytes(content) : undefined;
  const meta = [formatByteSize(byteSize), path ?? "", truncated ? "已截断" : ""].filter(Boolean).join(" · ");
  return <section className={`workspace-record-artifact${bare ? " is-bare" : ""}`}>
    {!bare && <header>
      {caption ? <div className="workspace-record-artifact-heading">
        <Text fw={600} size="sm">{title}</Text>
        <Text size="xs" c="dimmed" component="span">{caption}</Text>
      </div> : <Text fw={600} size="sm">{title}</Text>}
      <Text size="xs" c="dimmed" component="span">{meta}</Text>
    </header>}
    {note && <p className="workspace-record-artifact-note" role="note">{note}</p>}
    {!text.trim() ? <Text size="sm" c="dimmed" className="workspace-record-artifact-empty">{emptyText}</Text>
      : log ? <LogBlock text={text}/>
        : isMarkdownPath(path) ? <div className="artifact-markdown workspace-record-markdown">{renderMarkdownBlocks(text, { severityTags: true, onFileLink })}</div>
          : <pre className={error ? "is-error" : undefined}>{text}</pre>}
  </section>;
}

type ArtifactTabItem = {
  key: string; label: string; path?: string | null; content?: string; panel?: ReactNode;
  truncated?: boolean; present?: boolean; error?: boolean; log?: boolean; note?: string; emptyText?: string; size?: number;
  onFileLink?: (href: string) => void;
};

function ArtifactTabs({ items, label }: { items: ArtifactTabItem[]; label: string }) {
  const id = useId();
  const [activeKey, setActiveKey] = useState(items[0]?.key);
  const active = items.find(item => item.key === activeKey) ?? items[0];
  return <div className="workspace-record-artifact-list">
    <div className="workspace-record-artifact-tabs" role="tablist" aria-label={label}>
      {items.map(item => <button
        type="button"
        role="tab"
        key={item.key}
        id={`${id}-${item.key}-tab`}
        aria-selected={item.key === active?.key}
        aria-controls={`${id}-${item.key}-panel`}
        className={item.key === active?.key ? "is-active" : ""}
        onClick={() => setActiveKey(item.key)}
      ><strong>{item.label}</strong></button>)}
    </div>
    {items.map(item => <div
      key={item.key}
      role="tabpanel"
      id={`${id}-${item.key}-panel`}
      aria-labelledby={`${id}-${item.key}-tab`}
      hidden={item.key !== active?.key}
    >{item.panel ?? <ArtifactBlock title={item.label} path={item.path} content={item.content ?? ""} truncated={item.truncated} present={item.present} error={item.error} log={item.log} note={item.note} emptyText={item.emptyText ?? ""} size={item.size} onFileLink={item.onFileLink}/>}</div>)}
  </div>;
}

function EventList({ events, emptyText }: { events: StudioRunEvent[]; emptyText: string }) {
  const { agents: agentLabels } = useContext(DetailCatalogContext);
  if (!events.length) return <Text size="sm" c="dimmed">{emptyText}</Text>;
  return <Stack gap={3} className="workspace-record-events">{events.map((event, index) => <Text size="xs" c="dimmed" key={`${event.timestamp ?? "event"}:${index}`}>{event.timestamp ? `${formatLocalDateTime(event.timestamp)} · ` : ""}{event.event ?? "event"}{event.stage ? ` · ${workflowStageLabel(event.stage)}` : ""}{event.agent ? ` · ${formatAgentDisplayName(event.agent, agentLabels)}` : ""}</Text>)}</Stack>;
}

type CallAttachmentMeta = { name?: string; path?: string; mime_type?: string; size?: number; sha256?: string };
type AttachmentRecordRef = { id: string; kind: "call" | "run"; workspaceId: string; createdAt?: string };
type AttachmentRecordIdentity = Pick<ActivityRecordView, "kind" | "id" | "workspaceId" | "createdAt">;

const PREVIEW_IMAGE_MIME = /^image\/(?:png|jpeg|gif|webp|svg\+xml)$/i;
const IMAGE_FILE_EXT = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const ATTACHMENT_EXTENSION_MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".heic": "image/heic",
  ".txt": "text/plain", ".md": "text/markdown", ".markdown": "text/markdown", ".csv": "text/csv", ".tsv": "text/tab-separated-values",
  ".json": "application/json", ".jsonl": "application/x-ndjson", ".yaml": "application/yaml", ".yml": "application/yaml", ".xml": "application/xml",
  ".html": "text/html", ".htm": "text/html", ".css": "text/css", ".js": "text/javascript", ".ts": "text/typescript", ".tsx": "text/typescript",
  ".jsx": "text/javascript", ".py": "text/x-python", ".sh": "application/x-sh", ".log": "text/plain", ".diff": "text/x-diff", ".patch": "text/x-diff",
  ".pdf": "application/pdf", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".zip": "application/zip", ".gz": "application/gzip", ".tar": "application/x-tar",
};
const ATTACHMENT_IMAGE_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;

function attachmentDisplayName(attachment: CallAttachmentMeta): string {
  return attachment.name || attachment.path?.split("/").at(-1) || "附件";
}

function attachmentExtension(value: string): string {
  const match = /\.[A-Za-z0-9]+$/.exec(value);
  return match ? match[0].toLowerCase() : "";
}

function attachmentMime(attachment: CallAttachmentMeta): string {
  const declared = (attachment.mime_type ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (declared && declared !== "application/octet-stream") return declared;
  return ATTACHMENT_EXTENSION_MIME[attachmentExtension(attachment.path || attachment.name || "")] ?? declared;
}

function attachmentPreviewKind(attachment: CallAttachmentMeta): "image" | "other" {
  const mime = attachmentMime(attachment), pathName = attachment.path || attachment.name || "";
  if (PREVIEW_IMAGE_MIME.test(mime) || IMAGE_FILE_EXT.test(pathName)) return "image";
  return "other";
}

function recordAttachmentUrl(record: AttachmentRecordRef, path: string, params: Record<string, string> = {}): string {
  const collection = record.kind === "call" ? "calls" : "runs";
  const query = new URLSearchParams({ workspaceId: record.workspaceId, path, ...params });
  return `/api/v1/${collection}/${encodeURIComponent(record.id)}/artifacts?${query.toString()}`;
}

function recordAttachmentLocateUrl(record: AttachmentRecordRef, path: string): string {
  return recordAttachmentUrl(record, path, { locate: "1" });
}

const recordAttachmentImageCache = new Map<string, Promise<string>>();

function loadRecordAttachmentImage(client: StudioApiClient, record: AttachmentRecordRef, attachment: CallAttachmentMeta, path: string, fallbackMime: string): Promise<string> {
  const key = recordAttachmentKey(record, attachment);
  let pending = recordAttachmentImageCache.get(key);
  if (!pending) {
    pending = client.getJson<{ data?: string; mimeType?: string; truncated?: boolean; size?: number }>(recordAttachmentUrl(record, path, { encoding: "base64" }))
      .then(result => {
        if (result.truncated || (result.size !== undefined && result.size > ATTACHMENT_IMAGE_PREVIEW_MAX_BYTES)) throw new Error("图片超过 16 MB，无法在线预览。");
        if (!result.data) throw new Error("图片内容为空。");
        const mimeType = result.mimeType && result.mimeType !== "application/octet-stream" ? result.mimeType : fallbackMime || "image/png";
        return `data:${mimeType};base64,${result.data}`;
      })
      .catch(error => {
        if (recordAttachmentImageCache.get(key) === pending) recordAttachmentImageCache.delete(key);
        throw error;
      });
    recordAttachmentImageCache.set(key, pending);
    while (recordAttachmentImageCache.size > 16) {
      const oldest = recordAttachmentImageCache.keys().next().value;
      if (oldest === undefined) break;
      recordAttachmentImageCache.delete(oldest);
    }
  }
  return pending;
}

/** Rewrites staged attachment paths (which may contain spaces) as Markdown links so they stay clickable in prompts. */
function linkStagedAttachmentPaths(text: string, attachments: CallAttachmentMeta[] | undefined): string {
  if (!attachments?.length) return text;
  let next = text;
  for (const attachment of attachments) {
    const needle = attachment.path;
    if (!needle) continue;
    let from = 0;
    while (from < next.length) {
      const index = next.indexOf(needle, from);
      if (index < 0) break;
      let start = index;
      while (start > 0 && !/[\s(（\[【「"`<>:：]/.test(next[start - 1]!)) start--;
      const end = index + needle.length;
      const raw = next.slice(start, end);
      const href = start > 0 && !/[\s(（\[【「"`<>:：]/.test(next[start - 1] ?? "") ? undefined : filePreviewHref(raw);
      if (!href || next.slice(Math.max(0, start - 2), start) === "](") { from = end; continue; }
      const link = `[${raw}](${href})`;
      next = next.slice(0, start) + link + next.slice(end);
      from = start + link.length;
    }
  }
  return next;
}

type AttachmentPreviewState = {
  state: "loading" | "ready" | "error";
  preview?: WorkspaceFilePreviewData;
  error?: string;
};

function withAttachmentPreviewEntry(current: Record<string, AttachmentPreviewState>, key: string, value: AttachmentPreviewState): Record<string, AttachmentPreviewState> {
  const next = { ...current, [key]: value };
  for (const oldKey of Object.keys(current)) {
    if (Object.keys(next).length <= 32) break;
    if (oldKey !== key) delete next[oldKey];
  }
  return next;
}

type RecordAttachmentPreviewTab = {
  key: string;
  title: string;
  record: AttachmentRecordRef;
  attachment: CallAttachmentMeta;
  state: "loading" | "ready" | "error";
  preview?: WorkspaceFilePreviewData;
  error?: string;
};

function attachmentErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message && !/^HTTP |^fetch/i.test(error.message) ? error.message : fallback;
}

async function loadRecordAttachmentPreview(client: StudioApiClient, record: AttachmentRecordRef, attachment: CallAttachmentMeta): Promise<WorkspaceFilePreviewData> {
  const name = attachmentDisplayName(attachment);
  const path = attachment.path;
  if (!path) throw new Error("这条历史记录没有保存附件路径，无法预览。");
  const mime = attachmentMime(attachment);
  if (attachmentPreviewKind(attachment) === "image") {
    if (attachment.size !== undefined && attachment.size > ATTACHMENT_IMAGE_PREVIEW_MAX_BYTES) throw new Error("图片超过 16 MB，无法在线预览。");
    const src = await loadRecordAttachmentImage(client, record, attachment, path, mime);
    const separator = src.indexOf(",");
    const header = separator > 0 ? src.slice(5, separator) : "";
    const data = separator > 0 ? src.slice(separator + 1) : "";
    if (!data) throw new Error("图片内容为空。");
    return { path: name, size: attachment.size ?? 0, hash: attachment.sha256 ?? "", version: attachment.sha256 ?? "", mimeType: header.replace(/;base64$/, "") || mime || "image/png", text: null, data, truncated: false, binary: true };
  }
  return client.getJson<WorkspaceFilePreviewData>(recordAttachmentUrl(record, path, { preview: "1", name, mimeType: mime }));
}

function useRecordAttachmentLinks(record: AttachmentRecordRef, attachments: CallAttachmentMeta[] | undefined, onOpenAttachment?: (record: AttachmentRecordRef, attachment: CallAttachmentMeta) => void) {
  const onFileLink = useCallback((href: string) => {
    let filePath = "";
    try {
      const url = new URL(href);
      if (url.protocol !== "file:") return;
      filePath = decodeURIComponent(url.pathname);
    } catch { return; }
    const attachment = (attachments ?? []).find(item => typeof item.path === "string" && item.path && (filePath === item.path || filePath.endsWith(`/${item.path}`)));
    if (!attachment?.path) {
      showStudioError("无法预览这个文件", "这里只支持预览当前 Call 或 Run 的附件。");
      return;
    }
    onOpenAttachment?.(record, attachment);
  }, [attachments, onOpenAttachment, record]);
  return { onFileLink };
}

function desktopRevealAvailable(override?: boolean): boolean {
  if (override !== undefined) return override;
  return typeof window !== "undefined" && ("__TAURI_INTERNALS__" in window || "__TAURI__" in window);
}

export function RecordAttachmentPreviewPanel({ client, tabs, activeKey, onActivate, onClose, headerAction, desktopCapability }: {
  client: StudioApiClient;
  tabs: RecordAttachmentPreviewTab[];
  activeKey?: string;
  onActivate: (key: string) => void;
  onClose: (key: string) => void;
  /** Collapse/expand control, mirroring the conversation preview header. */
  headerAction?: ReactNode;
  /** Override desktop IPC detection for tests. */
  desktopCapability?: boolean;
}) {
  const active = tabs.find(tab => tab.key === activeKey) ?? tabs[0];
  const [revealing, setRevealing] = useState(false), [revealError, setRevealError] = useState<string>();
  useEffect(() => { setRevealError(undefined); }, [active?.key]);
  if (!active) return null;
  const { attachment, record, title, preview } = active;
  const path = attachment.path;
  const mime = preview?.mimeType || attachmentMime(attachment);
  const size = formatByteSize(preview?.size ?? attachment.size);
  const meta = [size, mime, preview?.truncated ? "已截断" : ""].filter(Boolean).join(" · ");
  const revealLabel = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform) ? "在访达中显示" : "在文件夹中显示";
  const canReveal = desktopRevealAvailable(desktopCapability);
  const reveal = async () => {
    if (!path || revealing || !canReveal) return;
    setRevealing(true); setRevealError(undefined);
    try {
      const located = await client.getJson<{ path?: string }>(recordAttachmentLocateUrl(record, path));
      if (!located.path) throw new Error("找不到附件暂存文件。");
      await import("@tauri-apps/api/core").then(({ invoke }) => invoke("desktop_reveal_workspace_file", { path: located.path }));
    } catch (error) {
      setRevealError(error instanceof Error && error.message ? error.message : "无法在访达中显示文件。");
    } finally { setRevealing(false); }
  };
  return <section className="workspace-file-preview record-attachment-preview-panel" aria-label="附件预览">
    <header className="workspace-file-preview-header">
      <div className="workspace-file-tabs" role="tablist" aria-label="已打开附件">
        {tabs.map(tab => <div key={tab.key} className={`workspace-file-tab ${tab.key === active.key ? "is-active" : ""}`}>
          <button type="button" role="tab" aria-selected={tab.key === active.key} title={tab.attachment.path ?? tab.title} onClick={() => onActivate(tab.key)}>
            <FileTabIcon path={tab.attachment.name || tab.attachment.path || tab.title}/>
            <span className="workspace-file-tab-title">{tab.title}</span>
          </button>
          <button type="button" className="workspace-file-tab-close" aria-label={`关闭 ${tab.title}`} title="关闭预览" onClick={() => onClose(tab.key)}><svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="m2.5 2.5 7 7m0-7-7 7" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round"/></svg></button>
        </div>)}
      </div>
      {headerAction}
    </header>
    <div className="workspace-file-preview-meta">
      <Text size="xs" truncate title={[attachment.path, attachment.sha256].filter(Boolean).join(" · ")}>{attachment.path ?? title}</Text>
      <Text size="xs">{meta}</Text>
    </div>
    <div className={`workspace-file-preview-body${preview ? filePreviewBodyClass(preview) : ""}`}>
      {active.state === "loading" ? <Group gap="xs"><Loader size="xs"/><Text size="sm" c="dimmed">读取附件…</Text></Group>
        : active.state === "error" ? <Alert color="red" role="alert">{active.error ?? "读取附件失败。"}</Alert>
        : preview ? <FilePreviewContent preview={preview} contentKey={active.key}/> : null}
    </div>
    {revealError && <Alert color="red" role="alert">{revealError}</Alert>}
    <Group className="workspace-file-preview-actions" gap="xs">
      {path && canReveal && <Button size="xs" variant="subtle" onClick={() => void reveal()}>{revealLabel}</Button>}
    </Group>
  </section>;
}

type ArtifactPreviewState = { status: "loading" } | { status: "ready"; content: string; truncated: boolean; path?: string; size?: number } | { status: "error"; message: string };

const RUN_ARTIFACT_GROUPS = [
  { key: "primary", label: "主要结果" },
  { key: "review", label: "审查记录" },
  { key: "stage", label: "阶段产物" },
  { key: "context", label: "任务输入" },
  { key: "run", label: "运行信息" },
] as const;

function artifactBaseName(name: string): string {
  return name.replace(/\.[^.]+$/, "");
}

function runArtifactGroup(item: RunArtifactItem): string {
  const base = artifactBaseName(item.name);
  if (["decision", "findings", "verdict"].includes(item.kind) || /^(findings|decision|release[_-]?summary|summary|verdict)(?:_\d+)?$/i.test(base)) return "primary";
  if (item.kind === "review-output" || /^prompt_review(?:[_-]|\d|$)/i.test(base) || /^review(?:[_-]|\d|$)/i.test(base)) return "review";
  if (/^(request|context|attachments|prompt)(?:_\d+)?$/i.test(base)) return "context";
  if (/^(assignment|status)(?:_\d+)?$/i.test(base) || item.stage === "run") return "run";
  return "stage";
}

function groupedRunArtifacts(items: RunArtifactItem[]) {
  return RUN_ARTIFACT_GROUPS
    .map(group => ({ key: group.key, label: group.label, items: items.filter(item => runArtifactGroup(item) === group.key) }))
    .filter(group => group.items.length > 0);
}

function preferredRunArtifactKey(items: RunArtifactItem[]): string | undefined {
  for (const pattern of [/^findings(?:_\d+)?$/i, /^decision(?:_\d+)?$/i, /^release[_-]?summary(?:_\d+)?$/i]) {
    const match = [...items].reverse().find(item => pattern.test(artifactBaseName(item.name)));
    if (match) return match.key;
  }
  return items[0]?.key;
}

function artifactCaption(item: RunArtifactItem, agents: Record<string, string> = {}): string {
  const kind = item.kind === "attachment" ? "附件清单与摘录（模型视角）" : item.kind;
  return [kind, item.stage ? workflowStageLabel(item.stage) : "", item.agent ? formatAgentDisplayName(item.agent, agents) : ""].filter(Boolean).join(" · ");
}

function RunArtifactPanel({ items, load, emptyText }: {
  items: RunArtifactItem[];
  load: (item: RunArtifactItem) => Promise<{ content: string; truncated?: boolean; path?: string; size?: number }>;
  emptyText: string;
}) {
  const id = useId();
  const { agents: agentLabels } = useContext(DetailCatalogContext);
  const itemKey = items.map(item => `${item.key}:${item.path}`).join("|");
  const groups = groupedRunArtifacts(items);
  const ordered = groups.flatMap(group => group.items);
  const navigation = useContext(RunSectionNavigationContext);
  const [selectedKey, setSelectedKey] = useState<string | undefined>(() => preferredRunArtifactKey(items));
  const active = ordered.find(item => item.key === selectedKey) ?? ordered[0];
  const activeIndex = active ? ordered.findIndex(item => item.key === active.key) : 0;
  const tabsRef = useRef(new Map<string, HTMLButtonElement>());
  const [state, setState] = useState<ArtifactPreviewState>({ status: "loading" });
  useEffect(() => {
    setSelectedKey(current => current && ordered.some(item => item.key === current) ? current : preferredRunArtifactKey(ordered));
  }, [itemKey]);
  useEffect(() => {
    const target = navigation?.artifactTarget;
    if (!target || !ordered.some(item => item.key === target.key)) return;
    setSelectedKey(target.key);
  }, [navigation?.artifactTarget?.seq, itemKey]);
  useEffect(() => {
    if (!active) return;
    let live = true; setState({ status: "loading" });
    load(active)
      .then(value => { if (live) setState({ status: "ready", content: value.content, truncated: !!value.truncated, path: value.path ?? active.path, size: value.size }); })
      .catch(error => { if (live) setState({ status: "error", message: normalizeStudioApiError(error).message }); });
    return () => { live = false; };
  }, [active?.key, active?.path]);
  if (!ordered.length) return <Text size="sm" c="dimmed">{emptyText}</Text>;
  const focusTab = (key: string | undefined) => {
    if (!key) return;
    setSelectedKey(key);
    tabsRef.current.get(key)?.focus();
  };
  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number | undefined;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") next = (index + 1) % ordered.length;
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = (index - 1 + ordered.length) % ordered.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = ordered.length - 1;
    if (next === undefined) return;
    event.preventDefault();
    focusTab(ordered[next]?.key);
  };
  const caption = active ? artifactCaption(active, agentLabels) : "";
  return <div className="run-artifact-browser">
    <div className="run-artifact-nav" role="tablist" aria-label="运行产物" aria-orientation="vertical">
      {groups.map(group => <div className="run-artifact-group" key={group.key}>
        <div className="run-artifact-group-label">{group.label}</div>
        {group.items.map(item => {
          const index = ordered.findIndex(entry => entry.key === item.key);
          const selected = item.key === active?.key;
          return <button
            type="button"
            role="tab"
            key={item.key}
            id={`${id}-tab-${index}`}
            aria-selected={selected}
            aria-controls={`${id}-panel`}
            tabIndex={selected ? 0 : -1}
            ref={element => {
              if (element) tabsRef.current.set(item.key, element);
              else tabsRef.current.delete(item.key);
            }}
            className={selected ? "is-active" : ""}
            title={[item.name, artifactCaption(item, agentLabels)].filter(Boolean).join(" · ")}
            onClick={() => setSelectedKey(item.key)}
            onKeyDown={event => onTabKeyDown(event, index)}
          ><span>{item.name}</span></button>;
        })}
      </div>)}
    </div>
    <div className="run-artifact-preview" role="tabpanel" id={`${id}-panel`} aria-labelledby={active ? `${id}-tab-${activeIndex}` : undefined}>
      {state.status === "loading" && <Group className="run-artifact-state"><Loader size="xs"/><Text size="sm" c="dimmed">读取产物…</Text></Group>}
      {state.status === "error" && <Alert color="red">{state.message}</Alert>}
      {state.status === "ready" && active && <ArtifactBlock title={active.name} path={state.path} content={state.content} truncated={state.truncated} emptyText="产物为空。" size={state.size} caption={caption}/>}
    </div>
  </div>;
}

function ModernRecordDetail({ client, record, detail, action, onOpenAttachment }: { client: StudioApiClient; record: ActivityRecordView; detail: ModernRecordDetail; action?: ReactNode; onOpenAttachment?: (record: AttachmentRecordRef, attachment: CallAttachmentMeta) => void }) {
  const { agents: agentLabels, workflows: workflowNames } = useContext(DetailCatalogContext);
  const attachments = record.kind === "call" ? detail.call?.attachments : detail.runStatus?.attachments;
  const attachmentPreview = useRecordAttachmentLinks(record, attachments, onOpenAttachment);
  if (record.kind === "call") {
    const call = detail.call, result = record.result;
    const status = recordStatus(record, call?.status);
    const exitCode = exitCodeValue(call?.exit_code === undefined ? record.outcome?.exitCode : call.exit_code);
    const errorText = callErrorText(call?.error_kind, call?.error_summary);
    const errorTone = callErrorTone(call?.error_kind, call?.error_summary);
    const resultStatus = call?.result_status as Parameters<typeof callResultStatusLabel>[0] | undefined;
    const resultLabel = resultStatus ? callResultStatusLabel(resultStatus) ?? "未知" : "";
    const more: MetricItem[] = [
      ["Call ID", record.id, 2, undefined, true],
      ["Agent ID", call?.agent_id ?? "", 2, undefined, true],
      ["执行目录", call?.cwd ?? ""],
      ["Prompt 来源", promptSourceLabel(call?.prompt_source)],
      ["输出路径", call?.output_path ?? "", 2, undefined, true],
      ["Prompt SHA256", shortHash(call?.prompt_ref?.sha256), 2, undefined, true],
      ["Output SHA256", shortHash(call?.output_ref?.sha256), 2, undefined, true],
      ["Call 退出码", exitCode || "未记录", undefined, exitCodeTone(exitCode || "未记录")],
      ["脱敏", redactionLabel(call?.redactions_applied, call?.redaction_state)],
      ["排队耗时", queuedLabel(call?.created_at ?? record.createdAt, call?.started_at)],
      ["最后心跳", heartbeatStatuses.has(status) ? heartbeatLabel(call?.heartbeat_at) : ""],
      ["对比组", call?.comparison_group_id ?? ""],
      ...(call?.summary_warning ? [["摘要诊断", call.summary_warning] as MetricItem] : []),
      ...callWorkerMetrics(record, exitCode),
    ];
    const outputText = detail.output?.text || unwrapCallOutput(result?.stdout || "");
    const stderrText = detail.stderr?.text || result?.stderr || "";
    const callTitle = call?.title ?? record.title ?? "";
    const overviewRows = summaryRows(call?.summary, callSummaryFallback(callTitle, call, status, errorText));
    const callTabs: ArtifactTabItem[] = [
      { key: "prompt", label: "Prompt", path: "prompt.md", content: linkStagedAttachmentPaths(detail.prompt?.text ?? "", call?.attachments), truncated: detail.prompt?.truncated, present: !!detail.prompt, emptyText: detail.prompt ? "Prompt 为空。" : "还没有可读取的 Prompt 产物。", size: detail.prompt?.size, onFileLink: attachmentPreview.onFileLink },
      { key: "output", label: "Output", path: "output.md", content: outputText, truncated: detail.output?.truncated, present: !!outputText, note: incompleteOutputNote(status), emptyText: status === "running" || status === "starting" ? "仍在执行，暂无输出。" : "没有生成输出。", size: detail.output?.size },
      { key: "stderr", label: "Stderr", path: "stderr.txt", content: stderrText, truncated: detail.stderr?.truncated, present: !!stderrText, error: true, log: true, emptyText: "没有 Stderr 记录。", size: detail.stderr?.size },
    ];
    return <>
      <CallSummary
        title={callTitle}
        statusText={recordStatusLabel(record.kind, status)}
        statusTone={statusTone(status)}
        agent={call?.agent_id ? formatAgentLabel(call.agent_id, agentLabels) : record.agentLabel ?? call?.adapter ?? ""}
        cliTool={call?.adapter ?? ""}
        model={call?.model ?? ""}
        workspace={record.workspaceLabel || record.workspacePath || ""}
        attachmentCount={attachments?.length ?? 0}
        startedAt={call?.started_at ? formatLocalDateTime(call.started_at) : record.createdAt ? formatLocalDateTime(record.createdAt) : ""}
        completedAt={call?.completed_at ? formatLocalDateTime(call.completed_at) : ""}
        duration={call?.duration_ms == null ? "" : formatDurationMs(call.duration_ms)}
        resultStatus={resultLabel}
        resultStatusTone={statusTone(resultStatus)}
        tokensIn={call?.tokens_in}
        tokensOut={call?.tokens_out}
        error={errorTone === "danger" && errorText ? { text: errorText, tone: errorTone } : undefined}
        overviewRows={overviewRows}
        overviewBadge={call?.result_status === "rejected" ? "未采纳" : undefined}
        action={action}
        more={more}
      />
      <ArtifactTabs key={`modern-call:${record.id}`} label="Prompt、Output 与 Stderr" items={callTabs}/>
      <RelatedList label="关联 Run" values={call?.related_run_ids}/>
      <RelatedList label="关联 Call" values={call?.related_call_ids}/>
      <RelatedList label="关联文件" values={call?.related_files}/>
    </>;
  }
  const status = detail.runStatus, result = record.result;
  const stages = Array.isArray(status?.stages) ? status.stages.filter(stage => typeof stage === "string" && stage.trim()) : [];
  const stageNodes = runStageNodes(stages, status);
  const runStatus = recordStatus(record, status?.run_status);
  const verdictRaw = status?.release_verdict?.value ?? (status?.release_verdict?.diagnostic ? "invalid" : undefined);
  const verdict = status?.release_verdict
    ? { text: releaseVerdictLabel(verdictRaw), tone: releaseTone(verdictRaw), title: releaseVerdictLabel(verdictRaw) }
    : undefined;
  const tokenFacts = runUsageTokenFacts(status?.usage_summary);
  const tokensLabel = usageLabel(status?.usage_summary);
  const tokenKnown = tokensLabel !== "未知";
  const progress = stageProgressState(stageNodes.map(node => node.id), status?.stage_status);
  const positions = runStagePositions(stageNodes, status?.stage_status, status?.current_stage);
  const currentStage = positions.currentId ? workflowStageLabel(positions.currentId) : "";
  const nextStage = positions.currentId ? (positions.nextId ? workflowStageLabel(positions.nextId) : "无") : "";
  const participants = runParticipants(runParticipantIds(stageNodes, status?.stage_assignments, status?.stage_attempts), agentLabels);
  const summaryDiagnostics = [
    status?.summary_warning ?? "",
    ...Object.entries(status?.stage_summary_warnings ?? {}).map(([stage, message]) => `${stage}: ${message}`),
  ].map(item => item.trim()).filter(Boolean).join("；");
  const more: MetricItem[] = [
    ["Run ID", record.id, 2, undefined, true],
    ["运行状态", recordStatusLabel(record.kind, runStatus), undefined, statusTone(runStatus)],
    ["工作流名称", formatWorkflowDisplayName(status?.workflow, workflowNames)],
    ["工作流 ID", status?.workflow ?? ""],
    ["当前阶段", status ? (currentStage || "无") : "", undefined, currentStage ? "info" : "muted"],
    ["下一阶段", status ? (nextStage || "无") : "", undefined, positions.nextId ? "info" : "muted"],
    ["用户门禁", status?.user_gate === undefined ? "" : status.user_gate ? "启用" : "未启用", undefined, status?.user_gate ? "info" : "muted"],
    ["发布结论", status ? releaseVerdictLabel(verdictRaw) : "", undefined, releaseTone(verdictRaw)],
    ["执行目录", record.workspacePath ?? ""],
    ...(summaryDiagnostics ? [["摘要诊断", summaryDiagnostics] as MetricItem] : []),
    ...(!tokenKnown && tokensLabel ? [["Token", tokensLabel, undefined, tokenTone(tokensLabel)] as MetricItem] : []),
    ...workerMetrics(record),
  ];
  const events = [...(detail.events ?? [])].sort((left, right) => (right.timestamp ?? "").localeCompare(left.timestamp ?? "")).slice(0, 60);
  const artifacts = detail.artifacts ?? [];
  const loadRunArtifact: RunArtifactLoader = async item => {
    if (item.path.startsWith("/")) throw new Error("该产物位于运行目录之外，请从磁盘查看。");
    const artifact = await readRecordArtifact(client, record, item.path);
    if (!artifact) throw new Error("无法读取该产物。");
    return { content: artifact.text, truncated: artifact.truncated, path: item.path, size: artifact.size };
  };
  const lastStageId = stageNodes.at(-1)?.id;
  const lastOutcome = lastStageId
    ? status?.stage_results?.[lastStageId]?.outcome
      ?? (status?.stage_summaries?.[lastStageId]?.length === 1 ? status.stage_summaries[lastStageId]?.[0]?.outcome : "")
    : "";
  const overviewRows = summaryRows(status?.summary, runSummaryFallback({
    title: status?.title ?? record.title ?? recordTitle(record),
    status: runStatus,
    progress: stageNodes.length ? progress : undefined,
    lastOutcome: lastOutcome ?? "",
  }));
  const hasStages = stageNodes.length > 0;
  const tabs: RunDetailTab[] = [
    ...(hasStages ? [{
      key: "stages" as const,
      label: "运行",
      meta: progress.text,
      panel: <RunStageList
        nodes={stageNodes}
        stageStatus={status?.stage_status}
        stageTiming={status?.stage_timing}
        stageAssignments={status?.stage_assignments}
        stageLaneModes={status?.stage_lane_modes}
        stageAttempts={status?.stage_attempts}
        stageSummaries={status?.stage_summaries}
        stageResults={status?.stage_results}
        artifacts={artifacts}
        events={detail.events ?? []}
        loadArtifact={loadRunArtifact}
      />,
    }] : []),
    {
      key: "artifacts",
      label: detail.artifacts ? `产物（${artifacts.length}）` : "产物",
      panel: <RunArtifactPanel
        key={`modern:${record.id}`}
        items={artifacts}
        emptyText={detail.artifacts ? "没有登记产物。" : "还没有可读取的产物清单。"}
        load={loadRunArtifact}
      />,
    },
    {
      key: "logs",
      label: "日志",
      panel: <RunDiagnostics
        stdout={result?.stdout ? { text: result.stdout } : undefined}
        stderr={result?.stderr ? { text: result.stderr } : undefined}
        stdoutEmpty="没有 stdout。"
        stderrEmpty="没有 Stderr。"
        events={events}
        eventsEmpty={detail.events ? "没有事件记录。" : "还没有可读取的事件流水。"}
      />,
    },
  ];
  return <>
    <RunSummary
      title={status?.title ?? record.title ?? recordTitle(record)}
      statusText={recordStatusLabel(record.kind, runStatus)}
      statusTone={statusTone(runStatus)}
      progress={stageNodes.length ? progress : undefined}
      currentStage={currentStage || undefined}
      nextStage={nextStage || undefined}
      workspace={record.workspaceLabel || record.workspacePath || undefined}
      attachmentCount={attachments?.length ?? 0}
      userGate={status?.user_gate === true}
      verdict={verdict}
      createdAt={status?.created_at ? formatLocalDateTime(status.created_at) : record.createdAt ? formatLocalDateTime(record.createdAt) : ""}
      updatedAt={status?.updated_at ? formatLocalDateTime(status.updated_at) : ""}
      duration={durationBetween(status?.created_at ?? record.createdAt, status?.updated_at)}
      participants={participants}
      tokens={tokenFacts}
      action={action}
      overviewRows={overviewRows}
      more={more}
    />
    <RunDetailTabs key={`modern-run:${record.id}`} tabs={tabs}/>
  </>;
}
