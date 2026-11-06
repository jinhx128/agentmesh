import { Alert, Badge, Button, Card, Checkbox, Group, Loader, Modal, ScrollArea, Select, Stack, Text, Textarea, TextInput, Title } from "@mantine/core";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ConversationView, Receipt, MessageEvidence, ConversationCommand } from "@agentmesh/sdk";
import { createStudioApiClient } from "../../api/client.js";
import { DesktopQuitDialog } from "../desktop/DesktopQuitDialog.js";
import { ManualView } from "../manual/ManualView.js";
import { NewConversation } from "./NewConversation.js";
import { MemberActions } from "./MemberActions.js";
import { RecoveryCenter } from "../recovery/RecoveryCenter.js";
import { conversationDraftKey, deliveryExplanation, type MemberChoice, type ToolOption, type WorkspaceMeta } from "./model.js";

type Message = NonNullable<ConversationView["transport"]>["messages"][number];
interface MessagePage { messages: Message[]; hasMore: boolean; nextBefore: number }
const route = (workspace: string, conversation: string, suffix = "") => `/api/v1/conversations/${encodeURIComponent(conversation)}${suffix}?workspaceId=${encodeURIComponent(workspace)}`;
const errorText = (error: unknown) => error instanceof Error ? error.message : "请求未完成，请核对后重试。";

