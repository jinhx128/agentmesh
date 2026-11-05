import { createPortal } from "react-dom";
import { filterRoomNavigation, RoomNavigator } from "./RoomNavigator.js";
import { roomBrowserStorage } from "./storage.js";
import { Alert, Button, Group, Loader, Paper, Select, Stack, Tabs, Text, Title } from "@mantine/core";
import { useCallback, useEffect, useRef, useState } from "react";
import type { StudioApiClient } from "../../api/client.js";
import { loadStudioAgents, type StudioAgentSummary } from "../../api/agents.js";
import type { RoomListPayload } from "../../api/rooms.js";
import { useRoomWorkspace } from "./hooks.js";
import { OverviewBar } from "./OverviewBar.js";
import { MemberPanel } from "./MemberPanel.js";
import { Conversation } from "./Conversation.js";
import { Composer } from "./Composer.js";
import { TaskBoard } from "./TaskBoard.js";
import { RoomActionDialog } from "./RoomDialogs.js";
import { CreateRoomDialog } from "./CreateRoomDialog.js";
import { roomDiscoveryDiagnostics, roomStatusLabel } from "./model.js";
import { ContextInspector } from "./ContextInspector.js";
import { ArtifactPanel } from "./ArtifactPanel.js";
import { DecisionCard } from "./DecisionCard.js";
import { Timeline } from "./Timeline.js";
import { RoomDetails } from "./RoomDetails.js";
import type { RoomFocus } from "./SourceLinks.js";

