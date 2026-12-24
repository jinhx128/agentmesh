import { ActionIcon, Alert, Badge, Button, Group, Loader, Modal, SegmentedControl, Stack, Text, TextInput } from "@mantine/core";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { StudioApiClient } from "../../api/client.js";
import { normalizeStudioApiError } from "../../api/client.js";
import { deleteStudioCall, loadStudioCallDetail, type StudioCallDetail, type StudioCallSummary } from "../../api/calls.js";
import { deleteStudioRun, loadStudioArtifactPreview, loadStudioRunDetail, type StudioRunDetail, type StudioRunEvent, type StudioRunSummary } from "../../api/runs.js";
import { renderMarkdownBlocks } from "../../app/markdown.js";
import { parse as parseToml } from "smol-toml";
import { workflowStageLabel } from "../../app/stages.js";
import { callErrorKindLabel, callResultStatusLabel, callStatusLabel, runStatusLabel } from "../../app/status-labels.js";
import { formatLocalDate, formatLocalDateTime, formatLocalTime } from "../../app/time.js";
import { ChevronIcon, RefreshIcon, TrashIcon } from "./WorkspaceIcons.js";
import { WorkspaceBrand } from "./WorkspaceNavigation.js";
import { NAVIGATION_DEFAULT_WIDTH, NAVIGATION_MAX_WIDTH, NAVIGATION_MIN_WIDTH, clampNavigationWidth, WORKSPACE_RESIZER_WIDTH } from "./storage.js";
import { useSidebarWidth } from "./sidebar-width.js";

export interface ActivityRecordView {
  id: string;
  kind: "call" | "run";
  workspaceId: string;
  conversationId: string | null;
  status: string;
  title?: string;
  createdAt?: string;
  workspaceLabel?: string;
  workspacePath?: string;
  agentLabel?: string;
  legacy?: boolean;
  result?: { stdout: string; stderr: string; exitCode: number | null };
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
  comparison_group_id?: string | null;
  related_files?: string[]; related_run_ids?: string[]; related_call_ids?: string[];
}
interface ModernRunStatus {
  run_status?: string; current_stage?: string; title?: string; created_at?: string; updated_at?: string;
  stages?: string[]; stage_status?: Record<string, string>;
  stage_timing?: Record<string, { duration_ms?: number; attempt_count?: number }>;
  stage_assignments?: Record<string, string[]>; user_gate?: boolean;
  release_verdict?: { verdict?: string } | null;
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

function statusColor(status: string): string {
  if (/fail|error|timeout|abort/i.test(status)) return "red";
  if (/success|completed/i.test(status)) return "green";
  if (/running|pending|await/i.test(status)) return "blue";
  return "gray";
}

function activityStatusLabel(status: string): string {
  return {
    completed: "完成", cancelled: "已取消", unknown: "结果未知", running: "运行中", not_spawned: "未启动",
  }[status] ?? status;
}

function stageStatusLabel(status: string): string {
  return {
    planned: "待执行", running: "运行中", completed: "完成", failed: "失败", timed_out: "超时",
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
  return (values ?? []).filter(Boolean).join("、");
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
  try { return JSON.parse(artifact.text) as T; } catch { return undefined; }
}

function parseEventLines(artifact: LoadedArtifact | undefined): StudioRunEvent[] {
  if (!artifact) return [];
  return artifact.text.split("\n").flatMap(line => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line) as StudioRunEvent]; } catch { return []; }
  });
}

/** Parses the packet's artifacts.toml manifest into the entries the detail pane can preview. */
function parseArtifactManifest(artifact: LoadedArtifact | undefined): RunArtifactItem[] {
  if (!artifact) return [];
  try {
    const manifest = parseToml(artifact.text) as { artifacts?: Record<string, { path?: unknown; kind?: unknown; stage?: unknown; agent?: unknown }> };
    return Object.entries(manifest.artifacts ?? {}).flatMap(([name, entry]) => typeof entry?.path === "string" && entry.path
      ? [{ key: name, name, path: entry.path, kind: typeof entry.kind === "string" ? entry.kind : "", stage: typeof entry.stage === "string" ? entry.stage : undefined, agent: typeof entry.agent === "string" ? entry.agent : undefined }]
      : []);
  } catch { return []; }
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
                return <div key={recordKey(record)} className={`workspace-record-row-wrap ${active ? "is-selected" : ""}`}>
                  <button type="button" className={`workspace-record-row ${active ? "is-selected" : ""}`} title={`${recordTitle(record)} · ${record.status}`} onClick={() => select(record)}>
                    <span className="workspace-record-row-leading">
                      <span className={`workspace-record-status-dot is-${statusColor(record.status)}`} aria-hidden="true"/>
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
    <header>
      <div>
        <Text className="workspace-record-detail-title">{recordTitle(record)}</Text>
      </div>
      {record.conversationId && <Button size="compact-xs" variant="light" onClick={() => onOpenConversation(record.workspaceId, record.conversationId!)}>关联会话</Button>}
    </header>
    <div className="workspace-record-detail-body">
      {state.status === "loading" && <Group className="workspace-record-detail-loading"><Loader size="sm"/><Text size="sm">读取详情…</Text></Group>}
      {state.status === "error" && <Alert color="red">{state.message}</Alert>}
      {state.status === "ready" && state.call && <LegacyCallDetail detail={state.call}/>}
      {state.status === "ready" && state.run && <LegacyRunDetail client={client} detail={state.run}/>}
      {state.status === "ready" && state.modern && <ModernRecordDetail client={client} record={record} detail={state.modern}/>}
    </div>
  </aside>;
}

