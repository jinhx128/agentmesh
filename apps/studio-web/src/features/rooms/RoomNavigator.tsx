import { ActionIcon, Badge, Button, Group, Loader, Paper, Stack, Switch, Text, TextInput } from "@mantine/core";
import type { RoomListPayload } from "../../api/rooms.js";
import { roomStatusLabel } from "./model.js";

export function filterRoomNavigation(list: RoomListPayload | null, query: string, showDeleted = false) {
  const needle = query.trim().toLocaleLowerCase();
  return (list?.rooms ?? []).filter(room => (room.state === "archived") === showDeleted && [room.title, list?.workspaces.find(w => w.id === room.workspaceId)?.label ?? ""].some(text => text.toLocaleLowerCase().includes(needle)));
}

export function RoomNavigator({ list, selected, query, loading, showDeleted = false, onShowDeleted, onDelete, onRestore, onQueryChange, onSelect, onRefresh, onCreate }: {
  list: RoomListPayload | null; selected: string | null; query: string; loading: boolean;
  showDeleted?: boolean; onShowDeleted?(value: boolean): void; onDelete?(key: string): void; onRestore?(key: string): void;
  onQueryChange(value: string): void; onSelect(value: string): void; onRefresh(): void; onCreate(): void;
}) {
  const rooms = filterRoomNavigation(list, query, showDeleted);
  return <Paper component="section" aria-label="团队列表" className="studio-data-navigator room-navigator" withBorder radius="md" p="sm">
    <Stack gap="sm" h="100%">
      <Group gap="xs" wrap="nowrap">
        <TextInput className="studio-nav-search" type="search" size="xs" aria-label="搜索团队" placeholder="搜索团队名称" value={query} onChange={event => onQueryChange(event.currentTarget.value)} />
        <ActionIcon variant="light" size={30} aria-label="刷新团队" title="刷新团队" loading={loading} onClick={onRefresh}>↻</ActionIcon>
      </Group>
      <Button variant="light" size="xs" onClick={onCreate}>创建团队</Button>
      <Switch size="xs" label="已删除团队" checked={showDeleted} onChange={event => onShowDeleted?.(event.currentTarget.checked)} />
      <div className="room-navigator-items">
        {!list && loading ? <Loader size="sm" /> : !rooms.length ? <Text size="sm" c="dimmed">{query.trim() ? "没有匹配的团队" : showDeleted ? "没有已删除的团队。" : "还没有团队，创建一个团队开始协作。"}</Text> : rooms.map(room => {
          const key = `${room.workspaceId}:${room.roomId}`;
          return <Group key={key} gap={4} wrap="nowrap" align="center" style={{ flexShrink: 0 }}><Button style={{ flex: 1, minWidth: 0 }} className="room-navigator-item" variant={selected === key ? "light" : "subtle"} aria-current={selected === key ? "page" : undefined} onClick={() => onSelect(key)}>
            <Stack gap={6} w="100%"><Text fw={650} size="sm" lineClamp={2}>{room.title}</Text><Group justify="space-between" gap={4}><Badge size="xs" variant="light">{roomStatusLabel(room.state)}</Badge>{room.unreadChanges > 0 && <Text size="xs" c="dimmed">{room.unreadChanges} 条变化</Text>}</Group></Stack>
          </Button><Button size="compact-xs" variant="subtle" color={showDeleted ? "blue" : "red"} aria-label={`${showDeleted ? "恢复团队" : "删除团队"}：${room.title}`} disabled={showDeleted ? !onRestore : !onDelete} onClick={() => showDeleted ? onRestore?.(key) : onDelete?.(key)}>{showDeleted ? "恢复" : "删除"}</Button></Group>;
        })}
      </div>
    </Stack>
  </Paper>;
}
