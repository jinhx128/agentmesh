import { Alert, Badge, Button, Checkbox, Group, Loader, Modal, SegmentedControl, Stack, Text, TextInput } from "@mantine/core";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { StudioApiClient } from "../../api/client.js";
import { normalizeStudioApiError } from "../../api/client.js";
import { deleteStudioCall, loadStudioCallDetail, type StudioCallDetail, type StudioCallSummary } from "../../api/calls.js";
import { deleteStudioRun, loadStudioArtifactPreview, loadStudioRunDetail, type StudioRunDetail, type StudioRunEvent, type StudioRunSummary } from "../../api/runs.js";
import { renderMarkdownBlocks } from "../../app/markdown.js";
import { parse as parseToml } from "smol-toml";
import { workflowStageLabel } from "../../app/stages.js";
import { callErrorKindLabel, callResultStatusLabel, callStatusLabel, runStatusLabel } from "../../app/status-labels.js";
import { formatLocalDateTime } from "../../app/time.js";
import type { WorkspaceMeta } from "./model.js";
import { TrashIcon } from "./WorkspaceIcons.js";
import { ACTIVITY_DETAIL_DEFAULT_WIDTH, ACTIVITY_DETAIL_MAX_WIDTH, ACTIVITY_DETAIL_MIN_WIDTH, clampActivityDetailWidth, readActivityDetailWidth, WORKSPACE_RESIZER_WIDTH, writeActivityDetailWidth } from "./storage.js";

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
    title: call.title?.trim() || call.purpose, createdAt: call.created_at,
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

interface LoadedArtifact { text: string; truncated: boolean }

