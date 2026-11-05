import { Alert, Badge, Button, Group, Loader, Paper, Stack, Text, Title } from "@mantine/core";
import { useCallback } from "react";
import type { RoomOverviewPayload } from "../../api/rooms.js";
import type { RoomWorkspaceController } from "./hooks.js";
import { roomStatusLabel } from "./model.js";
import { useRoomRead } from "./read.js";
import { PreviewForm, SnapshotView } from "./ContextInspector.js";
import type { RoomNavigate } from "./SourceLinks.js";
import { MemberRecovery } from "./MemberRecovery.js";

type Props = { data: RoomOverviewPayload; controller: RoomWorkspaceController; onOpen: RoomNavigate };
export function MemberDetail({ data, controller: c, memberId, onOpen, onEdit }: Props & { memberId: string; onEdit: () => void }) {
  const { value, error } = useRoomRead(useCallback(() => c.api.member(memberId), [c.api, memberId, data.revision]));
  if (error) return <Alert color="red">{error}</Alert>;
  if (!value) return <Loader size="sm" />;
  return <Stack gap="sm"><Group justify="space-between"><Title order={4}>{value.member.name}</Title><Button variant="light" size="xs" onClick={onEdit}>编辑职责与能力</Button></Group><Text size="sm">{value.member.responsibility}</Text><Text size="xs">独立成员 {value.member.id} · 注册 Agent {value.member.agentId}</Text><Text size="xs">待进入回合的消息 {value.pendingMessageIds.length} 条。投递状态不代表成员已阅读或理解。</Text>
    <MemberRecovery memberId={memberId} controller={c} />
    <Title order={5}>负责或复核的任务</Title>{value.tasks.map(t => <Button key={t.id} size="xs" variant="subtle" onClick={() => onOpen({ kind: "task", id: t.id })}>{t.title} · {roomStatusLabel(t.state)}</Button>)}
    <Title order={5}>调用历史</Title>{!value.turns.length && <Text size="sm" c="dimmed">尚无调用记录。</Text>}{[...value.turns].reverse().map(t => <Paper withBorder p="sm" key={t.id}><Group justify="space-between"><Text size="sm">{data.goals.find(g => g.id === t.goalId)?.title ?? "空闲答复"} · {roomStatusLabel(t.state)}</Text><Button size="compact-xs" variant="light" onClick={() => onOpen({ kind: "turn", id: t.id })}>调用证据与实际上下文</Button></Group><Text size="xs">{data.tasks.find(task => task.id === t.taskId)?.title ?? "无关联任务"} · {t.purpose}</Text></Paper>)}
    <PreviewForm key={data.room.currentGoalId ?? "chat"} data={data} controller={c} goalId={data.room.currentGoalId} memberId={memberId} onOpen={onOpen} />
  </Stack>;
}

export function TurnDetail({ data, controller: c, turnId, onOpen }: Props & { turnId: string }) {
  const { value, error } = useRoomRead(useCallback(async () => {
    const [context, evidence] = await Promise.all([c.api.turnContext(turnId), c.api.turnEvidence(turnId)]); return { context, evidence };
  }, [c.api, turnId, data.revision]));
  if (error) return <Alert color="red">{error}</Alert>;
  if (!value) return <Loader size="sm" />;
  const { evidence, context } = value, turn = data.turns.find(t => t.id === turnId);
  return <Stack gap="sm"><Group><Title order={4}>{data.members.find(m => m.id === evidence.memberId)?.name ?? "成员"}的调用</Title><Badge>{roomStatusLabel(turn?.state ?? "unknown")}</Badge></Group><Text size="xs">开始：{evidence.startedAt ?? "尚无实际启动证据"} · 结束：{evidence.endedAt ?? "尚无结束证据"}</Text><Text size="xs">实际模型：{evidence.actualModel ?? "未知"} · 配置模型：{evidence.configuredModel ?? "未知"}</Text>{turn?.nextStep && <Text size="sm">下一步：{turn.nextStep}</Text>}
    {turn?.taskId && <Button size="compact-xs" variant="subtle" onClick={() => onOpen({ kind: "task", id: turn.taskId! })}>关联任务</Button>}
    <Text size="xs" c="dimmed">这里展示公开调用状态、动作回执和实际输入；不展示内部推理。</Text>
    {!evidence.protocolComplete && <Alert color="orange">最终动作协议尚未归档，当前已提交回执仍保留；不能据此断定未产生动作。</Alert>}
    {evidence.actions.map(a => <Paper withBorder p="xs" key={a.receipt.id}><Text size="xs">{a.actionId} · {a.receipt.status} · {a.receipt.reason || "已记录"}</Text></Paper>)}
    <SnapshotView view={context} onOpen={onOpen} />
  </Stack>;
}
