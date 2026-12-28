import { ActionIcon, Alert, Badge, Button, Group, Loader, Modal, SegmentedControl, Stack, Text, TextInput } from "@mantine/core";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { StudioApiClient } from "../../api/client.js";
import { normalizeStudioApiError } from "../../api/client.js";
import { deleteStudioCall, loadStudioCallDetail, type StudioCallDetail, type StudioCallSummary } from "../../api/calls.js";
import { deleteStudioRun, loadStudioArtifactPreview, loadStudioRunDetail, type StudioRunDetail, type StudioRunEvent, type StudioRunSummary } from "../../api/runs.js";
import { renderMarkdownBlocks } from "../../app/markdown.js";
import { parse as parseToml } from "smol-toml";
import { workflowStageLabel } from "../../app/stages.js";
import { callErrorKindLabel, callResultStatusLabel, callStatusLabel, releaseVerdictLabel, runStatusLabel } from "../../app/status-labels.js";
import { formatLocalDate, formatLocalDateTime, formatLocalTime } from "../../app/time.js";
import { ChevronIcon, RefreshIcon, TrashIcon } from "./WorkspaceIcons.js";
import { WorkspaceBrand } from "./WorkspaceNavigation.js";
import { NAVIGATION_DEFAULT_WIDTH, NAVIGATION_MAX_WIDTH, NAVIGATION_MIN_WIDTH, clampNavigationWidth, WORKSPACE_RESIZER_WIDTH } from "./storage.js";
import { formatTokens } from "./context-usage.js";
import { useSidebarWidth } from "./sidebar-width.js";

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
  legacy?: boolean;
  result?: { stdout: string; stderr: string; exitCode: number | null; code?: string };
}

export const allActivityRecordRoutes = ["/api/v1/calls", "/api/v1/runs", "/api/calls?scope=all", "/api/runs?scope=all"] as const;

