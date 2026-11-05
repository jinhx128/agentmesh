import { Alert, Avatar, Badge, Button, Group, Loader, Select, Stack, Text } from "@mantine/core";
import { useLayoutEffect, useRef, useState } from "react";
import type { RoomHistoryPage, RoomOverviewPayload } from "../../api/rooms.js";
import { allChatMessages, chatIsNearBottom, chatMessageTimes, chatTimelineMessages, type ChatFilters } from "./chat-timeline.js";

export function Conversation({ data, history, error, onOlder, onContext, onMessage, onTask }: {
  data: RoomOverviewPayload; history: RoomHistoryPage | null; goalId?: string | null; error?: string | null;
  onOlder: () => void | Promise<void>; onContext?: (turnId: string) => void; onMessage?: (id: string) => void; onTask?: (id: string) => void;
}) {
  const [filters, setFilters] = useState<ChatFilters>({ ...allChatMessages }), [olderBusy, setOlderBusy] = useState(false), [olderError, setOlderError] = useState<string | null>(null), [newMessages, setNewMessages] = useState(false);
  const viewport = useRef<HTMLDivElement>(null), bottom = useRef(true), firstLoad = useRef(true), latest = useRef(0), olderLock = useRef(false);
  const anchor = useRef<{ id: string; offset: number } | null>(null);
  const name = (id: string) => id === "user" ? "你" : data.members.find(member => member.id === id)?.name ?? id;
  const messages = chatTimelineMessages(history, filters), times = chatMessageTimes(history);
  const rememberAnchor = () => {
    const view = viewport.current; if (!view || !view.clientHeight) return;
    const top = view.getBoundingClientRect().top;
    const first = [...view.querySelectorAll<HTMLElement>("[data-chat-message]")].find(row => row.getBoundingClientRect().bottom > top);
    anchor.current = first ? { id: first.id, offset: first.getBoundingClientRect().top - top } : null;
  };
  const toLatest = () => {
    const view = viewport.current; if (!view) return;
    view.scrollTop = view.scrollHeight; bottom.current = true; setNewMessages(false); rememberAnchor();
  };
  useLayoutEffect(() => {
    const view = viewport.current; if (!view || !history || !view.clientHeight) return;
    const newest = messages.at(-1)?.sequence ?? 0;
    if (firstLoad.current || bottom.current) toLatest();
    else {
      const previous = anchor.current;
      const row = previous && [...view.querySelectorAll<HTMLElement>("[data-chat-message]")].find(item => item.id === previous.id);
      if (row && previous) view.scrollTop += row.getBoundingClientRect().top - view.getBoundingClientRect().top - previous.offset;
      if (newest > latest.current) setNewMessages(true);
    }
    latest.current = newest; firstLoad.current = false; rememberAnchor();
  });
  useLayoutEffect(() => {
    const view = viewport.current; if (!view || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => { if (view.clientHeight && bottom.current) toLatest(); });
    observer.observe(view); return () => observer.disconnect();
  }, []);
  const filter = (patch: Partial<ChatFilters>) => { setFilters(current => ({ ...current, ...patch })); bottom.current = true; anchor.current = null; setNewMessages(false); };
  const hasFilters = filters.goal !== "all" || !!filters.member || !!filters.task;
  const loadOlder = async () => {
    if (olderLock.current) return;
    olderLock.current = true; setOlderBusy(true); setOlderError(null); bottom.current = false; rememberAnchor();
    try { await onOlder(); } catch { setOlderError("更早记录读取失败，请重试；已有消息已保留。"); }
    finally { olderLock.current = false; setOlderBusy(false); }
  };
  const delivery = { queued: "已排队", claimed: "已进入回合", delivered: "已投递", responded: "已答复", cancelled: "已取消", failed: "投递失败" };
  return <Stack gap="xs" className="room-chat-timeline" aria-label="团队群聊">
    <details className="room-chat-filters"><summary>筛选消息{hasFilters ? " · 已筛选" : " · 全部公开消息"}</summary><Stack gap="xs" pt="xs">
      <div className="room-chat-filter-fields"><Select label="消息目标" value={filters.goal} allowDeselect={false} onChange={value => filter({ goal: value ?? "all" })} data={[{ value: "all", label: "全部消息" }, { value: "idle", label: "日常讨论" }, ...data.goals.map(goal => ({ value: `goal:${goal.id}`, label: goal.title }))]} />
        <Select label="消息成员" placeholder="所有成员和你" clearable value={filters.member} onChange={member => filter({ member })} data={[{ value: "user", label: "你" }, ...data.members.map(member => ({ value: member.id, label: member.name }))]} />
        <Select label="关联任务" placeholder="所有任务" clearable value={filters.task} onChange={task => filter({ task })} data={data.tasks.map(task => ({ value: task.id, label: task.title }))} /></div>
      <Group justify="space-between"><Text size="xs" c="dimmed">筛选仅影响浏览，不改变发送对象或目标。</Text><Button size="compact-xs" variant="subtle" disabled={!hasFilters} onClick={() => filter({ ...allChatMessages })}>清除筛选</Button></Group>
    </Stack></details>
    {(error || olderError) && <Alert color="orange">{error ?? olderError}{history && <Text size="xs">已读取的消息仍保留。</Text>}</Alert>}
    <div ref={viewport} className="room-chat-viewport" role="region" aria-label="公开消息时间流" tabIndex={0} onScroll={event => { bottom.current = chatIsNearBottom(event.currentTarget); if (bottom.current) setNewMessages(false); rememberAnchor(); }}>
      {!!history?.events.length && history.events.reduce((first, event) => Math.min(first, event.sequence), Infinity) > 1 && <Group justify="center"><Button variant="subtle" size="xs" loading={olderBusy} onClick={() => void loadOlder()}>加载更早记录</Button></Group>}
      {!history ? !error && <Group justify="center" py="lg"><Loader size="xs" /><Text c="dimmed" size="sm">正在读取群聊…</Text></Group> : !messages.length && <Text c="dimmed" size="sm" ta="center" py="lg">{hasFilters ? "没有符合筛选条件的消息。" : "暂无公开消息。你的消息、成员互问和答复都会按顺序出现在这里。"}</Text>}
      {messages.map(message => {
        const author = name(message.authorId), at = times.get(message.id), user = message.authorId === "user";
        return <article key={message.id} id={`room-message-${message.id}`} data-chat-message className={`room-chat-row ${user ? "room-chat-row-user" : "room-chat-row-member"}`} aria-label={`${author}的消息`}>
          <Avatar className="room-chat-avatar" radius="xl" size={32} color={user ? "blue" : "teal"} aria-hidden="true">{Array.from(author).slice(0, 2).join("")}</Avatar>
          <div className="room-chat-message"><Group gap="xs" className="room-chat-meta"><Text size="xs" fw={600}>{author}</Text>{at ? <Text component="time" dateTime={at} size="xs" c="dimmed">{new Date(at).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</Text> : <Text size="xs" c="dimmed">时间未捕获</Text>}</Group>
            <div className="room-chat-bubble"><Text size="xs" c="dimmed" className="room-chat-mention">@{name(message.to)}</Text><Text size="sm" className="room-prewrap">{message.body}</Text></div>
            <Group gap={5} mt={4} className="room-chat-tags"><Badge size="xs" variant="light" color="gray">{message.goalId ? data.goals.find(goal => goal.id === message.goalId)?.title ?? "历史目标" : "日常讨论"}</Badge>{message.taskId && <Badge size="xs" variant="light" color="gray">{data.tasks.find(task => task.id === message.taskId)?.title ?? "关联任务"}</Badge>}{message.deliveryState === "failed" && <Text size="xs" c="red">投递失败</Text>}</Group>
            <details className="room-chat-message-details"><summary>消息详情</summary><Stack gap={4} pt={4}><Text size="xs" c="dimmed">{delivery[message.deliveryState] ?? "状态未知"} · 消息 {message.sequence}</Text><Group gap={5}>
              {onMessage && <Button size="compact-xs" variant="subtle" onClick={() => onMessage(message.id)}>投递证据与恢复</Button>}
              {message.taskId && onTask && <Button size="compact-xs" variant="subtle" onClick={() => onTask(message.taskId!)}>查看关联任务</Button>}
              {message.inReplyTo && onMessage && <Button size="compact-xs" variant="subtle" onClick={() => onMessage(message.inReplyTo!)}>查看原问题</Button>}
              {message.turnId && onContext && <Button size="compact-xs" variant="subtle" onClick={() => onContext(message.turnId!)}>查看实际上下文</Button>}
            </Group></Stack></details>
          </div>
        </article>;
      })}
    </div>
    {newMessages && <Text size="xs" role="status" ta="center">有新消息，当前阅读位置已保留。</Text>}
    <Group justify="center"><Button size="compact-xs" variant="subtle" disabled={!messages.length} onClick={toLatest}>{newMessages ? "查看新消息 · 回到最新" : "回到最新消息"}</Button></Group>
  </Stack>;
}
