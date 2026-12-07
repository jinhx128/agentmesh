import { Alert, Badge, Button, Group, Loader, SegmentedControl, Stack, Text, TextInput } from "@mantine/core";
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { StudioApiClient } from "../../api/client.js";
import { normalizeStudioApiError } from "../../api/client.js";
import { loadStudioCallDetail, type StudioCallDetail, type StudioCallSummary } from "../../api/calls.js";
import { loadStudioRunDetail, type StudioRunDetail, type StudioRunSummary } from "../../api/runs.js";
import { formatLocalDateTime } from "../../app/time.js";
import type { WorkspaceMeta } from "./model.js";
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

type DetailState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; call?: StudioCallDetail; run?: StudioRunDetail }
  | { status: "error"; message: string };

function recordTitle(record: ActivityRecordView): string {
  return record.title?.trim() || (record.kind === "call" ? "独立调用" : "工作流运行");
}

function statusColor(status: string): string {
  if (/fail|error|timeout|abort/i.test(status)) return "red";
  if (/success|completed/i.test(status)) return "green";
  if (/running|pending|await/i.test(status)) return "blue";
  return "gray";
}

export function WorkspaceActivityRecords({ client, records, workspaces, loading = false, onOpenConversation }: {
  client: StudioApiClient;
  records: ActivityRecordView[];
  workspaces: WorkspaceMeta[];
  loading?: boolean;
  onOpenConversation: (workspaceId: string, conversationId: string) => void;
}) {
  const [query, setQuery] = useState(""), [kind, setKind] = useState<"all" | "call" | "run">("all");
  const [selected, setSelected] = useState<ActivityRecordView>(), [detail, setDetail] = useState<DetailState>({ status: "idle" });
  const [detailWidth, setDetailWidth] = useState(readActivityDetailWidth), [resizing, setResizing] = useState(false), [collapsed, setCollapsed] = useState(false);
  const [recordLimit, setRecordLimit] = useState(100), [viewportWidth, setViewportWidth] = useState(1200);
  const shell = useRef<HTMLDivElement>(null), resizeOrigin = useRef<{ x: number; width: number } | undefined>(undefined);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return records.filter(record => (kind === "all" || record.kind === kind) && (!needle || [recordTitle(record), record.workspaceLabel, record.workspacePath, record.agentLabel, record.id].some(value => value?.toLowerCase().includes(needle))));
  }, [records, kind, query]);
  const detailVisible = !!selected && !collapsed;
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
    if (!selected.legacy) { setDetail({ status: "ready" }); return; }
    let live = true; setDetail({ status: "loading" });
    const promise = selected.kind === "call"
      ? loadStudioCallDetail(client, selected.id, selected.workspaceId).then(call => ({ call }))
      : loadStudioRunDetail(client, selected.id, { workspaceId: selected.workspaceId, eventLimit: 100 }).then(run => ({ run }));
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
          <Text size="xs" c="dimmed">所有已登记工作空间的新版与历史 Call / Run；旧记录只读。</Text>
        </div>
        <TextInput className="workspace-record-search" aria-label="搜索运行记录" placeholder="搜索标题、工作空间、Agent 或 ID" value={query} onChange={event => setQuery(event.currentTarget.value)}/>
      </header>
      <Group justify="space-between" className="workspace-record-tools">
        <SegmentedControl value={kind} onChange={value => setKind(value === "call" || value === "run" ? value : "all")} data={[{ value: "all", label: `全部 ${records.length}` }, { value: "call", label: `Call ${records.filter(record => record.kind === "call").length}` }, { value: "run", label: `Run ${records.filter(record => record.kind === "run").length}` }]} />
        <Text size="xs" c="dimmed">共 {filtered.length} 条匹配</Text>
      </Group>
      <Stack gap={0} className="workspace-record-list">
        {loading && <Group className="workspace-record-loading" justify="center"><Loader size="sm"/><Text size="sm" c="dimmed">读取本机运行记录…</Text></Group>}
        {filtered.slice(0, recordLimit).map(record => {
          const workspace = workspaces.find(item => item.id === record.workspaceId), active = selected?.id === record.id && selected.kind === record.kind;
          return <button key={`${record.kind}:${record.workspaceId}:${record.id}`} className={`workspace-record-row ${active ? "is-selected" : ""}`} onClick={() => select(record)}>
            <span className="workspace-record-row-leading">
              <Badge size="xs" variant="light">{record.kind === "call" ? "CALL" : "RUN"}</Badge>
              <span className="workspace-record-row-main"><strong>{recordTitle(record)}</strong><small>{record.workspaceLabel ?? workspace?.label ?? record.workspaceId}{record.agentLabel ? ` · ${record.agentLabel}` : ""}</small></span>
              <span className="workspace-record-row-trailing"><Badge size="xs" color={statusColor(record.status)}>{record.status}</Badge><small>{record.createdAt ? formatLocalDateTime(record.createdAt) : ""}</small></span>
            </span>
          </button>;
        })}
        {filtered.length > recordLimit && <Button variant="subtle" onClick={() => setRecordLimit(value => value + 100)}>再显示 100 条（剩余 {filtered.length - recordLimit}）</Button>}
        {!filtered.length && <Text c="dimmed" className="workspace-record-empty">没有匹配的运行记录。</Text>}
      </Stack>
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
    {detailVisible && selected && <ActivityRecordDetail record={selected} state={detail} onCollapse={() => setCollapsed(true)} onOpenConversation={onOpenConversation}/>}
  </div>;
}

