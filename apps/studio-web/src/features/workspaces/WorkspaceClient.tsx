import { Alert, Badge, Button, Card, Checkbox, Group, Loader, Modal, ScrollArea, Select, Stack, Text, Textarea, TextInput, Title } from "@mantine/core";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { ConversationView, Receipt, MessageEvidence, ConversationCommand } from "@agentmesh/sdk";
import { createStudioApiClient } from "../../api/client.js";
import type { StudioCallSummary } from "../../api/calls.js";
import type { StudioRunSummary } from "../../api/runs.js";
import { formatLocalDateTime } from "../../app/time.js";
import { WorkspaceNavigation } from "./WorkspaceNavigation.js";
import { ConversationTimeline } from "./ConversationTimeline.js";
import { WorkspaceFilesPanel } from "./WorkspaceFilesPanel.js";
import { WorkspaceFilePreview, type WorkspaceFilePreviewTab } from "./WorkspaceFilePreview.js";
import { DesktopQuitDialog } from "../desktop/DesktopQuitDialog.js";
import { ManualView } from "../manual/ManualView.js";
import { NewConversation } from "./NewConversation.js";
import { MemberActions } from "./MemberActions.js";
import { InviteMember } from "./InviteMember.js";
import { WorkspaceSettingsView } from "./WorkspaceSettingsView.js";
import { ConversationComposer, type ComposerOptions } from "./ConversationComposer.js";
import type { ComposerResult } from "./composer.js";
import { conversationDraftKey, deliveryExplanation, type MemberChoice, type ToolOption, type WorkspaceMeta } from "./model.js";
import { clampFilePreviewWidth, clampFilesPanelWidth, clampNavigationWidth, fitWorkspacePaneWidths, FILES_PANEL_DEFAULT_WIDTH, FILES_PANEL_MAX_WIDTH, FILES_PANEL_MIN_WIDTH, FILE_PREVIEW_DEFAULT_WIDTH, FILE_PREVIEW_MAX_WIDTH, FILE_PREVIEW_MIN_WIDTH, NAVIGATION_DEFAULT_WIDTH, NAVIGATION_MAX_WIDTH, NAVIGATION_MIN_WIDTH, readWorkspaceLayoutPreferences, WORKSPACE_RESIZER_WIDTH, writeWorkspaceLayoutPreferences } from "./storage.js";
type Message = NonNullable<ConversationView["transport"]>["messages"][number];
interface MessagePage {
    messages: Message[];
    hasMore: boolean;
    nextBefore: number;
}
interface ActivityRecordView {
    id: string;
    kind: "call" | "run";
    workspaceId: string;
    conversationId: string | null;
    status: string;
    title?: string;
    createdAt?: string;
    workspaceLabel?: string;
    workspacePath?: string;
    agentLabel?: string;
    result?: {
        stdout: string;
        stderr: string;
        exitCode: number | null;
    };
}
export const allActivityRecordRoutes = ["/api/v1/calls", "/api/v1/runs", "/api/calls?scope=all", "/api/runs?scope=all"] as const;
const route = (workspace: string, conversation: string, suffix = "") => `/api/v1/conversations/${encodeURIComponent(conversation)}${suffix}?workspaceId=${encodeURIComponent(workspace)}`;
const errorText = (error: unknown) => error instanceof Error ? error.message : "请求未完成，请核对后重试。";
export function WorkspaceClient() {
    const client = useMemo(() => createStudioApiClient(), []);
    const [workspaces, setWorkspaces] = useState<WorkspaceMeta[]>([]), [workspaceId, setWorkspaceId] = useState("");
    const [conversations, setConversations] = useState<ConversationView[]>([]), [selected, setSelected] = useState("");
    const [current, setCurrent] = useState<ConversationView>(), [page, setPage] = useState<MessagePage>();
    const [tools, setTools] = useState<ToolOption[]>([]), [creating, setCreating] = useState(false), [busy, setBusy] = useState(false);
    const [error, setError] = useState<string>(), [drafts, setDrafts] = useState<Record<string, string>>({}), [manual, setManual] = useState(false), [records, setRecords] = useState<ActivityRecordView[]>(), [recordLimit, setRecordLimit] = useState(100);
    const [settings, setSettings] = useState(false);
    const [invite, setInvite] = useState(false);
    const [deleteTarget, setDeleteTarget] = useState<{
        workspaceId: string;
        conversationId: string;
        revision: number;
        title: string;
    }>();
    const [controlTarget, setControlTarget] = useState<{
        workspaceId: string;
        conversationId: string;
        revision: number;
        title: string;
        action: "cancel" | "accept";
        resultText?: string;
        command: ConversationCommand;
    }>();
    const [refreshVersion, setRefreshVersion] = useState(0), [attachmentFocus, setAttachmentFocus] = useState<string>();
    const [evidence, setEvidence] = useState<MessageEvidence>();
    const [composerOptions, setComposerOptions] = useState<Record<string, ComposerOptions>>({}), [localProgress, setLocalProgress] = useState<string>();
    const requestIds = useRef(new Map<string, {
        digest: string;
        requestId: string;
    }>()), selectedRef = useRef("");
    const createRequest = useRef<{
        digest: string;
        requestId: string;
    } | undefined>(undefined);
    const workspaceRef = useRef(workspaceId), openGeneration = useRef(0);
    workspaceRef.current = workspaceId;
    const draftKey = conversationDraftKey(workspaceId, selected);
    selectedRef.current = draftKey;
    useEffect(() => {
        let active = true;
        void client.getJson<{
            workspaces: WorkspaceMeta[];
        }>("/api/v1/workspaces").then(value => {
            if (active) {
                const available = value.workspaces.filter(w => w.enabled !== false);
                setWorkspaces(available);
                if (available[0])
                    setWorkspaceId(available[0].id);
            }
        }).catch(failure => { if (active)
            setError(errorText(failure)); });
        return () => { active = false; };
    }, [client]);
    useEffect(() => { let active = true; void client.getJson<{
        conversations: ConversationView[];
    }>("/api/v1/conversations").then(value => { if (active)
        setConversations(value.conversations); }).catch(failure => { if (active)
        setError(errorText(failure)); }); return () => { active = false; }; }, [client, workspaces, refreshVersion]);
    useEffect(() => {
        let active = true, generation = 0;
        setCurrent(undefined);
        setPage(undefined);
        setError(undefined);
        setEvidence(undefined);
        setLocalProgress(undefined);
        const refresh = async () => {
            if (!workspaceId || !selected)
                return;
            const round = ++generation;
            try {
                const [value, history] = await Promise.all([client.getJson<ConversationView>(route(workspaceId, selected)), client.getJson<MessagePage>(route(workspaceId, selected, "/messages"))]);
                if (active && round === generation) {
                    setCurrent(value);
                    setPage(previous => {
                        const older = previous?.messages.filter(message => message.sequence < (history.messages[0]?.sequence ?? Number.MAX_SAFE_INTEGER)) ?? [];
                        return older.length ? { messages: [...older, ...history.messages], hasMore: previous!.hasMore, nextBefore: previous!.nextBefore } : history;
                    });
                }
            }
            catch (failure) {
                if (active)
                    setError(errorText(failure));
            }
        };
        void refresh();
        const interval = setInterval(() => void refresh(), 5000);
        return () => { active = false; clearInterval(interval); };
    }, [client, workspaceId, selected, refreshVersion]);
    useEffect(() => {
        let disposed = false, release: (() => void) | undefined;
        void import("@tauri-apps/api/event").then(async ({ listen }) => {
            const unlisten = await listen<{
                directories: string[];
                files: unknown[];
            }>("agentmesh://items-dropped", event => { if (event.payload.directories.length === 1 && !event.payload.files.length)
                void open(event.payload.directories[0]); });
            if (disposed)
                unlisten();
            else
                release = unlisten;
        }).catch(() => { });
        return () => { disposed = true; release?.(); };
    }, [client]);
    const open = async (path: string) => {
        const generation = ++openGeneration.current;
        setBusy(true);
        setError(undefined);
        try {
            const workspace = await client.postJson<WorkspaceMeta>("/api/v1/workspaces", { path, requestId: crypto.randomUUID() });
            const value = await client.getJson<{
                workspaces: WorkspaceMeta[];
            }>("/api/v1/workspaces");
            if (generation === openGeneration.current) {
                setWorkspaces(value.workspaces.filter(w => w.enabled !== false));
                setWorkspaceId(workspace.id);
                setSelected("");
                setManual(false);
            }
        }
        catch (failure) {
            setError(errorText(failure));
        }
        finally {
            setBusy(false);
        }
    };
    const startCreate = async (scope?: string) => {
        if (scope && scope !== workspaceId) {
            setWorkspaceId(scope);
            setSelected("");
        }
        setCreating(true);
        setError(undefined);
        try {
            setTools((await client.getJson<{
                tools: ToolOption[];
            }>("/api/v1/agents/tools")).tools);
        }
        catch (failure) {
            setError(errorText(failure));
        }
    };
    const create = async (title: string, members: MemberChoice[], primary: number) => {
        setBusy(true);
        setError(undefined);
        const scope = workspaceId;
        try {
            const input = {
                workspaceId: scope, title, mode: members.length === 1 ? "single" : "team", primaryParticipantIndex: primary,
                participants: members.map(member => ({ profileId: "direct", name: member.name.trim(), responsibility: member.responsibility.trim() || "协作成员", profile: { toolId: member.toolId, model: member.model, reasoningEffort: member.reasoningEffort } })),
            };
            const digest = JSON.stringify(input), request = createRequest.current?.digest === digest ? createRequest.current : { digest, requestId: crypto.randomUUID() };
            createRequest.current = request;
            const receipt = await client.postJson<Receipt>("/api/v1/conversations", { schemaVersion: 1, clientId: "desktop", requestId: request.requestId, input });
            const list = await client.getJson<{
                conversations: ConversationView[];
            }>("/api/v1/conversations");
            if (scope === workspaceRef.current) {
                setConversations(list.conversations.filter(c => c.state !== "deleted"));
                setSelected(receipt.conversationId);
                setCreating(false);
            }
            createRequest.current = undefined;
        }
        catch (failure) {
            setError(errorText(failure));
        }
        finally {
            setBusy(false);
        }
    };
    const send = async (result: ComposerResult) => {
        const key = draftKey, text = drafts[key]?.trim() ?? "";
        if (busy || !current)
            return;
        if (result.type === "invite") {
            setInvite(true);
            setDrafts(value => ({ ...value, [key]: "" }));
            return;
        }
        if (result.type === "progress") {
            const work = current.work?.find(work => work.goal.id === result.workItemId);
            setLocalProgress(work ? `${work.goal.title} · ${work.goal.state} · ${work.tasks.filter(task => task.state === "done").length}/${work.tasks.length}步骤已完成（会话修订${current.revision}）` : `会话${current.state}，${current.transport?.queue.frozen ? "队列冻结" : "队列可派发"}（修订${current.revision}）`);
            setDrafts(value => ({ ...value, [key]: "" }));
            return;
        }
        const digest = JSON.stringify(result.command), previous = requestIds.current.get(key), requestId = previous?.digest === digest ? previous.requestId : crypto.randomUUID();
        requestIds.current.set(key, { digest, requestId });
        setBusy(true);
        setError(undefined);
        try {
            await client.postJson<Receipt>(route(workspaceId, selected, "/commands"), { schemaVersion: 1, clientId: "desktop", requestId, workspaceId, conversationId: selected, ...(result.command.kind === "intent.submit" ? {} : { expectedRevision: current.revision }), command: result.command });
            requestIds.current.delete(key);
            setDrafts(value => value[key]?.trim() === text ? { ...value, [key]: "" } : value);
            const attachmentIds = "attachmentIds" in result.command ? result.command.attachmentIds ?? [] : [];
            setComposerOptions(value => { const before = value[key] ?? { participantIds: [], attachmentIds: [] }; return { ...value, [key]: { ...before, attachmentIds: before.attachmentIds.filter(id => !attachmentIds.includes(id)) } }; });
            const history = await client.getJson<MessagePage>(route(workspaceId, selected, "/messages"));
            if (selectedRef.current === key)
                setPage(history);
            if (selectedRef.current === key)
                setRefreshVersion(value => value + 1);
        }
        catch (failure) {
            if (selectedRef.current === key)
                setError(errorText(failure));
        }
        finally {
            setBusy(false);
        }
    };
    const showRecords = async () => {
        setError(undefined);
        try {
            const [calls, runs, legacyCalls, legacyRuns] = await Promise.all([
                client.getJson<{ records: ActivityRecordView[] }>(allActivityRecordRoutes[0]),
                client.getJson<{ records: ActivityRecordView[] }>(allActivityRecordRoutes[1]),
                client.getJson<{ calls: StudioCallSummary[] }>(allActivityRecordRoutes[2]),
                client.getJson<{ runs: StudioRunSummary[] }>(allActivityRecordRoutes[3]),
            ]);
            const modern = [...calls.records, ...runs.records];
            const oldCalls: ActivityRecordView[] = legacyCalls.calls.map(call => ({
                id: call.id, kind: "call", workspaceId: call.workspace.id, conversationId: null, status: call.status,
                title: call.title?.trim() || call.purpose, createdAt: call.created_at,
                workspaceLabel: call.workspace.label, workspacePath: call.workspace.path,
                agentLabel: [call.agent_id ?? call.adapter, call.model].filter(Boolean).join(" · "),
            }));
            const oldRuns: ActivityRecordView[] = legacyRuns.runs.map(run => ({
                id: run.run_id, kind: "run", workspaceId: run.workspace.id, conversationId: null, status: run.run_status,
                title: run.title?.trim() || run.workflow || "工作流运行", createdAt: run.created_at,
                workspaceLabel: run.workspace.label, workspacePath: run.workspace.path,
            }));
            setRecordLimit(100);
            setRecords([...modern, ...oldCalls, ...oldRuns].sort((left, right) => (right.createdAt ?? "").localeCompare(left.createdAt ?? "")));
        }
        catch (failure) {
            setError(errorText(failure));
        }
    };
    const perform = async (command: ConversationCommand, revision = current?.revision) => {
        if (!current)
            return;
        const key = draftKey;
        await client.postJson<Receipt>(route(workspaceId, selected, "/commands"), { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId, conversationId: selected, expectedRevision: revision, command });
        if (selectedRef.current === key)
            setRefreshVersion(value => value + 1);
        const list = await client.getJson<{
            conversations: ConversationView[];
        }>("/api/v1/conversations");
        if (workspaceRef.current === workspaceId)
            setConversations(list.conversations);
    };
    return <><DesktopQuitDialog /><WorkspaceView workspaces={workspaces} workspaceId={workspaceId} conversations={conversations} tools={tools} selected={selected} onOpen={path => void open(path)} onWorkspace={id => { setWorkspaceId(id); setCreating(false); }} onDeleteConversation={target => setDeleteTarget({ workspaceId: target.workspaceId, conversationId: target.id, revision: target.revision, title: target.title })} onSelect={(id, scope) => { if (scope)
        setWorkspaceId(scope); setSelected(id); setManual(false); setSettings(false); setRecords(undefined); }} onCreate={scope => void startCreate(scope)} onRecords={() => { setManual(false); setSettings(false); void showRecords(); }} onManual={() => { setManual(value => !value); setSettings(false); setRecords(undefined); }} onSettings={() => { setSettings(value => !value); setManual(false); setRecords(undefined); }} busy={busy} error={error} panelFocus={attachmentFocus} panelKey={current ? JSON.stringify([current.workspaceId, current.id, current.executionRootId]) : undefined} panel={current ? onOpenFile => <WorkspaceFilesPanel client={client} conversation={current} focusAttachmentId={attachmentFocus} onOpenFile={onOpenFile} onReference={id => { setComposerOptions(value => { const before = value[draftKey] ?? { participantIds: [], attachmentIds: [] }; return { ...value, [draftKey]: { ...before, attachmentIds: [...new Set([...before.attachmentIds, id])] } }; }); setRefreshVersion(v => v + 1); }}/> : undefined}>
    {settings ? <WorkspaceSettingsView client={client}/>
            : manual ? <ManualView /> : records ? <Stack><Group justify="space-between" align="end"><div><Title order={2}>本机运行记录</Title><Text size="sm" c="dimmed">汇总所有已登记工作空间的新版与历史 Call / Run；只读展示，不迁移或改写旧记录。</Text></div><Badge>{records.length} 条</Badge></Group>{records.length ? <>{records.slice(0, recordLimit).map(record => <RecordCard key={`${record.kind}:${record.workspaceId}:${record.id}`} record={record} workspaces={workspaces} onConversation={(workspaceId, conversationId) => { setWorkspaceId(workspaceId); setSelected(conversationId); setRecords(undefined); }}/>)}{records.length > recordLimit && <Button variant="light" onClick={() => setRecordLimit(value => value + 100)}>再显示 100 条（剩余 {records.length - recordLimit}）</Button>}</> : <Text c="dimmed">这台电脑上还没有独立运行记录。</Text>}</Stack>
                : current ? <Stack className="workspace-conversation">
        <header className="conversation-topbar"><div><Title order={2}>{current.title}</Title><Text size="xs" c="dimmed">{workspaces.find(w => w.id === workspaceId)?.label} / {current.participants.filter(p => p.enabled).length === 1 ? "持续会话" : "团队会话 · 全员消息流"}</Text></div><span className="conversation-state-label">{current.pendingControl ? "正在停止并核对" : current.transport?.queue.frozen ? "队列冻结" : current.state === "deleted" ? "已删除" : "会话已连接"}</span><details className="conversation-actions"><summary aria-label="会话操作">···</summary><div className="conversation-action-menu">

        {current.pendingControl && <Alert color="yellow">{current.pendingControl.state === "waiting_reconcile" ? "调用结果尚未核对，操作未完成" : `正在停止本轮调用，尚未${current.pendingControl.kind === "delete" ? "删除" : "暂停"}会话`}。</Alert>}
        <Group>{(current.pendingControl ? [] : current.state === "deleted" ? ["restore"] : [current.state === "paused" || current.transport?.queue.frozen ? "resume" : "pause", "delete"]).map(kind => <Button key={kind} size="xs" color={kind === "delete" ? "red" : "blue"} variant="light" onClick={() => {
                            if (kind === "delete") {
                                setDeleteTarget({ workspaceId, conversationId: selected, revision: current.revision, title: current.title });
                                return;
                            }
                            void perform({ kind: kind as "pause" | "resume" | "delete" | "restore" }).catch(failure => setError(errorText(failure)));
                        }}>{({ pause: "暂停", resume: "明确继续", delete: "删除会话", restore: "恢复为暂停" } as Record<string, string>)[kind]}</Button>)}</Group></div></details></header><div className="conversation-members-row" aria-label="本会话成员列表">{current.state !== "deleted" && <><MemberActions conversation={current} client={client} onCommand={perform}/><Button size="compact-xs" variant="subtle" onClick={() => setInvite(true)}>＋ 添加成员</Button></>}</div>
        {current.transport?.queue.frozen && <Alert color="yellow"><Group justify="space-between" align="center" gap="md" wrap="wrap"><Text size="sm">{current.transport.messages.some(message => message.status === "unknown") ? "存在结果未知的调用，请先从投递证据核对结果。" : current.transport.queue.reason === "service_restart" ? "服务重启后，为避免自动重放未确认的消息，队列已暂停。请确认后继续。" : "会话已暂停，新消息会先排队，不会自动恢复执行。"}</Text>{!current.pendingControl && !current.transport.messages.some(message => message.status === "unknown") && <Button size="compact-sm" variant="light" onClick={() => void perform({ kind: "resume" }).catch(failure => setError(errorText(failure)))}>继续会话</Button>}</Group></Alert>}
        <ScrollArea className="workspace-messages"><ConversationTimeline conversation={current} messages={page?.messages ?? []} hasMore={page?.hasMore} onEarlier={() => { const key = draftKey; void client.getJson<MessagePage>(route(workspaceId, selected, "/messages") + "&before=" + page?.nextBefore).then(older => { if (selectedRef.current === key)
                    setPage(value => ({ ...older, messages: [...older.messages, ...(value?.messages ?? [])] })); }).catch(failure => setError(errorText(failure))); }} onCommand={async (command) => { try {
                    await perform(command);
                }
                catch (failure) {
                    setError(errorText(failure));
                } }} onChoice={message => { const work = current.work?.find(w => w.goal.id === message.intentProposal?.targetWorkItemId); if (!work)
                    return; setControlTarget({ workspaceId, conversationId: selected, revision: current.revision, title: work.goal.title, action: message.intentProposal?.action === "work.accept" ? "accept" : "cancel", resultText: page?.messages.find(m => m.id === work.resultMessageId)?.text, command: { kind: "intent.resolve", messageId: message.id, decision: "confirm_control", expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision, ...(message.intentProposal?.action === "work.accept" ? { expectedResultRevision: work.resultRevision } : {}) } }); }} onEvidence={id => { const key = draftKey; void client.getJson<MessageEvidence>(route(workspaceId, selected, "/messages/" + id + "/evidence")).then(value => { if (selectedRef.current === key)
                    setEvidence(value); }).catch(failure => setError(errorText(failure))); }} evidence={evidence} onRecovery={() => setSettings(true)} onAttachment={id => setAttachmentFocus(id)}/></ScrollArea>
        {localProgress && <Alert color="blue">{localProgress}</Alert>}
        <ConversationComposer key={draftKey} client={client} conversation={current} text={drafts[draftKey] ?? ""} onText={text => setDrafts(value => ({ ...value, [draftKey]: text }))} options={composerOptions[draftKey] ?? { participantIds: [], attachmentIds: [] }} onOptions={options => setComposerOptions(value => ({ ...value, [draftKey]: { ...(value[draftKey] ?? { participantIds: [], attachmentIds: [] }), ...options } }))} busy={busy} retryMessageId={evidence?.canRetry ? evidence.messageId : undefined} onSubmit={send}/>
      </Stack> : <Stack align="center" justify="center" h="100%"><Title order={2}>为一项需求开始会话</Title><Text c="dimmed">选择工作空间，再新建单人或团队会话。</Text></Stack>}
  </WorkspaceView>
    <NewConversation opened={creating && !!workspaceId} tools={tools} client={client} busy={busy} error={error} onClose={() => setCreating(false)} onCreate={(title, members, primary) => void create(title, members, primary)}/>
    <InviteMember opened={invite && !!current} client={client} workspaceId={workspaceId} conversation={current} onClose={() => setInvite(false)} onDone={() => { setInvite(false); setRefreshVersion(value => value + 1); }}/>
    <Modal opened={!!deleteTarget} onClose={() => setDeleteTarget(undefined)} title={`删除会话「${deleteTarget?.title ?? ""}」`}><Stack>
      <Text>取消排队消息并保留历史和业务文件。活动或未知调用需要先停止并核对；删除后可恢复为暂停状态。</Text>
      <Group justify="flex-end"><Button variant="default" onClick={() => setDeleteTarget(undefined)}>保留会话</Button><Button color="red" disabled={busy} onClick={() => {
            if (!deleteTarget)
                return;
            const target = deleteTarget;
            setBusy(true);
            setError(undefined);
            void client.postJson<Receipt>(route(target.workspaceId, target.conversationId, "/commands"), { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId: target.workspaceId, conversationId: target.conversationId, expectedRevision: target.revision, command: { kind: "delete" } })
                .then(async () => {
                setDeleteTarget(undefined);
                if (selectedRef.current === conversationDraftKey(target.workspaceId, target.conversationId)) {
                    setSelected("");
                    setCurrent(undefined);
                    setPage(undefined);
                    setAttachmentFocus(undefined);
                }
                const list = await client.getJson<{
                    conversations: ConversationView[];
                }>("/api/v1/conversations");
                if (workspaceRef.current === target.workspaceId)
                    setConversations(list.conversations);
            })
                .catch(failure => { setDeleteTarget(undefined); setError(errorText(failure)); }).finally(() => setBusy(false));
        }}>确认删除并保留记录</Button></Group>
    </Stack></Modal>
    <Modal opened={!!controlTarget} onClose={() => setControlTarget(undefined)} title={controlTarget?.action === "accept" ? "确认采纳成果" : "确认取消工作"}><Stack><Text>{controlTarget?.action === "accept" ? `采纳“${controlTarget.title}”的以下已提交成果；版本变化会拒绝本次确认。` : `取消“${controlTarget?.title}”。活动回合停止并核对后才记为取消，已有成果和文件保留。`}</Text>{controlTarget?.action === "accept" && <Text style={{ whiteSpace: "pre-wrap", maxHeight: 300, overflow: "auto" }}>{controlTarget.resultText ?? "成果消息尚未载入，请先读取对应历史消息再采纳。"}</Text>}<Group justify="flex-end"><Button variant="default" onClick={() => setControlTarget(undefined)}>保留工作</Button><Button color={controlTarget?.action === "accept" ? "blue" : "red"} disabled={busy || controlTarget?.action === "accept" && !controlTarget.resultText} onClick={() => {
            if (!controlTarget)
                return;
            const target = controlTarget;
            setBusy(true);
            setError(undefined);
            void client.postJson<Receipt>(route(target.workspaceId, target.conversationId, "/commands"), { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId: target.workspaceId, conversationId: target.conversationId, expectedRevision: target.revision, command: target.command })
                .then(() => { setControlTarget(undefined); if (selectedRef.current === conversationDraftKey(target.workspaceId, target.conversationId))
                setRefreshVersion(value => value + 1); })
                .catch(failure => { setControlTarget(undefined); setError(errorText(failure)); }).finally(() => setBusy(false));
        }}>{controlTarget?.action === "accept" ? "确认采纳此成果" : "确认取消此工作"}</Button></Group></Stack></Modal>
  </>;
}
export function WorkspaceView({ workspaces, workspaceId, conversations, selected, onOpen, onSelect, onDeleteConversation, onCreate, onRecords, onManual, onSettings, busy, error, children, panel, panelKey, panelFocus }: {
    workspaces: WorkspaceMeta[];
    workspaceId?: string;
    conversations: ConversationView[];
    tools: ToolOption[];
    selected?: string;
    onOpen: (path: string) => void;
    onWorkspace?: (id: string) => void;
    onSelect: (id: string, workspaceId?: string) => void;
    onDeleteConversation?: (conversation: ConversationView) => void;
    onCreate: (workspaceId?: string) => void;
    onRecords?: () => void;
    onManual?: () => void;
    onSettings?: () => void;
    busy?: boolean;
    error?: string;
    children?: React.ReactNode;
    panel?: React.ReactNode | ((onOpenFile: (tab: WorkspaceFilePreviewTab) => void) => React.ReactNode);
    panelKey?: string;
    panelFocus?: string;
}) {
    const [preferences] = useState(readWorkspaceLayoutPreferences);
    const [left, setLeft] = useState(!preferences.navigationClosed), [right, setRight] = useState(!preferences.filesClosed);
    const [navigationWidth, setNavigationWidth] = useState(preferences.navigationWidth);
    const [width, setWidth] = useState(preferences.filesWidth), [previewWidth, setPreviewWidth] = useState(preferences.previewWidth);
    const [paneViewportWidth, setPaneViewportWidth] = useState(1600);
    const [openDirectory, setOpenDirectory] = useState(false), [directory, setDirectory] = useState("");
    const [resizingNavigation, setResizingNavigation] = useState(false), [resizingFiles, setResizingFiles] = useState(false), [resizingPreview, setResizingPreview] = useState(false);
    const [previewTabs, setPreviewTabs] = useState<WorkspaceFilePreviewTab[]>([]), [activePreviewKey, setActivePreviewKey] = useState<string>(), [previewOpen, setPreviewOpen] = useState(false);
    const clientRef = useRef<HTMLElement>(null), fileTrigger = useRef<HTMLButtonElement>(null), navTrigger = useRef<HTMLButtonElement>(null);
    const navigationResizeOrigin = useRef<{ x: number; width: number } | undefined>(undefined), fileResizeOrigin = useRef<{ x: number; width: number } | undefined>(undefined), previewResizeOrigin = useRef<{ x: number; width: number } | undefined>(undefined);
    useEffect(() => {
        writeWorkspaceLayoutPreferences({ navigationClosed: !left, navigationWidth, filesClosed: !right, filesWidth: width, previewWidth });
    }, [left, navigationWidth, right, width, previewWidth]);
    useEffect(() => {
        const element = clientRef.current;
        if (!element)
            return;
        const update = () => setPaneViewportWidth(element.clientWidth);
        update();
        const observer = new ResizeObserver(update);
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    useEffect(() => {
        if (!resizingNavigation && !resizingFiles && !resizingPreview)
            return;
        const previousCursor = document.body.style.cursor, previousSelect = document.body.style.userSelect;
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        return () => { document.body.style.cursor = previousCursor; document.body.style.userSelect = previousSelect; };
    }, [resizingNavigation, resizingFiles, resizingPreview]);
    useEffect(() => { if (panelFocus)
        setRight(true); }, [panelFocus]);
    useEffect(() => { setPreviewTabs([]); setActivePreviewKey(undefined); setPreviewOpen(false); }, [panelKey]);
    const openFile = useCallback((tab: WorkspaceFilePreviewTab) => {
        setPreviewTabs(current => current.some(value => value.key === tab.key) ? current.map(value => value.key === tab.key ? tab : value) : [...current, tab]);
        setActivePreviewKey(tab.key);
        setPreviewOpen(true);
        if (window.matchMedia('(max-width: 999px)').matches)
            setRight(false);
    }, []);
    const activePreview = previewTabs.find(tab => tab.key === activePreviewKey) ?? previewTabs[0];
    const closePreviewTab = (key: string) => {
        const index = previewTabs.findIndex(tab => tab.key === key), next = previewTabs.filter(tab => tab.key !== key);
        setPreviewTabs(next);
        if (activePreview?.key === key)
            setActivePreviewKey(next[Math.min(index, next.length - 1)]?.key);
        if (!next.length)
            setPreviewOpen(false);
    };
    const panelContent = typeof panel === 'function' ? panel(openFile) : panel;
    const treeOpen = !!panelContent && right, previewVisible = !!panelContent && previewOpen && !!activePreview;
    const fitted = fitWorkspacePaneWidths({ navigationWidth, previewWidth, filesWidth: width }, { navigation: left, preview: previewVisible, files: treeOpen }, paneViewportWidth);
    const columns = [
        `${left ? fitted.navigationWidth : 0}px`,
        ...(left ? [`${WORKSPACE_RESIZER_WIDTH}px`] : []),
        'minmax(0,1fr)',
        ...(previewVisible ? [`${WORKSPACE_RESIZER_WIDTH}px`, `${fitted.previewWidth}px`] : []),
        ...(treeOpen ? [`${WORKSPACE_RESIZER_WIDTH}px`, `${fitted.filesWidth}px`] : []),
    ].join(' ');
    const beginResize = (event: ReactPointerEvent<HTMLDivElement>, kind: 'navigation' | 'preview' | 'files') => {
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        if (kind === 'navigation') { navigationResizeOrigin.current = { x: event.clientX, width: fitted.navigationWidth }; setResizingNavigation(true); }
        else if (kind === 'preview') { previewResizeOrigin.current = { x: event.clientX, width: fitted.previewWidth }; setResizingPreview(true); }
        else { fileResizeOrigin.current = { x: event.clientX, width: fitted.filesWidth }; setResizingFiles(true); }
    };
    const resizeNavigation = (event: ReactPointerEvent<HTMLDivElement>) => {
        const origin = navigationResizeOrigin.current;
        if (origin) setNavigationWidth(clampNavigationWidth(origin.width + event.clientX - origin.x));
    };
    const resizeFiles = (event: ReactPointerEvent<HTMLDivElement>) => {
        const origin = fileResizeOrigin.current;
        if (origin) setWidth(clampFilesPanelWidth(origin.width + origin.x - event.clientX));
    };
    const resizePreview = (event: ReactPointerEvent<HTMLDivElement>) => {
        const origin = previewResizeOrigin.current;
        if (origin) setPreviewWidth(clampFilePreviewWidth(origin.width + origin.x - event.clientX));
    };
    const stopResize = (event: ReactPointerEvent<HTMLDivElement>, kind: 'navigation' | 'preview' | 'files') => {
        if (kind === 'navigation') { navigationResizeOrigin.current = undefined; setResizingNavigation(false); }
        else if (kind === 'preview') { previewResizeOrigin.current = undefined; setResizingPreview(false); }
        else { fileResizeOrigin.current = undefined; setResizingFiles(false); }
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    };
    const resizeNavigationWithKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        const next = event.key === 'Home' ? NAVIGATION_MIN_WIDTH : event.key === 'End' ? NAVIGATION_MAX_WIDTH : event.key === 'ArrowLeft' ? fitted.navigationWidth - 20 : event.key === 'ArrowRight' ? fitted.navigationWidth + 20 : undefined;
        if (next === undefined) return;
        event.preventDefault(); setNavigationWidth(clampNavigationWidth(next));
    };
    const resizeFilesWithKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        const next = event.key === 'Home' ? FILES_PANEL_MIN_WIDTH : event.key === 'End' ? FILES_PANEL_MAX_WIDTH : event.key === 'ArrowLeft' ? fitted.filesWidth + 20 : event.key === 'ArrowRight' ? fitted.filesWidth - 20 : undefined;
        if (next === undefined) return;
        event.preventDefault(); setWidth(clampFilesPanelWidth(next));
    };
    const resizePreviewWithKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        const next = event.key === 'Home' ? FILE_PREVIEW_MIN_WIDTH : event.key === 'End' ? FILE_PREVIEW_MAX_WIDTH : event.key === 'ArrowLeft' ? fitted.previewWidth + 20 : event.key === 'ArrowRight' ? fitted.previewWidth - 20 : undefined;
        if (next === undefined) return;
        event.preventDefault(); setPreviewWidth(clampFilePreviewWidth(next));
    };
    return <div className="workspace-app">
        <div className="workspace-toolbar"><Button ref={navTrigger} size="compact-xs" variant="subtle" aria-label="折叠工作空间栏" aria-expanded={left} onClick={() => setLeft(v => !v)}>▥</Button><span>AgentMesh</span><Button ref={fileTrigger} size="compact-xs" variant="subtle" aria-expanded={treeOpen} onClick={() => setRight(v => !v)}>文件面板 ▥</Button></div>
        <main ref={clientRef} className={`workspace-client${resizingNavigation || resizingFiles || resizingPreview ? ' is-resizing-files' : ''}`} style={{ gridTemplateColumns: columns }} data-studio-section="workspace-client">
            <aside className="workspace-navigation" hidden={!left}><WorkspaceNavigation workspaces={workspaces} conversations={conversations} selected={selected} workspaceId={workspaceId} busy={busy} onDeleteConversation={onDeleteConversation} onSelect={(id, scope) => { onSelect(id, scope); if (window.matchMedia('(max-width: 999px)').matches) { setLeft(false); navTrigger.current?.focus(); } }} onCreate={onCreate} onOpen={() => setOpenDirectory(true)} onRecords={onRecords} onSettings={onSettings} onManual={onManual}/></aside>
            {left && <div className="workspace-file-resizer" role="separator" tabIndex={0} aria-label="拖动调整工作空间导航宽度，双击恢复默认宽度" aria-orientation="vertical" aria-valuemin={NAVIGATION_MIN_WIDTH} aria-valuemax={NAVIGATION_MAX_WIDTH} aria-valuenow={fitted.navigationWidth} title={`拖动调整导航宽度，双击恢复 ${NAVIGATION_DEFAULT_WIDTH}px`} onPointerDown={event => beginResize(event, 'navigation')} onPointerMove={resizeNavigation} onPointerUp={event => stopResize(event, 'navigation')} onPointerCancel={event => stopResize(event, 'navigation')} onDoubleClick={() => setNavigationWidth(NAVIGATION_DEFAULT_WIDTH)} onKeyDown={resizeNavigationWithKeyboard}/>}
            <section className="workspace-main" aria-label="统一会话">{error && <Alert color="red">{error}</Alert>}{children}</section>
            {previewVisible && <div className="workspace-file-resizer" role="separator" tabIndex={0} aria-label="拖动调整文件预览宽度，双击恢复默认宽度" aria-orientation="vertical" aria-valuemin={FILE_PREVIEW_MIN_WIDTH} aria-valuemax={FILE_PREVIEW_MAX_WIDTH} aria-valuenow={fitted.previewWidth} title={`拖动调整预览宽度，双击恢复 ${FILE_PREVIEW_DEFAULT_WIDTH}px`} onPointerDown={event => beginResize(event, 'preview')} onPointerMove={resizePreview} onPointerUp={event => stopResize(event, 'preview')} onPointerCancel={event => stopResize(event, 'preview')} onDoubleClick={() => setPreviewWidth(FILE_PREVIEW_DEFAULT_WIDTH)} onKeyDown={resizePreviewWithKeyboard}/>}
            {previewVisible && <WorkspaceFilePreview tabs={previewTabs} activeKey={activePreview?.key} onActivate={setActivePreviewKey} onClose={closePreviewTab} onCollapse={() => setPreviewOpen(false)}/>}
            {treeOpen && <div className="workspace-file-resizer" role="separator" tabIndex={0} aria-label="拖动调整文件面板宽度，双击恢复默认宽度" aria-orientation="vertical" aria-valuemin={FILES_PANEL_MIN_WIDTH} aria-valuemax={FILES_PANEL_MAX_WIDTH} aria-valuenow={fitted.filesWidth} title={`拖动调整文件树宽度，双击恢复 ${FILES_PANEL_DEFAULT_WIDTH}px`} onPointerDown={event => beginResize(event, 'files')} onPointerMove={resizeFiles} onPointerUp={event => stopResize(event, 'files')} onPointerCancel={event => stopResize(event, 'files')} onDoubleClick={() => setWidth(FILES_PANEL_DEFAULT_WIDTH)} onKeyDown={resizeFilesWithKeyboard}/>}
            {treeOpen && <aside className="workspace-files-panel" aria-label="工作空间文件树">{panelContent}</aside>}
        </main>
        <Modal opened={openDirectory} onClose={() => setOpenDirectory(false)} title="打开工作空间"><Stack><TextInput label="本地目录路径" placeholder="选择或输入本地目录" value={directory} onChange={e => setDirectory(e.currentTarget.value)}/><Text size="xs" c="dimmed">只登记目录，不执行项目脚本或授权写入。</Text><Button disabled={busy || !directory.trim()} onClick={() => { onOpen(directory.trim()); setOpenDirectory(false); }}>打开目录</Button></Stack></Modal>
    </div>;
}