type MetricItem = [label: string, value: string, span?: number];

function MetricGrid({ items }: { items: MetricItem[] }) {
  const visible = items.filter(([, value]) => value.length > 0);
  if (!visible.length) return null;
  return <dl className="workspace-record-metrics">{visible.map(([label, value, span]) => <div key={label} style={span && span > 1 ? { gridColumn: `span ${span}` } : undefined}><dt>{label}</dt><dd title={value}>{value}</dd></div>)}</dl>;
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

function ArtifactBlock({ title, path, content, truncated = false, present = true, error = false, emptyText, size }: {
  title: string; path?: string | null; content: string; truncated?: boolean; present?: boolean; error?: boolean; emptyText: string; size?: number;
}) {
  const text = present ? stripAnsi(content) : "";
  const byteSize = present ? size ?? textBytes(content) : undefined;
  const meta = [formatByteSize(byteSize), path ?? "", truncated ? "已截断" : ""].filter(Boolean).join(" · ");
  return <section className="workspace-record-artifact">
    <header>
      <Text fw={600} size="sm">{title}</Text>
      <Text size="xs" c="dimmed" component="span">{meta}</Text>
    </header>
    {!text.trim() ? <Text size="sm" c="dimmed">{emptyText}</Text>
      : isMarkdownPath(path) ? <div className="artifact-markdown workspace-record-markdown">{renderMarkdownBlocks(text)}</div>
        : <pre className={error ? "is-error" : undefined}>{text}</pre>}
  </section>;
}

type ArtifactTabItem = {
  key: string; label: string; path?: string | null; content: string;
  truncated?: boolean; present?: boolean; error?: boolean; emptyText: string; size?: number;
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
    ><ArtifactBlock title={item.label} path={item.path} content={item.content} truncated={item.truncated} present={item.present} error={item.error} emptyText={item.emptyText} size={item.size}/></div>)}
  </div>;
}

function EventList({ events, emptyText }: { events: StudioRunEvent[]; emptyText: string }) {
  if (!events.length) return <Text size="sm" c="dimmed">{emptyText}</Text>;
  return <Stack gap={3} className="workspace-record-events">{events.map((event, index) => <Text size="xs" c="dimmed" key={`${event.timestamp ?? "event"}:${index}`}>{event.timestamp ? `${formatLocalDateTime(event.timestamp)} · ` : ""}{event.event ?? "event"}{event.stage ? ` · ${workflowStageLabel(event.stage)}` : ""}{event.agent ? ` · ${event.agent}` : ""}</Text>)}</Stack>;
}

