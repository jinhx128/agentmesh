import { Badge, Button, Group, Paper, Stack, Text, Title } from "@mantine/core";
import type { RoomOverviewPayload } from "../../api/rooms.js";
import type { RoomUserCommand } from "@agentmesh/core";
import { roomStatusLabel } from "./model.js";

export function TaskBoard({ data, goalId, busy, send, onEdit, onCreate, onReconcile, onDetail }: { data: RoomOverviewPayload; goalId: string | null; busy: boolean; send: (command: RoomUserCommand, goalId?: string | null) => Promise<boolean>; onEdit: (id: string) => void; onCreate: () => void; onReconcile: (id: string) => void; onDetail: (id: string) => void }) {
  const name = (id: string | null) => data.overview.members.find(m => m.id === id)?.name ?? "待分派";
  return <Stack gap="sm" aria-label="任务与进度"><Group justify="space-between"><Title order={4}>任务</Title><Button size="compact-xs" variant="subtle" onClick={onCreate} disabled={!goalId || goalId !== data.room.currentGoalId}>新增任务</Button></Group>
    {data.turns.filter(t => t.goalId === goalId && t.state === "interrupted" && !t.reconciliation).map(turn => <Paper withBorder p="sm" key={turn.id}><Text size="sm" fw={600}>{name(turn.memberId)} · 中断待核对</Text><Text size="xs">{turn.interruptionReason ?? "旧回合结果尚未确认"}</Text><Button size="xs" mt="xs" color="orange" onClick={() => onReconcile(turn.id)}>核对并处理</Button></Paper>)}
    {data.tasks.filter(t => t.goalId === goalId).map(task => <Paper withBorder p="sm" radius="md" key={task.id}><Stack gap={5}>
      <Group justify="space-between"><Text fw={600} size="sm">{task.title}</Text><Badge variant="light" size="xs">{task.suspended ? "任务已暂停" : roomStatusLabel(task.state)}</Badge></Group>
      <Text size="xs">负责：{name(task.ownerId)}{task.reviewerId ? ` · 复核：${name(task.reviewerId)}` : ""}</Text><Text size="xs">验收：{task.criteria.join("；")}</Text>
      {task.nextStep && <Text size="xs">下一步：{task.nextStep}</Text>}{task.waitingOn.length > 0 && <Text size="xs" c="orange">等待：{task.waitingOn.map(w => w.kind === "member" ? name(w.id) : w.kind === "decision" ? "用户决策" : w.kind === "task" ? data.tasks.find(t => t.id === w.id)?.title ?? "前置任务" : "资料或授权").join("、")}</Text>}
      {task.stale && <Text size="xs" c="orange">依据有变化，需要复核</Text>}
      <Button size="compact-xs" variant="subtle" onClick={() => onDetail(task.id)}>成果、调用与验收依据</Button>
      {goalId === data.room.currentGoalId && !["done", "cancelled"].includes(task.state) && <Group gap="xs"><Button size="compact-xs" variant="subtle" disabled={busy} onClick={() => void send({ type: task.suspended ? "task.resume" : "task.pause", taskId: task.id }, goalId)}>{task.suspended ? "继续此任务" : "暂停此任务"}</Button><Button size="compact-xs" variant="subtle" onClick={() => onEdit(task.id)}>调整 / 改派</Button></Group>}
    </Stack></Paper>)}
    {!data.tasks.some(t => t.goalId === goalId) && <Text size="sm" c="dimmed">主持分工后，任务、负责人和等待事项会显示在这里。</Text>}
  </Stack>;
}
