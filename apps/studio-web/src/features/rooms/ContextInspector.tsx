import { Alert, Badge, Button, Checkbox, Group, Loader, MultiSelect, NumberInput, Paper, Select, Stack, Text, Textarea, Title } from "@mantine/core";
import { useCallback, useRef, useState } from "react";
import type { RoomState, RoomTurnContextView } from "@agentmesh/core";
import type { RoomContextPreview, RoomOverviewPayload } from "../../api/rooms.js";
import type { RoomWorkspaceController } from "./hooks.js";
import { roomContextHeads, roomSnapshotFacts, roomStatusLabel } from "./model.js";
import { SourceLinks, type RoomNavigate } from "./SourceLinks.js";
import { useRoomRead } from "./read.js";

type Props = { data: RoomOverviewPayload; controller: RoomWorkspaceController; goalId: string | null; onOpen: RoomNavigate };
const kinds = [{ value: "material", label: "资料" }, { value: "fact", label: "事实" }, { value: "inference", label: "推断" }, { value: "recommendation", label: "建议" }];
export function ContextInspector({ data, controller: c, goalId, onOpen }: Props) {
  const { value, error } = useRoomRead(useCallback(() => c.api.context(), [c.api, data.revision]));
  const [body, setBody] = useState(""), [kind, setKind] = useState("material"), [hard, setHard] = useState(false), [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<RoomState["contextEntries"][number] | null>(null), [revisionBody, setRevisionBody] = useState("");
  const editable = data.room.state === "open" && goalId === data.room.currentGoalId;
  return <Stack gap="sm" aria-label="共同资料与上下文">
    <Group justify="space-between"><Title order={4}>共同资料</Title><Button size="xs" disabled={!editable || c.busy} onClick={() => setAdding(!adding)}>补充文字资料</Button></Group>
    <Text size="sm" c="dimmed">新资料默认属于所选目标。只有明确“保留到团队知识”才跨目标继承；已采纳的资料仍可能未经核验。</Text>
    {error && <Alert color="red">{error}</Alert>}
    {adding && editable && <Paper withBorder p="sm"><Stack gap="xs"><Badge>{goalId ? "当前目标资料" : "团队长期资料"}</Badge><Select disabled={c.busy} label="资料类型" data={kinds} value={kind} allowDeselect={false} onChange={v => setKind(v ?? "material")} /><Textarea disabled={c.busy} label="资料正文" minRows={4} value={body} onChange={e => setBody(e.currentTarget.value)} /><Checkbox disabled={c.busy} label="作为必须遵守的约束" checked={hard} onChange={e => setHard(e.currentTarget.checked)} /><Button disabled={!body.trim() || c.busy} onClick={() => void c.send({ type: "context.add", goalId, kind: kind as "material" | "fact" | "inference" | "recommendation", body, hardConstraint: hard, sourceRefs: [] }, goalId).then(ok => { if (ok) { setBody(""); setAdding(false); } })}>保存资料</Button></Stack></Paper>}
    {editing && <Paper withBorder p="sm"><Stack gap="xs"><Text size="sm">修订版本 v{editing.revision + 1}；旧引用保留，受影响成果会标为依据过期。</Text><Textarea disabled={c.busy} label="修订正文" minRows={4} value={revisionBody} onChange={e => setRevisionBody(e.currentTarget.value)} /><Group><Button disabled={!revisionBody.trim() || c.busy} onClick={() => void c.send({ type: "context.revise_saved_sources", entryId: editing.id, expectedRevision: editing.revision, body: revisionBody }, editing.goalId).then(ok => { if (ok) setEditing(null); })}>保存新版本</Button><Button variant="default" onClick={() => setEditing(null)}>取消修订</Button></Group></Stack></Paper>}
    {!value && !error && <Loader size="sm" />}
    {value && roomContextHeads(value.entries, goalId).map(entry => <Paper withBorder p="sm" key={entry.versionId}><Stack gap={6}>
      <Group gap="xs"><Badge variant="light">{entry.taskId ? "任务资料" : entry.goalId ? "目标资料" : "团队知识"} · v{entry.revision + 1}</Badge><Badge color={entry.stale ? "orange" : "gray"}>{entry.stale ? "依据已变化" : { proposed: "待采纳", accepted: "已采纳", rejected: "已拒绝", removed: "已移除", superseded: "已替代" }[entry.state]}</Badge><Text size="xs">{kinds.find(k => k.value === entry.kind)?.label} · {entry.verification === "reviewed" ? "已复核" : "未经核验"}{entry.hardConstraint ? " · 硬约束" : ""}</Text></Group>
      <Text size="sm" lineClamp={5} className="room-prewrap">{entry.body}</Text>
      {!!entry.conflictsWith.length && <Alert color="orange" title="存在冲突">双方依据均保留，请核对后修订。<SourceLinks sources={entry.conflictsWith} onOpen={onOpen} /></Alert>}
      {entry.taskId && <Button size="compact-xs" variant="subtle" onClick={() => onOpen({ kind: "task", id: entry.taskId! })}>仅用于任务：{data.tasks.find(t => t.id === entry.taskId)?.title ?? entry.taskId}</Button>}<SourceLinks sources={entry.sourceRefs} onOpen={onOpen} />
      <Group gap="xs"><Button size="compact-xs" variant="subtle" onClick={() => onOpen({ kind: "context_entry", entryId: entry.id, versionId: entry.versionId })}>正文与版本历史</Button>
        {editable && <>{entry.state === "proposed" && <><Button size="compact-xs" disabled={c.busy} onClick={() => void c.send({ type: "context.accept", entryId: entry.id, expectedRevision: entry.revision }, entry.goalId)}>采纳资料</Button><Button size="compact-xs" color="orange" disabled={c.busy} onClick={() => void c.send({ type: "context.reject", entryId: entry.id, expectedRevision: entry.revision }, entry.goalId)}>拒绝提议</Button></>}{entry.state === "accepted" && <Button size="compact-xs" variant="light" disabled={c.busy} onClick={() => { setEditing(entry); setRevisionBody(entry.body); }}>修订资料</Button>}{!["removed", "rejected"].includes(entry.state) && <Button size="compact-xs" variant="subtle" color="orange" disabled={c.busy} onClick={() => void c.send({ type: "context.remove", entryId: entry.id, expectedRevision: entry.revision }, entry.goalId)}>移除</Button>}</>}
        {data.room.state === "open" && entry.goalId && entry.state === "accepted" && !entry.stale && <Button size="compact-xs" variant="light" disabled={c.busy} onClick={() => void c.send({ type: "context.promote", entryId: entry.id, expectedRevision: entry.revision }, entry.goalId)}>保留到团队知识</Button>}
      </Group>
    </Stack></Paper>)}
    {goalId && <MaterialForm {...{ data, controller: c, goalId, onOpen }} />}
    <PreviewForm {...{ data, controller: c, goalId, onOpen }} />
  </Stack>;
}

function MaterialForm({ data, controller: c, goalId, onOpen }: Props) {
  const [locators, setLocators] = useState(""), [uses, setUses] = useState(1), [member, setMember] = useState<string | null>(data.room.coordinatorId);
  return <Paper withBorder p="sm"><Stack gap="xs"><Title order={5}>提供可追溯来源</Title><Text size="xs">填写精确网址或本地文本路径。此操作授权本目标读取这些来源，并将读取结果共享给目标成员；读取受暂停状态和预算限制。</Text>
    {goalId === data.room.currentGoalId && data.room.state === "open" && <><Textarea disabled={c.busy} label="网址或路径（每行一个）" value={locators} onChange={e => setLocators(e.currentTarget.value)} /><Select disabled={c.busy} label="接收资料的成员" value={member} onChange={setMember} data={data.members.filter(m => m.enabled).map(m => ({ value: m.id, label: m.name }))} /><NumberInput disabled={c.busy} label="每个来源允许读取次数" min={1} max={100} value={uses} allowDecimal={false} onChange={v => setUses(Number(v))} /><Button size="xs" disabled={!member || !locators.trim() || c.busy || uses < 1} onClick={() => void c.send({ type: "material.provide", locators: locators.split("\n").map(s => s.trim()).filter(Boolean), memberId: member!, maxUses: uses }, goalId).then(ok => { if (ok) setLocators(""); })}>提供并授权读取</Button></>}
    {data.materialRequests.filter(r => r.goalId === goalId).map(r => <Paper withBorder p="xs" key={r.id}><Stack gap={4}><Text size="xs" className="room-prewrap">{r.locator}</Text><Text size="xs">{roomStatusLabel(r.state)} · {r.shareWithGoal ? "目标共享" : "成员读取"}</Text>{r.error && <Text size="xs" c="orange">{r.error}</Text>}{r.resultVersionId && <Button size="compact-xs" variant="subtle" onClick={() => onOpen({ kind: "material_version", id: r.resultVersionId! })}>查看读取内容和时间</Button>}{r.state === "failed" && goalId === data.room.currentGoalId && data.room.state === "open" && <Button size="compact-xs" variant="light" disabled={c.busy} onClick={() => void c.send({ type: "material.retry", retryRequestId: r.id, expectedRevision: r.revision, memberId: r.memberId, maxUses: 1 }, goalId)}>提供该来源并重试</Button>}</Stack></Paper>)}
  </Stack></Paper>;
}

export function PreviewForm({ data, controller: c, goalId, onOpen, memberId }: Props & { memberId?: string }) {
  const [member, setMember] = useState<string | null>(memberId ?? data.room.coordinatorId), [task, setTask] = useState<string | null>(null), [triggers, setTriggers] = useState<string[]>([]), [target, setTarget] = useState<string | null>(null);
  const [preview, setPreview] = useState<RoomContextPreview | null>(null), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const valid = data.room.state === "open" && goalId === data.room.currentGoalId;
  const requestVersion = useRef(0);
  const reset = () => { requestVersion.current++; setPreview(null); setError(null); };
  return <Paper withBorder p="sm"><Stack gap="xs"><Title order={5}>下一回合预览</Title><Text size="xs">按当前资料生成预览，不启动调用。实际输入以回合启动时保存的快照为准。</Text>
    {!valid ? <Text size="sm" c="dimmed">历史目标可查看实际调用快照，不生成当前预览。</Text> : <>
      {!memberId && <Select label="预览成员" value={member} onChange={v => { setMember(v); setTask(null); setTarget(null); setTriggers([]); reset(); }} data={data.members.filter(m => m.enabled).map(m => ({ value: m.id, label: m.name }))} />}
      {goalId && <Select label="预览任务（可选）" clearable value={task} onChange={v => { setTask(v); setTarget(null); setTriggers([]); reset(); }} data={data.tasks.filter(t => t.goalId === goalId).map(t => ({ value: t.id, label: t.title }))} />}
      <MultiSelect label={goalId ? "触发消息（可选）" : "选择一条待答复消息"} value={triggers} onChange={v => { setTriggers(v); reset(); }} data={(c.history?.messages ?? []).filter(m => m.to === member && m.goalId === goalId && m.deliveryState !== "cancelled" && (!m.taskId || m.taskId === task)).map(m => ({ value: m.id, label: m.body.slice(0, 80) }))} />
      {task && data.tasks.find(t => t.id === task)?.reviewerId === member && <Select label="预览复核成果（可选）" clearable value={target} onChange={v => { setTarget(v); reset(); }} data={data.artifacts.filter(v => v.taskId === task && !v.stale && !v.branch && v.authorId !== member).map(v => ({ value: v.id, label: `${v.title} · ${v.id.slice(0, 8)}` }))} />}
      <Button size="xs" variant="light" loading={busy} disabled={!member || (!goalId && triggers.length !== 1)} onClick={() => { const version = ++requestVersion.current; setBusy(true); setError(null); void c.api.preview({ memberId: member!, goalId, taskId: task, triggerMessageIds: triggers, reviewTargetId: target }).then(v => { if (version === requestVersion.current) setPreview(v); }, e => { if (version === requestVersion.current) setError(String(e)); }).finally(() => setBusy(false)); }}>生成预览</Button>
    </>}{error && <Alert color="red">{error}</Alert>}{preview && <SnapshotView view={preview} preview onOpen={onOpen} />}
  </Stack></Paper>;
}

export function SnapshotView({ view, preview = false, onOpen }: { view: RoomTurnContextView | RoomContextPreview; preview?: boolean; onOpen: RoomNavigate }) {
  const facts = roomSnapshotFacts(view.snapshot), reasons: Record<string, string> = { updated_after_start: "启动后更新", budget: "超出输入预算", out_of_scope: "不属于此次范围", removed: "已移除", secret_redacted: "密钥已脱敏", source_changed: "依据已变化", not_accepted: "尚未采纳" };
  return <Stack gap="sm"><Alert color={preview ? "orange" : "blue"} title={preview ? "预览，尚未发送给成员" : "此回合的实际输入快照"}><Text size="xs">{view.snapshot.createdAt ?? "记录时间未知"} · {facts.bytes} · {facts.tokens}</Text><Text size="xs">{facts.sources} · {facts.host}</Text></Alert>
    {!!view.redactions.length && <Text c="orange" size="xs">显示内容已脱敏；版本 hash 对应原始记录。</Text>}
    <SourceLinks sources={view.snapshot.sourceRefs} onOpen={onOpen} />
    <details><summary>注入的四层资料（{view.snapshot.inputRefs.length} 项）</summary>{view.snapshot.inputRefs.map(ref => <Text key={ref.ref} size="xs" className="room-prewrap">{{ room: "团队", goal: "目标", task: "任务", member: "成员" }[ref.layer]} · {ref.ref} · {ref.mandatory ? "必需" : "补充"}</Text>)}</details>
    <details><summary>未注入或已脱敏（{view.snapshot.omitted.length} 项）</summary>{view.snapshot.omitted.map((o, i) => <Text key={i} size="xs" className="room-prewrap">{reasons[o.reason] ?? o.reason}：{o.ref}</Text>)}</details>
    <details><summary>完整输入正文</summary><pre className="room-code">{view.body}</pre></details>
  </Stack>;
}