function LegacyCallDetail({ detail }: { detail: StudioCallDetail }) {
  const call = detail.call;
  const metrics: MetricItem[] = [
    ["Call ID", call.id, 2],
    ["标题", call.title ?? "", 2],
    ["状态", callStatusLabel(call.status)],
    ["Agent", call.agent_id ?? call.adapter],
    ["Adapter", call.adapter],
    ["模型", call.model ?? "未记录"],
    ["开始", call.started_at ? formatLocalDateTime(call.started_at) : "未记录"],
    ["完成", call.completed_at ? formatLocalDateTime(call.completed_at) : "未完成"],
    ["耗时", formatDurationMs(call.duration_ms)],
    ["退出码", call.exit_code === null ? "未记录" : String(call.exit_code)],
    ["错误类型", callErrorKindLabel(call.error_kind)],
    ["结果处理", callResultStatusLabel(call.result_status)],
    ["Prompt 来源", promptSourceLabel(call.prompt_source)],
    ["执行目录", call.cwd, 2],
    ["工作空间", `${call.workspace.label} · ${call.workspace.path}`],
    ["Token", call.tokens_in === null && call.tokens_out === null ? "" : tokenUsageLabel(call.tokens_in, call.tokens_out)],
    ["对比组", call.comparison_group_id ?? ""],
    ["被替换为", call.replaced_by_call_id ?? ""],
  ];
  return <>
    <MetricGrid items={metrics}/>
    {call.error_summary && <Alert color={call.status === "success" ? "yellow" : "red"}>{call.error_summary}</Alert>}
    <Warnings warnings={detail.warnings ?? call.warnings ?? []}/>
    <RelatedList label="关联 Run" values={call.related_run_ids}/>
    <RelatedList label="关联 Call" values={call.related_call_ids}/>
    <RelatedList label="关联文件" values={call.related_files}/>
    <ArtifactTabs label="Prompt、Output 与 Stderr" items={[
      { key: "prompt", label: "Prompt", path: detail.prompt.path ?? "prompt.md", content: stripAnsi(detail.prompt.content), truncated: detail.prompt.truncated, present: detail.prompt.present, emptyText: "没有记录 Prompt", size: detail.prompt.present ? textBytes(detail.prompt.content) : undefined },
      { key: "output", label: "Output", path: detail.output.path ?? "output.md", content: stripAnsi(detail.output.content), truncated: detail.output.truncated, present: detail.output.present, emptyText: "没有生成输出。", size: detail.output.present ? textBytes(detail.output.content) : undefined },
      { key: "stderr", label: "Stderr", path: detail.stderr.path ?? "stderr.txt", content: stripAnsi(detail.stderr.content), truncated: detail.stderr.truncated, present: detail.stderr.present, error: true, emptyText: "没有 Stderr 记录。", size: detail.stderr.present ? textBytes(detail.stderr.content) : undefined },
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
  const stages = run.stages;
  const completed = Object.values(run.stage_status).filter(status => status === "completed").length;
  const recordedUsage = (detail.status as { usage_summary?: ModernRunStatus["usage_summary"] } | undefined)?.usage_summary;
  const metrics: MetricItem[] = [
    ["Run ID", run.run_id, 2],
    ["标题", run.title ?? "", 2],
    ["状态", runStatusLabel(run.run_status)],
    ["工作流", run.workflow ?? "未记录"],
    ["当前阶段", run.current_stage ? workflowStageLabel(run.current_stage) : "无"],
    ["阶段进度", `${completed}/${stages.length}`],
    ["创建", formatLocalDateTime(run.created_at)],
    ["更新", formatLocalDateTime(run.updated_at)],
    ["运行目录", run.run_dir ?? "", 2],
    ["工作空间", `${run.workspace.label} · ${run.workspace.path}`],
    ["Token", usageLabel(recordedUsage)],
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
    const tokens = call && (call.tokens_in !== null && call.tokens_in !== undefined || call.tokens_out !== null && call.tokens_out !== undefined)
      ? tokenUsageLabel(call.tokens_in, call.tokens_out) : "";
    const metrics: MetricItem[] = [
      ["Call ID", record.id, 2],
      ["标题", call?.title ?? record.title ?? "", 2],
      ["状态", activityStatusLabel(record.status)],
      ["Agent", call?.agent_id ?? record.agentLabel ?? ""],
      ["Adapter", call?.adapter ?? ""],
      ["模型", call?.model ?? ""],
      ["开始", call?.started_at ? formatLocalDateTime(call.started_at) : record.createdAt ? formatLocalDateTime(record.createdAt) : ""],
      ["完成", call?.completed_at ? formatLocalDateTime(call.completed_at) : ""],
      ["耗时", call?.duration_ms === null || call?.duration_ms === undefined ? "" : formatDurationMs(call.duration_ms)],
      ["退出码", call?.exit_code === null || call?.exit_code === undefined ? result ? String(result.exitCode ?? "未记录") : "" : String(call.exit_code)],
      ["错误类型", call?.error_kind ? callErrorKindLabel(call.error_kind) : ""],
      ["结果处理", call?.result_status ? callResultStatusLabel(call.result_status as Parameters<typeof callResultStatusLabel>[0]) : ""],
      ["Prompt 来源", promptSourceLabel(call?.prompt_source)],
      ["执行目录", call?.cwd ?? "", 2],
      ["Token", tokens],
      ["对比组", call?.comparison_group_id ?? ""],
    ];
    const outputText = detail.output?.text || unwrapCallOutput(result?.stdout || "");
    const stderrText = detail.stderr?.text || result?.stderr || "";
    return <>
      <MetricGrid items={metrics}/>
      {call?.error_summary && <Alert color={/success|completed/i.test(record.status) ? "yellow" : "red"}>{call.error_summary}</Alert>}
      <RelatedList label="关联 Run" values={call?.related_run_ids}/>
      <RelatedList label="关联 Call" values={call?.related_call_ids}/>
      <RelatedList label="关联文件" values={call?.related_files}/>
      <ArtifactTabs label="Prompt、Output 与 Stderr" items={[
        { key: "prompt", label: "Prompt", path: "prompt.md", content: detail.prompt?.text ?? "", truncated: detail.prompt?.truncated, present: !!detail.prompt, emptyText: detail.prompt ? "Prompt 为空。" : "还没有可读取的 Prompt 产物。", size: detail.prompt?.size },
        { key: "output", label: "Output", path: "output.md", content: outputText, truncated: detail.output?.truncated, present: !!outputText, emptyText: record.status === "running" ? "仍在执行，暂无输出。" : "没有生成输出。", size: detail.output?.size },
        { key: "stderr", label: "Stderr", path: "stderr.txt", content: stderrText, truncated: detail.stderr?.truncated, present: !!stderrText, error: true, emptyText: "没有 Stderr 记录。", size: detail.stderr?.size },
      ]}/>
    </>;
  }
  const status = detail.runStatus, result = record.result;
  const stages = status?.stages ?? [];
  const completed = Object.values(status?.stage_status ?? {}).filter(item => item === "completed").length;
  const metrics: MetricItem[] = [
    ["Run ID", record.id, 2],
    ["标题", status?.title ?? record.title ?? "", 2],
    ["运行状态", status?.run_status ? runStatusLabel(status.run_status) : activityStatusLabel(record.status)],
    ["当前阶段", status?.current_stage ? workflowStageLabel(status.current_stage) : "无"],
    ["阶段进度", stages.length ? `${completed}/${stages.length}` : ""],
    ["创建", status?.created_at ? formatLocalDateTime(status.created_at) : record.createdAt ? formatLocalDateTime(record.createdAt) : ""],
    ["更新", status?.updated_at ? formatLocalDateTime(status.updated_at) : ""],
    ["用户门禁", status?.user_gate === undefined ? "" : status.user_gate ? "启用" : "未启用"],
    ["发布结论", status?.release_verdict?.verdict ?? ""],
    ["Token", usageLabel(status?.usage_summary)],
    ["退出码", result ? String(result.exitCode ?? "未记录") : ""],
  ];
  const events = [...(detail.events ?? [])].sort((left, right) => (right.timestamp ?? "").localeCompare(left.timestamp ?? "")).slice(0, 60);
  return <>
    <MetricGrid items={metrics}/>
    {stages.length > 0 && <DetailGroup title="阶段">
      <div className="workspace-record-stages">{stages.map(stage => {
        const stageState = status?.stage_status?.[stage] ?? "pending";
        const timing = status?.stage_timing?.[stage];
        const agents = listText(status?.stage_assignments?.[stage]);
        return <div className="workspace-record-stage" key={stage}>
          <Badge size="xs" color={statusColor(stageState)}>{stageStatusLabel(stageState)}</Badge>
          <span className="workspace-record-stage-main"><strong>{workflowStageLabel(stage)}</strong><small>{[agents, timing?.attempt_count ? `${timing.attempt_count} 次尝试` : ""].filter(Boolean).join(" · ")}</small></span>
          <small className="workspace-record-stage-time">{timing?.duration_ms === undefined ? "" : formatDurationMs(timing.duration_ms)}</small>
        </div>;
      })}</div>
    </DetailGroup>}
    <DetailGroup title={`产物（${detail.artifacts?.length ?? 0}）`}>
      <RunArtifactPanel items={detail.artifacts ?? []} emptyText={detail.artifacts ? "没有登记产物。" : "还没有可读取的产物清单。"} load={async item => {
        if (item.path.startsWith("/")) throw new Error("该产物位于运行目录之外，请从磁盘查看。");
        const artifact = await readRecordArtifact(client, record, item.path);
        if (!artifact) throw new Error("无法读取该产物。");
        return { content: artifact.text, truncated: artifact.truncated, path: item.path, size: artifact.size };
      }}/>
    </DetailGroup>
    <DetailGroup title={`事件（${detail.events?.length ?? 0}）`}><EventList events={events} emptyText={detail.events ? "没有事件记录。" : "还没有可读取的事件流水。"}/></DetailGroup>
    <DetailGroup title="输出"><ArtifactBlock title="stdout" content={result?.stdout ?? ""} present={!!result?.stdout} emptyText="没有 stdout。" error={false}/></DetailGroup>
    <DetailGroup title="Stderr"><ArtifactBlock title="Stderr" content={result?.stderr ?? ""} present={!!result?.stderr} emptyText="没有 Stderr。" error/></DetailGroup>
  </>;
}
