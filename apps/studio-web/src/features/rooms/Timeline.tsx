import { Badge, Button, Group, Paper, Select, Stack, Text } from "@mantine/core";
import { useState } from "react";
import type { RoomHistoryPage, RoomOverviewPayload } from "../../api/rooms.js";
import type { RoomNavigate } from "./SourceLinks.js";
import { useRoomFilters } from "./hooks.js";

export function Timeline({ data, history, goalId, onOlder, onOpen }: { data: RoomOverviewPayload; history: RoomHistoryPage | null; goalId: string | null; onOlder: () => void; onOpen: RoomNavigate }) {
  const [filters, updateFilters] = useRoomFilters({ workspaceId: data.workspace.id, roomId: data.room.id, goalId, view: "timeline" });
  const { category = null, actor = null } = filters;
  const [limit, setLimit] = useState(100);
  const events = history?.events.filter(e => (e.goalId === goalId || e.goalId === null) && (!category || e.type.startsWith(category)) && (!actor || e.actorId === actor)) ?? [];
  const name = (id: string) => id === "user" ? "你" : data.members.find(m => m.id === id)?.name ?? "运行服务";
  const open = (e: typeof events[number]) => {
    if (!e.entityId) return;
    if (e.type.startsWith("message.")) onOpen({ kind: "message", messageId: e.entityId });
    else if (data.turns.some(t => t.id === e.entityId)) onOpen({ kind: "turn", id: e.entityId });
    else if (data.tasks.some(t => t.id === e.entityId)) onOpen({ kind: "task", id: e.entityId });
    else if (data.artifacts.some(v => v.id === e.entityId)) onOpen({ kind: "artifact", artifactVersionId: e.entityId });
    else if (data.reviews?.some(r => r.id === e.entityId)) onOpen({ kind: "artifact", artifactVersionId: data.reviews.find(r => r.id === e.entityId)!.artifactVersionId });
    else if (e.type === "context.changed") onOpen({ kind: "context_version", id: e.entityId });
    else if (data.recordedDecisions.some(d => d.id === e.entityId) || data.decisions.some(d => d.id === e.entityId)) onOpen({ kind: "decision", decisionId: e.entityId });
    else if (data.members.some(m => m.id === e.entityId)) onOpen({ kind: "member", id: e.entityId });
  };
  const linked = (e: typeof events[number]) => e.type.startsWith("message.") || e.type === "context.changed" || [data.turns, data.tasks, data.artifacts, data.reviews ?? [], data.recordedDecisions, data.decisions, data.members].some(items => items.some(item => item.id === e.entityId));
  return <Stack gap="sm" aria-label="全过程时间线"><Group grow><Select label="事件类型" clearable value={category} onChange={v => updateFilters({ category: v })} data={[{ value: "message.", label: "会话" }, { value: "task.", label: "任务" }, { value: "turn.", label: "调用" }, { value: "artifact.", label: "成果" }, { value: "review.", label: "复核" }, { value: "context.", label: "上下文" }, { value: "decision.", label: "决策" }, { value: "grant.", label: "授权" }, { value: "goal.", label: "目标" }]} /><Select label="参与者" clearable value={actor} onChange={v => updateFilters({ actor: v })} data={[{ value: "user", label: "你" }, ...data.members.map(m => ({ value: m.id, label: m.name }))]} /></Group>
    {(events.length > limit || (history?.events[0]?.sequence ?? 0) > 1) && <Button variant="subtle" size="xs" onClick={() => { setLimit(n => n + 100); onOlder(); }}>加载更早的过程</Button>}
    {!events.length && <Text size="sm" c="dimmed">当前范围没有记录，可加载更早过程或清除筛选。</Text>}
    {events.slice(-limit).map(e => <Paper withBorder p="sm" key={e.id}><Stack gap={4}><Group justify="space-between"><Text size="xs">{new Date(e.at).toLocaleString()} · {name(e.actorId)}</Text><Badge size="xs" variant="light">{e.type}</Badge></Group><Text size="sm">{e.message}</Text>{linked(e) && <Button size="compact-xs" variant="subtle" onClick={() => open(e)}>查看关联内容</Button>}<Text size="xs" c="dimmed">事件 {e.sequence}</Text></Stack></Paper>)}
  </Stack>;
}