function RecordCard({ record, workspaces, onConversation }: {
    record: ActivityRecordView;
    workspaces: WorkspaceMeta[];
    onConversation: (workspaceId: string, conversationId: string) => void;
}) {
    const workspace = workspaces.find(item => item.id === record.workspaceId);
    return <Card withBorder><Stack gap="xs"><Group justify="space-between"><Text fw={600}>{record.title || (record.kind === "call" ? "独立调用" : "工作流运行")}</Text><Badge>{record.status}</Badge></Group><Group gap="xs"><Badge size="sm" variant="light">{record.kind === "call" ? "Call" : "Run"}</Badge>{record.createdAt && <Text size="xs" c="dimmed">{formatLocalDateTime(record.createdAt)}</Text>}</Group><Text size="xs" c="dimmed">{record.workspaceLabel ?? workspace?.label ?? record.workspaceId}{record.workspacePath ? ` · ${record.workspacePath}` : workspace?.path ? ` · ${workspace.path}` : ""}</Text>{record.agentLabel && <Text size="xs" c="dimmed">Agent：{record.agentLabel}</Text>}<Text size="xs" c="dimmed">{record.id}</Text>
    {record.conversationId && <Button variant="subtle" size="xs" onClick={() => onConversation(record.workspaceId, record.conversationId!)}>打开关联会话</Button>}
    {record.result && <details><summary>查看执行证据 · 退出码 {record.result.exitCode ?? "未知"}</summary><Text component="pre" size="sm" style={{ whiteSpace: "pre-wrap" }}>{record.result.stdout.slice(0, 12000)}</Text>{record.result.stderr && <Text size="sm" c="red" style={{ whiteSpace: "pre-wrap" }}>{record.result.stderr.slice(0, 4000)}</Text>}</details>}
  </Stack></Card>;
}
