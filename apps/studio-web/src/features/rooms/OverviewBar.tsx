import { Badge, Button, Group, Paper, Progress, Stack, Text, Title } from "@mantine/core";
import type { RoomOverviewPayload } from "../../api/rooms.js";
import { roomStatusLabel } from "./model.js";

export function OverviewBar({ data, connection, onAction }: { data: RoomOverviewPayload; connection: string; onAction: (action: string) => void }) {
  const goal = data.goals.find(g => g.id === data.room.currentGoalId), { attention, taskCounts } = data.overview;
  const runtimeColor = connection === "live" && ["online", "external_owner"].includes(data.runtime.status) ? "teal" : "orange";
  return <Paper withBorder radius="md" p="sm" className="room-overview" aria-label="协作全局概览">
    <Stack gap="xs">
      <Group justify="space-between" align="center">
        <Group gap="xs"><Title order={3} size="h4" title={data.workspace.path}>{data.room.title}</Title><Badge variant="light">{roomStatusLabel(data.overview.state)}</Badge></Group>
        <Group gap="xs"><Badge color={runtimeColor} variant="dot">{connection === "live" ? roomStatusLabel(data.runtime.status) : connection === "loading" ? "正在连接" : "连接中断"}</Badge><Button size="compact-xs" variant="default" onClick={() => onAction("settings")}>团队设置</Button></Group>
      </Group>
      <Group justify="space-between" align="center">
        <Text fw={600} size="sm">{goal ? `当前目标：${goal.title}` : data.room.state === "archived" ? "此团队已归档，恢复后可继续协作" : "团队已就位，可以开始新的目标"}</Text>
        <Group gap="xs">{goal && <Button size="compact-xs" variant="light" onClick={() => onAction(goal.state === "paused" || goal.state === "waiting_user" ? "resume" : "pause")}>{goal.state === "paused" || goal.state === "waiting_user" ? "继续目标" : "暂停目标"}</Button>}{goal && <Button size="compact-xs" variant="subtle" color="orange" onClick={() => onAction("cancel-goal")}>取消目标</Button>}<Button size="compact-xs" disabled={data.room.state === "archived"} onClick={() => onAction("goal")}>新目标</Button></Group>
      </Group>
      {goal && <Text size="xs" lineClamp={2} title={goal.request}>{goal.request}</Text>}
      <Group gap="sm"><Text size="xs">{data.overview.members.filter(m => m.enabled).length} 位成员</Text><Text size="xs">任务 {taskCounts.done} / {taskCounts.total}</Text><Text size="xs">进行中 {taskCounts.running} · 阻塞 {taskCounts.blocked}</Text>{goal && <Button size="compact-xs" variant="subtle" onClick={() => onAction("budget")}>调用 {goal.budget.chargedCalls} / {goal.budget.maxCalls} · 调整预算</Button>}</Group>
      {taskCounts.total > 0 && <Progress size={3} value={100 * taskCounts.done / taskCounts.total} aria-label="已验收任务进度" />}
      <Group gap="xs" aria-label="需要关注">{Object.entries(attention).filter(([, n]) => n > 0).map(([key, n]) => <Button key={key} size="compact-xs" color={key === "failures" ? "red" : "orange"} variant="light" onClick={() => onAction(key)}>{{ decisions: "待决策", grants: "待授权", blockedTasks: "阻塞任务", failures: "失败", interrupted: "中断待核对", budget: "预算耗尽" }[key]} {n}</Button>)}{Object.values(attention).every(n => n === 0) && <Text size="xs" c="dimmed">当前没有待处理事项</Text>}</Group>
    </Stack>
  </Paper>;
}
