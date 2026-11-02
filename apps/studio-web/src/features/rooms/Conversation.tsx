import { Badge, Button, Group, Paper, Stack, Text } from "@mantine/core";
import { useLayoutEffect, useRef, useState } from "react";
import type { RoomHistoryPage, RoomOverviewPayload } from "../../api/rooms.js";
import { roomBrowserStorage } from "./storage.js";

export function Conversation({ data, history, goalId, onOlder, onContext }: { data: RoomOverviewPayload; history: RoomHistoryPage | null; goalId: string | null; onOlder: () => void; onContext?: (turnId: string) => void }) {
  const name = (id: string) => id === "user" ? "你" : data.overview.members.find(m => m.id === id)?.name ?? id;
  const key = `agentmesh:room:${data.workspace.id}:${data.room.id}:conversation:${goalId ?? "chat"}`;
  const [before, setBefore] = useState<number | null>(null), container = useRef<HTMLDivElement>(null), restored = useRef(false);
  const all = history?.messages.filter(m => m.goalId === goalId) ?? [], messages = all.filter(m => before === null || m.sequence < before).slice(-100);
  useLayoutEffect(() => {
    if (restored.current || !history || !container.current) return;
    try { container.current.scrollTop = Number(roomBrowserStorage.getItem(key) ?? 0); } catch { /* Optional view preference. */ }
    restored.current = true;
  }, [key, history]);
  const delivery = { queued: "已排队", claimed: "已进入回合", delivered: "已投递", responded: "已答复", cancelled: "已取消", failed: "投递失败" };
  return <Stack ref={container} gap="sm" className="room-conversation" aria-label="协作会话" aria-live="polite" onScroll={e => { try { roomBrowserStorage.setItem(key, String(e.currentTarget.scrollTop)); } catch { /* Optional view preference. */ } }}>
    {((history?.events[0]?.sequence ?? 0) > 1 || all.some(m => m.sequence < (messages[0]?.sequence ?? 0))) && <Button variant="subtle" size="xs" onClick={() => { if (messages.length) setBefore(messages[0].sequence); onOlder(); }}>加载更早记录</Button>}
    {before !== null && <Button variant="subtle" size="xs" onClick={() => setBefore(null)}>回到最新消息</Button>}
    {!messages.length && <Text c="dimmed" size="sm" py="lg">{history ? "这里会保留你的消息、成员互问和答复。发送目标后，团队会按职责开始协作。" : "正在读取会话…"}</Text>}
    {messages.map(message => <Paper key={message.id} id={`room-message-${message.id}`} withBorder p="sm" radius="md" className={message.authorId === "user" ? "room-message-user" : "room-message-agent"}>
      <Group justify="space-between" mb={5}><Text fw={600} size="sm">{name(message.authorId)} <Text span c="dimmed" fw={400}>→ {name(message.to)}</Text></Text><Badge size="xs" variant="light">{delivery[message.deliveryState] ?? "状态未知"}</Badge></Group>
      {message.taskId && <Text size="xs" c="dimmed" mb={5}>任务：{data.tasks.find(t => t.id === message.taskId)?.title ?? message.taskId}</Text>}
      <Text size="sm" className="room-prewrap">{message.body}</Text>
      {message.inReplyTo && <Button size="compact-xs" variant="subtle" component="a" href={`#room-message-${message.inReplyTo}`}>查看原问题</Button>}
      {message.turnId && onContext && <Button size="compact-xs" variant="subtle" onClick={() => onContext(message.turnId!)}>查看实际上下文</Button>}
    </Paper>)}
  </Stack>;
}