// View preferences are optional; command acknowledgements use stricter durable
// storage in model.ts so a lost response can never silently become a new send.
function preference(key: string): string | null { try { return roomBrowserStorage.getItem(key); } catch { return null; } }
function remember(key: string, value: string): void { try { roomBrowserStorage.setItem(key, value); } catch { /* Optional preference. */ } }
const selectionKey = "agentmesh:room:selection";
export function RoomPage({ client, active, navigationTarget, onActivate }: { client: StudioApiClient; active: boolean; navigationTarget: HTMLElement | null; onActivate(): void }) {
  const [list, setList] = useState<RoomListPayload | null>(null), [agents, setAgents] = useState<StudioAgentSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(() => preference(selectionKey)), [creating, setCreating] = useState(false), [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState(""), [loading, setLoading] = useState(false);
  const [showDeleted, setShowDeleted] = useState(false), [lifecycleRequest, setLifecycleRequest] = useState<{ key: string; mode: "delete-room" | "restore-room"; id: number } | null>(null);
  const deletedView = useRef(false), actionSequence = useRef(0);
  const loadGeneration = useRef(0);
  const reload = useCallback(async (preferredSelection?: string) => {
    const generation = ++loadGeneration.current; setLoading(true);
    try {
      const next = await client.getJson<RoomListPayload>("/api/rooms");
      if (generation !== loadGeneration.current) return;
      setList(next); setError(null);
      setSelected(current => { const desired = preferredSelection ?? current, visible = filterRoomNavigation(next, "", deletedView.current); return desired && visible.some(r => `${r.workspaceId}:${r.roomId}` === desired) ? desired : visible[0] ? `${visible[0].workspaceId}:${visible[0].roomId}` : null; });
    } catch (failure) { if (generation === loadGeneration.current) setError(failure instanceof Error ? failure.message : "团队列表读取失败"); }
    finally { if (generation === loadGeneration.current) setLoading(false); }
  }, [client]);
  useEffect(() => {
    if (!active) return;
    void reload(); void loadStudioAgents(client).then(result => setAgents(result.agents)).catch(failure => setError(String(failure)));
    const timer = setInterval(() => void reload(), 10000); return () => clearInterval(timer);
  }, [client, active, reload]);
  useEffect(() => { if (selected) remember(selectionKey, selected); }, [selected]);
  const room = list?.rooms.find(r => `${r.workspaceId}:${r.roomId}` === selected);
  const chooseView = (deleted: boolean) => { deletedView.current = deleted; setShowDeleted(deleted); setLifecycleRequest(null); const first = filterRoomNavigation(list, "", deleted)[0]; setSelected(first ? `${first.workspaceId}:${first.roomId}` : null); onActivate(); };
  const requestLifecycle = (key: string, mode: "delete-room" | "restore-room") => { setSelected(key); setLifecycleRequest({ key, mode, id: ++actionSequence.current }); onActivate(); };
  const roomStateChanged = useCallback(() => { void reload(); }, [reload]);
  const diagnostics = roomDiscoveryDiagnostics(list?.diagnostics ?? []);
  return <Stack gap="md" className="room-page" data-studio-section="rooms-workspace" hidden={!active}>
    {navigationTarget && createPortal(<RoomNavigator list={list} selected={selected} query={query} loading={loading} showDeleted={showDeleted} onShowDeleted={chooseView} onDelete={key => requestLifecycle(key, "delete-room")} onRestore={key => requestLifecycle(key, "restore-room")} onQueryChange={setQuery} onSelect={value => { setLifecycleRequest(null); setSelected(value); onActivate(); }} onRefresh={() => void reload()} onCreate={() => { onActivate(); setCreating(true); }} />, navigationTarget)}
    {error && <Alert color="red">{error}</Alert>}
    {!!diagnostics.total && <Alert color="orange" title={`有 ${diagnostics.total} 项目录或团队暂未读取成功`}><Text size="sm">已读取的团队仍可使用；可稍后点击刷新。</Text><details><summary>查看原因</summary>{diagnostics.items.map((item, index) => <Text key={index} size="sm">{item.message}{item.count > 1 ? `（${item.count} 项）` : ""}</Text>)}{diagnostics.remaining > 0 && <Text size="sm">另有 {diagnostics.remaining} 项，请刷新后重试。</Text>}</details></Alert>}
    {room ? <RoomWorkspace key={`${room.workspaceId}:${room.roomId}`} client={client} active={active} roomId={room.roomId} workspaceId={room.workspaceId} agents={agents} lifecycleRequest={lifecycleRequest?.key === selected ? lifecycleRequest : null} onRoomStateChanged={roomStateChanged} /> : <Paper withBorder radius="md" p="xl"><Stack><Title order={3}>{showDeleted ? "已删除团队" : "让团队持续协作"}</Title><Text c="dimmed">{showDeleted ? "选择已删除团队可查看保留的历史与成果，并恢复团队。" : "建立团队，给主持、研究员和复核员分配职责。目标完成后，成员、过程和成果继续保留。"}</Text><Text size="sm">支持所供资料的方案、研究和文档；认证服务可配置经验证的受限文件执行与软件检查，具体入口和授权见任务详情。</Text></Stack></Paper>}
    {creating && <CreateRoomDialog client={client} agents={agents} workspaces={list?.workspaces ?? []} onClose={() => setCreating(false)} onCreated={created => { setCreating(false); deletedView.current = false; setShowDeleted(false); const key = `${created.workspace.id}:${created.roomId}`; setSelected(key); onActivate(); void reload(key); }} />}
  </Stack>;
}

function RoomWorkspace({ client, roomId, workspaceId, active, agents, lifecycleRequest, onRoomStateChanged }: { client: StudioApiClient; roomId: string; workspaceId: string; active: boolean; agents: StudioAgentSummary[]; lifecycleRequest: { mode: "delete-room" | "restore-room"; id: number } | null; onRoomStateChanged(): void }) {
  const c = useRoomWorkspace(client, roomId, workspaceId, active), { data, history } = c;
  const prefix = `agentmesh:room:${workspaceId}:${roomId}:view:`, [mode, setMode] = useState<string | null>(null);
  const [focus, setFocus] = useState<RoomFocus | null>(null);
  const observedState = useRef<string | null>(null);
  useEffect(() => { if (lifecycleRequest) setMode(lifecycleRequest.mode); }, [lifecycleRequest]);
  useEffect(() => { if (!data) return; if (observedState.current !== null && observedState.current !== data.room.state) onRoomStateChanged(); observedState.current = data.room.state; }, [data?.room.state, onRoomStateChanged]);
  const [mentionRequest, setMentionRequest] = useState<{memberId:string;requestId:string} | null>(null), [goal, setGoal] = useState(() => preference(prefix + "goal") ?? "current"), [tab, setTab] = useState("conversation");
  useEffect(() => { remember(prefix + "goal", goal); }, [prefix, goal]);
  if (!data) return <Stack>{c.error && <Alert color="red">{c.error}</Alert>}<Group><Loader size="sm" /><Text>读取团队…</Text></Group></Stack>;
  const goalId = goal === "current" ? data.room.currentGoalId : goal === "chat" ? null : goal;
  const action = (value: string) => {
    if (["decisions", "grants", "blockedTasks", "failures", "interrupted"].includes(value)) { setGoal("current"); setTab(["decisions", "grants"].includes(value) ? "decisions" : "tasks"); }
    else if (value === "pause" || value === "resume") { if (data.room.currentGoalId) void c.send({ type: value === "pause" ? "goal.pause" : "goal.resume", goalId: data.room.currentGoalId }); }
    else setMode(value);
  };
  const memberPanel = <MemberPanel data={data} onSelect={id => setFocus({ kind: "member", id })} onAdd={() => setMode("add-member")} onMention={id => { setMentionRequest({ memberId: id, requestId: crypto.randomUUID() }); setTab("conversation"); }} />;
  const taskPanel = <TaskBoard data={data} goalId={goalId} busy={c.busy} send={c.send} onEdit={id => setMode(`task:${id}`)} onCreate={() => setMode("add-task")} onReconcile={id => setMode(`reconcile:${id}`)} onDetail={id => setFocus({ kind: "task", id })} />;
  return <>
    {tab === "conversation" ? <>
      <Group className="room-chat-heading" justify="space-between"><Group gap="xs"><Title order={3}>{data.room.title}</Title><Text size="sm" c="dimmed">{data.members.filter(m => m.enabled).length} 位成员</Text></Group><Group gap="xs"><Button size="compact-xs" variant="subtle" onClick={() => setTab("members")}>查看成员</Button><Button size="compact-xs" variant="default" onClick={() => setMode("settings")}>团队设置</Button><Button size="compact-xs" disabled={data.room.state === "archived"} onClick={() => setMode("goal")}>新目标</Button></Group></Group>
      <details className="room-chat-status"><summary>目标与运行状态 · {data.goals.find(g => g.id === data.room.currentGoalId)?.title ?? "日常讨论"}</summary><OverviewBar data={data} connection={c.connection} onAction={action} /></details>
    </> : <OverviewBar data={data} connection={c.connection} onAction={action} />}
    {c.error && <Alert color="red" title="操作或连接提示">{c.error}</Alert>}
    {data.controlRequests.some(request => request.operation.type === "room.archive" && !["applied", "cancelled"].includes(request.state)) && <Alert color="orange">删除团队正在等待活动执行停止或中断结果核对，完成前仍保留在团队列表。</Alert>}
    {c.pending && !c.busy && <Alert color="orange" title="有一项提交结果尚未确认"><Text size="sm">{c.pending.command.type} · 原操作已保留，确认前无法提交不同操作。</Text><Button mt="xs" size="xs" loading={c.busy} onClick={() => void c.retry()}>重试确认原操作</Button></Alert>}
    {c.unreadAtEntry > 0 && <Alert color="blue"><Group justify="space-between"><Text size="sm">离开后有 {c.unreadAtEntry} 条关键变化，已从历史补齐。</Text><Button variant="subtle" size="compact-xs" onClick={c.dismissUnread}>已查看</Button></Group></Alert>}
    {data.runtime.error && <Alert color="orange">运行时：{data.runtime.error}</Alert>}
    {tab !== "conversation" && <Select aria-label="查看目标" value={goal} allowDeselect={false} onChange={value => setGoal(value ?? "current")} data={[{ value: "current", label: "当前目标" }, { value: "chat", label: "无目标消息（日常讨论）" }, ...data.goals.map(g => ({ value: g.id, label: `${g.title} · ${roomStatusLabel(g.state)}` }))]} />}
    <div className={`room-layout${tab === "conversation" ? " room-layout-chat" : ""}`}>
      <aside className="room-members-wide">{memberPanel}</aside>
      <Paper withBorder p="md" radius="md" className="room-main">
        <Tabs value={tab} onChange={value => setTab(value ?? "conversation")} keepMounted={false}>
          <Tabs.List><Tabs.Tab value="conversation">聊天</Tabs.Tab><Tabs.Tab value="tasks">任务</Tabs.Tab><Tabs.Tab value="context">上下文</Tabs.Tab><Tabs.Tab value="artifacts">成果</Tabs.Tab><Tabs.Tab value="decisions">决策与授权</Tabs.Tab><Tabs.Tab value="timeline">全过程</Tabs.Tab><Tabs.Tab value="members" >成员</Tabs.Tab></Tabs.List>
          <Tabs.Panel value="conversation" pt="md"><Conversation data={data} history={history} error={!history ? c.error : null} onOlder={c.older} onContext={id => setFocus({ kind: "turn", id })} onMessage={id => setFocus({ kind: "message", messageId: id })} onTask={id => setFocus({ kind: "task", id })} /><Composer data={data} mentionRequest={mentionRequest} onMentionHandled={() => setMentionRequest(null)} busy={c.busy} send={c.send} /></Tabs.Panel>
          <Tabs.Panel value="tasks" pt="md">{taskPanel}</Tabs.Panel>
          <Tabs.Panel value="members" pt="md">{memberPanel}</Tabs.Panel>
          <Tabs.Panel value="context" pt="md"><ContextInspector key={goalId ?? "chat"} data={data} controller={c} goalId={goalId} onOpen={setFocus} /></Tabs.Panel>
          <Tabs.Panel value="artifacts" pt="md"><ArtifactPanel data={data} controller={c} goalId={goalId} onOpen={setFocus} /></Tabs.Panel>
          <Tabs.Panel value="decisions" pt="md"><DecisionCard key={goalId ?? "chat"} data={data} controller={c} goalId={goalId} onOpen={setFocus} /></Tabs.Panel>
          <Tabs.Panel value="timeline" pt="md"><Timeline key={goalId ?? "chat"} data={data} history={history} goalId={goalId} onOlder={() => void c.older()} onOpen={setFocus} /></Tabs.Panel>
        </Tabs>
      </Paper>
      <aside className="room-tasks-wide">{taskPanel}</aside>
    </div>
    {mode && <RoomActionDialog key={mode} mode={mode} data={data} controller={c} agents={agents} onClose={() => setMode(null)} />}
    {focus && <RoomDetails data={data} controller={c} focus={focus} onOpen={setFocus} onClose={() => setFocus(null)} onEditMember={id => { setFocus(null); setMode(`member:${id}`); }} />}
  </>;
}
