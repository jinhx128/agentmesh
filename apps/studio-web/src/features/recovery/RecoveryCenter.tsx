import { roomBrowserStorage } from "../../app/browser-storage.js";
import { StudioApiError } from "../../api/client.js";
import { Alert, Badge, Button, Checkbox, Group, Loader, Modal, SegmentedControl, Stack, Text, TextInput, Textarea } from "@mantine/core";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { StudioApiClient } from "../../api/client.js";
import { recoveryApi, readRecoveryPending, saveRecoveryPending, clearRecoveryPending, type PermitRecoveryRecord, type PermitReleaseInput } from "../../api/recovery.js";
import { BackgroundServicePanel } from "../desktop/BackgroundServicePanel.js";
import { RefreshIcon } from "../workspaces/WorkspaceIcons.js";
import { ACTIVITY_LIST_DEFAULT_WIDTH, ACTIVITY_LIST_MAX_WIDTH, ACTIVITY_LIST_MIN_WIDTH, clampActivityListWidth, readActivityListWidth, WORKSPACE_RESIZER_WIDTH, writeActivityListWidth } from "../workspaces/storage.js";

const statusMeta = (record: PermitRecoveryRecord) => record.status === "releasable"
  ? { color: "green", label: "可安全释放", dot: "green" }
  : record.status === "active"
    ? { color: "orange", label: "仍有占用", dot: "orange" }
    : { color: "gray", label: "需要核对", dot: "gray" };
const phaseLabel = (phase: string) => ({ reserved: "预留", starting: "启动中", running: "运行中", releasing: "释放中" } as Record<string, string>)[phase] ?? phase;
const permitLabel = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ? id.slice(0, 8) : id;
/** A permit is named by the directory it occupies; the id stays available as a tooltip. */
const permitName = (record: PermitRecoveryRecord) => {
  const first = record.resources[0]?.path;
  if (!first) return "未登记资源目录";
  const name = first.split("/").filter(Boolean).pop() ?? first;
  return record.resources.length > 1 ? `${name} 等 ${record.resources.length} 个目录` : name;
};
const permitTitle = (record: PermitRecoveryRecord) => [record.resources.map(resource => resource.path).join("\n"), `许可 ${permitLabel(record.id)}`].filter(Boolean).join("\n");
type StatusFilter = "all" | "releasable" | "active" | "review";

/** Selected permit, read as a detail pane rather than a stack of cards. */
export function PermitRecoveryList({ claims, disabled, onRelease, onStop }: { claims: PermitRecoveryRecord[]; disabled: boolean; onRelease(record: PermitRecoveryRecord): void; onStop(record: PermitRecoveryRecord): void }) {
  if (!claims.length) return <Text c="dimmed" size="sm">当前没有执行许可占用。</Text>;
  return <Stack gap="md">{claims.map(record => {
    const meta = statusMeta(record);
    return <div className="workspace-record-permit" key={record.id}>
      <section className="workspace-record-group">
        <Text className="workspace-record-group-title">占用说明</Text>
        <Text size="sm">{record.reason}</Text>
      </section>
      <dl className="workspace-record-metrics">
        <div><dt>状态</dt><dd>{meta.label}</dd></div>
        <div><dt>阶段</dt><dd>{phaseLabel(record.phase)}</dd></div>
        <div><dt>持有者 PID</dt><dd>{record.owner?.pid ?? "未知"}</dd></div>
        <div><dt>执行进程组</dt><dd>{record.process?.pid ?? "未记录"}</dd></div>
      </dl>
      <section className="workspace-record-group">
        <Text className="workspace-record-group-title">资源目录（{record.resources.length}）</Text>
        <div className="workspace-record-permit-resources">
          {record.resources.length === 0 && <Text size="xs" c="dimmed">没有登记资源目录。</Text>}
          {record.resources.map(resource => <div className="workspace-record-permit-resource" key={resource.path}>
            <code>{resource.path}</code>
            {!resource.identityMatches && <Badge size="xs" color="orange" variant="light">目录身份已变化</Badge>}
          </div>)}
        </div>
      </section>
      {(record.canRelease && record.hash) || (record.status === "active" && record.canStop && record.hash)
        ? <Group gap="xs">
          {record.canRelease && record.hash && <Button size="xs" disabled={disabled} onClick={() => onRelease(record)}>核对并释放这一项</Button>}
          {record.status === "active" && record.canStop && record.hash && <Button size="xs" color="red" variant="light" disabled={disabled} onClick={() => onStop(record)}>停止执行进程</Button>}
        </Group>
        : null}
    </div>;
  })}</Stack>;
}