export function WorkspaceClient() {
  const client = useMemo(() => createStudioApiClient(), []);
  const [workspaces, setWorkspaces] = useState<WorkspaceMeta[]>([]), [workspaceId, setWorkspaceId] = useState("");
  const [conversations, setConversations] = useState<ConversationView[]>([]), [selected, setSelected] = useState("");
  const [current, setCurrent] = useState<ConversationView>(), [page, setPage] = useState<MessagePage>();
  const [tools, setTools] = useState<ToolOption[]>([]), [creating, setCreating] = useState(false), [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>(), [drafts, setDrafts] = useState<Record<string, string>>({}), [manual, setManual] = useState(false), [records, setRecords] = useState<unknown[]>();
  const [settings, setSettings] = useState(false);
  const [invite, setInvite] = useState(false);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [evidence, setEvidence] = useState<MessageEvidence>();
  const requestIds = useRef(new Map<string, { text: string; requestId: string }>()), selectedRef = useRef("");
  const createRequest = useRef<{ digest: string; requestId: string } | undefined>(undefined);
  const workspaceRef = useRef(workspaceId), openGeneration = useRef(0); workspaceRef.current = workspaceId;
  const draftKey = conversationDraftKey(workspaceId, selected); selectedRef.current = draftKey;
  useEffect(() => { let active = true; void client.getJson<{ workspaces: WorkspaceMeta[] }>("/api/v1/workspaces").then(value => {
    if (active) { const available = value.workspaces.filter(w => w.enabled !== false); setWorkspaces(available); if (available[0]) setWorkspaceId(available[0].id); }
  }).catch(failure => { if (active) setError(errorText(failure)); }); return () => { active = false; }; }, [client]);
  useEffect(() => {
    let active = true; setConversations([]); setSelected(""); setCurrent(undefined); setPage(undefined); setRecords(undefined); setError(undefined);
    if (workspaceId) void client.getJson<{ conversations: ConversationView[] }>(`/api/v1/conversations?workspaceId=${encodeURIComponent(workspaceId)}`).then(value => { if (active) setConversations(value.conversations); }).catch(failure => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, [client, workspaceId]);
  useEffect(() => {
    let active = true, generation = 0; setCurrent(undefined); setPage(undefined); setError(undefined); setEvidence(undefined);
    const refresh = async () => {
      if (!workspaceId || !selected) return;
      const round = ++generation;
      try { const [value, history] = await Promise.all([client.getJson<ConversationView>(route(workspaceId, selected)), client.getJson<MessagePage>(route(workspaceId, selected, "/messages"))]);
        if (active && round === generation) { setCurrent(value); setPage(previous => {
          const older = previous?.messages.filter(message => message.sequence < (history.messages[0]?.sequence ?? Number.MAX_SAFE_INTEGER)) ?? [];
          return older.length ? { messages: [...older, ...history.messages], hasMore: previous!.hasMore, nextBefore: previous!.nextBefore } : history;
        }); }
      } catch (failure) { if (active) setError(errorText(failure)); }
    };
    void refresh(); const interval = setInterval(() => void refresh(), 5000);
    return () => { active = false; clearInterval(interval); };
  }, [client, workspaceId, selected, refreshVersion]);
  useEffect(() => {
    let disposed = false, release: (() => void) | undefined;
    void import("@tauri-apps/api/event").then(async ({ listen }) => {
      const unlisten = await listen<{ paths: string[] }>("tauri://drag-drop", event => { if (event.payload.paths.length === 1) void open(event.payload.paths[0]); });
      if (disposed) unlisten(); else release = unlisten;
    }).catch(() => {});
    return () => { disposed = true; release?.(); };
  }, [client]);
  const open = async (path: string) => {
    const generation = ++openGeneration.current;
    setBusy(true); setError(undefined);
    try { const workspace = await client.postJson<WorkspaceMeta>("/api/v1/workspaces", { path, requestId: crypto.randomUUID() });
      const value = await client.getJson<{ workspaces: WorkspaceMeta[] }>("/api/v1/workspaces");
      if (generation === openGeneration.current) { setWorkspaces(value.workspaces.filter(w => w.enabled !== false)); setWorkspaceId(workspace.id); setManual(false); }
    }
    catch (failure) { setError(errorText(failure)); } finally { setBusy(false); }
  };
  const startCreate = async () => {
    setCreating(true); setError(undefined);
    try { setTools((await client.getJson<{ tools: ToolOption[] }>("/api/v1/agents/tools")).tools); }
    catch (failure) { setError(errorText(failure)); }
  };
  const create = async (title: string, members: MemberChoice[], primary: number) => {
    setBusy(true); setError(undefined); const scope = workspaceId;
    try {
      const input = {
        workspaceId: scope, title, mode: members.length === 1 ? "single" : "team", primaryParticipantIndex: primary,
        participants: members.map(member => ({ profileId: "direct", name: member.name.trim(), responsibility: member.responsibility.trim() || "协作成员", profile: { toolId: member.toolId, model: member.model, reasoningEffort: member.reasoningEffort } })),
      };
      const digest = JSON.stringify(input), request = createRequest.current?.digest === digest ? createRequest.current : { digest, requestId: crypto.randomUUID() };
      createRequest.current = request;
      const receipt = await client.postJson<Receipt>("/api/v1/conversations", { schemaVersion: 1, clientId: "desktop", requestId: request.requestId, input });
      const list = await client.getJson<{ conversations: ConversationView[] }>(`/api/v1/conversations?workspaceId=${encodeURIComponent(scope)}`);
      if (scope === workspaceRef.current) { setConversations(list.conversations.filter(c => c.state !== "deleted")); setSelected(receipt.conversationId); setCreating(false); }
      createRequest.current = undefined;
    } catch (failure) { setError(errorText(failure)); } finally { setBusy(false); }
  };
  const send = async () => {
    const key = draftKey, text = drafts[key]?.trim(); if (!text || busy || !current) return;
    const previous = requestIds.current.get(key), requestId = previous?.text === text ? previous.requestId : crypto.randomUUID(); requestIds.current.set(key, { text, requestId });
    setBusy(true); setError(undefined);
    try {
      await client.postJson<Receipt>(route(workspaceId, selected, "/commands"), { schemaVersion: 1, clientId: "desktop", requestId, workspaceId, conversationId: selected, command: { kind: "send", text } });
      requestIds.current.delete(key); setDrafts(value => value[key]?.trim() === text ? { ...value, [key]: "" } : value);
      const history = await client.getJson<MessagePage>(route(workspaceId, selected, "/messages")); if (selectedRef.current === key) setPage(history);
    } catch (failure) { if (selectedRef.current === key) setError(errorText(failure)); } finally { setBusy(false); }
  };
  const showRecords = async () => {
    const scope = workspaceId; setError(undefined);
    try { const [calls, runs] = await Promise.all([client.getJson<{ records: unknown[] }>(`/api/v1/calls?workspaceId=${encodeURIComponent(scope)}`), client.getJson<{ records: unknown[] }>(`/api/v1/runs?workspaceId=${encodeURIComponent(scope)}`)]);
      if (scope === workspaceRef.current) setRecords([...calls.records, ...runs.records]);
    } catch (failure) { setError(errorText(failure)); }
  };
  const perform = async (command: ConversationCommand, revision = current?.revision) => {
    if (!current) return;
    const key = draftKey;
    await client.postJson<Receipt>(route(workspaceId, selected, "/commands"), { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId, conversationId: selected, expectedRevision: revision, command });
    if (selectedRef.current === key) setRefreshVersion(value => value + 1);
    const list = await client.getJson<{ conversations: ConversationView[] }>(`/api/v1/conversations?workspaceId=${encodeURIComponent(workspaceId)}`);
    if (workspaceRef.current === workspaceId) setConversations(list.conversations);
  };
  return <><DesktopQuitDialog /><WorkspaceView workspaces={workspaces} workspaceId={workspaceId} conversations={conversations} tools={tools}
    selected={selected} onOpen={path => void open(path)} onWorkspace={id => { setWorkspaceId(id); setCreating(false); }} onSelect={id => { setSelected(id); setManual(false); setSettings(false); setRecords(undefined); }}
    onCreate={() => void startCreate()} onRecords={() => { setManual(false); setSettings(false); void showRecords(); }} onManual={() => { setManual(value => !value); setSettings(false); setRecords(undefined); }} onSettings={() => { setSettings(value => !value); setManual(false); setRecords(undefined); }} busy={busy} error={error}>
    {settings ? <Stack><Title order={2}>设置与恢复</Title><Text>工具使用各自 CLI 的登录态；AgentMesh 不复制认证信息。</Text><Button variant="default" onClick={() => void startCreate()} disabled={!workspaceId}>检测工具并配置会话</Button><RecoveryCenter client={client} /></Stack>
      : manual ? <ManualView /> : records ? <Stack><Title order={2}>运行记录</Title>{records.length ? records.map((record, index) => <RecordCard key={index} record={record} onConversation={id => { setSelected(id); setRecords(undefined); }} />) : <Text c="dimmed">此工作空间还没有独立运行记录。</Text>}</Stack>
      : current ? <Stack className="workspace-conversation">
        <Group justify="space-between"><Title order={2}>{current.title}</Title><Badge>{current.participants.filter(p => p.enabled).length === 1 ? "单人" : "团队"}</Badge></Group>
        {current.state !== "deleted" && <><MemberActions conversation={current} client={client} onCommand={perform} /><Button size="xs" variant="subtle" onClick={() => setInvite(true)}>邀请成员</Button></>}
        <Group>{(current.state === "deleted" ? ["restore"] : [current.state === "paused" || current.transport?.queue.frozen ? "resume" : "pause", "delete"]).map(kind => <Button key={kind} size="xs" color={kind === "delete" ? "red" : "blue"} variant="light" onClick={() => {
          if (kind === "delete" && !confirm("删除会话将取消排队消息并保留历史和业务文件。活动或未知调用需要先核对。")) return;
          void perform({ kind: kind as "pause" | "resume" | "delete" | "restore" }).catch(failure => setError(errorText(failure)));
        }}>{({ pause: "暂停", resume: "明确继续", delete: "删除会话", restore: "恢复为暂停" } as Record<string, string>)[kind]}</Button>)}</Group>
        {current.transport?.queue.frozen && <Alert color="yellow">队列已冻结：{current.transport.queue.reason === "service_restart" ? "服务重启后需要显式继续" : "会话已暂停"}。新消息不会自动解冻。</Alert>}
        <ScrollArea className="workspace-messages"><Stack>{page?.hasMore && <Button variant="subtle" onClick={() => {
          const key = draftKey; void client.getJson<MessagePage>(`${route(workspaceId, selected, "/messages")}&before=${page.nextBefore}`).then(older => { if (selectedRef.current === key) setPage(value => ({ ...older, messages: [...older.messages, ...(value?.messages ?? [])] })); }).catch(failure => setError(errorText(failure)));
        }}>读取更早消息</Button>}{page?.messages.map(message => <Card key={message.id} withBorder><Group justify="space-between"><Text size="sm" fw={600}>你 → {message.addressedParticipantIds.map(id => current.participants.find(p => p.id === id)?.name ?? "已退出成员").join("、")}</Text><Badge variant="light">{message.status}</Badge></Group>
          <Text style={{ whiteSpace: "pre-wrap" }}>{message.text}</Text><Text size="xs" c="dimmed">{deliveryExplanation(message.status)}</Text>
          <Button variant="subtle" size="xs" onClick={() => { const key = draftKey; void client.getJson<MessageEvidence>(route(workspaceId, selected, `/messages/${message.id}/evidence`)).then(value => { if (selectedRef.current === key) setEvidence(value); }).catch(failure => setError(errorText(failure))); }}>投递证据与恢复</Button>
          {evidence?.messageId === message.id && <Alert color={evidence.canRetry ? "orange" : "gray"}><Stack gap="xs"><Text size="sm">{evidence.reason}</Text>{evidence.attempts.map(attempt => <Text key={attempt.id} size="xs">尝试 {attempt.id} · epoch {attempt.epoch} · {attempt.state} · {attempt.unspawned ? "确认未启动" : "可能已执行"}</Text>)}
            {evidence.nextAction === "permit_recovery" && <Button size="xs" variant="light" onClick={() => setSettings(true)}>打开恢复中心</Button>}
            {evidence.canRetry && <Button size="xs" disabled={busy} onClick={() => {
              const key = draftKey; setBusy(true); void client.postJson<Receipt>(route(workspaceId, selected, "/commands"), { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId, conversationId: selected, expectedRevision: current.revision, command: { kind: "retry", messageId: message.id } }).then(async () => {
                const history = await client.getJson<MessagePage>(route(workspaceId, selected, "/messages")); if (selectedRef.current === key) { setPage(history); setEvidence(undefined); }
              }).catch(failure => setError(errorText(failure))).finally(() => setBusy(false));
            }}>明确重试未启动的尝试</Button>}
          </Stack></Alert>}
        </Card>)}{!page?.messages.length && <Text c="dimmed">开始这段会话。普通发送会保存到此会话，不会串到其他需求。</Text>}</Stack></ScrollArea>
        <Textarea label={`消息 · 默认给 ${current.participants.find(p => p.id === current.primaryParticipantId)?.name ?? "主 Agent"}`} value={drafts[draftKey] ?? ""} onChange={event => { const value = event.currentTarget.value; setDrafts(values => ({ ...values, [draftKey]: value })); }} minRows={3} maxRows={8} autosize />
        <Group justify="space-between"><Text size="xs" c="dimmed">当前阶段先持久接收；成员实际投递将在后续会话能力接入。</Text><Button disabled={busy || current.state === "deleted" || !drafts[draftKey]?.trim()} loading={busy} onClick={() => void send()}>发送</Button></Group>
      </Stack> : <Stack align="center" justify="center" h="100%"><Title order={2}>为一项需求开始会话</Title><Text c="dimmed">选择工作空间，再新建单人或团队会话。</Text></Stack>}
  </WorkspaceView>
    <NewConversation opened={creating && !!workspaceId} tools={tools} client={client} busy={busy} error={error} onClose={() => setCreating(false)} onCreate={(title, members, primary) => void create(title, members, primary)} />
    <InviteMember opened={invite && !!current} client={client} workspaceId={workspaceId} conversation={current} onClose={() => setInvite(false)} onDone={() => { setInvite(false); setRefreshVersion(value => value + 1); }} />
  </>;
}

function InviteMember({ opened, client, workspaceId, conversation, onClose, onDone }: { opened: boolean; client: ReturnType<typeof createStudioApiClient>; workspaceId: string; conversation?: ConversationView; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState("B"), [responsibility, setResponsibility] = useState("复核"), [error, setError] = useState<string>();
  const publicMessages = conversation?.transport?.messages.filter(message => message.status !== "unknown") ?? [];
  return <Modal opened={opened} onClose={onClose} title="邀请成员并授权历史"><Stack><TextInput label="成员名称" value={name} onChange={event => setName(event.currentTarget.value)} /><TextInput label="职责" value={responsibility} onChange={event => setResponsibility(event.currentTarget.value)} /><Text size="xs" c="dimmed">默认只显示本会话已公开的消息；选择授权范围不会复制原成员的 provider session。</Text>{publicMessages.map(message => <Checkbox key={message.id} label={message.text.slice(0, 100)} defaultChecked />)}{error && <Alert color="red">{error}</Alert>}<Button onClick={() => {
    if (!conversation) return; const selectedMessageIds = publicMessages.map(message => message.id);
    void client.postJson(route(workspaceId, conversation.id, "/commands"), { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId, conversationId: conversation.id, expectedRevision: conversation.revision, command: { kind: "invite", participant: { profileId: "direct", name: name.trim(), responsibility: responsibility.trim() }, grant: { selectedMessageIds, boundarySequence: conversation.transport?.events.length ?? 0 } } }).then(onDone).catch(failure => setError(errorText(failure)));
  }}>授予所选历史并邀请</Button></Stack></Modal>;
}

export function WorkspaceView({ workspaces, workspaceId, conversations, selected, onOpen, onWorkspace, onSelect, onCreate, onRecords, onManual, onSettings, busy, error, children }: {
  workspaces: WorkspaceMeta[]; workspaceId?: string; conversations: ConversationView[]; tools: ToolOption[]; selected?: string;
  onOpen: (path: string) => void; onWorkspace?: (id: string) => void; onSelect: (id: string) => void; onCreate: () => void;
  onRecords?: () => void; onManual?: () => void; onSettings?: () => void; busy?: boolean; error?: string; children?: React.ReactNode;
}) {
  const [path, setPath] = useState("");
  return <main className="workspace-client" data-studio-section="workspace-client"><aside className="workspace-navigation">
    <Stack><Title order={1} size="h3">AgentMesh</Title><Text size="sm" fw={600}>工作空间</Text>
      <Select aria-label="当前工作空间" placeholder="选择已打开的目录" value={workspaceId || null} data={workspaces.map(w => ({ value: w.id, label: w.label }))} onChange={value => { if (value) onWorkspace?.(value); }} />
      <TextInput label="本地目录路径" placeholder="输入路径，或将目录拖入窗口" value={path} onChange={event => setPath(event.currentTarget.value)} />
      <Button variant="default" disabled={busy || !path.trim()} onClick={() => onOpen(path.trim())}>打开目录</Button>
      <Text size="xs" c="dimmed">打开只登记目录，不执行项目脚本或授权写入。</Text>
      <Button disabled={!workspaceId || busy} onClick={onCreate}>新建会话</Button>
      <ScrollArea className="workspace-conversation-list"><Stack gap="xs">{conversations.map(c => <Button key={c.id} variant={selected === c.id ? "light" : "subtle"} justify="flex-start" onClick={() => onSelect(c.id)}>{c.state === "deleted" ? "[已删除] " : ""}{c.title}</Button>)}</Stack></ScrollArea>
      <Button variant="subtle" disabled={!workspaceId} onClick={onRecords}>运行记录</Button><Button variant="subtle" onClick={onSettings}>设置与恢复</Button><Button variant="subtle" onClick={onManual}>手册</Button>
    </Stack></aside><section className="workspace-main" aria-label="统一会话">{error && <Alert color="red" mb="md">{error}</Alert>}{busy && <Loader size="xs" mb="sm" />}{children}</section></main>;
}
function RecordCard({ record, onConversation }: { record: unknown; onConversation: (id: string) => void }) {
  const value = record as { id: string; kind: string; status: string; conversationId?: string; result?: { stdout: string; stderr: string; exitCode: number | null } };
  return <Card withBorder><Stack gap="xs"><Group justify="space-between"><Text fw={600}>{value.kind === "call" ? "独立调用" : "工作流运行"}</Text><Badge>{value.status}</Badge></Group><Text size="xs" c="dimmed">{value.id}</Text>
    {value.conversationId && <Button variant="subtle" size="xs" onClick={() => onConversation(value.conversationId!)}>打开关联会话</Button>}
    {value.result && <details><summary>查看执行证据 · 退出码 {value.result.exitCode ?? "未知"}</summary><Text component="pre" size="sm" style={{ whiteSpace: "pre-wrap" }}>{value.result.stdout.slice(0, 12000)}</Text>{value.result.stderr && <Text size="sm" c="red" style={{ whiteSpace: "pre-wrap" }}>{value.result.stderr.slice(0, 4000)}</Text>}</details>}
  </Stack></Card>;
}
