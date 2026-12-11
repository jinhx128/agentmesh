import { roomBrowserStorage } from "../../app/browser-storage.js";
import { StudioApiError } from "../../api/client.js";
import { Alert, Badge, Button, Checkbox, Group, Loader, Modal, Paper, Stack, Text, Textarea, Title } from "@mantine/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { StudioApiClient } from "../../api/client.js";
import { recoveryApi, readRecoveryPending, saveRecoveryPending, clearRecoveryPending, type PermitRecoveryRecord, type PermitReleaseInput } from "../../api/recovery.js";

export function PermitRecoveryList({ claims, disabled, onRelease, onStop }: { claims: PermitRecoveryRecord[]; disabled: boolean; onRelease(record: PermitRecoveryRecord): void; onStop(record: PermitRecoveryRecord): void }) {
  return <Stack>{claims.length === 0 && <Text c="dimmed">当前没有执行许可占用。</Text>}{claims.map(record => <Paper withBorder p="md" key={record.id}>
    <Group justify="space-between"><Text size="sm">{record.id}</Text><Badge color={record.canRelease ? "green" : "orange"}>{record.status === "releasable" ? "可安全释放" : record.status === "active" ? "仍有占用" : "需要核对"}</Badge></Group>
    <Text size="sm">{record.reason}</Text><Text size="xs">阶段：{record.phase} · 持有者 PID：{record.owner?.pid ?? "未知"} · 执行进程组：{record.process?.pid ?? "未记录"}</Text>
    {record.resources.map(resource => <Text size="xs" key={resource.path}>{resource.path}{!resource.identityMatches && " · 目录身份已变化"}</Text>)}
    {record.canRelease && record.hash && <Button mt="sm" size="xs" disabled={disabled} onClick={() => onRelease(record)}>核对并释放这一项</Button>}
    {record.status === "active" && record.canStop && record.hash && <Button mt="sm" size="xs" color="red" variant="light" disabled={disabled} onClick={() => onStop(record)}>停止执行进程</Button>}
  </Paper>)}</Stack>;
}
export function RecoveryCenter({ client }: { client: StudioApiClient }) {
  const api = useMemo(() => recoveryApi(client), [client]);
  const [claims, setClaims] = useState<PermitRecoveryRecord[] | null>(null), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<PermitRecoveryRecord | null>(null), [evidence, setEvidence] = useState(""), [confirmed, setConfirmed] = useState(false), [pending, setPending] = useState<PermitReleaseInput | null>(null);
  const [stopTarget, setStopTarget] = useState<PermitRecoveryRecord | null>(null), [stopConfirmed, setStopConfirmed] = useState(false), [stopBusy, setStopBusy] = useState(false), [stopError, setStopError] = useState<string | null>(null), [stopNotice, setStopNotice] = useState<{ color: string; text: string } | null>(null);
  const reload = useCallback(async () => { try { const result = await api.permits(); setClaims(result.claims); setError(null); } catch (e) { setError(String(e)); } }, [api]);
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    try {
      const saved = readRecoveryPending(roomBrowserStorage, "permits");
      if (saved?.id) {
        const input = saved as PermitReleaseInput;
        setPending(input); setEvidence(input.evidence); setConfirmed(true);
        setSelected({ id: input.id, hash: input.expectedHash, phase: "unknown", status: "unknown", owner: null, process: null, resources: [], canRelease: false, canStop: false, reason: "确认上次恢复请求的结果" });
      }
    } catch (e) { setError(String(e)); }
  }, []);
  const release = async () => {
    if (!selected?.hash || busy || !confirmed || !evidence.trim()) return;
    const input = pending ?? { id: selected.id, expectedHash: selected.hash, requestId: crypto.randomUUID(), evidence: evidence.trim() };
    setBusy(true);
    try { saveRecoveryPending(roomBrowserStorage, "permits", input); setPending(input); await api.release(input); clearRecoveryPending(roomBrowserStorage, "permits", input.requestId); setSelected(null); setPending(null); setEvidence(""); setConfirmed(false); await reload(); }
    catch (e) { if (e instanceof StudioApiError && [400, 409, 422].includes(e.status ?? 0)) { clearRecoveryPending(roomBrowserStorage, "permits", input.requestId); setPending(null); } setError(String(e)); } finally { setBusy(false); }
  };
  const stop = async () => {
    if (!stopTarget?.hash || stopBusy || !stopConfirmed) return;
    setStopBusy(true); setStopNotice(null); setStopError(null);
    try {
      const result = await api.stop({ id: stopTarget.id, expectedHash: stopTarget.hash });
      setStopTarget(null); setStopConfirmed(false);
      setStopNotice(result.groupGone
        ? { color: "green", text: "执行进程组已停止；如记录仍在，请刷新证据后核对并释放许可。" }
        : { color: "orange", text: "已发送停止信号，但进程组仍未退出；请稍后刷新证据再确认。" });
      await reload();
    } catch (e) { setStopError(String(e)); } finally { setStopBusy(false); }
  };
  return <Stack><Group justify="space-between"><Title order={3}>恢复中心</Title><Button variant="light" onClick={() => void reload()} disabled={busy || stopBusy}>刷新证据</Button></Group>
    <Text size="sm">查看本机执行占用。未知启动、活进程或无法核实的记录会继续保留，时间过期不会自动解除保护。</Text>
    <Text size="sm">仍有占用的记录可先停止其执行进程组，再核对并释放；停止会中断正在使用这些目录的调用，不会删除工作文件。</Text>
    <Text size="sm">成员会话恢复位于团队 → 查看成员 → 选择成员 → 会话恢复；在那里核对对应调用后创建替代会话。</Text>
    {stopNotice && <Alert color={stopNotice.color}>{stopNotice.text}</Alert>}
    {error && <Alert color="red">{error}</Alert>}{!claims ? <Loader size="sm" /> : <PermitRecoveryList claims={claims} disabled={busy || stopBusy || !!pending} onRelease={record => { setSelected(record); setEvidence(""); setConfirmed(false); setError(null); }} onStop={record => { setStopTarget(record); setStopConfirmed(false); setStopError(null); setError(null); }} />}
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
    <Modal opened={!!selected} onClose={() => { if (!busy && !pending) setSelected(null); }} title="释放已核实的执行许可" closeOnClickOutside={!pending && !busy} withCloseButton={!pending && !busy}>
      <Stack><Text size="sm">{selected?.reason}。操作前会重新核对记录和进程，保留原记录与处理说明；不会删除工作文件。</Text>
        <Textarea label="核对说明" value={evidence} onChange={e => setEvidence(e.currentTarget.value)} disabled={!!pending} maxLength={2000} />
        <Checkbox label="已核对以上对象及证据" checked={confirmed} onChange={e => setConfirmed(e.currentTarget.checked)} disabled={!!pending} />
        {pending && <Alert color="orange">若上次请求结果未知，请用同一请求重试确认；不要重新发起另一项释放。</Alert>}
        <Button onClick={() => void release()} loading={busy} disabled={!confirmed || !evidence.trim()}>{pending ? "重试确认原请求" : "释放这一项"}</Button>
      </Stack>
    </Modal>
  </Stack>;
}
