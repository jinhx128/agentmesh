import { ActionIcon, Badge, Button, Group, Loader, Paper, Stack, Text, TextInput } from "@mantine/core";
import type { RoomListPayload } from "../../api/rooms.js";
import { roomStatusLabel } from "./model.js";

export function filterRoomNavigation(list: RoomListPayload | null, query: string) {
  const needle = query.trim().toLocaleLowerCase();
  return (list?.rooms ?? []).filter(room => [room.title, list?.workspaces.find(w => w.id === room.workspaceId)?.label ?? ""].some(text => text.toLocaleLowerCase().includes(needle)));
}

export function RoomNavigator({ list, selected, query, loading, onQueryChange, onSelect, onRefresh, onCreate }: {
  list: RoomListPayload | null; selected: string | null; query: string; loading: boolean;
  onQueryChange(value: string): void; onSelect(value: string): void; onRefresh(): void; onCreate(): void;
}) {
  const rooms = filterRoomNavigation(list, query);
  return <Paper component="section" aria-label="团队列表" className="studio-data-navigator room-navigator" withBorder radius="md" p="sm">
    <Stack gap="sm" h="100%">
      <Group gap="xs" wrap="nowrap">
        <TextInput className="studio-nav-search" type="search" size="xs" aria-label="搜索团队" placeholder="搜索团队名称" value={query} onChange={event => onQueryChange(event.currentTarget.value)} />
        <ActionIcon variant="light" size={30} aria-label="刷新团队" title="刷新团队" loading={loading} onClick={onRefresh}>↻</ActionIcon>
      </Group>
      <Button variant="light" size="xs" onClick={onCreate}>创建团队</Button>
      <div className="room-navigator-items">
        {!list && loading ? <Loader size="sm" /> : !rooms.length ? <Text size="sm" c="dimmed">{query.trim() ? "没有匹配的团队" : "还没有团队，创建一个团队开始协作。"}</Text> : rooms.map(room => {
          const key = `${room.workspaceId}:${room.roomId}`;
          return <Button key={key} className="room-navigator-item" variant={selected === key ? "light" : "subtle"} aria-current={selected === key ? "page" : undefined} onClick={() => onSelect(key)}>
            <Stack gap={6} w="100%"><Text fw={650} size="sm" lineClamp={2}>{room.title}</Text><Group justify="space-between" gap={4}><Badge size="xs" variant="light">{roomStatusLabel(room.state)}</Badge>{room.unreadChanges > 0 && <Text size="xs" c="dimmed">{room.unreadChanges} 条变化</Text>}</Group></Stack>
          </Button>;
        })}
      </div>
    </Stack>
  </Paper>;
}
