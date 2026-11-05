import { roomBrowserStorage } from "./storage.js";
import { Alert, Badge, Button, Group, Paper, Select, Stack, Text, Textarea } from "@mantine/core";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { RoomOverviewPayload } from "../../api/rooms.js";
import type { RoomUserCommand } from "@agentmesh/core";
import { readRoomDraft, saveRoomDraft } from "./model.js";
import { insertTeamMention, teamMentionCandidates, teamMentionQuery, trackTeamMention, validTeamMention, type TeamMention } from "./team-mentions.js";

type MentionRequest = { memberId: string; requestId: string };
export function Composer({ data, mentionRequest, onMentionHandled, busy, send }: {
  data: RoomOverviewPayload; mentionRequest?: MentionRequest | null; onMentionHandled?(): void; busy: boolean;
  send: (command: RoomUserCommand, goalId?: string | null) => Promise<boolean>;
}) {
  const key = `${data.workspace.id}:${data.room.id}`;
  const [initial] = useState(() => { try { return { draft: readRoomDraft(roomBrowserStorage, key), error: null }; } catch { return { draft: { body: "", id: "", mention: undefined }, error: "无法读取草稿，请恢复浏览器存储后发送" }; } });
  const [draft, setDraft] = useState(initial.draft.body), [mention, setMention] = useState<TeamMention | null>(initial.draft.mention ?? null);
  const [taskId, setTaskId] = useState<string | null>(null), [storageError, setStorageError] = useState<string | null>(initial.error);
  const [query, setQuery] = useState<ReturnType<typeof teamMentionQuery>>(null), [highlight, setHighlight] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null), composing = useRef(false), handledRequest = useRef<string | null>(null), menu = useRef<HTMLDivElement>(null), menuId = useId();
  const candidates = query ? teamMentionCandidates(data.members, query.query) : [], selectedIndex = Math.min(highlight, Math.max(0, candidates.length - 1));
  const routedMention = validTeamMention(draft, mention) ? mention : null;
  const target = routedMention?.memberId ?? data.room.coordinatorId;
  const member = data.overview.members.find(m => m.id === target && m.enabled), turn = data.turns.find(t => t.id === member?.activeTurnId);
  const tasks = data.tasks.filter(t => t.goalId === data.room.currentGoalId && !["done", "cancelled"].includes(t.state));
  const selectedTask = tasks.some(t => t.id === taskId) ? taskId : null;
  const archived = data.room.state === "archived";
  const persist = (body: string, selected: TeamMention | null) => {
    setDraft(body); setMention(selected);
    try { saveRoomDraft(roomBrowserStorage, key, body, selected); setStorageError(null); }
    catch { setStorageError("草稿未能保存，请恢复浏览器存储后发送"); }
  };
  const search = (body: string, start: number, end = start) => {
    const next = composing.current ? null : teamMentionQuery(body, start, end);
    if (next?.start !== query?.start || next?.end !== query?.end || next?.query !== query?.query) setHighlight(0);
    setQuery(next);
  };
  const choose = (memberId: string, range = query ?? { start: input.current?.selectionStart ?? 0, end: input.current?.selectionEnd ?? 0 }) => {
    const selected = data.members.find(m => m.id === memberId && m.enabled); if (!selected || archived) return;
    const next = insertTeamMention(draft, range, selected, mention);
    persist(next.body, next.mention); setQuery(null);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(next.caret, next.caret); setQuery(null); });
  };
  useEffect(() => {
    const load = (event: Event) => {
      if (event instanceof CustomEvent && event.detail !== key) return;
      if (event instanceof StorageEvent && event.key !== `agentmesh:room:${key}:draft`) return;
      try { const next = readRoomDraft(roomBrowserStorage, key); setDraft(next.body); setMention(next.mention ?? null); setStorageError(null); setQuery(null); }
      catch { setStorageError("无法读取草稿，请恢复浏览器存储后发送"); }
    };
    window.addEventListener("agentmesh:room-draft", load); window.addEventListener("storage", load);
    return () => { window.removeEventListener("agentmesh:room-draft", load); window.removeEventListener("storage", load); };
  }, [key]);
  useEffect(() => {
    if (!mentionRequest || handledRequest.current === mentionRequest.requestId) return;
    handledRequest.current = mentionRequest.requestId; choose(mentionRequest.memberId, { start: 0, end: 0 }); onMentionHandled?.();
  }, [mentionRequest]);
  useEffect(() => { menu.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }); }, [selectedIndex, query?.query]);
  useEffect(() => { setTaskId(null); }, [data.room.currentGoalId]);
  const post = async (interrupt = false) => {
    if (busy || archived || storageError || !member || !draft.trim() || composing.current) return;
    const command: RoomUserCommand = interrupt && turn ? { type: "turn.interrupt", turnId: turn.id, expectedEpoch: turn.epoch, body: draft }
      : { type: "message.send", to: member.id, body: draft, ...(selectedTask ? { taskId: selectedTask } : {}) };
    setQuery(null); await send(command, interrupt && turn ? turn.goalId : data.room.currentGoalId);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) return;
    if (query && ["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault(); if (candidates.length) setHighlight((selectedIndex + (event.key === "ArrowDown" ? 1 : candidates.length - 1)) % candidates.length); return;
    }
    if (query && event.key === "Escape") { event.preventDefault(); setQuery(null); return; }
    if (query && candidates.length && ["Enter", "Tab"].includes(event.key) && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault(); choose(candidates[selectedIndex].id); return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void post(); }
  };
  const openMentions = () => {
    const start = input.current?.selectionStart ?? draft.length, end = input.current?.selectionEnd ?? start;
    const prefix = start > 0 && !/\s/u.test(draft[start - 1]) ? " @" : "@";
    const body = draft.slice(0, start) + prefix + draft.slice(end), caret = start + prefix.length;
    persist(body, trackTeamMention(draft, body, mention)); search(body, caret);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(caret, caret); });
  };
  const clearMention = () => {
    if (!routedMention) { setMention(null); return; }
    persist(draft.slice(0, routedMention.start) + draft.slice(routedMention.end), null); setQuery(null);
  };
  return <Stack className="room-composer room-chat-composer" gap="xs" aria-label="发送团队消息">
    {storageError && <Alert color="red">{storageError}</Alert>}
    {!member && <Alert color="orange">{routedMention ? "被 @ 的成员已停用或不存在，请重新选择回应成员。" : "当前没有可回应的主持，请 @ 一位启用成员。"}</Alert>}
    <Group justify="space-between" gap="xs"><Group gap={6}><Button variant="subtle" size="compact-xs" disabled={archived} onClick={openMentions}>@成员</Button><Text size="xs">{routedMention ? `本条请 ${member?.name ?? routedMention.label.slice(1)} 回应` : `默认由${member?.name ?? "主持"}回应`}</Text>{routedMention && <Button size="compact-xs" variant="subtle" onClick={clearMention}>取消 @</Button>}</Group><Badge size="xs" variant="light" color="gray">{data.goals.find(g => g.id === data.room.currentGoalId)?.title ?? "日常讨论"}</Badge></Group>
    <div className="room-mention-input">
      {query && !archived && <Paper ref={menu} withBorder shadow="md" p="xs" className="room-mention-menu" role="listbox" id={menuId} aria-label="可 @ 的成员">
        <Text size="xs" c="dimmed" px="xs" pb={4}>选择一位成员回应 · ↑↓ 选择，Enter 确认</Text>
        {!candidates.length && <Text size="sm" p="xs">没有匹配的启用成员</Text>}
        {candidates.map((candidate, index) => <button type="button" key={candidate.id} id={`${menuId}-${index}`} role="option" aria-selected={selectedIndex === index} className="room-mention-option" onMouseDown={event => event.preventDefault()} onClick={() => choose(candidate.id)}>
          <span className="room-mention-name">@{candidate.name} <span>{candidate.role === "coordinator" ? "主持" : "成员"}{data.members.filter(m => m.enabled && m.name === candidate.name).length > 1 ? ` · ${candidate.id.slice(0, 8)}` : ""}</span></span><span className="room-mention-duty">{candidate.responsibility}</span>
        </button>)}
      </Paper>}
      <Textarea ref={input} aria-label="团队消息" role="combobox" aria-autocomplete="list" aria-expanded={!!query} aria-controls={query ? menuId : undefined} aria-activedescendant={query && candidates.length ? `${menuId}-${selectedIndex}` : undefined}
        placeholder="发到团队聊天，输入 @ 选择回应成员…" value={draft} onKeyDown={onKeyDown}
        onChange={event => { const body = event.currentTarget.value; persist(body, trackTeamMention(draft, body, mention)); search(body, event.currentTarget.selectionStart, event.currentTarget.selectionEnd); }}
        onSelect={event => { if (document.activeElement === input.current) search(draft, event.currentTarget.selectionStart, event.currentTarget.selectionEnd); }}
        onCompositionStart={() => { composing.current = true; setQuery(null); }} onCompositionEnd={event => { composing.current = false; search(event.currentTarget.value, event.currentTarget.selectionStart, event.currentTarget.selectionEnd); }}
        onBlur={() => setQuery(null)} minRows={2} maxRows={6} autosize disabled={archived} />
    </div>
    <details className="room-compose-association"><summary>关联任务{selectedTask ? ` · ${tasks.find(t => t.id === selectedTask)?.title}` : "（可选）"}</summary><Select aria-label="关联发送任务" placeholder="不关联任务" value={selectedTask} onChange={setTaskId} clearable data={tasks.map(t => ({ value: t.id, label: t.title }))} /></details>
    <Group justify="space-between" align="center"><Text size="xs" c="dimmed">公开消息统一显示；@ 只指定回应者。Enter 换行，⌘/Ctrl + Enter 发送。</Text><Group gap="xs">
      {turn && ["starting", "running"].includes(turn.state) && <Button color="orange" variant="light" size="sm" disabled={busy || archived || !!storageError || !draft.trim()} onClick={() => void post(true)}>打断并调整</Button>}
      <Button size="sm" loading={busy} disabled={archived || !member || !!storageError || !draft.trim()} onClick={() => void post()}>发送</Button>
    </Group></Group>
  </Stack>;
}
