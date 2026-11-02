import { Badge, Button, Group, Paper, Stack, Text, Title } from "@mantine/core";
import { useEffect, useState } from "react";
import type { RoomOverviewPayload } from "../../api/rooms.js";
import { roomMemberRows, roomStatusLabel } from "./model.js";

export function MemberPanel({ data, onSelect, onMention, onAdd }: { data: RoomOverviewPayload; onSelect: (id: string) => void; onMention: (id: string) => void; onAdd: () => void }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  return <Stack gap="sm" aria-label="团队成员与职责"><Group justify="space-between"><Title order={4}>成员</Title><Button variant="subtle" size="compact-xs" onClick={onAdd}>邀请成员</Button></Group>{roomMemberRows(data).map(member => <Paper withBorder p="sm" radius="md" key={member.id}>
    <Stack gap={5}><Group justify="space-between" gap="xs"><Button variant="transparent" p={0} onClick={() => onSelect(member.id)}>{member.name}</Button><Badge size="xs" variant="light">{member.role === "coordinator" ? "主持" : "专员"}</Badge></Group>
      <Text size="xs">{member.responsibility}</Text><Badge size="sm" variant="dot">{roomStatusLabel(member.status)}</Badge><Text size="xs">负责：{member.work}</Text>
      {member.waiting && <Text size="xs" c="orange">{member.waiting}</Text>}{member.nextStep && <Text size="xs">下一步：{member.nextStep}</Text>}
      {member.activeTurnId && <Text size="xs" c="dimmed">{member.startedAt ? `已运行 ${Math.max(0, Math.floor((now - Date.parse(member.startedAt)) / 1000))} 秒` : "等待实际启动时间"}</Text>}
      <Text size="xs" c="dimmed">{member.actualModel ? `实际模型 ${member.actualModel}` : member.configuredModel ? `配置模型 ${member.configuredModel}` : "尚无已记录的模型调用"}</Text>
      <Group justify="space-between"><Text size="xs" c="dimmed" title={member.id}>实例 {member.id.slice(0, 8)}{member.queued ? ` · 待办 ${member.queued}` : ""}</Text><Button variant="subtle" size="compact-xs" disabled={!member.enabled} onClick={() => onMention(member.id)}>@{member.name}</Button></Group>
    </Stack>
  </Paper>)}</Stack>;
}
