import { Alert, Badge, Button, Group, Loader, Modal, MultiSelect, Paper, Stack, Text, Textarea, Title } from "@mantine/core";
import { useCallback, useState } from "react";
import type { RoomOverviewPayload } from "../../api/rooms.js";
import type { RoomWorkspaceController } from "./hooks.js";
import { ArtifactDetail } from "./ArtifactPanel.js";
import { MemberDetail, TurnDetail } from "./MemberDetail.js";
import { SourceLinks, type RoomFocus, type RoomNavigate } from "./SourceLinks.js";
import { useRoomRead } from "./read.js";
import { roomStatusLabel } from "./model.js";
import { ExecutionPanel, roomTaskExecutionsUnsettled } from "./ExecutionPanel.js";
import { DeliveryRecovery } from "./DeliveryRecovery.js";

type Props = { data: RoomOverviewPayload; controller: RoomWorkspaceController; focus: RoomFocus; onOpen: RoomNavigate };
export function RoomDetails({ onClose, onEditMember, ...props }: Props & { onClose: () => void; onEditMember: (id: string) => void }) {
  const { focus, data, controller, onOpen } = props;
  return <Modal opened onClose={onClose} title="协作记录详情" size="var(--studio-dialog-detail)" classNames={{ content: "studio-dialog-detail" }}>{controller.error && <Alert color="red" mb="sm">{controller.error}</Alert>}<div key={JSON.stringify(focus)}>
    {focus.kind === "artifact" ? <ArtifactDetail data={data} controller={controller} versionId={focus.artifactVersionId} onOpen={onOpen} />
      : focus.kind === "member" ? <MemberDetail data={data} controller={controller} memberId={focus.id} onOpen={onOpen} onEdit={() => onEditMember(focus.id)} />
      : focus.kind === "turn" ? <TurnDetail data={data} controller={controller} turnId={focus.id} onOpen={onOpen} />
      : focus.kind === "task" ? <TaskDetail {...props} taskId={focus.id} />
      : focus.kind === "message" ? <MessageDetail {...props} messageId={focus.messageId} />
      : focus.kind === "context_entry" || focus.kind === "context_version" ? <ContextDetail {...props} versionId={focus.kind === "context_entry" ? focus.versionId : focus.id} />
      : focus.kind === "material" || focus.kind === "material_version" ? <MaterialDetail {...props} versionId={focus.kind === "material" ? focus.versionId : focus.id} />
      : focus.kind === "decision" ? <DecisionDetail {...props} decisionId={focus.decisionId} />
      : <Alert color="orange">此来源未完整捕获，无法读取原始内容。</Alert>}
  </div></Modal>;
}
export function TaskDetail({ data, controller: c, taskId, onOpen }: Props & { taskId: string }) {
  const [evidenceIds, setEvidenceIds] = useState<string[]>([]), [waiverReason, setWaiverReason] = useState("");
  const task = data.tasks.find(t => t.id === taskId);
  if (!task) return <Alert color="orange">任务不存在</Alert>;
  const unsettled = data.turns.some(t => t.taskId === task.id && (["queued", "starting", "running", "stopping"].includes(t.state) || (t.state === "interrupted" && !t.reconciliation))) || roomTaskExecutionsUnsettled(data, task);
  const editable = task.goalId === data.room.currentGoalId && data.room.state === "open";
  const canAccept = !["done", "cancelled"].includes(task.state), canWaive = !task.waiver && (task.state !== "done" || task.stale);
  const choices = [
    ...data.artifacts.filter(v => v.taskId === task.id && !v.branch && !v.stale && [...data.artifacts].reverse().find(head => head.artifactId === v.artifactId && !head.branch)?.id === v.id).map(v => ({ value: `artifact:${v.id}`, label: `成果：${v.title} · ${v.id.slice(0, 8)}` })),
    ...(c.history?.messages ?? []).filter(m => m.taskId === task.id && m.goalId === task.goalId && ["reply", "message"].includes(m.kind)).map(m => ({ value: `message:${m.id}`, label: `消息：${m.body.slice(0, 80)}` })),
    ...data.decisions.filter(d => d.goalId === task.goalId && d.state === "resolved" && d.blockedTaskIds.includes(task.id)).map(d => ({ value: `decision:${d.id}`, label: `已解决：${d.question}` })),
    ...data.recordedDecisions.filter(d => d.goalId === task.goalId).map(d => ({ value: `decision:${d.id}`, label: `决定：${d.statement.slice(0, 80)}` })),
  ];
  return <Stack gap="sm"><Title order={4}>{task.title}</Title><Badge>{roomStatusLabel(task.state)}</Badge><Text size="sm">验收：{task.criteria.join("；")}</Text><Text size="sm">下一步：{task.nextStep ?? "未记录"}</Text>{task.stale && <Alert color="orange">任务依据已变化，原验收需重新核对。</Alert>}<Group>{[task.ownerId, task.reviewerId].filter((id): id is string => !!id).map(id => <Button variant="subtle" size="xs" key={id} onClick={() => onOpen({ kind: "member", id })}>{data.members.find(m => m.id === id)?.name ?? id}</Button>)}</Group><Title order={5}>依赖与验收</Title>{task.dependsOn.map(id => <Button key={id} size="xs" variant="subtle" onClick={() => onOpen({ kind: "task", id })}>{data.tasks.find(t => t.id === id)?.title ?? id}</Button>)}{task.acceptance && <><Text size="xs">已验收：{task.acceptance.criteria.join("；")}</Text>{task.acceptance.evidence.map((e, i) => <Button key={i} size="compact-xs" variant="subtle" onClick={() => onOpen(e.kind === "artifact" ? { kind: "artifact", artifactVersionId: e.id } : e.kind === "message" ? { kind: "message", messageId: e.id } : { kind: "decision", decisionId: e.id })}>验收依据 {i + 1}</Button>)}</>}{task.waiver && <Text size="xs">豁免原因：{task.waiver.reason}</Text>}
    <Title order={5}>成果</Title>{data.artifacts.filter(v => v.taskId === taskId).map(v => <Button key={v.id} size="xs" variant="light" onClick={() => onOpen({ kind: "artifact", artifactVersionId: v.id })}>{v.title} · {v.id.slice(0, 8)}{v.branch ? " · 分叉" : ""}</Button>)}<Title order={5}>调用与实际上下文</Title>{data.turns.filter(t => t.taskId === taskId).map(t => <Button key={t.id} size="xs" variant="subtle" onClick={() => onOpen({ kind: "turn", id: t.id })}>{data.members.find(m => m.id === t.memberId)?.name} · {roomStatusLabel(t.state)} · {t.purpose}</Button>)}
    <ExecutionPanel data={data} controller={c} task={task} />
    {editable && (canAccept || canWaive) && <Paper withBorder p="sm"><Stack gap="xs"><Title order={5}>人工验收任务</Title><Text size="xs">根据上方验收要求选择具体依据。系统仍会核查依据、独立复核和结构化完成条件。</Text>{unsettled && <Alert color="orange">先等待回合及任务执行结束，或核对中断结果，再验收或豁免。</Alert>}
      {canAccept && <><MultiSelect label="选择验收依据" disabled={c.busy || unsettled} data={choices} value={evidenceIds} onChange={setEvidenceIds} /><Button disabled={c.busy || unsettled || !evidenceIds.length} onClick={() => void c.send({ type: "task.accept", taskId: task.id, expectedRevision: task.revision, evidence: evidenceIds.map(value => { const [kind, ...id] = value.split(":"); return { kind: kind as "artifact" | "message" | "decision", id: id.join(":") }; }) }, task.goalId)}>按所选证据验收任务</Button></>}
      {canWaive && <><Textarea label="明确豁免此任务的原因" value={waiverReason} disabled={c.busy || unsettled} onChange={e => setWaiverReason(e.currentTarget.value)} /><Text size="xs">豁免只解除任务义务，必需交付仍须单独采纳。</Text><Button color="orange" variant="light" disabled={c.busy || unsettled || !waiverReason.trim()} onClick={() => void c.send({ type: "task.waive", taskId: task.id, expectedRevision: task.revision, reason: waiverReason }, task.goalId)}>记录原因并豁免任务</Button></>}
    </Stack></Paper>}
  </Stack>;
}
function MessageDetail({ controller: c, data, messageId, onOpen }: Props & { messageId: string }) {
  const { value, error } = useRoomRead(useCallback(() => c.api.message(messageId), [c.api, messageId, data.revision]));
  if (error) return <Alert color="red">{error}</Alert>;
  if (!value) return <Loader size="sm" />;
  const m = value.message, name = (id: string) => id === "user" ? "你" : data.members.find(member => member.id === id)?.name ?? id;
  return <Stack><Title order={4}>{name(m.authorId)} → {name(m.to)}</Title><Text size="xs">{data.goals.find(g => g.id === m.goalId)?.title ?? "日常讨论"} · 消息 {m.sequence}</Text><Text size="sm" className="room-prewrap">{m.body}</Text><Text size="xs">投递状态：{m.deliveryState}；不代表已阅读或理解。</Text>{m.to!=="user"&&<DeliveryRecovery messageId={m.id} memberId={m.to} goalId={m.goalId} revision={data.revision} controller={c} onOpen={onOpen}/>}<Group>{m.inReplyTo && <Button variant="subtle" size="xs" onClick={() => onOpen({ kind: "message", messageId: m.inReplyTo! })}>查看原问题</Button>}{m.turnId && <Button variant="light" size="xs" onClick={() => onOpen({ kind: "turn", id: m.turnId! })}>实际调用与上下文</Button>}{m.taskId && <Button variant="subtle" size="xs" onClick={() => onOpen({ kind: "task", id: m.taskId! })}>关联任务</Button>}</Group></Stack>;
}
function ContextDetail({ controller: c, data, versionId, focus, onOpen }: Props & { versionId: string }) {
  const { value, error } = useRoomRead(useCallback(() => c.api.context(), [c.api, data.revision]));
  if (error) return <Alert color="red">{error}</Alert>;
  if (!value) return <Loader size="sm" />;
  const entry = value.entries.find(e => e.versionId === versionId && (focus.kind !== "context_entry" || e.id === focus.entryId));
  if (!entry) return <Alert color="orange">此精确资料版本不存在。</Alert>;
  return <Stack gap="sm"><Title order={4}>{entry.taskId ? "任务资料" : entry.goalId ? "目标资料" : "团队知识"} · v{entry.revision + 1}</Title><Text size="xs">{entry.state} · {entry.verification === "reviewed" ? "已复核" : "未经核验"}{entry.stale ? " · 依据已变化" : ""}{entry.hardConstraint ? " · 必须遵守的约束" : ""}</Text><Paper withBorder p="sm"><Text size="sm" className="room-prewrap">{entry.body}</Text></Paper>{entry.taskId && <Button size="compact-xs" variant="subtle" onClick={() => onOpen({ kind: "task", id: entry.taskId! })}>仅用于任务：{data.tasks.find(t => t.id === entry.taskId)?.title ?? entry.taskId}</Button>}<SourceLinks sources={entry.sourceRefs} onOpen={onOpen} />{entry.materialVersionId && <Button size="xs" variant="subtle" onClick={() => onOpen({ kind: "material_version", id: entry.materialVersionId! })}>读取的来源正文</Button>}<Title order={5}>版本历史</Title>{value.entries.filter(e => e.id === entry.id).map(e => <Button key={e.versionId} variant={e.versionId === versionId ? "light" : "subtle"} size="xs" onClick={() => onOpen({ kind: "context_entry", entryId: e.id, versionId: e.versionId })}>v{e.revision + 1} · {e.state}</Button>)}</Stack>;
}
function MaterialDetail({ controller: c, versionId, focus }: Props & { versionId: string }) {
  const { value, error } = useRoomRead(useCallback(() => c.api.material(versionId), [c.api, versionId]));
  if (error) return <Alert color="red">{error}</Alert>;
  if (!value) return <Loader size="sm" />;
  if (focus.kind === "material" && (value.version.requestId !== focus.materialId || value.version.contentHash !== focus.contentHash)) return <Alert color="red">来源身份或内容 hash 不匹配，不能作为所引依据。</Alert>;
  return <Stack><Title order={4}>已读取的资料版本</Title><Text size="sm" className="room-prewrap">{value.version.locator}</Text><Text size="xs">读取时间：{new Date(value.version.readAt).toLocaleString()} · {value.version.bytes} bytes</Text><Text size="xs" className="room-prewrap">原始内容 hash：{value.version.contentHash}</Text>{value.redacted && <Alert color="orange">显示正文已经脱敏，原始 hash 保持不变。</Alert>}<pre className="room-code">{value.body}</pre></Stack>;
}
function DecisionDetail({ data, decisionId, onOpen }: Props & { decisionId: string }) {
  const d = data.recordedDecisions.find(d => d.id === decisionId), request = data.decisions.find(d => d.id === decisionId), next = data.recordedDecisions.find(d => d.supersedes === decisionId);
  if (!d && !request) return <Alert color="orange">决定不存在</Alert>;
  return <Stack><Title order={4}>{d ? "已采纳的决定" : "决策请求"}</Title><Text size="sm">{d?.statement ?? request?.question}</Text><Text size="xs">{d ? `采纳者：${d.adoptedBy === "user" ? "你" : data.members.find(m => m.id === d.adoptedBy)?.name ?? d.adoptedBy}` : `处理结果：${request?.resolution ?? request?.state}`}</Text>{d && <SourceLinks sources={d.sourceRefs} onOpen={onOpen} />}{d?.supersedes && <Button size="xs" variant="subtle" onClick={() => onOpen({ kind: "decision", decisionId: d.supersedes! })}>查看原决定</Button>}{next && <Button size="xs" variant="subtle" onClick={() => onOpen({ kind: "decision", decisionId: next.id })}>已被取代：查看新决定</Button>}</Stack>;
}
