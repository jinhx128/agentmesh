import { Alert, Badge, Button, Group, NumberInput, Paper, Stack, Text, Textarea, Title } from "@mantine/core";
import { useState } from "react";
import type { RoomState } from "@agentmesh/core";
import type { RoomOverviewPayload } from "../../api/rooms.js";
import type { RoomWorkspaceController } from "./hooks.js";
import { roomGrantForRequest } from "./model.js";
import { SourceLinks, type RoomNavigate } from "./SourceLinks.js";

export function DecisionCard({ data, controller: c, goalId, onOpen }: { data: RoomOverviewPayload; controller: RoomWorkspaceController; goalId: string | null; onOpen: RoomNavigate }) {
  const [uses, setUses] = useState(1), [replacing, setReplacing] = useState<RoomState["recordedDecisions"][number] | null>(null), [statement, setStatement] = useState("");
  const editable = data.room.state === "open" && !!goalId && goalId === data.room.currentGoalId;
  const name = (id: string | null) => id === "user" ? "你" : id ? data.members.find(m => m.id === id)?.name ?? id : "本目标成员";
  return <Stack gap="sm" aria-label="决策与授权"><Title order={4}>等待你的决策</Title>
    {!data.decisions.some(d => d.goalId === goalId && d.state === "pending") && <Text size="sm" c="dimmed">当前没有待处理的决策。</Text>}
    {data.decisions.filter(d => d.goalId === goalId).map(d => <Paper withBorder p="sm" key={d.id}><Stack gap="xs"><Text fw={600} size="sm">{d.question}</Text>{d.state === "pending" ? <Group>{d.options.map((option, optionIndex) => <Button size="xs" variant="light" key={optionIndex} disabled={!editable || c.busy} onClick={() => void c.send({ type: "decision.choose", decisionId: d.id, expectedRevision: d.revision, optionIndex }, goalId)}>{option}</Button>)}</Group> : <Text size="sm">{d.resolvedBy ? `${name(d.resolvedBy)}：${d.resolution}` : "请求已取消"}</Text>}<Group>{d.blockedTaskIds.map(id => <Button key={id} size="compact-xs" variant="subtle" onClick={() => onOpen({ kind: "task", id })}>关联任务</Button>)}</Group></Stack></Paper>)}
    <Title order={5}>已采纳的决定</Title>
    {data.recordedDecisions.filter(d => d.goalId === goalId).map(d => {
      const next = data.recordedDecisions.find(n => n.supersedes === d.id);
      return <Paper withBorder p="sm" key={d.id}><Stack gap={5}><Group><Badge color={next ? "gray" : "blue"}>{next ? "已被取代" : "当前决定"}</Badge><Text size="xs">{name(d.adoptedBy)} · {{ work_method: "工作方法", task_allocation: "任务分工", document_structure: "文档结构", user_scope: "用户范围" }[d.scope]}</Text></Group><Text size="sm">{d.statement}</Text><SourceLinks sources={d.sourceRefs} onOpen={onOpen} /><Group>{d.supersedes && <Button size="compact-xs" variant="subtle" onClick={() => onOpen({ kind: "decision", decisionId: d.supersedes! })}>被取代的决定</Button>}{next && <Button size="compact-xs" variant="subtle" onClick={() => onOpen({ kind: "decision", decisionId: next.id })}>后续决定</Button>}{editable && !next && <Button size="compact-xs" variant="light" disabled={c.busy} onClick={() => { setReplacing(d); setStatement(d.statement); }}>由我修订决定</Button>}</Group></Stack></Paper>;
    })}
    {replacing && editable && <Paper withBorder p="sm"><Textarea disabled={c.busy} label="新决定（保留被取代记录和来源）" value={statement} onChange={e => setStatement(e.currentTarget.value)} /><Group mt="xs"><Button size="xs" disabled={!statement.trim() || c.busy} onClick={() => void c.send({ type: "decision.replace", decisionId: replacing.id, statement }, goalId).then(ok => { if (ok) setReplacing(null); })}>采纳新决定</Button><Button size="xs" variant="default" onClick={() => setReplacing(null)}>取消</Button></Group></Paper>}
    <Title order={5}>动作授权请求</Title><Text size="xs">授权绑定目标、成员和精确对象，不会继承到下一目标。资料读取请在上下文区提供来源。</Text>
    {data.actionRequests.filter(r => r.goalId === goalId).map(r => <Paper withBorder p="sm" key={r.id}><Stack gap="xs"><Text size="sm">{name(r.requesterId)} 请求 {r.capability}</Text><Text size="xs" className="room-prewrap">对象：{r.object}</Text><Text size="sm">{r.reason}</Text>{r.state === "pending" ? editable && <>{["task.manage", "decision.adopt"].includes(r.capability) ? <><NumberInput label="允许次数" min={1} max={100} allowDecimal={false} value={uses} onChange={v => setUses(Number(v))} /><Button size="xs" disabled={c.busy || uses < 1} onClick={() => void c.send(roomGrantForRequest(r, uses), goalId)}>授权此成员操作此对象</Button></> : <Alert color="orange">该执行能力尚未开放，不能通过授权启用。</Alert>}<Button size="compact-xs" color="orange" variant="subtle" disabled={c.busy} onClick={() => void c.send({ type: "action_request.reject", requestId: r.id, expectedRevision: r.revision, reason: "用户拒绝此请求" }, goalId)}>拒绝请求</Button></> : <Text size="xs">{r.resolution ?? r.state}</Text>}</Stack></Paper>)}
    <Title order={5}>本目标授权记录</Title>
    {data.grants.filter(g => g.goalId === goalId).map(g => <Paper withBorder p="sm" key={g.id}><Stack gap={4}><Text size="sm">{g.capability} · {name(g.memberId)}</Text><Text size="xs" className="room-prewrap">{g.object}</Text><Text size="xs">{g.expiresAt && Date.parse(g.expiresAt) <= Date.now() ? "已过期" : { active: "有效", exhausted: "次数已用完", revoked: "已撤销" }[g.state]} · 剩余 {Math.max(0, g.maxUses - g.used)} 次 · {g.expiresAt ? `到期 ${g.expiresAt}` : "目标结束时失效"}</Text>{editable && g.state === "active" && <Button size="compact-xs" variant="subtle" color="orange" disabled={c.busy} onClick={() => void c.send({ type: "grant.revoke", grantId: g.id }, goalId)}>撤销此授权</Button>}</Stack></Paper>)}
  </Stack>;
}