/** Metadata the CLI also persists next to a recorded call's prompt/output artifacts. */
interface ModernCallRecord {
  title?: string; agent_id?: string | null; adapter?: string; model?: string | null; purpose?: string;
  status?: string; cwd?: string; created_at?: string; started_at?: string | null; completed_at?: string | null;
  duration_ms?: number | null; exit_code?: number | null; error_kind?: string; error_summary?: string | null;
  prompt_source?: string; result_status?: string; tokens_in?: number | null; tokens_out?: number | null;
  cost_estimate_usd?: number | null; comparison_group_id?: string | null;
  related_files?: string[]; related_run_ids?: string[]; related_call_ids?: string[];
}
interface ModernRunStatus {
  run_status?: string; current_stage?: string; title?: string; created_at?: string; updated_at?: string;
  stages?: string[]; stage_status?: Record<string, string>;
  stage_timing?: Record<string, { duration_ms?: number; attempt_count?: number }>;
  stage_assignments?: Record<string, string[]>; user_gate?: boolean;
  release_verdict?: { verdict?: string } | null;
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

function recordTitle(record: ActivityRecordView): string {
  return record.title?.trim() || (record.kind === "call" ? "独立调用" : "工作流运行");
}

function recordKey(record: ActivityRecordView): string {
  return `${record.kind}:${record.workspaceId}:${record.id}`;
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

/** Reads a call.json / status.json / prompt.md style file through the record's artifact route. */
async function readRecordArtifact(client: StudioApiClient, record: ActivityRecordView, relative: string): Promise<LoadedArtifact | undefined> {
  const kind = record.kind === "call" ? "calls" : "runs";
  try {
    return await client.getJson<LoadedArtifact>(`/api/v1/${kind}/${encodeURIComponent(record.id)}/artifacts?workspaceId=${encodeURIComponent(record.workspaceId)}&path=${encodeURIComponent(relative)}`);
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
      readRecordArtifact(client, record, "stderr.txt"),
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

export function WorkspaceActivityRecords({ client, records, workspaces, loading = false, onOpenConversation, onDeleted, onDetailActionChange }: {
  client: StudioApiClient;
  records: ActivityRecordView[];
  workspaces: WorkspaceMeta[];
  loading?: boolean;
  onOpenConversation: (workspaceId: string, conversationId: string) => void;
  /** Lets the owner drop record(s) from its list once the backend confirms deletion. */
  onDeleted?: (record: ActivityRecordView | ActivityRecordView[]) => void;
  /** Publishes the detail toggle so the workspace toolbar can host it. */
  onDetailActionChange?: (action: { collapsed: boolean; toggle: () => void } | null) => void;
}) {
  const [query, setQuery] = useState(""), [kind, setKind] = useState<"all" | "call" | "run">("all");
  const [selected, setSelected] = useState<ActivityRecordView>(), [detail, setDetail] = useState<DetailState>({ status: "idle" });
  const [pendingDelete, setPendingDelete] = useState<ActivityRecordView>(), [deleteBusy, setDeleteBusy] = useState(false), [deleteError, setDeleteError] = useState<string>();
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(() => new Set()), [batchOpen, setBatchOpen] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false), [batchProgress, setBatchProgress] = useState<{ done: number; total: number }>(), [batchError, setBatchError] = useState<string>();
  const [detailWidth, setDetailWidth] = useState(readActivityDetailWidth), [resizing, setResizing] = useState(false), [collapsed, setCollapsed] = useState(false);
  const [page, setPage] = useState(1), [pageSize, setPageSize] = useState(50), [viewportWidth, setViewportWidth] = useState(1200);
  const shell = useRef<HTMLDivElement>(null), resizeOrigin = useRef<{ x: number; width: number } | undefined>(undefined);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return records.filter(record => (kind === "all" || record.kind === kind) && (!needle || [recordTitle(record), record.workspaceLabel, record.workspacePath, record.agentLabel, record.id].some(value => value?.toLowerCase().includes(needle))));
  }, [records, kind, query]);
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(page, pageCount);
  const pageRecords = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  const detailVisible = !!selected && !collapsed;
  const checkedRecords = useMemo(() => records.filter(record => checkedKeys.has(recordKey(record))), [checkedKeys, records]);
  const checkedInPage = pageRecords.filter(record => checkedKeys.has(recordKey(record))).length;
  const allPageChecked = pageRecords.length > 0 && checkedInPage === pageRecords.length;
  // Selection follows the visible result set: changing the filter or page size drops stale picks.
  useEffect(() => { setCheckedKeys(new Set()); setPage(1); }, [kind, query, pageSize]);
  useEffect(() => { if (page > pageCount) setPage(pageCount); }, [page, pageCount]);
  const fittedDetailWidth = Math.max(ACTIVITY_DETAIL_MIN_WIDTH, Math.min(clampActivityDetailWidth(detailWidth), Math.max(ACTIVITY_DETAIL_MIN_WIDTH, viewportWidth - 360 - WORKSPACE_RESIZER_WIDTH)));
  useEffect(() => {
    const element = shell.current;
    if (!element) return;
    const update = () => setViewportWidth(element.clientWidth); update();
    const observer = new ResizeObserver(update); observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => writeActivityDetailWidth(detailWidth), [detailWidth]);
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
        ? loadStudioCallDetail(client, selected.id, selected.workspaceId).then(call => ({ call }))
        : loadStudioRunDetail(client, selected.id, { workspaceId: selected.workspaceId, eventLimit: 100 }).then(run => ({ run }))
      : loadModernDetail(client, selected).then(modern => ({ modern }));
    void promise.then(value => { if (live) setDetail({ status: "ready", ...value }); }).catch(error => { if (live) setDetail({ status: "error", message: normalizeStudioApiError(error).message }); });
    return () => { live = false; };
  }, [client, selected]);
  const resize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = resizeOrigin.current;
    if (origin) setDetailWidth(clampActivityDetailWidth(origin.width + origin.x - event.clientX));
  };
  const stop = (event: ReactPointerEvent<HTMLDivElement>) => {
    resizeOrigin.current = undefined; setResizing(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const select = (record: ActivityRecordView) => { setSelected(record); setCollapsed(false); };
  const toggleChecked = (record: ActivityRecordView) => setCheckedKeys(prev => {
    const next = new Set(prev), key = recordKey(record);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const toggleAllPage = () => setCheckedKeys(prev => {
    const next = new Set(prev);
    if (allPageChecked) pageRecords.forEach(record => next.delete(recordKey(record)));
    else pageRecords.forEach(record => next.add(recordKey(record)));
    return next;
  });
  const toggleDetail = useCallback(() => setCollapsed(value => !value), []);
  useEffect(() => {
    onDetailActionChange?.(selected ? { collapsed, toggle: toggleDetail } : null);
  }, [collapsed, onDetailActionChange, selected, toggleDetail]);
  useEffect(() => () => onDetailActionChange?.(null), [onDetailActionChange]);
  const confirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleteBusy(true); setDeleteError(undefined);
    try {
      const record = pendingDelete;
      await deleteActivityRecord(client, record);
      setCheckedKeys(prev => { const next = new Set(prev); next.delete(recordKey(record)); return next; });
      if (selected?.id === record.id && selected.kind === record.kind && selected.workspaceId === record.workspaceId) setSelected(undefined);
      onDeleted?.(record);
      setPendingDelete(undefined);
    } catch (error) {
      setDeleteError(normalizeStudioApiError(error).message);
    } finally {
      setDeleteBusy(false);
    }
  };
  const runBatchDelete = async () => {
    const targets = checkedRecords;
    if (!targets.length) return;
    setBatchBusy(true); setBatchProgress({ done: 0, total: targets.length }); setBatchError(undefined);
    const queue = [...targets], succeeded: ActivityRecordView[] = [], failed: ActivityRecordView[] = [];
    let done = 0;
    // Bounded concurrency keeps the local service responsive while a large selection drains.
    const worker = async () => {
      for (;;) {
        const record = queue.shift();
        if (!record) return;
        try { await deleteActivityRecord(client, record); succeeded.push(record); }
        catch { failed.push(record); }
        done += 1; setBatchProgress({ done, total: targets.length });
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker));
    if (succeeded.length) onDeleted?.(succeeded);
    if (selected && succeeded.some(record => recordKey(record) === recordKey(selected))) setSelected(undefined);
    setCheckedKeys(new Set(failed.map(recordKey)));
    if (failed.length) {
      setBatchError(`已删除 ${succeeded.length} 条，失败 ${failed.length} 条：${failed.slice(0, 3).map(recordTitle).join("、")}${failed.length > 3 ? " 等" : ""}。运行中的记录不能删除，可稍后重试。`);
    } else {
      setBatchOpen(false); setBatchProgress(undefined);
    }
    setBatchBusy(false);
  };
  return <div
    ref={shell}
    className={`workspace-record-shell ${detailVisible ? "has-detail" : ""}`}
    style={{ gridTemplateColumns: detailVisible ? `minmax(320px,1fr) ${WORKSPACE_RESIZER_WIDTH}px ${fittedDetailWidth}px` : "minmax(0,1fr)" }}
  >
    <section className="workspace-record-list-column" aria-label="本机运行记录列表">
      <header className="workspace-record-list-header">
        <div>
          <Text className="workspace-record-kicker">ACTIVITY HISTORY</Text>
          <Group gap="sm" align="baseline"><Text className="workspace-record-title">本机运行记录</Text><Badge variant="light">{records.length} 条</Badge></Group>
          <Text size="xs" c="dimmed">所有已登记工作空间的新版与历史 Call / Run；删除会同时移除对应产物。</Text>
        </div>
        <TextInput className="workspace-record-search" aria-label="搜索运行记录" placeholder="搜索标题、工作空间、Agent 或 ID" value={query} onChange={event => setQuery(event.currentTarget.value)}/>
      </header>
      <Group justify="space-between" className="workspace-record-tools">
        <Group gap="md">
          <SegmentedControl value={kind} onChange={value => setKind(value === "call" || value === "run" ? value : "all")} data={[{ value: "all", label: `全部 ${records.length}` }, { value: "call", label: `Call ${records.filter(record => record.kind === "call").length}` }, { value: "run", label: `Run ${records.filter(record => record.kind === "run").length}` }]} />
          <Checkbox size="xs" label="全选本页" aria-label="全选本页" checked={allPageChecked} indeterminate={checkedInPage > 0 && !allPageChecked} disabled={!pageRecords.length} onChange={toggleAllPage}/>
        </Group>
        <Group gap="sm">
          <Button size="compact-xs" variant="light" color="red" disabled={!checkedRecords.length} onClick={() => { setBatchError(undefined); setBatchProgress(undefined); setBatchOpen(true); }}>批量删除{checkedRecords.length ? ` (${checkedRecords.length})` : ""}</Button>
          <Text size="xs" c="dimmed">共 {filtered.length} 条匹配</Text>
        </Group>
      </Group>
      <Stack gap={0} className="workspace-record-list">
        {loading && <Group className="workspace-record-loading" justify="center"><Loader size="sm"/><Text size="sm" c="dimmed">读取本机运行记录…</Text></Group>}
        {pageRecords.map(record => {
          const workspace = workspaces.find(item => item.id === record.workspaceId), active = selected?.id === record.id && selected.kind === record.kind;
          return <div key={`${record.kind}:${record.workspaceId}:${record.id}`} className={`workspace-record-row-wrap ${active ? "is-selected" : ""}`}>
            <Checkbox className="workspace-record-check" size="xs" aria-label={`选择运行记录 ${recordTitle(record)}`} checked={checkedKeys.has(recordKey(record))} onChange={() => toggleChecked(record)} onClick={event => event.stopPropagation()}/>
            <button type="button" className={`workspace-record-row ${active ? "is-selected" : ""}`} onClick={() => select(record)}>
              <span className="workspace-record-row-leading">
                <Badge size="xs" variant="light">{record.kind === "call" ? "CALL" : "RUN"}</Badge>
                <span className="workspace-record-row-main"><strong>{recordTitle(record)}</strong><small>{record.workspaceLabel ?? workspace?.label ?? record.workspaceId}{record.agentLabel ? ` · ${record.agentLabel}` : ""}</small></span>
                <span className="workspace-record-row-trailing"><Badge size="xs" color={statusColor(record.status)}>{record.status}</Badge><small>{record.createdAt ? formatLocalDateTime(record.createdAt) : ""}</small></span>
              </span>
            </button>
            <Button className="workspace-record-delete" size="compact-xs" variant="subtle" aria-label={`删除运行记录 ${recordTitle(record)}`} title="删除这条记录" onClick={() => { setDeleteError(undefined); setPendingDelete(record); }}><TrashIcon/></Button>
          </div>;
        })}
        {!loading && !filtered.length && <Text c="dimmed" className="workspace-record-empty">没有匹配的运行记录。</Text>}
      </Stack>
      {!!filtered.length && <Group className="workspace-record-pager" justify="space-between" gap="sm">
        <Text size="xs" c="dimmed">第 {currentPage} / {pageCount} 页 · 每页 {pageSize} 条</Text>
        <Group gap="xs">
          <SegmentedControl size="xs" value={String(pageSize)} onChange={value => setPageSize(Number(value) || 50)} data={["50", "100", "200"]} aria-label="每页条数"/>
          <Button size="compact-xs" variant="default" disabled={currentPage <= 1} onClick={() => setPage(value => Math.max(1, value - 1))}>上一页</Button>
          <Button size="compact-xs" variant="default" disabled={currentPage >= pageCount} onClick={() => setPage(value => Math.min(pageCount, value + 1))}>下一页</Button>
        </Group>
      </Group>}
    </section>
    {detailVisible && <div
      className="workspace-file-resizer"
      role="separator"
      tabIndex={0}
      aria-label="拖动调整运行记录详情宽度，双击恢复默认宽度"
      aria-orientation="vertical"
      aria-valuemin={ACTIVITY_DETAIL_MIN_WIDTH}
      aria-valuemax={ACTIVITY_DETAIL_MAX_WIDTH}
      aria-valuenow={fittedDetailWidth}
      title={`拖动调整详情宽度，双击恢复 ${ACTIVITY_DETAIL_DEFAULT_WIDTH}px`}
      onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); resizeOrigin.current = { x: event.clientX, width: fittedDetailWidth }; setResizing(true); }}
      onPointerMove={resize}
      onPointerUp={stop}
      onPointerCancel={stop}
      onDoubleClick={() => setDetailWidth(ACTIVITY_DETAIL_DEFAULT_WIDTH)}
      onKeyDown={event => { const next = event.key === "Home" ? ACTIVITY_DETAIL_MIN_WIDTH : event.key === "End" ? ACTIVITY_DETAIL_MAX_WIDTH : event.key === "ArrowLeft" ? fittedDetailWidth + 20 : event.key === "ArrowRight" ? fittedDetailWidth - 20 : undefined; if (next !== undefined) { event.preventDefault(); setDetailWidth(clampActivityDetailWidth(next)); } }}
    />}
    {detailVisible && selected && <ActivityRecordDetail client={client} record={selected} state={detail} onOpenConversation={onOpenConversation}/>}
    <Modal opened={!!pendingDelete} onClose={() => { if (!deleteBusy) setPendingDelete(undefined); }} title="删除运行记录" centered size="sm">
      <Stack gap="md">
        <Text size="sm">确定删除「{pendingDelete ? recordTitle(pendingDelete) : ""}」？这条记录的执行状态、输出和相关产物会一并删除，无法恢复。</Text>
        {deleteError && <Alert color="red">{deleteError}</Alert>}
        <Group justify="flex-end"><Button variant="default" disabled={deleteBusy} onClick={() => setPendingDelete(undefined)}>取消</Button><Button color="red" loading={deleteBusy} onClick={() => void confirmDelete()}>删除</Button></Group>
      </Stack>
    </Modal>
    <Modal opened={batchOpen} onClose={() => { if (!batchBusy) { setBatchOpen(false); setBatchProgress(undefined); } }} title="批量删除运行记录" centered size="sm">
      <Stack gap="md">
        <Text size="sm">确定删除选中的 {checkedRecords.length} 条记录？执行状态、输出和相关产物会一并删除，无法恢复。</Text>
        {batchProgress && <Text size="sm" c="dimmed">已处理 {batchProgress.done}/{batchProgress.total} 条…</Text>}
        {batchError && <Alert color="red">{batchError}</Alert>}
        <Group justify="flex-end">
          <Button variant="default" disabled={batchBusy} onClick={() => { setBatchOpen(false); setBatchProgress(undefined); }}>取消</Button>
          <Button color="red" loading={batchBusy} disabled={!checkedRecords.length} onClick={() => void runBatchDelete()}>删除 {checkedRecords.length} 条</Button>
        </Group>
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
        <Text className="workspace-record-kicker">{record.kind === "call" ? "CALL DETAIL" : "RUN DETAIL"}</Text>
        <Text className="workspace-record-detail-title">{recordTitle(record)}</Text>
        <Text size="xs" c="dimmed">{record.workspaceLabel ?? record.workspaceId}{record.workspacePath ? ` · ${record.workspacePath}` : ""}</Text>
      </div>
      {record.conversationId && <Button size="compact-xs" variant="light" onClick={() => onOpenConversation(record.workspaceId, record.conversationId!)}>关联会话</Button>}
    </header>
    <div className="workspace-record-detail-body">
      {state.status === "loading" && <Group><Loader size="sm"/><Text size="sm">读取详情…</Text></Group>}
      {state.status === "error" && <Alert color="red">{state.message}</Alert>}
      {state.status === "ready" && state.call && <LegacyCallDetail detail={state.call}/>}
      {state.status === "ready" && state.run && <LegacyRunDetail client={client} detail={state.run}/>}
      {state.status === "ready" && state.modern && <ModernRecordDetail client={client} record={record} detail={state.modern}/>}
    </div>
  </aside>;
}