export async function loadAllActivityRecords(client: StudioApiClient): Promise<ActivityRecordView[]> {
  const [calls, runs, legacyCalls, legacyRuns] = await Promise.all([
    client.getJson<{ records: ActivityRecordView[] }>(allActivityRecordRoutes[0]),
    client.getJson<{ records: ActivityRecordView[] }>(allActivityRecordRoutes[1]),
    client.getJson<{ calls: StudioCallSummary[] }>(allActivityRecordRoutes[2]),
    client.getJson<{ runs: StudioRunSummary[] }>(allActivityRecordRoutes[3]),
  ]);
  const modern = [...calls.records, ...runs.records].map(record => ({ ...record, legacy: false }));
  const oldCalls: ActivityRecordView[] = legacyCalls.calls.map(call => ({
    id: call.id, kind: "call", workspaceId: call.workspace.id, conversationId: null, status: call.status,
    title: call.title?.trim() || "独立调用", createdAt: call.created_at,
    workspaceLabel: call.workspace.label, workspacePath: call.workspace.path,
    agentLabel: [call.agent_id ?? call.adapter, call.model].filter(Boolean).join(" · "), legacy: true,
  }));
  const oldRuns: ActivityRecordView[] = legacyRuns.runs.map(run => ({
    id: run.run_id, kind: "run", workspaceId: run.workspace.id, conversationId: null, status: run.run_status,
    title: run.title?.trim() || run.workflow || "工作流运行", createdAt: run.created_at,
    workspaceLabel: run.workspace.label, workspacePath: run.workspace.path, legacy: true,
  }));
  return [...modern, ...oldCalls, ...oldRuns].sort((left, right) => (right.createdAt ?? "").localeCompare(left.createdAt ?? ""));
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
}
interface ModernRunStatus {
  run_status?: string; current_stage?: string; title?: string; created_at?: string; updated_at?: string;
  stages?: string[]; stage_nodes?: Array<{ id?: string; type?: string; occurrence?: number }>; stage_status?: Record<string, string>;
  stage_timing?: Record<string, { duration_ms?: number; attempt_count?: number }>;
  stage_assignments?: Record<string, string[]>; user_gate?: boolean;
  release_verdict?: { value?: string | null; diagnostic?: string | null } | null;
  usage_summary?: { recorded_attempts?: number; measured_attempts?: number; input_total?: number | null; output_total?: number | null; input_coverage?: string; output_coverage?: string };
}
const promptSources: Record<string, string> = { inline: "直接输入", stdin: "标准输入", file: "文件", generated: "自动生成", unknown: "未知" };
export function promptSourceLabel(value: string | undefined): string {
  return value ? promptSources[value] ?? value : "";
}
const tokenNumber = new Intl.NumberFormat("en-US");
export function tokenUsageLabel(input: number | null | undefined, output: number | null | undefined): string {
  const value = (count: number | null | undefined) => count == null ? "未知" : `${tokenNumber.format(count)} Token`;
  return `输入 ${value(input)} · 输出 ${value(output)}`;
}
function usageLabel(value: ModernRunStatus["usage_summary"]): string {
  if (!value || value.measured_attempts === 0) return "未知";
  if (value.input_coverage !== "complete" || value.input_total == null || value.output_total == null) return `部分覆盖（${value.measured_attempts}/${value.recorded_attempts ?? 0} 次记录）`;
  return tokenUsageLabel(value.input_total, value.output_total);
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
  | { status: "ready"; call?: StudioCallDetail; run?: StudioRunDetail; modern?: ModernRecordDetail }
  | { status: "error"; message: string };

const recordKey = (record: ActivityRecordView) => `${record.kind}:${record.workspaceId}:${record.id}`;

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


/** Deletes one record through the route that matches its storage generation. */
async function deleteActivityRecord(client: StudioApiClient, record: ActivityRecordView): Promise<void> {
  const response = record.legacy
    ? record.kind === "run"
      ? await deleteStudioRun(client, record.id, record.workspaceId)
      : await deleteStudioCall(client, record.id, record.workspaceId)
    : await client.deleteJsonWithStatus<{ deleted?: boolean; code?: string }>(`/api/v1/${record.kind === "run" ? "runs" : "calls"}/${encodeURIComponent(record.id)}?workspaceId=${encodeURIComponent(record.workspaceId)}`);
  if (!response.ok) {
    const payload = response.payload as { code?: string; error?: string };
    throw new Error(payload.code ?? payload.error ?? "删除失败，请重试");
  }
}

type StatusTone = "success" | "danger" | "warning" | "info" | "muted";
type MetricTone = StatusTone | "identity" | "timing";

function statusTone(status: string | undefined): StatusTone {
  switch (status) {
    case "success": case "completed": case "accepted": return "success";
    case "failed": case "timeout": case "timed_out": case "aborted": case "stale": case "cancelled": return "danger";
    case "pending": case "planned": case "awaiting_current": case "needs_decision": case "handoff_ready":
    case "unprocessed": case "rejected": case "superseded": case "not_spawned": return "warning";
    case "running": case "starting": return "info";
    default: return "muted";
  }
}

function statusColor(status: string): string {
  return ({ success: "green", danger: "red", warning: "orange", info: "blue", muted: "gray" } as const)[statusTone(status)];
}

const callStatuses = new Set(["aborted", "failed", "running", "stale", "success", "timeout"]);
const runStatuses = new Set(["aborted", "completed", "failed", "awaiting_current", "pending", "running", "timed_out"]);

function businessStatus(kind: ActivityRecordView["kind"], status: string): string {
  if (kind === "call") return status === "timed_out" ? "timeout" : callStatuses.has(status) ? status : "unknown";
  return runStatuses.has(status) ? status : "unknown";
}

/** Modern activity journals describe the CLI worker. Only the artifact describes the Call or Run outcome. */
function recordStatus(record: ActivityRecordView, artifactStatus?: string): string {
  const raw = (typeof artifactStatus === "string" ? artifactStatus.trim() : "") || record.outcome?.status?.trim();
  if (record.legacy) return businessStatus(record.kind, raw || record.status);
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

function formatDurationMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return "未记录";
  const totalSeconds = Math.floor(value / 1000);
  if (totalSeconds < 60) return `${(value / 1000).toFixed(1)}s`;
  const seconds = totalSeconds % 60, totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}分${String(seconds).padStart(2, "0")}秒`;
  const minutes = totalMinutes % 60, hours = Math.floor(totalMinutes / 60);
  return `${hours}小时${String(minutes).padStart(2, "0")}分${String(seconds).padStart(2, "0")}秒`;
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
  const [pendingDelete, setPendingDelete] = useState<ActivityRecordView>(), [deleteBusy, setDeleteBusy] = useState(false), [deleteError, setDeleteError] = useState<string>();
  const [sidebarWidth, setSidebarWidth] = useSidebarWidth();
  const [resizing, setResizing] = useState(false);
  const [expandedDates, setExpandedDates] = useState<string[]>([]), [viewportWidth, setViewportWidth] = useState(1200);
  const [collapsedDates, setCollapsedDates] = useState<string[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const shell = useRef<HTMLDivElement>(null), resizeOrigin = useRef<{ x: number; width: number } | undefined>(undefined);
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
  const fittedListWidth = Math.max(NAVIGATION_MIN_WIDTH, Math.min(sidebarWidth, Math.max(NAVIGATION_MIN_WIDTH, viewportWidth - 360 - WORKSPACE_RESIZER_WIDTH)));
  useEffect(() => {
    const element = shell.current;
    if (!element) return;
    // Hidden page panels collapse to 0px; keep the last visible width so selection survives page switches.
    const update = () => { const width = element.clientWidth; if (width > 0) setViewportWidth(width); }; update();
    const observer = new ResizeObserver(update); observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!resizing) return;
    const cursor = document.body.style.cursor, select = document.body.style.userSelect;
    document.body.style.cursor = "col-resize"; document.body.style.userSelect = "none";
    return () => { document.body.style.cursor = cursor; document.body.style.userSelect = select; };
  }, [resizing]);
  useEffect(() => {
    if (!selected) { setDetail({ status: "idle" }); return; }
    let live = true; setDetail({ status: "loading" });
    const promise: Promise<{ call?: StudioCallDetail; run?: StudioRunDetail; modern?: ModernRecordDetail }> = selected.legacy
      ? selected.kind === "call"
        ? loadStudioCallDetail(client, selected.id, selected.workspaceId, { full: true }).then(call => ({ call }))
        : loadStudioRunDetail(client, selected.id, { workspaceId: selected.workspaceId, eventLimit: 100 }).then(run => ({ run }))
      : loadModernDetail(client, selected).then(modern => ({ modern }));
    void promise.then(value => { if (live) setDetail({ status: "ready", ...value }); }).catch(error => { if (live) setDetail({ status: "error", message: normalizeStudioApiError(error).message }); });
    return () => { live = false; };
  }, [client, selected]);
  const resize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = resizeOrigin.current;
    if (origin) setSidebarWidth(clampNavigationWidth(origin.width + event.clientX - origin.x));
  };
  const stop = (event: ReactPointerEvent<HTMLDivElement>) => {
    resizeOrigin.current = undefined; setResizing(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const select = (record: ActivityRecordView) => { setSelected(record); };
  const confirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleteBusy(true); setDeleteError(undefined);
    try {
      const record = pendingDelete;
      await deleteActivityRecord(client, record);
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
    className={`workspace-record-shell ${detailVisible ? "has-detail" : ""}`}
    style={{ gridTemplateColumns: detailVisible ? `${fittedListWidth}px minmax(0,1fr)` : "minmax(0,1fr)" }}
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
                const status = recordStatus(record);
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
              {group.records.length > RECORD_GROUP_PREVIEW && <button type="button" className="workspace-record-date-more" aria-expanded={expanded} onClick={() => setExpandedDates(current => expanded ? current.filter(key => key !== group.key) : [...current, group.key])}>{expanded ? "只显示前 5 条" : `展开全部 ${group.records.length} 条`}</button>}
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
    {detailVisible && (selected ? <ActivityRecordDetail client={client} record={selected} state={detail} onOpenConversation={onOpenConversation}/>
      : <aside className="workspace-record-detail-column workspace-record-detail-empty" aria-label="记录详情面板"><Text c="dimmed" size="sm">从左侧选择一条记录查看详情。</Text></aside>)}
    <Modal opened={!!pendingDelete} onClose={() => { if (!deleteBusy) setPendingDelete(undefined); }} title="删除运行记录" centered size="sm">
      <Stack gap="md">
        <Text size="sm">确定删除「{pendingDelete ? recordTitle(pendingDelete) : ""}」？这条记录的执行状态、输出和相关产物会一并删除，无法恢复。</Text>
        {deleteError && <Alert color="red">{deleteError}</Alert>}
        <Group justify="flex-end"><Button variant="default" disabled={deleteBusy} onClick={() => setPendingDelete(undefined)}>取消</Button><Button color="red" loading={deleteBusy} onClick={() => void confirmDelete()}>删除</Button></Group>
      </Stack>
    </Modal>
  </div>;
}

export function ActivityRecordDetail({ client, record, state, onOpenConversation }: {
  client: StudioApiClient;
  record: ActivityRecordView;
  state: DetailState;
  onOpenConversation: (workspaceId: string, conversationId: string) => void;
}) {
  return <aside className="workspace-record-detail-column" aria-label="运行记录详情">
    {(record.kind !== "call" || record.conversationId) && <header>
      <div>
        {record.kind !== "call" && <Text className="workspace-record-detail-title">{recordTitle(record)}</Text>}
      </div>
      {record.conversationId && <Button size="compact-xs" variant="light" onClick={() => onOpenConversation(record.workspaceId, record.conversationId!)}>关联会话</Button>}
    </header>}
    <div className="workspace-record-detail-body">
      {state.status === "loading" && <Group className="workspace-record-detail-loading"><Loader size="sm"/><Text size="sm">读取详情…</Text></Group>}
      {state.status === "error" && <Alert color="red">{state.message}</Alert>}
      {state.status === "ready" && state.call && <LegacyCallDetail detail={state.call}/>}
      {state.status === "ready" && state.run && <LegacyRunDetail client={client} detail={state.run}/>}
      {state.status === "ready" && state.modern && <ModernRecordDetail client={client} record={record} detail={state.modern}/>}
    </div>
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

function MetricGrid({ items }: { items: MetricItem[] }) {
  const visible = items.filter(([, value]) => typeof value === "string" && value.length > 0);
  if (!visible.length) return null;
  return <dl className="workspace-record-metrics">{visible.map(([label, value, span, tone, nowrap]) => <div key={label} data-tone={tone} className={nowrap ? "is-nowrap" : undefined} style={span && span > 1 ? { gridColumn: `span ${span}` } : undefined}><dt>{label}</dt><dd title={value} data-tone={tone}>{value}</dd></div>)}</dl>;
}

type CallSummaryProps = {
  title: string;
  statusText: string;
  statusTone: StatusTone;
  agent: string;
  model: string;
  cwd: string;
  startedAt: string;
  completedAt: string;
  duration: string;
  resultStatus?: string;
  resultStatusTone?: MetricTone;
  tokensIn?: number | null;
  tokensOut?: number | null;
  error?: { text: string; tone: MetricTone };
  more: MetricItem[];
};

function CallSummary({ title, statusText, statusTone, agent, model, cwd, startedAt, completedAt, duration, resultStatus, resultStatusTone, tokensIn, tokensOut, error, more }: CallSummaryProps) {
  const value = (text: string | undefined) => text?.trim() || "—";
  const tokenText = (count: number | null | undefined) => count == null ? "—" : `${formatTokens(count)} Token`;
  const tokenTitle = (count: number | null | undefined) => count == null ? undefined : tokenNumber.format(count);
  return <section className="call-summary">
    <dl className="call-summary-headline">
      <div className="call-summary-title"><dt>标题</dt><dd title={title}>{value(title)}</dd></div>
      <div className="call-summary-status"><dt>状态</dt><dd title={statusText} data-tone={statusTone}>{statusText}</dd></div>
    </dl>
    <div className="call-summary-facts">
      <dl className="call-summary-row">
        <div><dt>Agent</dt><dd>{value(agent)}</dd></div>
        <div className="is-model"><dt>模型</dt><dd>{value(model)}</dd></div>
        <div className="is-wide"><dt>执行目录</dt><dd title={cwd || undefined}>{value(cwd)}</dd></div>
        <div><dt>结果处理</dt><dd data-tone={resultStatusTone}>{value(resultStatus)}</dd></div>
      </dl>
      <dl className="call-summary-row">
        <div><dt>开始</dt><dd>{value(startedAt)}</dd></div>
        <div><dt>完成</dt><dd>{value(completedAt)}</dd></div>
        <div className="is-duration"><dt>耗时</dt><dd>{value(duration)}</dd></div>
        <div><dt>输入</dt><dd title={tokenTitle(tokensIn)}>{tokenText(tokensIn)}</dd></div>
        <div><dt>输出</dt><dd title={tokenTitle(tokensOut)}>{tokenText(tokensOut)}</dd></div>
        <div className="call-summary-more-slot"><CallSummaryMore items={more}/></div>
      </dl>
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

function stageProgress(stages: string[], stageStatus: Record<string, string> | undefined): MetricItem {
  const states = stages.map(stage => stageStatus?.[stage] ?? "pending");
  const completed = states.filter(status => status === "completed").length;
  const tone = states.some(status => statusTone(status) === "danger") ? "danger"
    : completed === stages.length ? "success"
      : states.some(status => status === "running") ? "info" : "warning";
  return ["阶段进度", stages.length ? `${completed}/${stages.length}` : "", undefined, tone];
}

function runStageNodes(stages: string[], status: Pick<ModernRunStatus, "stage_nodes"> | undefined): Array<{ id: string; type: string }> {
  const nodes = Array.isArray(status?.stage_nodes)
    ? status.stage_nodes.filter((node): node is { id: string; type?: string } => !!node && typeof node.id === "string" && node.id.trim().length > 0)
    : [];
  if (nodes.length) return nodes.map(node => ({ id: node.id, type: typeof node.type === "string" && node.type.trim() ? node.type : node.id }));
  return stages.map(stage => ({ id: stage, type: stage }));
}

function DetailGroup({ title, children }: { title: string; children: ReactNode }) {
  return <section className="workspace-record-group"><Text className="workspace-record-group-title">{title}</Text>{children}</section>;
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

function ArtifactBlock({ title, path, content, truncated = false, present = true, error = false, log = false, note, emptyText, size }: {
  title: string; path?: string | null; content: string; truncated?: boolean; present?: boolean; error?: boolean; log?: boolean; note?: string; emptyText: string; size?: number;
}) {
  const text = present ? stripAnsi(content) : "";
  const byteSize = present ? size ?? textBytes(content) : undefined;
  const meta = [formatByteSize(byteSize), path ?? "", truncated ? "已截断" : ""].filter(Boolean).join(" · ");
  return <section className="workspace-record-artifact">
    <header>
      <Text fw={600} size="sm">{title}</Text>
      <Text size="xs" c="dimmed" component="span">{meta}</Text>
    </header>
    {note && <p className="workspace-record-artifact-note" role="note">{note}</p>}
    {!text.trim() ? <Text size="sm" c="dimmed">{emptyText}</Text>
      : log ? <LogBlock text={text}/>
        : isMarkdownPath(path) ? <div className="artifact-markdown workspace-record-markdown">{renderMarkdownBlocks(text, { severityTags: true })}</div>
          : <pre className={error ? "is-error" : undefined}>{text}</pre>}
  </section>;
}

type ArtifactTabItem = {
  key: string; label: string; path?: string | null; content: string;
  truncated?: boolean; present?: boolean; error?: boolean; log?: boolean; note?: string; emptyText: string; size?: number;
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
    ><ArtifactBlock title={item.label} path={item.path} content={item.content} truncated={item.truncated} present={item.present} error={item.error} log={item.log} note={item.note} emptyText={item.emptyText} size={item.size}/></div>)}
  </div>;
}

function EventList({ events, emptyText }: { events: StudioRunEvent[]; emptyText: string }) {
  if (!events.length) return <Text size="sm" c="dimmed">{emptyText}</Text>;
  return <Stack gap={3} className="workspace-record-events">{events.map((event, index) => <Text size="xs" c="dimmed" key={`${event.timestamp ?? "event"}:${index}`}>{event.timestamp ? `${formatLocalDateTime(event.timestamp)} · ` : ""}{event.event ?? "event"}{event.stage ? ` · ${workflowStageLabel(event.stage)}` : ""}{event.agent ? ` · ${event.agent}` : ""}</Text>)}</Stack>;
}

function LegacyCallDetail({ detail }: { detail: StudioCallDetail }) {
  const call = detail.call;
  const status = businessStatus("call", call.status);
  const exitCode = exitCodeValue(call.exit_code);
  const errorText = callErrorText(call.error_kind, call.error_summary);
  const errorTone = callErrorTone(call.error_kind, call.error_summary);
  const resultLabel = call.result_status ? callResultStatusLabel(call.result_status) ?? "未知" : "";
  const more: MetricItem[] = [
    ["Call ID", call.id, 2, undefined, true],
    ["工作空间", call.workspace.label],
    ["Prompt 来源", promptSourceLabel(call.prompt_source)],
    ["输出路径", call.output_path ?? "", 2, undefined, true],
    ["Prompt SHA256", shortHash(call.prompt_ref?.sha256), 2, undefined, true],
    ["Output SHA256", shortHash(call.output_ref?.sha256), 2, undefined, true],
    ["退出码", exitCode || "未记录", undefined, exitCodeTone(exitCode || "未记录")],
    ["脱敏", redactionLabel(call.redactions_applied, call.redaction_state)],
    ["排队耗时", queuedLabel(call.created_at, call.started_at)],
    ["最后心跳", heartbeatStatuses.has(status) ? heartbeatLabel(call.heartbeat_at) : ""],
    ["对比组", call.comparison_group_id ?? ""],
    ["被替换为", call.replaced_by_call_id ?? ""],
  ];
  return <>
    <CallSummary
      title={call.title ?? ""}
      statusText={recordStatusLabel("call", status)}
      statusTone={statusTone(status)}
      agent={[call.agent_id, call.adapter].filter(Boolean).join(" · ") || call.adapter || ""}
      model={call.model ?? ""}
      cwd={call.cwd}
      startedAt={call.started_at ? formatLocalDateTime(call.started_at) : ""}
      completedAt={call.completed_at ? formatLocalDateTime(call.completed_at) : ""}
      duration={call.duration_ms == null ? "" : formatDurationMs(call.duration_ms)}
      resultStatus={resultLabel}
      resultStatusTone={statusTone(call.result_status)}
      tokensIn={call.tokens_in}
      tokensOut={call.tokens_out}
      error={errorTone === "danger" && errorText ? { text: errorText, tone: errorTone } : undefined}
      more={more}
    />
    <Warnings warnings={detail.warnings ?? call.warnings ?? []}/>
    <RelatedList label="关联 Run" values={call.related_run_ids}/>
    <RelatedList label="关联 Call" values={call.related_call_ids}/>
    <RelatedList label="关联文件" values={call.related_files}/>
    <ArtifactTabs label="Prompt、Output 与 Stderr" items={[
      { key: "prompt", label: "Prompt", path: detail.prompt.path ?? "prompt.md", content: stripAnsi(detail.prompt.content), truncated: detail.prompt.truncated, present: detail.prompt.present, emptyText: "没有记录 Prompt", size: detail.prompt.present ? textBytes(detail.prompt.content) : undefined },
      { key: "output", label: "Output", path: detail.output.path ?? "output.md", content: stripAnsi(detail.output.content), truncated: detail.output.truncated, present: detail.output.present, note: incompleteOutputNote(status), emptyText: "没有生成输出。", size: detail.output.present ? textBytes(detail.output.content) : undefined },
      { key: "stderr", label: "Stderr", path: detail.stderr.path ?? "stderr.txt", content: stripAnsi(detail.stderr.content), truncated: detail.stderr.truncated, present: detail.stderr.present, error: true, log: true, emptyText: "没有 Stderr 记录。", size: detail.stderr.present ? textBytes(detail.stderr.content) : undefined },
    ]}/>
    {detail.result_events.length > 0 && <DetailGroup title="结果处理事件"><Stack gap={4}>{detail.result_events.map(event => <Text size="xs" c="dimmed" key={`${event.updated_at}:${event.status}`}>{formatLocalDateTime(event.updated_at)} · {event.status}{event.reason ? ` · ${event.reason}` : ""}</Text>)}</Stack></DetailGroup>}
  </>;
}

type ArtifactPreviewState = { status: "loading" } | { status: "ready"; content: string; truncated: boolean; path?: string; size?: number } | { status: "error"; message: string };

function RunArtifactPanel({ items, load, emptyText }: {
  items: RunArtifactItem[];
  load: (item: RunArtifactItem) => Promise<{ content: string; truncated?: boolean; path?: string; size?: number }>;
  emptyText: string;
}) {
  const itemKey = items.map(item => item.key).join("|");
  const [selectedKey, setSelectedKey] = useState<string>();
  const active = items.find(item => item.key === selectedKey) ?? items[0];
  const [state, setState] = useState<ArtifactPreviewState>({ status: "loading" });
  useEffect(() => {
    setSelectedKey(current => current && items.some(item => item.key === current) ? current : items[0]?.key);
  }, [itemKey]);
  useEffect(() => {
    if (!active) return;
    let live = true; setState({ status: "loading" });
    load(active)
      .then(value => { if (live) setState({ status: "ready", content: value.content, truncated: !!value.truncated, path: value.path ?? active.path, size: value.size }); })
      .catch(error => { if (live) setState({ status: "error", message: normalizeStudioApiError(error).message }); });
    return () => { live = false; };
  }, [active?.key]);
  if (!items.length) return <Text size="sm" c="dimmed">{emptyText}</Text>;
  return <div className="workspace-record-artifact-list">
    <div className="workspace-record-artifact-tabs">{items.map(item => <button type="button" key={item.key} className={item.key === active?.key ? "is-active" : ""} title={item.path} onClick={() => setSelectedKey(item.key)}><strong>{item.name}</strong><small>{[item.kind, item.stage ? workflowStageLabel(item.stage) : "", item.agent].filter(Boolean).join(" · ")}</small></button>)}</div>
    {state.status === "loading" && <Group><Loader size="xs"/><Text size="sm" c="dimmed">读取产物…</Text></Group>}
    {state.status === "error" && <Alert color="red">{state.message}</Alert>}
    {state.status === "ready" && <ArtifactBlock title={active?.name ?? "产物"} path={state.path} content={state.content} truncated={state.truncated} emptyText="产物为空。" size={state.size}/>}
  </div>;
}

function LegacyRunDetail({ client, detail }: { client: StudioApiClient; detail: StudioRunDetail }) {
  const run = detail.summary;
  const status = businessStatus("run", run.run_status);
  const stages = run.stages;
  const recordedUsage = (detail.status as { usage_summary?: ModernRunStatus["usage_summary"] } | undefined)?.usage_summary;
  const tokens = usageLabel(recordedUsage);
  const metrics: MetricItem[] = [
    ["Run ID", run.run_id, 2],
    ["标题", run.title ?? "", 2],
    ["状态", recordStatusLabel("run", status), undefined, statusTone(status)],
    ["工作流", run.workflow ?? "未记录", undefined, run.workflow ? "identity" : "muted"],
    ["当前阶段", run.current_stage ? workflowStageLabel(run.current_stage) : "无", undefined, run.current_stage ? "info" : "muted"],
    stageProgress(stages, run.stage_status),
    ["创建", formatLocalDateTime(run.created_at), undefined, "timing"],
    ["更新", formatLocalDateTime(run.updated_at), undefined, "timing"],
    ["运行目录", run.run_dir ?? "", 2],
    ["工作空间", `${run.workspace.label} · ${run.workspace.path}`],
    ["Token", tokens, undefined, tokenTone(tokens)],
  ];
  const events = [...detail.events].sort((left, right) => (right.timestamp ?? "").localeCompare(left.timestamp ?? "")).slice(0, 60);
  return <>
    <MetricGrid items={metrics}/>
    {stages.length > 0 && <DetailGroup title="阶段">
      <div className="workspace-record-stages">{stages.map(stage => {
        const status = run.stage_status[stage] ?? "pending";
        const timing = run.stage_timing.find(item => item.stage === stage);
        const agents = listText(run.stage_assignments?.[stage]);
        return <div className="workspace-record-stage" key={stage}>
          <Badge size="xs" color={statusColor(status)}>{stageStatusLabel(status)}</Badge>
          <span className="workspace-record-stage-main"><strong>{workflowStageLabel(stage)}</strong><small>{[agents, timing?.attempt_count ? `${timing.attempt_count} 次尝试` : ""].filter(Boolean).join(" · ")}</small></span>
          <small className="workspace-record-stage-time">{timing?.duration_ms === undefined ? "" : formatDurationMs(timing.duration_ms)}</small>
        </div>;
      })}</div>
    </DetailGroup>}
    <DetailGroup title={`产物（${detail.artifacts.length}）`}>
      <RunArtifactPanel
        items={detail.artifacts.map(artifact => ({ key: artifact.name, name: artifact.name, path: artifact.path, kind: artifact.kind, stage: artifact.stage, agent: artifact.agent }))}
        emptyText="没有产物。"
        load={async item => {
          const preview = await loadStudioArtifactPreview(client, run.run_id, item.name, run.workspace.id);
          return { content: preview.content, truncated: preview.truncated, path: preview.path };
        }}
      />
    </DetailGroup>
    <DetailGroup title={`事件（${detail.events.length}）`}><EventList events={events} emptyText="没有事件记录。"/></DetailGroup>
  </>;
}

function ModernRecordDetail({ client, record, detail }: { client: StudioApiClient; record: ActivityRecordView; detail: ModernRecordDetail }) {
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
      ["工作空间", record.workspaceLabel ?? ""],
      ["Prompt 来源", promptSourceLabel(call?.prompt_source)],
      ["输出路径", call?.output_path ?? "", 2, undefined, true],
      ["Prompt SHA256", shortHash(call?.prompt_ref?.sha256), 2, undefined, true],
      ["Output SHA256", shortHash(call?.output_ref?.sha256), 2, undefined, true],
      ["Call 退出码", exitCode || "未记录", undefined, exitCodeTone(exitCode || "未记录")],
      ["脱敏", redactionLabel(call?.redactions_applied, call?.redaction_state)],
      ["排队耗时", queuedLabel(call?.created_at ?? record.createdAt, call?.started_at)],
      ["最后心跳", heartbeatStatuses.has(status) ? heartbeatLabel(call?.heartbeat_at) : ""],
      ["对比组", call?.comparison_group_id ?? ""],
      ...callWorkerMetrics(record, exitCode),
    ];
    const outputText = detail.output?.text || unwrapCallOutput(result?.stdout || "");
    const stderrText = detail.stderr?.text || result?.stderr || "";
    return <>
      <CallSummary
        title={call?.title ?? record.title ?? ""}
        statusText={recordStatusLabel(record.kind, status)}
        statusTone={statusTone(status)}
        agent={call?.agent_id ? [call.agent_id, call.adapter].filter(Boolean).join(" · ") : record.agentLabel ?? call?.adapter ?? ""}
        model={call?.model ?? ""}
        cwd={call?.cwd ?? ""}
        startedAt={call?.started_at ? formatLocalDateTime(call.started_at) : record.createdAt ? formatLocalDateTime(record.createdAt) : ""}
        completedAt={call?.completed_at ? formatLocalDateTime(call.completed_at) : ""}
        duration={call?.duration_ms == null ? "" : formatDurationMs(call.duration_ms)}
        resultStatus={resultLabel}
        resultStatusTone={statusTone(resultStatus)}
        tokensIn={call?.tokens_in}
        tokensOut={call?.tokens_out}
        error={errorTone === "danger" && errorText ? { text: errorText, tone: errorTone } : undefined}
        more={more}
      />
      <RelatedList label="关联 Run" values={call?.related_run_ids}/>
      <RelatedList label="关联 Call" values={call?.related_call_ids}/>
      <RelatedList label="关联文件" values={call?.related_files}/>
      <ArtifactTabs label="Prompt、Output 与 Stderr" items={[
        { key: "prompt", label: "Prompt", path: "prompt.md", content: detail.prompt?.text ?? "", truncated: detail.prompt?.truncated, present: !!detail.prompt, emptyText: detail.prompt ? "Prompt 为空。" : "还没有可读取的 Prompt 产物。", size: detail.prompt?.size },
        { key: "output", label: "Output", path: "output.md", content: outputText, truncated: detail.output?.truncated, present: !!outputText, note: incompleteOutputNote(status), emptyText: status === "running" || status === "starting" ? "仍在执行，暂无输出。" : "没有生成输出。", size: detail.output?.size },
        { key: "stderr", label: "Stderr", path: "stderr.txt", content: stderrText, truncated: detail.stderr?.truncated, present: !!stderrText, error: true, log: true, emptyText: "没有 Stderr 记录。", size: detail.stderr?.size },
      ]}/>
    </>;
  }
  const status = detail.runStatus, result = record.result;
  const stages = Array.isArray(status?.stages) ? status.stages.filter(stage => typeof stage === "string" && stage.trim()) : [];
  const stageNodes = runStageNodes(stages, status);
  const runStatus = recordStatus(record, status?.run_status);
  const verdict = status?.release_verdict?.value ?? (status?.release_verdict?.diagnostic ? "invalid" : undefined);
  const tokens = usageLabel(status?.usage_summary);
  const metrics: MetricItem[] = [
    ["Run ID", record.id, 2],
    ["标题", status?.title ?? record.title ?? "", 2],
    ["运行状态", recordStatusLabel(record.kind, runStatus), undefined, statusTone(runStatus)],
    ["当前阶段", status?.current_stage ? workflowStageLabel(status.current_stage) : "无", undefined, status?.current_stage ? "info" : "muted"],
    stageProgress(stageNodes.map(node => node.id), status?.stage_status),
    ["创建", status?.created_at ? formatLocalDateTime(status.created_at) : record.createdAt ? formatLocalDateTime(record.createdAt) : "", undefined, "timing"],
    ["更新", status?.updated_at ? formatLocalDateTime(status.updated_at) : "", undefined, "timing"],
    ["用户门禁", status?.user_gate === undefined ? "" : status.user_gate ? "启用" : "未启用", undefined, status?.user_gate ? "info" : "muted"],
    ["发布结论", status ? releaseVerdictLabel(verdict) : "", undefined, releaseTone(verdict)],
    ["Token", tokens, undefined, tokenTone(tokens)],
    ...workerMetrics(record),
  ];
  const events = [...(detail.events ?? [])].sort((left, right) => (right.timestamp ?? "").localeCompare(left.timestamp ?? "")).slice(0, 60);
  return <>
    <MetricGrid items={metrics}/>
    {stageNodes.length > 0 && <DetailGroup title="阶段">
      <div className="workspace-record-stages">{stageNodes.map(node => {
        const stage = node.id;
        const stageState = status?.stage_status?.[stage] ?? "pending";
        const timing = status?.stage_timing?.[stage];
        const agents = listText(status?.stage_assignments?.[stage]);
        return <div className="workspace-record-stage" key={stage}>
          <Badge size="xs" color={statusColor(stageState)}>{stageStatusLabel(stageState)}</Badge>
          <span className="workspace-record-stage-main"><strong>{workflowStageLabel(node.type)}</strong><small>{[agents, timing?.attempt_count ? `${timing.attempt_count} 次尝试` : ""].filter(Boolean).join(" · ")}</small></span>
          <small className="workspace-record-stage-time">{timing?.duration_ms === undefined ? "" : formatDurationMs(timing.duration_ms)}</small>
        </div>;
      })}</div>
    </DetailGroup>}
    <DetailGroup title={detail.artifacts ? `产物（${detail.artifacts.length}）` : "产物"}>
      <RunArtifactPanel items={detail.artifacts ?? []} emptyText={detail.artifacts ? "没有登记产物。" : "还没有可读取的产物清单。"} load={async item => {
        if (item.path.startsWith("/")) throw new Error("该产物位于运行目录之外，请从磁盘查看。");
        const artifact = await readRecordArtifact(client, record, item.path);
        if (!artifact) throw new Error("无法读取该产物。");
        return { content: artifact.text, truncated: artifact.truncated, path: item.path, size: artifact.size };
      }}/>
    </DetailGroup>
    <DetailGroup title={detail.events ? `事件（${detail.events.length}）` : "事件"}><EventList events={events} emptyText={detail.events ? "没有事件记录。" : "还没有可读取的事件流水。"}/></DetailGroup>
    <DetailGroup title="输出"><ArtifactBlock title="stdout" content={result?.stdout ?? ""} present={!!result?.stdout} emptyText="没有 stdout。" error={false}/></DetailGroup>
    <DetailGroup title="Stderr"><ArtifactBlock title="Stderr" content={result?.stderr ?? ""} present={!!result?.stderr} emptyText="没有 Stderr。" error/></DetailGroup>
  </>;
}
