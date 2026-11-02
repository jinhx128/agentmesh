import { roomBrowserStorage } from "./storage.js";
import { Alert, Button, Group, Select, Stack, Text, Textarea } from "@mantine/core";
import { useEffect, useState } from "react";
import type { RoomOverviewPayload } from "../../api/rooms.js";
import type { RoomUserCommand } from "@agentmesh/core";
import { readRoomDraft, saveRoomDraft } from "./model.js";

export function Composer({ data, receiver, onReceiver, busy, send, readOnly = false }: { data: RoomOverviewPayload; receiver: string | null; onReceiver: (id: string | null) => void; busy: boolean; send: (command: RoomUserCommand, goalId?: string | null) => Promise<boolean>; readOnly?: boolean }) {
  const key = `${data.workspace.id}:${data.room.id}`, [draft, setDraft] = useState(() => { try { return readRoomDraft(roomBrowserStorage, key).body; } catch { return ""; } }), [taskId, setTaskId] = useState<string | null>(null), [storageError, setStorageError] = useState<string | null>(null);
  useEffect(() => {
    const load = () => { try { setDraft(readRoomDraft(roomBrowserStorage, key).body); } catch { setStorageError("无法保存草稿，请恢复浏览器存储后发送"); } };
    window.addEventListener("agentmesh:room-draft", load); window.addEventListener("storage", load);
    return () => { window.removeEventListener("agentmesh:room-draft", load); window.removeEventListener("storage", load); };
  }, [key]);
  const edit = (body: string) => { setDraft(body); try { saveRoomDraft(roomBrowserStorage, key, body); setStorageError(null); } catch { setStorageError("草稿未能保存，请恢复浏览器存储后发送"); } };
  const target = receiver ?? data.room.coordinatorId, member = data.overview.members.find(m => m.id === target), turn = data.turns.find(t => t.id === member?.activeTurnId);
  const post = async (interrupt = false) => {
    if (!target || !draft.trim()) return;
    const command: RoomUserCommand = interrupt && turn ? { type: "turn.interrupt", turnId: turn.id, expectedEpoch: turn.epoch, body: draft } : { type: "message.send", to: target, body: draft, ...(taskId ? { taskId } : {}) };
    await send(command, interrupt && turn ? turn.goalId : data.room.currentGoalId);
  };
  return <Stack className="room-composer" gap="xs" aria-label="发送消息">
    {readOnly && <Alert color="gray">当前查看历史目标。返回当前目标后可以继续发送。</Alert>}
    {storageError && <Alert color="red">{storageError}</Alert>}
    <Group grow><Select label="@接收者" value={target} onChange={onReceiver} data={data.overview.members.filter(m => m.enabled).map(m => ({ value: m.id, label: `${m.name} · ${m.responsibility}` }))} allowDeselect={false} /><Select label="关联任务（可选）" value={taskId} onChange={setTaskId} clearable data={data.tasks.filter(t => t.goalId === data.room.currentGoalId && !["done", "cancelled"].includes(t.state)).map(t => ({ value: t.id, label: t.title }))} /></Group>
    <Textarea label="消息" placeholder="提问、补充说明，或 @ 一位成员…" value={draft} onChange={event => edit(event.currentTarget.value)} minRows={3} autosize disabled={readOnly || data.room.state === "archived"} />
    <Group justify="space-between"><Text size="xs" c="dimmed">{member?.activeTurnId ? "成员忙碌时消息会排队；打断会先保存这条调整指令，再等待当前回合退出。" : data.room.currentGoalId ? "普通消息发给指定成员；共同约束请加入上下文。" : "空闲聊天只回复一次；需要自主协作时请创建目标。"}</Text>
      <Group gap="xs">{turn && ["starting", "running"].includes(turn.state) && <Button color="orange" variant="light" size="sm" disabled={busy || readOnly || !draft.trim()} onClick={() => void post(true)}>打断并调整</Button>}<Button size="sm" loading={busy} disabled={readOnly || !target || !draft.trim() || data.room.state === "archived"} onClick={() => void post()}>发送</Button></Group>
    </Group>
  </Stack>;
}
