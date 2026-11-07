import { Alert, Badge, Button, Card, Checkbox, Group, Loader, Modal, ScrollArea, Select, Stack, Text, Textarea, TextInput, Title } from "@mantine/core";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ConversationView, Receipt, MessageEvidence, ConversationCommand } from "@agentmesh/sdk";
import { createStudioApiClient } from "../../api/client.js";
import { WorkspaceFilesPanel } from "./WorkspaceFilesPanel.js";
import { DesktopQuitDialog } from "../desktop/DesktopQuitDialog.js";
import { ManualView } from "../manual/ManualView.js";
import { NewConversation } from "./NewConversation.js";
import { MemberActions } from "./MemberActions.js";
import { InviteMember } from "./InviteMember.js";
import { RecoveryCenter } from "../recovery/RecoveryCenter.js";
import { ConversationComposer, type ComposerOptions } from "./ConversationComposer.js";
import type { ComposerResult } from "./composer.js";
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
  const [deleteTarget, setDeleteTarget] = useState<{ workspaceId: string; conversationId: string; revision: number; title: string }>();
  const [controlTarget, setControlTarget] = useState<{ workspaceId: string; conversationId: string; revision: number; title: string; action: "cancel" | "accept"; resultText?: string; command: ConversationCommand }>();
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [evidence, setEvidence] = useState<MessageEvidence>();
  const [composerOptions,setComposerOptions]=useState<Record<string,ComposerOptions>>({}),[localProgress,setLocalProgress]=useState<string>();
  const requestIds = useRef(new Map<string, { digest: string; requestId: string }>()), selectedRef = useRef("");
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
    let active = true, generation = 0; setCurrent(undefined); setPage(undefined); setError(undefined); setEvidence(undefined); setLocalProgress(undefined);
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
      const unlisten = await listen<{ directories: string[]; files: unknown[] }>("agentmesh://items-dropped", event => { if (event.payload.directories.length === 1 && !event.payload.files.length) void open(event.payload.directories[0]); });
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
  const send = async (result: ComposerResult) => {
    const key = draftKey, text = drafts[key]?.trim()??""; if (busy || !current) return;
    if (result.type === "invite") { setInvite(true); setDrafts(value=>({...value,[key]:""})); return; }
    if (result.type === "progress") { const work=current.work?.find(work=>work.goal.id===result.workItemId);setLocalProgress(work?`${work.goal.title} · ${work.goal.state} · ${work.tasks.filter(task=>task.state==="done").length}/${work.tasks.length}步骤已完成（会话修订${current.revision}）`:`会话${current.state}，${current.transport?.queue.frozen?"队列冻结":"队列可派发"}（修订${current.revision}）`);setDrafts(value=>({...value,[key]:""}));return; }
    const digest=JSON.stringify(result.command),previous = requestIds.current.get(key), requestId = previous?.digest === digest ? previous.requestId : crypto.randomUUID(); requestIds.current.set(key, { digest, requestId });
    setBusy(true); setError(undefined);
    try {
      await client.postJson<Receipt>(route(workspaceId, selected, "/commands"), { schemaVersion: 1, clientId: "desktop", requestId, workspaceId, conversationId: selected, ...(result.command.kind==="intent.submit"?{}:{expectedRevision:current.revision}), command:result.command });
      requestIds.current.delete(key); setDrafts(value => value[key]?.trim() === text ? { ...value, [key]: "" } : value);
      const attachmentIds="attachmentIds" in result.command?result.command.attachmentIds??[]:[];setComposerOptions(value=>{const before=value[key]??{participantIds:[],attachmentIds:[]};return{...value,[key]:{...before,attachmentIds:before.attachmentIds.filter(id=>!attachmentIds.includes(id))}};});
      const history = await client.getJson<MessagePage>(route(workspaceId, selected, "/messages")); if (selectedRef.current === key) setPage(history);
      if(selectedRef.current===key)setRefreshVersion(value=>value+1);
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
    onCreate={() => void startCreate()} onRecords={() => { setManual(false); setSettings(false); void showRecords(); }} onManual={() => { setManual(value => !value); setSettings(false); setRecords(undefined); }} onSettings={() => { setSettings(value => !value); setManual(false); setRecords(undefined); }} busy={busy} error={error} panel={current ? <WorkspaceFilesPanel client={client} conversation={current} onCommand={perform} onReference={id=>{setComposerOptions(value=>{const before=value[draftKey]??{participantIds:[],attachmentIds:[]};return {...value,[draftKey]:{...before,attachmentIds:[...new Set([...before.attachmentIds,id])]}}});setRefreshVersion(v=>v+1);}}/> : undefined}>
    {settings ? <Stack><Title order={2}>设置与恢复</Title><Text>工具使用各自 CLI 的登录态；AgentMesh 不复制认证信息。</Text><Button variant="default" onClick={() => void startCreate()} disabled={!workspaceId}>检测工具并配置会话</Button><RecoveryCenter client={client} /></Stack>
      : manual ? <ManualView /> : records ? <Stack><Title order={2}>运行记录</Title>{records.length ? records.map((record, index) => <RecordCard key={index} record={record} onConversation={id => { setSelected(id); setRecords(undefined); }} />) : <Text c="dimmed">此工作空间还没有独立运行记录。</Text>}</Stack>
      : current ? <Stack className="workspace-conversation">
        <Group justify="space-between"><Title order={2}>{current.title}</Title><Badge>{current.participants.filter(p => p.enabled).length === 1 ? "单人" : "团队"}</Badge></Group>
        {current.state !== "deleted" && <><MemberActions conversation={current} client={client} onCommand={perform} /><Button size="xs" variant="subtle" onClick={() => setInvite(true)}>邀请成员</Button></>}
        {current.pendingControl && <Alert color="yellow">{current.pendingControl.state === "waiting_reconcile" ? "调用结果尚未核对，操作未完成" : `正在停止本轮调用，尚未${current.pendingControl.kind === "delete" ? "删除" : "暂停"}会话`}。</Alert>}
        <Group>{(current.pendingControl ? [] : current.state === "deleted" ? ["restore"] : [current.state === "paused" || current.transport?.queue.frozen ? "resume" : "pause", "delete"]).map(kind => <Button key={kind} size="xs" color={kind === "delete" ? "red" : "blue"} variant="light" onClick={() => {
          if (kind === "delete") { setDeleteTarget({ workspaceId, conversationId: selected, revision: current.revision, title: current.title }); return; }
          void perform({ kind: kind as "pause" | "resume" | "delete" | "restore" }).catch(failure => setError(errorText(failure)));
        }}>{({ pause: "暂停", resume: "明确继续", delete: "删除会话", restore: "恢复为暂停" } as Record<string, string>)[kind]}</Button>)}</Group>
        {current.transport?.queue.frozen && <Alert color="yellow">队列已冻结：{current.transport.messages.some(message => message.status === "unknown") ? "存在结果未知的调用，请先核对" : current.transport.queue.reason === "service_restart" ? "服务重启后需要显式继续" : "会话已暂停"}。新消息不会自动解冻。</Alert>}
        <ScrollArea className="workspace-messages"><Stack>{page?.hasMore && <Button variant="subtle" onClick={() => {
          const key = draftKey; void client.getJson<MessagePage>(`${route(workspaceId, selected, "/messages")}&before=${page.nextBefore}`).then(older => { if (selectedRef.current === key) setPage(value => ({ ...older, messages: [...older.messages, ...(value?.messages ?? [])] })); }).catch(failure => setError(errorText(failure)));
        }}>读取更早消息</Button>}{current.work?.map(work => <Card key={work.goal.id} withBorder><Group justify="space-between"><Text fw={600}>工作项 · {work.goal.title}</Text><Badge>{work.goal.state}</Badge></Group><Text size="xs" c="dimmed">协调成员：{current.participants.find(p => p.id === work.authority.coordinatorParticipantId)?.name ?? "未知"} · 步骤 {work.tasks.length}</Text></Card>)}{page?.messages.map(message => <Card key={message.id} withBorder><Group justify="space-between"><Text size="sm" fw={600}>{message.senderParticipantId ? `${current.participants.find(p => p.id === message.senderParticipantId)?.name ?? "已退出成员"} · 公开回复` : `你 → ${(message.effectiveParticipantIds ?? message.addressedParticipantIds).map(id => current.participants.find(p => p.id === id)?.name ?? "已退出成员").join("、")}`}{message.disposition === "redirected" ? "（已明确改投）" : ""}</Text><Badge variant="light">{message.status}</Badge></Group>
          <Text style={{ whiteSpace: "pre-wrap" }}>{message.text}</Text>
          {message.intentStatus && <Badge variant="light">{message.intentStatus === "pending" ? "等待意图分类" : message.intentStatus === "classifying" ? "正在判断意图" : message.intentStatus === "failed" ? "分类失败，后续意图等待" : message.intentStatus === "needs_user_choice" ? "等待选择处理方式" : message.intentKind === "work.create" ? "工作项已保存" : message.intentKind === "work.update" ? "补充已保存，等待协调成员处理" : "意图已确定"}</Badge>}
          {["needs_user_choice", "failed"].includes(message.intentStatus ?? "") && <Stack gap="xs"><Text size="sm">{message.intentProposal?.explanation ?? message.classificationAttempts?.at(-1)?.code ?? "请选择处理方式，原请求会保留。"}</Text><Group>
            {["work.cancel", "work.accept"].includes(message.intentProposal?.action ?? "") && current.work?.find(work => work.goal.id === message.intentProposal?.targetWorkItemId) && <Button size="xs" color="red" variant="light" disabled={busy} onClick={() => {
              const work = current.work!.find(work => work.goal.id === message.intentProposal!.targetWorkItemId)!;
              setControlTarget({ workspaceId, conversationId: selected, revision: current.revision, title: work.goal.title, action: message.intentProposal!.action === "work.accept" ? "accept" : "cancel", resultText: page?.messages.find(item => item.id === work.resultMessageId)?.text, command: { kind: "intent.resolve", messageId: message.id, decision: "confirm_control", expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision, ...(message.intentProposal!.action === "work.accept" ? { expectedResultRevision: work.resultRevision } : {}) } });
            }}>{message.intentProposal?.action === "work.accept" ? "确认采纳当前成果…" : "确认取消原目标…"}</Button>}
            <Button size="xs" variant="light" disabled={busy} onClick={() => void perform({ kind: "intent.resolve", messageId: message.id, decision: "chat" }).catch(failure => setError(errorText(failure)))}>作为普通讨论</Button>
            <Button size="xs" variant="light" disabled={busy} onClick={() => void perform({ kind: "intent.resolve", messageId: message.id, decision: "work.create" }).catch(failure => setError(errorText(failure)))}>明确新建工作</Button>
            {message.intentStatus === "failed" && !message.classificationAttempts?.some(attempt => attempt.state === "unknown") && <Button size="xs" variant="light" disabled={busy} onClick={() => void perform({ kind: "intent.resolve", messageId: message.id, decision: "retry_classification" }).catch(failure => setError(errorText(failure)))}>重试分类</Button>}
          </Group></Stack>}<Text size="xs" c="dimmed">{deliveryExplanation(message.status)}</Text>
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
        {localProgress&&<Alert color="blue">{localProgress}</Alert>}
        <ConversationComposer key={draftKey} client={client} conversation={current} text={drafts[draftKey]??""} onText={text=>setDrafts(value=>({...value,[draftKey]:text}))} options={composerOptions[draftKey]??{participantIds:[],attachmentIds:[]}} onOptions={options=>setComposerOptions(value=>({...value,[draftKey]:{...(value[draftKey]??{participantIds:[],attachmentIds:[]}),...options}}))} busy={busy} retryMessageId={evidence?.canRetry?evidence.messageId:undefined} onSubmit={send}/>
      </Stack> : <Stack align="center" justify="center" h="100%"><Title order={2}>为一项需求开始会话</Title><Text c="dimmed">选择工作空间，再新建单人或团队会话。</Text></Stack>}
  </WorkspaceView>
    <NewConversation opened={creating && !!workspaceId} tools={tools} client={client} busy={busy} error={error} onClose={() => setCreating(false)} onCreate={(title, members, primary) => void create(title, members, primary)} />
    <InviteMember opened={invite && !!current} client={client} workspaceId={workspaceId} conversation={current} onClose={() => setInvite(false)} onDone={() => { setInvite(false); setRefreshVersion(value => value + 1); }} />
    <Modal opened={!!deleteTarget} onClose={() => setDeleteTarget(undefined)} title={`删除会话「${deleteTarget?.title ?? ""}」`}><Stack>
      <Text>取消排队消息并保留历史和业务文件。活动或未知调用需要先停止并核对；删除后可恢复为暂停状态。</Text>
      <Group justify="flex-end"><Button variant="default" onClick={() => setDeleteTarget(undefined)}>保留会话</Button><Button color="red" disabled={busy} onClick={() => {
        if (!deleteTarget) return;
        const target = deleteTarget; setBusy(true); setError(undefined);
        void client.postJson<Receipt>(route(target.workspaceId, target.conversationId, "/commands"), { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId: target.workspaceId, conversationId: target.conversationId, expectedRevision: target.revision, command: { kind: "delete" } })
          .then(async () => { setDeleteTarget(undefined); if (selectedRef.current === conversationDraftKey(target.workspaceId, target.conversationId)) setRefreshVersion(value => value + 1);
            const list = await client.getJson<{ conversations: ConversationView[] }>(`/api/v1/conversations?workspaceId=${encodeURIComponent(target.workspaceId)}`); if (workspaceRef.current === target.workspaceId) setConversations(list.conversations); })
          .catch(failure => { setDeleteTarget(undefined); setError(errorText(failure)); }).finally(() => setBusy(false));
      }}>确认删除并保留记录</Button></Group>
    </Stack></Modal>
    <Modal opened={!!controlTarget} onClose={() => setControlTarget(undefined)} title={controlTarget?.action === "accept" ? "确认采纳成果" : "确认取消工作"}><Stack><Text>{controlTarget?.action === "accept" ? `采纳“${controlTarget.title}”的以下已提交成果；版本变化会拒绝本次确认。` : `取消“${controlTarget?.title}”。活动回合停止并核对后才记为取消，已有成果和文件保留。`}</Text>{controlTarget?.action === "accept" && <Text style={{ whiteSpace: "pre-wrap", maxHeight: 300, overflow: "auto" }}>{controlTarget.resultText ?? "成果消息尚未载入，请先读取对应历史消息再采纳。"}</Text>}<Group justify="flex-end"><Button variant="default" onClick={() => setControlTarget(undefined)}>保留工作</Button><Button color={controlTarget?.action === "accept" ? "blue" : "red"} disabled={busy || controlTarget?.action === "accept" && !controlTarget.resultText} onClick={() => {
      if (!controlTarget) return;
      const target = controlTarget; setBusy(true); setError(undefined);
      void client.postJson<Receipt>(route(target.workspaceId, target.conversationId, "/commands"), { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId: target.workspaceId, conversationId: target.conversationId, expectedRevision: target.revision, command: target.command })
        .then(() => { setControlTarget(undefined); if (selectedRef.current === conversationDraftKey(target.workspaceId, target.conversationId)) setRefreshVersion(value => value + 1); })
        .catch(failure => { setControlTarget(undefined); setError(errorText(failure)); }).finally(() => setBusy(false));
    }}>{controlTarget?.action === "accept" ? "确认采纳此成果" : "确认取消此工作"}</Button></Group></Stack></Modal>
  </>;
}

export function WorkspaceView({ workspaces, workspaceId, conversations, selected, onOpen, onWorkspace, onSelect, onCreate, onRecords, onManual, onSettings, busy, error, children, panel }: {
  workspaces: WorkspaceMeta[]; workspaceId?: string; conversations: ConversationView[]; tools: ToolOption[]; selected?: string;
  onOpen: (path: string) => void; onWorkspace?: (id: string) => void; onSelect: (id: string) => void; onCreate: () => void;
  onRecords?: () => void; onManual?: () => void; onSettings?: () => void; busy?: boolean; error?: string; children?: React.ReactNode; panel?: React.ReactNode;
}) {
  const [path, setPath] = useState("");
  const [left,setLeft]=useState(()=>(typeof localStorage==="undefined"?null:localStorage.getItem("agentmesh.nav.closed"))!=="true"),[right,setRight]=useState(()=>(typeof localStorage==="undefined"?null:localStorage.getItem("agentmesh.files.closed"))!=="true"),[width,setWidth]=useState(()=>Math.max(260,Math.min(700,Number(typeof localStorage==="undefined"?null:localStorage.getItem("agentmesh.files.width"))||340)));
  const fileTrigger=useRef<HTMLButtonElement>(null);
  useEffect(()=>{try{localStorage.setItem("agentmesh.nav.closed",String(!left));localStorage.setItem("agentmesh.files.closed",String(!right));localStorage.setItem("agentmesh.files.width",String(width));}catch{}},[left,right,width]);
  return <><div className="workspace-panel-controls"><Button size="compact-xs" variant="default" aria-expanded={left} onClick={()=>setLeft(v=>!v)}>工作空间栏</Button><Button ref={fileTrigger} size="compact-xs" variant="default" aria-expanded={!!panel&&right} onClick={()=>setRight(v=>!v)}>文件面板</Button></div><main className="workspace-client" style={{gridTemplateColumns:`${left?"280px":"0px"} minmax(0,1fr) ${panel&&right?width+"px":"0px"}`}} data-studio-section="workspace-client"><aside className="workspace-navigation" hidden={!left}>
    <Stack><Title order={1} size="h3">AgentMesh</Title><Text size="sm" fw={600}>工作空间</Text>
      <Select aria-label="当前工作空间" placeholder="选择已打开的目录" value={workspaceId || null} data={workspaces.map(w => ({ value: w.id, label: w.label }))} onChange={value => { if (value) onWorkspace?.(value); }} />
      <TextInput label="本地目录路径" placeholder="输入路径，或将目录拖入窗口" value={path} onChange={event => setPath(event.currentTarget.value)} />
      <Button variant="default" disabled={busy || !path.trim()} onClick={() => onOpen(path.trim())}>打开目录</Button>
      <Text size="xs" c="dimmed">打开只登记目录，不执行项目脚本或授权写入。</Text>
      <Button disabled={!workspaceId || busy} onClick={onCreate}>新建会话</Button>
      <ScrollArea className="workspace-conversation-list"><Stack gap="xs">{conversations.map(c => <Button key={c.id} variant={selected === c.id ? "light" : "subtle"} justify="flex-start" onClick={() => onSelect(c.id)}>{c.state === "deleted" ? "[已删除] " : ""}{c.title}</Button>)}</Stack></ScrollArea>
      <Button variant="subtle" disabled={!workspaceId} onClick={onRecords}>运行记录</Button><Button variant="subtle" onClick={onSettings}>设置与恢复</Button><Button variant="subtle" onClick={onManual}>手册</Button>
    </Stack></aside><section className="workspace-main" aria-label="统一会话">{error && <Alert color="red" mb="md">{error}</Alert>}{busy && <Loader size="xs" mb="sm" />}{children}</section>{panel&&right&&<aside className="workspace-files-panel" aria-label="工作空间文件"><Group justify="space-between"><label style={{fontSize:12}}>面板宽度<input aria-label="文件面板宽度" type="range" min="260" max="700" value={width} onChange={e=>setWidth(Number(e.currentTarget.value))}/></label><Button size="compact-xs" variant="subtle" onClick={()=>{setRight(false);fileTrigger.current?.focus();}}>收起</Button></Group>{panel}</aside>}</main></>;
}
function RecordCard({ record, onConversation }: { record: unknown; onConversation: (id: string) => void }) {
  const value = record as { id: string; kind: string; status: string; conversationId?: string; result?: { stdout: string; stderr: string; exitCode: number | null } };
  return <Card withBorder><Stack gap="xs"><Group justify="space-between"><Text fw={600}>{value.kind === "call" ? "独立调用" : "工作流运行"}</Text><Badge>{value.status}</Badge></Group><Text size="xs" c="dimmed">{value.id}</Text>
    {value.conversationId && <Button variant="subtle" size="xs" onClick={() => onConversation(value.conversationId!)}>打开关联会话</Button>}
    {value.result && <details><summary>查看执行证据 · 退出码 {value.result.exitCode ?? "未知"}</summary><Text component="pre" size="sm" style={{ whiteSpace: "pre-wrap" }}>{value.result.stdout.slice(0, 12000)}</Text>{value.result.stderr && <Text size="sm" c="red" style={{ whiteSpace: "pre-wrap" }}>{value.result.stderr.slice(0, 4000)}</Text>}</details>}
  </Stack></Card>;
}