function ActivityRecordDetail({ record, state, onCollapse, onOpenConversation }: {
  record: ActivityRecordView;
  state: DetailState;
  onCollapse: () => void;
  onOpenConversation: (workspaceId: string, conversationId: string) => void;
}) {
  return <aside className="workspace-record-detail-column" aria-label="运行记录详情">
    <header><div><Text className="workspace-record-kicker">{record.kind === "call" ? "CALL DETAIL" : "RUN DETAIL"}</Text><Text className="workspace-record-detail-title">{recordTitle(record)}</Text><Text size="xs" c="dimmed">{record.workspaceLabel ?? record.workspaceId}{record.workspacePath ? ` · ${record.workspacePath}` : ""}</Text></div><Button size="compact-xs" variant="subtle" onClick={onCollapse}>收起</Button></header>
    <div className="workspace-record-detail-body">
      <Group gap="xs"><Badge color={statusColor(record.status)}>{record.status}</Badge>{record.createdAt && <Text size="xs" c="dimmed">{formatLocalDateTime(record.createdAt)}</Text>}{record.agentLabel && <Text size="xs" c="dimmed">Agent：{record.agentLabel}</Text>}</Group>
      <Text size="xs" c="dimmed" className="workspace-record-id">ID：{record.id}</Text>
      {record.conversationId && <Button size="xs" variant="light" onClick={() => onOpenConversation(record.workspaceId, record.conversationId!)}>打开关联会话</Button>}
      {state.status === "loading" && <Group><Loader size="sm"/><Text size="sm">读取详情…</Text></Group>}
      {state.status === "error" && <Alert color="red">{state.message}</Alert>}
      {state.status === "ready" && state.call && <LegacyCallDetail detail={state.call}/>}
      {state.status === "ready" && state.run && <LegacyRunDetail detail={state.run}/>}
      {state.status === "ready" && !state.call && !state.run && <Stack gap="sm"><Text fw={600}>执行结果</Text>{record.result ? <><Text size="xs" c="dimmed">退出码：{record.result.exitCode ?? "未知"}</Text><DetailBlock title="stdout" value={record.result.stdout}/>{record.result.stderr && <DetailBlock title="stderr" value={record.result.stderr} error/>}</> : <Text size="sm" c="dimmed">这条记录没有可展示的执行输出。</Text>}</Stack>}
    </div>
  </aside>;
}

function LegacyCallDetail({ detail }: { detail: StudioCallDetail }) {
  const call = detail.call;
  return <Stack gap="md"><Group gap="md" wrap="wrap"><DetailMetric label="Agent" value={call.agent_id ?? call.adapter}/><DetailMetric label="模型" value={call.model ?? "未记录"}/><DetailMetric label="用途" value={call.purpose}/><DetailMetric label="耗时" value={call.duration_ms === null ? "未记录" : `${(call.duration_ms / 1000).toFixed(1)}s`}/><DetailMetric label="退出码" value={String(call.exit_code ?? "未知")}/></Group>{call.error_summary && <Alert color="red">{call.error_summary}</Alert>}<DetailBlock title="Prompt" value={detail.prompt.content || "Prompt 不可用"}/><DetailBlock title="Output" value={detail.output.content || "Output 不可用"}/>{detail.stderr.content && <DetailBlock title="stderr" value={detail.stderr.content} error/>}{detail.result_events.length > 0 && <Stack gap={4}><Text fw={600}>结果处理事件</Text>{detail.result_events.map(event => <Text size="xs" c="dimmed" key={`${event.updated_at}:${event.status}`}>{formatLocalDateTime(event.updated_at)} · {event.status}{event.reason ? ` · ${event.reason}` : ""}</Text>)}</Stack>}</Stack>;
}

function LegacyRunDetail({ detail }: { detail: StudioRunDetail }) {
  const run = detail.summary;
  return <Stack gap="md"><Group gap="md" wrap="wrap"><DetailMetric label="工作流" value={run.workflow ?? "未记录"}/><DetailMetric label="阶段" value={run.stages.join(" → ") || "未记录"}/><DetailMetric label="创建" value={formatLocalDateTime(run.created_at)}/><DetailMetric label="更新" value={formatLocalDateTime(run.updated_at)}/></Group><Text fw={600}>阶段状态</Text><Stack gap={4}>{Object.entries(run.stage_status).map(([stage, status]) => <Group key={stage} justify="space-between"><Text size="sm">{stage}</Text><Badge color={statusColor(status)}>{status}</Badge></Group>)}</Stack><Text fw={600}>最近事件</Text><Stack gap={4}>{detail.events.slice(-30).map((event, index) => <Text size="xs" c="dimmed" key={`${event.timestamp ?? "event"}:${index}`}>{event.timestamp ? `${formatLocalDateTime(event.timestamp)} · ` : ""}{event.event ?? "event"}{event.stage ? ` · ${event.stage}` : ""}{event.agent ? ` · ${event.agent}` : ""}</Text>)}{!detail.events.length && <Text size="sm" c="dimmed">没有事件记录。</Text>}</Stack><Text fw={600}>产物（{detail.artifacts.length}）</Text><Stack gap={4}>{detail.artifacts.map(artifact => <Text size="xs" key={artifact.path}>{artifact.path} · {artifact.kind}{artifact.stage ? ` · ${artifact.stage}` : ""}</Text>)}{!detail.artifacts.length && <Text size="sm" c="dimmed">没有产物。</Text>}</Stack></Stack>;
}

function DetailMetric({ label, value }: { label: string; value: string }) {
  return <Stack gap={0}><Text size="xs" c="dimmed">{label}</Text><Text size="sm" fw={600}>{value}</Text></Stack>;
}

function DetailBlock({ title, value, error = false }: { title: string; value: string; error?: boolean }) {
  return <Stack gap={5}><Text fw={600}>{title}</Text><pre className={error ? "is-error" : undefined}>{value.slice(0, 40_000)}{value.length > 40_000 ? "\n\n[内容已截断]" : ""}</pre></Stack>;
}
