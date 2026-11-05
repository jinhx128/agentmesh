import { Alert, Badge, Button, Group, Loader, Paper, Select, Stack, Text, Title } from "@mantine/core";
import { useCallback, useState } from "react";
import type { RoomOverviewPayload } from "../../api/rooms.js";
import type { RoomWorkspaceController } from "./hooks.js";
import { roomArtifactReadiness, roomStatusLabel, roomTextDifference } from "./model.js";
import { SourceLinks, type RoomNavigate } from "./SourceLinks.js";
import { useRoomRead } from "./read.js";
import { renderMarkdownBlocks } from "../artifacts/ArtifactPreviewPanel.js";

type Props = { data: RoomOverviewPayload; controller: RoomWorkspaceController; onOpen: RoomNavigate };
export function ArtifactPanel({ data, controller: c, goalId, onOpen }: Props & { goalId: string | null }) {
  const goal = data.goals.find(g => g.id === goalId), versions = data.artifacts.filter(v => v.goalId === goalId);
  const issues = goal ? data.completionIssues?.[goal.id] : undefined;
  const issueLabel = (issue: string) => {
    const labels: Record<string, string> = { "required tasks unresolved": "必需任务尚未验收或豁免", "required tasks have changed sources": "必需任务的依据已变化", "required decisions unresolved": "必需决策尚未解决", "active or unreconciled turns remain": "仍有排队、运行或待核对回合" };
    if (labels[issue]) return labels[issue];
    const delivery = goal?.deliveries.find(d => issue.startsWith(`delivery ${d.id} `));
    return delivery ? `${delivery.title}：${issue.endsWith("not accepted") ? "尚未采纳指定版本" : issue.endsWith("stale sources") ? "依据已变化" : "缺少当前版本的有效复核"}` : issue;
  };
  return <Stack gap="sm" aria-label="成果与验收"><Title order={4}>交付清单</Title>
    {!goal && <Text c="dimmed">选择一个目标查看成果。</Text>}
    {goal?.deliveries.map(d => <Paper withBorder p="sm" key={d.id}><Group justify="space-between"><Text fw={600} size="sm">{d.title}</Text><Badge>{roomStatusLabel(d.state)}</Badge></Group><Text size="xs">{d.required ? "必需交付" : "可选交付"} · {d.reviewRequired ? "需要独立复核" : "无需额外复核"}</Text>{d.acceptedVersionId && <Button size="compact-xs" variant="subtle" onClick={() => onOpen({ kind: "artifact", artifactVersionId: d.acceptedVersionId! })}>查看已采纳版本</Button>}</Paper>)}
    <Title order={5}>成果版本</Title>
    {!versions.length && <Text size="sm" c="dimmed">成果提交后，可查看正文、来源、复核和版本差异。</Text>}
    {[...new Set(versions.map(v => v.artifactId))].map(id => {
      const history = versions.filter(v => v.artifactId === id), head = [...history].reverse().find(v => !v.branch) ?? history.at(-1)!;
      return <Paper withBorder p="sm" key={id}><Stack gap={5}><Group justify="space-between"><Text fw={600} size="sm">{head.title}</Text><Badge color={head.stale ? "orange" : "blue"}>{head.stale ? "依据已变化" : `${history.length} 个版本`}</Badge></Group><Text size="xs">{data.members.find(m => m.id === head.authorId)?.name ?? "你"} · {data.tasks.find(t => t.id === head.taskId)?.title}</Text><Button size="xs" variant="light" onClick={() => onOpen({ kind: "artifact", artifactVersionId: head.id })}>查看正文、比较和采纳</Button>{history.some(v => v.branch) && <Text size="xs" c="orange">包含候选分叉，未覆盖主版本</Text>}</Stack></Paper>;
    })}
    {goal && <Paper withBorder p="sm"><Stack gap="xs"><Title order={5}>目标验收</Title><Text size="xs">先采纳交付版本，再完成整个目标。系统会复查任务、决策、复核和未结束回合。</Text>{issues === undefined ? <Text size="xs">验收条件正在同步</Text> : issues.length ? <Alert color="orange">{issues.map(issue => <Text size="xs" key={issue}>{issueLabel(issue)}</Text>)}</Alert> : <Text size="sm" c="teal">当前验收条件已满足</Text>}
      <Button disabled={c.busy || data.room.state !== "open" || goal.id !== data.room.currentGoalId || issues === undefined || issues.length > 0} onClick={() => void c.send({ type: "goal.propose_completion", deliveryVersionIds: [...new Set(goal.deliveries.flatMap(d => d.acceptedVersionId ? [d.acceptedVersionId] : []))] }, goal.id)}>确认完成目标</Button>{goal.completion && <Text size="xs">已由 {goal.completion.acceptedBy === "user" ? "你" : goal.completion.acceptedBy} 验收，验收清单 v{goal.completion.criteriaVersion}</Text>}
    </Stack></Paper>}
  </Stack>;
}