export function RecoveryCenter({ client, modeTabs }: { client: StudioApiClient; modeTabs?: ReactNode }) {
  const api = useMemo(() => recoveryApi(client), [client]);
  const [claims, setClaims] = useState<PermitRecoveryRecord[] | null>(null), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const [selectedId, setSelectedId] = useState<string>(), [query, setQuery] = useState(""), [filter, setFilter] = useState<StatusFilter>("all");
  const [listWidth, setListWidth] = useState(readActivityListWidth), [resizing, setResizing] = useState(false), [viewportWidth, setViewportWidth] = useState(1200);
  const [releaseTarget, setReleaseTarget] = useState<PermitRecoveryRecord | null>(null), [evidence, setEvidence] = useState(""), [confirmed, setConfirmed] = useState(false), [pending, setPending] = useState<PermitReleaseInput | null>(null);
  const [stopTarget, setStopTarget] = useState<PermitRecoveryRecord | null>(null), [stopConfirmed, setStopConfirmed] = useState(false), [stopBusy, setStopBusy] = useState(false), [stopError, setStopError] = useState<string | null>(null), [stopNotice, setStopNotice] = useState<{ color: string; text: string } | null>(null);
  const desktop = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  const shell = useRef<HTMLDivElement>(null), resizeOrigin = useRef<{ x: number; width: number } | undefined>(undefined);
  const counts = useMemo(() => {
    const result = { all: claims?.length ?? 0, releasable: 0, active: 0, review: 0 };
    for (const claim of claims ?? []) {
      if (claim.status === "releasable") result.releasable += 1;
      else if (claim.status === "active") result.active += 1;
      else result.review += 1;
    }
    return result;
  }, [claims]);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (claims ?? []).filter(claim => {
      if (filter === "releasable" && claim.status !== "releasable") return false;
      if (filter === "active" && claim.status !== "active") return false;
      if (filter === "review" && (claim.status === "releasable" || claim.status === "active")) return false;
      if (!needle) return true;
      return [claim.id, claim.reason, claim.phase, phaseLabel(claim.phase), ...claim.resources.map(resource => resource.path)].some(value => value.toLowerCase().includes(needle));
    });
  }, [claims, filter, query]);
  const fittedListWidth = Math.max(ACTIVITY_LIST_MIN_WIDTH, Math.min(clampActivityListWidth(listWidth), Math.max(ACTIVITY_LIST_MIN_WIDTH, viewportWidth - 360 - WORKSPACE_RESIZER_WIDTH)));
  useEffect(() => {
    const element = shell.current;
    if (!element) return;
    const update = () => setViewportWidth(element.clientWidth); update();
    const observer = new ResizeObserver(update); observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => writeActivityListWidth(listWidth), [listWidth]);
  useEffect(() => {
    if (!resizing) return;
    const cursor = document.body.style.cursor, select = document.body.style.userSelect;
    document.body.style.cursor = "col-resize"; document.body.style.userSelect = "none";
    return () => { document.body.style.cursor = cursor; document.body.style.userSelect = select; };
  }, [resizing]);
  const resize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = resizeOrigin.current;
    if (origin) setListWidth(clampActivityListWidth(origin.width + origin.x - event.clientX));
  };
  const stopResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    resizeOrigin.current = undefined; setResizing(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const reload = useCallback(async () => { try { const result = await api.permits(); setClaims(result.claims); setError(null); } catch (e) { setError(String(e)); } }, [api]);
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    try {
      const saved = readRecoveryPending(roomBrowserStorage, "permits");
      if (saved?.id) {
        const input = saved as PermitReleaseInput;
        setPending(input); setEvidence(input.evidence); setConfirmed(true);
        setReleaseTarget({ id: input.id, hash: input.expectedHash, phase: "unknown", status: "unknown", owner: null, process: null, resources: [], canRelease: false, canStop: false, reason: "确认上次恢复请求的结果" });
      }
    } catch (e) { setError(String(e)); }
  }, []);
  const release = async () => {
    if (!releaseTarget?.hash || busy || !confirmed || !evidence.trim()) return;
    const input = pending ?? { id: releaseTarget.id, expectedHash: releaseTarget.hash, requestId: crypto.randomUUID(), evidence: evidence.trim() };
    setBusy(true);
    try { saveRecoveryPending(roomBrowserStorage, "permits", input); setPending(input); await api.release(input); clearRecoveryPending(roomBrowserStorage, "permits", input.requestId); setReleaseTarget(null); setPending(null); setEvidence(""); setConfirmed(false); await reload(); }
    catch (e) { if (e instanceof StudioApiError && [400, 409, 422].includes(e.status ?? 0)) { clearRecoveryPending(roomBrowserStorage, "permits", input.requestId); setPending(null); } setError(String(e)); } finally { setBusy(false); }
  };
  const stop = async () => {
    if (!stopTarget?.hash || stopBusy || !stopConfirmed) return;
    setStopBusy(true); setStopNotice(null); setStopError(null);
    try {
      const result = await api.stop({ id: stopTarget.id, expectedHash: stopTarget.hash });
      setStopTarget(null); setStopConfirmed(false);
      setStopNotice(result.groupGone
        ? { color: "green", text: "执行进程组已停止；刷新证据后核对并释放该许可。" }
        : { color: "orange", text: "已发送停止信号，但进程组仍未退出；请稍后刷新证据再确认。" });
      await reload();
    } catch (e) { setStopError(String(e)); } finally { setStopBusy(false); }
  };
  const activeId = selectedId === "service" ? "service"
    : filtered.some(claim => claim.id === selectedId) ? selectedId
      : filtered.length ? filtered[0].id
        : desktop ? "service" : undefined;
  const active = claims?.find(claim => claim.id === activeId);
  const meta = active ? statusMeta(active) : null;
  return <>
    <div ref={shell} className="workspace-record-shell workspace-record-recovery" style={{ gridTemplateColumns: `${fittedListWidth}px ${WORKSPACE_RESIZER_WIDTH}px minmax(0,1fr)` }}>
      <section className="workspace-record-list-column" aria-label="执行占用列表">
        <header className="workspace-record-list-header">
          <div>
            {modeTabs}
            <Group gap="sm" align="baseline"><Text className="workspace-record-title">恢复中心</Text><Badge variant="light">{claims?.length ?? 0} 条</Badge></Group>
          </div>
          <TextInput className="workspace-record-search" aria-label="搜索许可记录" placeholder="搜索许可 ID、原因或目录" value={query} onChange={event => setQuery(event.currentTarget.value)}/>
        </header>
        <Group justify="space-between" className="workspace-record-tools" gap="sm">
          <SegmentedControl size="xs" value={filter} onChange={value => setFilter(value as StatusFilter)} data={[
            { value: "all", label: `全部 ${counts.all}` },
            { value: "releasable", label: `可释放 ${counts.releasable}` },
            { value: "active", label: `占用 ${counts.active}` },
            { value: "review", label: `待核对 ${counts.review}` },
          ]}/>
          <Text size="xs" c="dimmed">共 {filtered.length} 条匹配</Text>
        </Group>
        <Group justify="space-between" className="workspace-record-batchbar" gap="sm" wrap="nowrap">
          <Text size="xs" c="dimmed" className="workspace-record-batchbar-hint">刷新仅读取证据，不改动工作文件。</Text>
          <Group className="workspace-record-batchbar-actions" gap="xs" wrap="nowrap">
            <Button size="compact-sm" variant="default" leftSection={<RefreshIcon size={14}/>} onClick={() => void reload()} disabled={busy || stopBusy}>刷新证据</Button>
          </Group>
        </Group>
        <Stack gap={2} className="workspace-record-list">
          {!claims && <Group justify="center" className="workspace-record-loading"><Loader size="sm"/></Group>}
          {claims && !filtered.length && <Text c="dimmed" className="workspace-record-empty" size="sm">{claims.length ? "没有匹配的许可记录。" : "当前没有执行许可占用。"}</Text>}
          {filtered.map(record => {
            const rowMeta = statusMeta(record);
            return <div className="workspace-record-row-wrap" key={record.id}>
              <button type="button" className={`workspace-record-row ${record.id === activeId ? "is-selected" : ""}`} title={permitTitle(record)} onClick={() => setSelectedId(record.id)}>
                <span className="workspace-record-row-leading">
                  <span className={`workspace-record-status-dot is-${rowMeta.dot}`} aria-hidden="true"/>
                  <span className="workspace-record-row-title">{permitName(record)}</span>
                  <small className="workspace-record-row-time">{rowMeta.label}</small>
                </span>
              </button>
            </div>;
          })}
          {desktop && <div className="workspace-record-row-wrap">
            <button type="button" className={`workspace-record-row ${activeId === "service" ? "is-selected" : ""}`} onClick={() => setSelectedId("service")}>
              <span className="workspace-record-row-leading">
                <span className="workspace-record-status-dot is-blue" aria-hidden="true"/>
                <span className="workspace-record-row-title">后台服务</span>
                <small className="workspace-record-row-time">本机 runtime</small>
              </span>
            </button>
          </div>}
        </Stack>
      </section>
      <div
        className="workspace-file-resizer"
        role="separator"
        tabIndex={0}
        aria-label="拖动调整许可列表宽度，双击恢复默认宽度"
        aria-orientation="vertical"
        aria-valuemin={ACTIVITY_LIST_MIN_WIDTH}
        aria-valuemax={ACTIVITY_LIST_MAX_WIDTH}
        aria-valuenow={fittedListWidth}
        title={`拖动调整列表宽度，双击恢复 ${ACTIVITY_LIST_DEFAULT_WIDTH}px`}
        onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); resizeOrigin.current = { x: event.clientX, width: fittedListWidth }; setResizing(true); }}
        onPointerMove={resize}
        onPointerUp={stopResize}
        onPointerCancel={stopResize}
        onDoubleClick={() => setListWidth(ACTIVITY_LIST_DEFAULT_WIDTH)}
        onKeyDown={event => { const next = event.key === "Home" ? ACTIVITY_LIST_MIN_WIDTH : event.key === "End" ? ACTIVITY_LIST_MAX_WIDTH : event.key === "ArrowLeft" ? fittedListWidth - 20 : event.key === "ArrowRight" ? fittedListWidth + 20 : undefined; if (next !== undefined) { event.preventDefault(); setListWidth(clampActivityListWidth(next)); } }}
      />
      <aside className="workspace-record-detail-column" aria-label="执行占用详情">
        <header>
          <div>
            <Text className="workspace-record-detail-title">{activeId === "service" ? "后台服务" : active ? permitName(active) : "执行占用"}</Text>
            <Text size="xs" c="dimmed">{active ? active.resources.length ? active.resources.map(resource => resource.path).join(" · ") : `许可 ${permitLabel(active.id)}` : activeId === "service" ? "本机共享 runtime 与 CLI 工作" : "从左侧选择一条记录核对"}</Text>
          </div>
          {meta && <Badge color={meta.color} variant="light">{meta.label}</Badge>}
        </header>
        <div className="workspace-record-detail-body">
          {stopNotice && <Alert color={stopNotice.color}>{stopNotice.text}</Alert>}
          {error && <Alert color="red">{error}</Alert>}
          {activeId === "service"
            ? <BackgroundServicePanel client={client}/>
            : claims
              ? <PermitRecoveryList claims={active ? [active] : []} disabled={busy || stopBusy || !!pending} onRelease={record => { setReleaseTarget(record); setEvidence(""); setConfirmed(false); setError(null); }} onStop={record => { setStopTarget(record); setStopConfirmed(false); setStopError(null); setError(null); }}/>
              : <Group><Loader size="sm"/><Text size="sm">读取执行占用…</Text></Group>}
        </div>
      </aside>
    </div>
    <Modal opened={!!stopTarget} onClose={() => { if (!stopBusy) setStopTarget(null); }} title="停止执行进程" closeOnClickOutside={!stopBusy} withCloseButton={!stopBusy}>
      <Stack><Text size="sm">将向该许可记录的执行进程组发送 SIGTERM，1.5 秒后仍未退出则升级为 SIGKILL。这会中断正在使用以下目录的调用；不会删除工作文件，也不会自动删除许可记录。</Text>
        <Text size="xs">许可：{stopTarget?.id}</Text>
        <Text size="xs">持有者 PID：{stopTarget?.owner?.pid ?? "未知"} · 执行进程组：{stopTarget?.process?.pid ?? "未记录"}</Text>
        {stopTarget?.resources.map(resource => <Text size="xs" key={resource.path}>{resource.path}</Text>)}
        {stopError && <Alert color="red">{stopError}</Alert>}
        <Checkbox label="已核对以上进程与目录，确认停止" checked={stopConfirmed} onChange={e => setStopConfirmed(e.currentTarget.checked)} disabled={stopBusy} />
        <Button color="red" onClick={() => void stop()} loading={stopBusy} disabled={!stopConfirmed}>停止进程组</Button>
      </Stack>
    </Modal>
    <Modal opened={!!releaseTarget} onClose={() => { if (!busy && !pending) setReleaseTarget(null); }} title="释放已核实的执行许可" closeOnClickOutside={!pending && !busy} withCloseButton={!pending && !busy}>
      <Stack><Text size="sm">{releaseTarget?.reason}。操作前会重新核对记录和进程，保留原记录与处理说明；不会删除工作文件。</Text>
        <Textarea label="核对说明" value={evidence} onChange={e => setEvidence(e.currentTarget.value)} disabled={!!pending} maxLength={2000} />
        <Checkbox label="已核对以上对象及证据" checked={confirmed} onChange={e => setConfirmed(e.currentTarget.checked)} disabled={!!pending} />
        {pending && <Alert color="orange">若上次请求结果未知，请用同一请求重试确认；不要重新发起另一项释放。</Alert>}
        <Button onClick={() => void release()} loading={busy} disabled={!confirmed || !evidence.trim()}>{pending ? "重试确认原请求" : "释放这一项"}</Button>
      </Stack>
    </Modal>
  </>;
}