function MetricGrid({ items }: { items: Array<[string, string]> }) {
  const visible = items.filter(([, value]) => value.length > 0);
  if (!visible.length) return null;
  return <dl className="workspace-record-metrics">{visible.map(([label, value]) => <div key={label}><dt>{label}</dt><dd title={value}>{value}</dd></div>)}</dl>;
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

function ArtifactBlock({ title, path, content, truncated = false, present = true, error = false, emptyText }: {
  title: string; path?: string | null; content: string; truncated?: boolean; present?: boolean; error?: boolean; emptyText: string;
}) {
  const text = present ? stripAnsi(content) : "";
  return <section className="workspace-record-artifact">
    <header>
      <Text fw={600} size="sm">{title}</Text>
      <Text size="xs" c="dimmed" component="span">{path ?? ""}{truncated ? " · 已截断" : ""}</Text>
    </header>
    {!text.trim() ? <Text size="sm" c="dimmed">{emptyText}</Text>
      : isMarkdownPath(path) ? <div className="artifact-markdown workspace-record-markdown">{renderMarkdownBlocks(text)}</div>
        : <pre className={error ? "is-error" : undefined}>{text.length > 60_000 ? `${text.slice(0, 60_000)}\n\n[内容已截断]` : text}</pre>}
  </section>;
}

function EventList({ events, emptyText }: { events: StudioRunEvent[]; emptyText: string }) {
  if (!events.length) return <Text size="sm" c="dimmed">{emptyText}</Text>;
  return <Stack gap={3} className="workspace-record-events">{events.map((event, index) => <Text size="xs" c="dimmed" key={`${event.timestamp ?? "event"}:${index}`}>{event.timestamp ? `${formatLocalDateTime(event.timestamp)} · ` : ""}{event.event ?? "event"}{event.stage ? ` · ${workflowStageLabel(event.stage)}` : ""}{event.agent ? ` · ${event.agent}` : ""}</Text>)}</Stack>;
}

function LegacyCallDetail({ detail }: { detail: StudioCallDetail }) {
  const call = detail.call;
  const metrics: Array<[string, string]> = [
    ["状态", callStatusLabel(call.status)],
    ["Call ID", call.id],
    ["用途", call.purpose],
    ["Agent", call.agent_id ?? call.adapter],
    ["Adapter", call.adapter],
    ["模型", call.model ?? "未记录"],
    ["开始", call.started_at ? formatLocalDateTime(call.started_at) : "未记录"],
    ["完成", call.completed_at ? formatLocalDateTime(call.completed_at) : "未完成"],
    ["耗时", formatDurationMs(call.duration_ms)],
    ["退出码", call.exit_code === null ? "未记录" : String(call.exit_code)],
    ["错误类型", callErrorKindLabel(call.error_kind)],
    ["结果处理", callResultStatusLabel(call.result_status)],
    ["Prompt 来源", call.prompt_source],
    ["执行目录", call.cwd],
    ["工作空间", `${call.workspace.label} · ${call.workspace.path}`],
    ["Token", call.tokens_in === null && call.tokens_out === null ? "" : `输入 ${call.tokens_in ?? "-"} · 输出 ${call.tokens_out ?? "-"}`],
    ["成本估算", call.cost_estimate_usd === null ? "" : `$${call.cost_estimate_usd.toFixed(4)}`],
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
    <ArtifactBlock title="Prompt" path={detail.prompt.path ?? "prompt.md"} content={stripAnsi(detail.prompt.content)} truncated={detail.prompt.truncated} present={detail.prompt.present} emptyText="没有记录 Prompt"/>
    <ArtifactBlock title="Output" path={detail.output.path ?? "output.md"} content={stripAnsi(detail.output.content)} truncated={detail.output.truncated} present={detail.output.present} emptyText="没有生成输出。"/>
    <ArtifactBlock title="stderr" path={detail.stderr.path ?? "stderr.txt"} content={stripAnsi(detail.stderr.content)} truncated={detail.stderr.truncated} present={detail.stderr.present} error emptyText="没有 stderr 记录。"/>
    {detail.result_events.length > 0 && <DetailGroup title="结果处理事件"><Stack gap={4}>{detail.result_events.map(event => <Text size="xs" c="dimmed" key={`${event.updated_at}:${event.status}`}>{formatLocalDateTime(event.updated_at)} · {event.status}{event.reason ? ` · ${event.reason}` : ""}</Text>)}</Stack></DetailGroup>}
  </>;
}

type ArtifactPreviewState = { status: "loading" } | { status: "ready"; content: string; truncated: boolean; path?: string } | { status: "error"; message: string };

function RunArtifactPanel({ items, load, emptyText }: {
  items: RunArtifactItem[];
  load: (item: RunArtifactItem) => Promise<{ content: string; truncated?: boolean; path?: string }>;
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
      .then(value => { if (live) setState({ status: "ready", content: value.content, truncated: !!value.truncated, path: value.path ?? active.path }); })
      .catch(error => { if (live) setState({ status: "error", message: normalizeStudioApiError(error).message }); });
    return () => { live = false; };
  }, [active?.key]);
  if (!items.length) return <Text size="sm" c="dimmed">{emptyText}</Text>;
  return <div className="workspace-record-artifact-list">
    <div className="workspace-record-artifact-tabs">{items.map(item => <button type="button" key={item.key} className={item.key === active?.key ? "is-active" : ""} title={item.path} onClick={() => setSelectedKey(item.key)}><strong>{item.name}</strong><small>{[item.kind, item.stage ? workflowStageLabel(item.stage) : "", item.agent].filter(Boolean).join(" · ")}</small></button>)}</div>
    {state.status === "loading" && <Group><Loader size="xs"/><Text size="sm" c="dimmed">读取产物…</Text></Group>}
    {state.status === "error" && <Alert color="red">{state.message}</Alert>}
    {state.status === "ready" && <ArtifactBlock title={active?.name ?? "产物"} path={state.path} content={state.content} truncated={state.truncated} emptyText="产物为空。"/>}
  </div>;
}

function LegacyRunDetail({ client, detail }: { client: StudioApiClient; detail: StudioRunDetail }) {
  const run = detail.summary;
  const stages = run.stages;
  const completed = Object.values(run.stage_status).filter(status => status === "completed").length;
  const metrics: Array<[string, string]> = [
    ["状态", runStatusLabel(run.run_status)],
    ["Run ID", run.run_id],
    ["标题", run.title ?? ""],
    ["工作流", run.workflow ?? "未记录"],
    ["当前阶段", run.current_stage ? workflowStageLabel(run.current_stage) : "无"],
    ["阶段进度", `${completed}/${stages.length}`],
    ["创建", formatLocalDateTime(run.created_at)],
    ["更新", formatLocalDateTime(run.updated_at)],
    ["运行目录", run.run_dir ?? ""],
    ["工作空间", `${run.workspace.label} · ${run.workspace.path}`],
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
      ? `输入 ${call.tokens_in ?? "-"} · 输出 ${call.tokens_out ?? "-"}` : "";
    const metrics: Array<[string, string]> = [
      ["状态", activityStatusLabel(record.status)],
      ["Call ID", record.id],
      ["标题", call?.title ?? record.title ?? ""],
      ["用途", call?.purpose ?? ""],
      ["Agent", call?.agent_id ?? record.agentLabel ?? ""],
      ["Adapter", call?.adapter ?? ""],
      ["模型", call?.model ?? ""],
      ["开始", call?.started_at ? formatLocalDateTime(call.started_at) : record.createdAt ? formatLocalDateTime(record.createdAt) : ""],
      ["完成", call?.completed_at ? formatLocalDateTime(call.completed_at) : ""],
      ["耗时", call?.duration_ms === null || call?.duration_ms === undefined ? "" : formatDurationMs(call.duration_ms)],
      ["退出码", call?.exit_code === null || call?.exit_code === undefined ? result ? String(result.exitCode ?? "未记录") : "" : String(call.exit_code)],
      ["错误类型", call?.error_kind ? callErrorKindLabel(call.error_kind) : ""],
      ["结果处理", call?.result_status ? callResultStatusLabel(call.result_status as Parameters<typeof callResultStatusLabel>[0]) : ""],
      ["Prompt 来源", call?.prompt_source ?? ""],
      ["执行目录", call?.cwd ?? ""],
      ["Token", tokens],
      ["成本估算", call?.cost_estimate_usd === null || call?.cost_estimate_usd === undefined ? "" : `$${call.cost_estimate_usd.toFixed(4)}`],
      ["对比组", call?.comparison_group_id ?? ""],
    ];
    return <>
      <MetricGrid items={metrics}/>
      {call?.error_summary && <Alert color={/success|completed/i.test(record.status) ? "yellow" : "red"}>{call.error_summary}</Alert>}
      <RelatedList label="关联 Run" values={call?.related_run_ids}/>
      <RelatedList label="关联 Call" values={call?.related_call_ids}/>
      <RelatedList label="关联文件" values={call?.related_files}/>
      <ArtifactBlock title="Prompt" path="prompt.md" content={detail.prompt?.text ?? ""} truncated={detail.prompt?.truncated} present={!!detail.prompt} emptyText={detail.prompt ? "Prompt 为空。" : "还没有可读取的 Prompt 产物。"}/>
      <ArtifactBlock title="Output" path="output.md" content={detail.output?.text || result?.stdout || ""} truncated={detail.output?.truncated} present={!!detail.output?.text || !!result?.stdout} emptyText={record.status === "running" ? "仍在执行，暂无输出。" : "没有生成输出。"}/>
      <ArtifactBlock title="stderr" path="stderr.txt" content={detail.stderr?.text || result?.stderr || ""} truncated={detail.stderr?.truncated} present={!!detail.stderr?.text || !!result?.stderr} error emptyText="没有 stderr 记录。"/>
    </>;
  }
  const status = detail.runStatus, result = record.result;
  const stages = status?.stages ?? [];
  const completed = Object.values(status?.stage_status ?? {}).filter(item => item === "completed").length;
  const metrics: Array<[string, string]> = [
    ["运行状态", status?.run_status ? runStatusLabel(status.run_status) : activityStatusLabel(record.status)],
    ["Run ID", record.id],
    ["标题", status?.title ?? record.title ?? ""],
    ["当前阶段", status?.current_stage ? workflowStageLabel(status.current_stage) : "无"],
    ["阶段进度", stages.length ? `${completed}/${stages.length}` : ""],
    ["创建", status?.created_at ? formatLocalDateTime(status.created_at) : record.createdAt ? formatLocalDateTime(record.createdAt) : ""],
    ["更新", status?.updated_at ? formatLocalDateTime(status.updated_at) : ""],
    ["用户门禁", status?.user_gate === undefined ? "" : status.user_gate ? "启用" : "未启用"],
    ["发布结论", status?.release_verdict?.verdict ?? ""],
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
        return { content: artifact.text, truncated: artifact.truncated, path: item.path };
      }}/>
    </DetailGroup>
    <DetailGroup title={`事件（${detail.events?.length ?? 0}）`}><EventList events={events} emptyText={detail.events ? "没有事件记录。" : "还没有可读取的事件流水。"}/></DetailGroup>
    <DetailGroup title="输出"><ArtifactBlock title="stdout" content={result?.stdout ?? ""} present={!!result?.stdout} emptyText="没有 stdout。" error={false}/></DetailGroup>
    <DetailGroup title="stderr"><ArtifactBlock title="stderr" content={result?.stderr ?? ""} present={!!result?.stderr} emptyText="没有 stderr。" error/></DetailGroup>
  </>;
}