export function ArtifactDetail({ data, controller: c, versionId, onOpen }: Props & { versionId: string }) {
  const version = data.artifacts.find(v => v.id === versionId), goal = data.goals.find(g => g.id === version?.goalId), task = data.tasks.find(t => t.id === version?.taskId);
  const { value, error } = useRoomRead(useCallback(() => version ? c.api.artifact(version.artifactId, version.id) : Promise.reject(new Error("成果版本不存在")), [c.api, versionId, data.revision]));
  const [compare, setCompare] = useState<string | null>(null), [delivery, setDelivery] = useState<string | null>(null), [raw, setRaw] = useState(false);
  const comparison = useRoomRead(useCallback(() => compare && version ? c.api.artifact(version.artifactId, compare) : Promise.resolve(null), [c.api, compare, version?.artifactId]));
  if (error) return <Alert color="red">{error}</Alert>;
  if (!value || !version || !goal) return <Loader size="sm" />;
  const readiness = roomArtifactReadiness(version, data.artifacts, value.reviews, goal, task), selected = goal.deliveries.find(d => d.id === delivery);
  const running = data.turns.some(t => t.taskId === version.taskId && (["queued", "starting", "running", "stopping"].includes(t.state) || (t.state === "interrupted" && !t.reconciliation)));
  const reviewRequired = selected?.reviewRequired || !!task?.reviewerId;
  return <Stack gap="sm"><Title order={4}>{version.title}</Title><Group gap="xs"><Badge>{version.branch ? "候选分叉" : [...data.artifacts].reverse().find(v => v.artifactId === version.artifactId && !v.branch)?.id === version.id ? "当前主版本" : "历史版本"}</Badge>{version.stale && <Badge color="orange">依据已变化</Badge>}<Badge color={version.executionBinding ? "teal" : "gray"}>{version.executionBinding ? "文件检查报告" : "文本成果 · 未执行"}</Badge><Text size="xs">{version.format.toUpperCase()} · {version.id}</Text></Group><Text size="xs" className="room-prewrap">原始内容 hash：{version.contentHash}</Text>
    <Select label="查看版本" value={version.id} onChange={id => { if (id) onOpen({ kind: "artifact", artifactVersionId: id }); }} data={data.artifacts.filter(v => v.artifactId === version.artifactId).map((v, i) => ({ value: v.id, label: `v${i + 1} · ${v.branch ? "分叉" : "主版本"}${v.stale ? " · 依据过期" : ""}` }))} />
    <Group><Button size="compact-xs" variant="subtle" onClick={() => onOpen({ kind: "task", id: version.taskId })}>关联任务</Button>{version.turnId && <Button size="compact-xs" variant="subtle" onClick={() => onOpen({ kind: "turn", id: version.turnId! })}>作者实际调用与上下文</Button>}<Button size="compact-xs" variant="subtle" onClick={() => setRaw(!raw)}>{raw ? "阅读正文" : "查看原文"}</Button><Button size="compact-xs" variant="light" onClick={() => { const url = URL.createObjectURL(new Blob([value.body], { type: "text/plain;charset=utf-8" })), a = document.createElement("a"); a.href = url; a.download = `artifact-${version.id}.${version.format}`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }}>下载当前展示版本</Button></Group>
    <Text size="xs" c="dimmed">展示和下载经过密钥脱敏；hash 对应保存的原始版本。代码片段不会执行。</Text>
    <Paper withBorder p="sm">{version.format === "md" && !raw ? renderMarkdownBlocks(value.body) : <pre className="room-code">{value.body}</pre>}</Paper><SourceLinks sources={version.sourceRefs} onOpen={onOpen} />
    <Select label="与此前版本比较" placeholder="选择基线" clearable value={compare} onChange={setCompare} data={data.artifacts.filter(v => v.artifactId === version.artifactId && v.id !== version.id).map((v, i) => ({ value: v.id, label: `${v.title} · ${v.id.slice(0, 8)}${v.branch ? " · 分叉" : ""}` }))} />
    {comparison.error && <Alert color="red">{comparison.error}</Alert>}{comparison.value && <pre className="room-code" aria-label="成果版本差异">{roomTextDifference(comparison.value.body, value.body).map((line, i) => <span key={i} className={`room-diff-${line.kind}`}>{line.kind === "removed" ? "− " : line.kind === "added" ? "+ " : "  "}{line.text}{"\n"}</span>)}</pre>}
    <Title order={5}>独立复核</Title><Text size="sm">{readiness.reviewed ? "当前指派与验收清单的复核已通过" : "尚无当前有效的通过结论"}</Text>
    {value.reviews.map(r => <Paper withBorder p="sm" key={r.id}><Stack gap={4}><Text size="sm">{data.members.find(m => m.id === r.reviewerId)?.name ?? r.reviewerId} · {r.verdict === "pass" ? "通过" : "要求修改"}{r.stale ? " · 依据过期" : ""}</Text><Text size="xs">验收清单 v{r.criteriaVersion} · 指派版本 {r.assignmentRevision}</Text>{r.findings.map((f, i) => <Text size="sm" key={i}>{f}</Text>)}<SourceLinks sources={r.sourceRefs} onOpen={onOpen} />{r.turnId && <Button size="compact-xs" variant="subtle" onClick={() => onOpen({ kind: "turn", id: r.turnId! })}>复核实际输入</Button>}</Stack></Paper>)}
    {goal.id === data.room.currentGoalId && data.room.state === "open" && <Paper withBorder p="sm"><Stack gap="xs"><Select label="采纳到哪个交付项" value={delivery} onChange={setDelivery} data={goal.deliveries.filter(d => d.kind !== "software").map(d => ({ value: d.id, label: d.title }))} />{!readiness.current && <Text size="xs" c="orange">只能采纳依据未过期的当前主版本。</Text>}{running && <Text size="xs" c="orange">关联回合尚未退出或核对。</Text>}{selected && reviewRequired && !readiness.reviewed && <Text size="xs" c="orange">需要当前成果版本的有效独立复核。</Text>}<Button disabled={!selected || !readiness.current || running || (reviewRequired && !readiness.reviewed) || c.busy} onClick={() => void c.send({ type: "artifact.accept", goalId: goal.id, deliveryId: delivery!, versionId: version.id, expectedRevision: goal.revision }, goal.id)}>采纳此指定版本</Button></Stack></Paper>}
  </Stack>;
}
