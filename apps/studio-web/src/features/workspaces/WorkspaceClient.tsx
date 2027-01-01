import { Alert, Badge, Button, Checkbox, Group, Loader, Modal, Select, Stack, Text, Textarea, TextInput } from "@mantine/core";
import { cloneElement, isValidElement, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { ConversationView, Receipt, MessageEvidence, ConversationCommand } from "@agentmesh/sdk";
import { createStudioApiClient } from "../../api/client.js";
import { unreadKey, UnreadDot, WorkspaceNavigation, type SidebarConversation } from "./WorkspaceNavigation.js";
import { FilesPanelIcon, HomeIcon, PreviewIcon, RecordsIcon, SettingsIcon } from "./WorkspaceIcons.js";
import { ReplyDisplayPreference } from "./ReplyDisplayPreference.js";
import { loadCommandLineTool, type StudioIntegrationsReport } from "../../api/integrations.js";
import { isDesktopPreferencesAvailable, loadDesktopPreferences, saveActivitySeenMs } from "../../api/desktop-preferences.js";
import { checkDesktopAppUpdate, isDesktopUpdaterAvailable } from "../../api/desktop-updater.js";
import { loadStudioGeneralSettings } from "../../api/general-settings.js";
import { ReplyFocusProvider } from "./ReplyFocus.js";
import { ConversationTimeline } from "./ConversationTimeline.js";
import { ConversationQueueNotice } from "./ConversationQueueNotice.js";
import { ConversationErrorNotice } from "./ConversationErrorNotice.js";
import { ConversationConnectionNote, ConversationLoadingBody, ConversationPending, TimelineConnectionNote } from "./ConversationConnectionNote.js";
import { RecoveryCenter } from "../recovery/RecoveryCenter.js";

const SNAPSHOT_LIMIT = 100, PREFETCH_LIMIT = 50, PREFETCH_CONCURRENCY = 2;
import { conversationErrorMessage } from "./errors.js";
import { errorAfterRuntimeRecovery, isRuntimeConnectionError, prefetchConversation, refreshConversationConnection, readChatHistory, mergeTimelinePages, submitConversationControl, timelineContinueVisible, type ConversationMessagePage as MessagePage, conversationControlSettled } from "./connection.js";
import { workspaceRelativeFilePath } from "./workspace-file-links.js";
import { showStudioError } from "../../app/mutation-feedback.js";
import { ConversationReadMarker } from "./ConversationReadMarker.js";
import { ConversationScrollArea } from "./ConversationScrollArea.js";
import { conversationTocItems } from "./conversation-toc.js";
import { WorkspaceFilesPanel } from "./WorkspaceFilesPanel.js";
import { WorkspaceFilePreview, type WorkspaceFilePreviewTab } from "./WorkspaceFilePreview.js";
import { loadAllActivityRecords, WorkspaceActivityRecords, type ActivityRecordView } from "./WorkspaceActivityRecords.js";
import { RecordModeTabs, type RecordsTab } from "./RecordModeTabs.js";
import { DesktopQuitDialog } from "../desktop/DesktopQuitDialog.js";
import { ConversationQuitDialog } from "../desktop/ConversationQuitDialog.js";
import { NewConversation } from "./NewConversation.js";
import { ConversationHeader } from "./ConversationHeader.js";
import { MemberActions } from "./MemberActions.js";
import { InviteMember } from "./InviteMember.js";
import { DeleteConversationDialog } from "./DeleteConversationDialog.js";
import { RemoveWorkspaceDialog, type WorkspaceRemovalTarget } from "./RemoveWorkspaceDialog.js";
import { WorkspaceSettingsView } from "./WorkspaceSettingsView.js";
import type { SettingsTabId } from "../settings/SettingsView.js";
import { useSidebarWidth } from "./sidebar-width.js";
import { getToolCatalog } from "./tool-catalog.js";
import { useToolCatalog } from "./useToolCatalog.js";
import { useGeneralSettings } from "./useGeneralSettings.js";
import { ActivePermissionNotice, type SessionPermissionMode } from "./SessionPermissions.js";
import { ConversationComposer, type ComposerOptions } from "./ConversationComposer.js";
import { MessageRevisionComposer, revisionImpact, type MessageRevisionDraft } from "./MessageRevisionComposer.js";
import { uploadDraftAttachments } from "./AttachmentComposer.js";
import { initialConversationCommand, revisionDraftOptions, type ComposerResult } from "./composer.js";
import { conversationDraftKey, defaultWorkspaceId, deliveryExplanation, memberParticipantInput, type MemberChoice, type ToolOption, type WorkspaceMeta } from "./model.js";
import { clampFilePreviewWidth, clampFilesPanelWidth, clampNavigationWidth, fitWorkspacePaneWidths, FILES_PANEL_DEFAULT_WIDTH, FILES_PANEL_MAX_WIDTH, FILES_PANEL_MIN_WIDTH, FILE_PREVIEW_DEFAULT_WIDTH, FILE_PREVIEW_MAX_WIDTH, FILE_PREVIEW_MIN_WIDTH, NAVIGATION_DEFAULT_WIDTH, NAVIGATION_MAX_WIDTH, NAVIGATION_MIN_WIDTH, readWorkspaceLayoutPreferences, WORKSPACE_RESIZER_WIDTH, writeWorkspaceLayoutPreferences } from "./storage.js";
const route = (workspace: string, conversation: string, suffix = "") => `/api/v1/conversations/${encodeURIComponent(conversation)}${suffix}?workspaceId=${encodeURIComponent(workspace)}`;
const errorText = (error: unknown) => conversationErrorMessage(error, { reading: true });
const OPENED_WORKSPACES_KEY = "agentmesh.opened.workspaces.v1";
const ACTIVITY_SEEN_KEY = "agentmesh.activity.seen.v1";

function readActivitySeenMs(): number | null {
    try {
        if (typeof window === "undefined" || !window.localStorage) return null;
        const value = Number(window.localStorage.getItem(ACTIVITY_SEEN_KEY));
        return Number.isSafeInteger(value) && value >= 0 ? value : null;
    }
    catch { return null; }
}

function writeActivitySeenMs(value: number): void {
    try { window.localStorage.setItem(ACTIVITY_SEEN_KEY, String(value)); }
    catch { /* storage unavailable: keep the in-memory watermark */ }
}

export function latestActivityTimestamp(records: Pick<ActivityRecordView, "createdAt">[]): number | undefined {
    let latest: number | undefined;
    for (const record of records) {
        const timestamp = record.createdAt ? Date.parse(record.createdAt) : NaN;
        if (Number.isFinite(timestamp) && (latest === undefined || timestamp > latest)) latest = timestamp;
    }
    return latest;
}

export function activityUpdatePending(latest: number | undefined, seen: number | null | undefined): boolean {
    return latest !== undefined && seen !== undefined && (seen === null || latest > seen);
}

function readOpenedWorkspaces(): Set<string> | null {
    try {
        if (typeof window === "undefined" || !window.localStorage) return null;
        const raw = window.localStorage.getItem(OPENED_WORKSPACES_KEY);
        if (raw === null) return null;
        const value = JSON.parse(raw);
        return Array.isArray(value) ? new Set(value.filter((item): item is string => typeof item === "string")) : null;
    }
    catch { return null; }
}

function writeOpenedWorkspaces(ids: Set<string>): void {
    try { window.localStorage.setItem(OPENED_WORKSPACES_KEY, JSON.stringify([...ids])); }
    catch { /* storage unavailable: keep the in-memory set */ }
}

/** Conversations created by CLI/SDK must become visible even when an older window cached an empty opened-workspace set. */
export function includeConversationWorkspaces(opened: Set<string> | null, available: WorkspaceMeta[], conversations: SidebarConversation[]): Set<string> | null {
    const availableIds = new Set(available.map(workspace => workspace.id));
    const conversationIds = conversations.filter(item => item.state !== "deleted" && availableIds.has(item.workspaceId)).map(item => item.workspaceId);
    if (!conversationIds.length) return opened;
    const next = new Set(opened ?? []);
    let changed = opened === null;
    for (const id of conversationIds) if (!next.has(id)) { next.add(id); changed = true; }
    return changed ? next : opened;
}

export function WorkspaceStartupScreen({ reconnecting = false, macTitlebar = false }: {
    reconnecting?: boolean;
    macTitlebar?: boolean;
}) {
    return <div className="studio-startup-screen" role="status" aria-live="polite" data-studio-section="workspace-startup" data-tauri-drag-region={macTitlebar || undefined}>
        <main className="studio-startup-card">
            <h1>正在启动 AgentMesh</h1>
            <p>{reconnecting ? "正在重新连接本地服务，请稍候…" : "正在准备本地服务，请稍候…"}</p>
            <div className="studio-startup-bar" aria-hidden="true" />
        </main>
    </div>;
}

export function WorkspaceClient() {
    const client = useMemo(() => createStudioApiClient(), []);
    const { defaultReplyFolded } = useGeneralSettings();
    const [workspaces, setWorkspaces] = useState<WorkspaceMeta[]>([]), [workspaceId, setWorkspaceId] = useState("");
    const [connectedOnce, setConnectedOnce] = useState(false);
    const [conversations, setConversations] = useState<SidebarConversation[]>([]), [selected, setSelected] = useState("");
    const [openedWorkspaces, setOpenedWorkspaces] = useState<Set<string> | null>(() => readOpenedWorkspaces());
    const [unread, setUnread] = useState<ReadonlyMap<string, number>>(() => new Map());
    const [activitySeenMs, setActivitySeenMs] = useState<number | null | undefined>(() => isDesktopPreferencesAvailable() ? undefined : readActivitySeenMs());
    const [latestActivityMs, setLatestActivityMs] = useState<number>();
    const [current, setCurrent] = useState<ConversationView>(), [page, setPage] = useState<MessagePage>();
    const { tools } = useToolCatalog(client);
    const [creating, setCreating] = useState(false), [busy, setBusy] = useState(false);
    const [error, setError] = useState<string>(), [drafts, setDrafts] = useState<Record<string, string>>({}), [records, setRecords] = useState<ActivityRecordView[]>(), [recordsOpen, setRecordsOpen] = useState(false), [recordsLoading, setRecordsLoading] = useState(false), [recordsError, setRecordsError] = useState<string>(), [recordsTab, setRecordsTab] = useState<"history" | "recovery">("history");
    const [settings, setSettings] = useState(false);
    // While the record page is visible it runs its own refresh, so the badge poll pauses.
    const recordsPageActiveRef = useRef(false);
    recordsPageActiveRef.current = recordsOpen && !settings && recordsTab === "history";
    const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTabId>("general");
    const [invite, setInvite] = useState(false);
    const [deleteTarget, setDeleteTarget] = useState<{
        workspaceId: string;
        conversationId: string;
        title: string;
    }>();
    const [removeTarget, setRemoveTarget] = useState<WorkspaceRemovalTarget>();
    const [controlTarget, setControlTarget] = useState<{
        workspaceId: string;
        conversationId: string;
        revision: number;
        title: string;
        action: "cancel" | "accept";
        resultText?: string;
        command: ConversationCommand;
    }>();
    const [refreshVersion, setRefreshVersion] = useState(0), [attachmentFocus, setAttachmentFocus] = useState<{ id: string }>();
    const [workspaceFileFocus, setWorkspaceFileFocus] = useState<{ path: string; request: number }>();
    const openAttachment = (id: string) => setAttachmentFocus({ id });
    const [receipts, setReceipts] = useState<ReadonlyMap<string, MessageEvidence | string>>(new Map());
    const [selectedReceiptId, setSelectedReceiptId] = useState<string>();
    const selectedReceipt = selectedReceiptId ? receipts.get(selectedReceiptId) : undefined;
    const [messageScrollVersion, setMessageScrollVersion] = useState(0);
    const [composerOptions, setComposerOptions] = useState<Record<string, ComposerOptions>>({}), [localProgress, setLocalProgress] = useState<string>();
    const [revisionDrafts, setRevisionDrafts] = useState<Record<string, MessageRevisionDraft | undefined>>({});
    const [queueEditDraft, setQueueEditDraft] = useState<{ message: NonNullable<ConversationView["transport"]>["messages"][number]; text: string; revision: number }>();
    const [composerUploading, setComposerUploading] = useState(false);
    const [connectionVersion, setConnectionVersion] = useState(0);
    const interrupted = useRef(false);
    const [historyError, setHistoryError] = useState<string>();
    const [infoOpen, setInfoOpen] = useState(false);
    const earlierRequest = useRef<{ before: number } | undefined>(undefined);
    const timelinePosition = useRef<number | undefined>(undefined);
    const requestIds = useRef(new Map<string, {
        digest: string;
        requestId: string;
    }>()), selectedRef = useRef("");
    const createRequest = useRef<{
        digest: string;
        requestId: string;
        initialRequestId: string;
    } | undefined>(undefined);
    const pendingReceipts = useRef(new Set<string>());
    // Last successful read per conversation, so switching while the local service is away still shows history.
    const snapshots = useRef(new Map<string, { conversation: ConversationView; page?: MessagePage; position?: number; lastChatAt?: string | null }>());
    const prefetching = useRef(new Set<string>());
    const workspaceRef = useRef(workspaceId), openGeneration = useRef(0);
    workspaceRef.current = workspaceId;
    const draftKey = conversationDraftKey(workspaceId, selected);
    selectedRef.current = draftKey;
    useEffect(() => { setInfoOpen(false); setWorkspaceFileFocus(undefined); }, [draftKey]);
    const activeWorkspacePath = current?.executionRoot?.path ?? workspaces.find(workspace => workspace.id === current?.workspaceId)?.path ?? "";
    const openWorkspaceFileLink = useCallback((href: string) => {
        const path = workspaceRelativeFilePath(href, activeWorkspacePath);
        if (!path) {
            showStudioError("无法预览这个文件", "只支持当前工作空间内的本地文件链接。");
            return;
        }
        setWorkspaceFileFocus(previous => ({ path, request: (previous?.request ?? 0) + 1 }));
    }, [activeWorkspacePath]);
    const markWorkspaceOpened = (id?: string) => {
        if (!id) return;
        setOpenedWorkspaces(current => {
            const base = current ?? new Set<string>();
            if (base.has(id)) return current ?? base;
            const next = new Set(base); next.add(id); writeOpenedWorkspaces(next); return next;
        });
    };
    const [initialCli, setInitialCli] = useState<StudioIntegrationsReport["command_line_tool"]>();
    const [settingsUpdateAvailable, setSettingsUpdateAvailable] = useState(false);
    useEffect(() => {
        if (!isDesktopPreferencesAvailable()) return;
        let active = true;
        const loadCli = (checkRegistry: boolean) => {
            void loadCommandLineTool(client, checkRegistry).then(report => {
                if (active) setInitialCli(report);
            }).catch(() => {});
        };
        void loadDesktopPreferences().then(preferences => {
            if (!active) return;
            setActivitySeenMs(preferences.activity_seen_ms);
            loadCli(preferences.auto_check_cli);
            if (preferences.auto_check_updates && isDesktopUpdaterAvailable()) {
                void checkDesktopAppUpdate().then(result => {
                    if (active) setSettingsUpdateAvailable(result.status === "update_available");
                }).catch(() => {});
            }
        }).catch(() => { if (active) loadCli(false); });
        return () => { active = false; };
    }, [client]);
    useEffect(() => { void getToolCatalog(client).load(); }, [client]);
    useEffect(() => { void loadStudioGeneralSettings(client).catch(() => {}); }, [client]);
    useEffect(() => {
        let active = true, retry: ReturnType<typeof setTimeout> | undefined;
        const load = () => client.getJson<{
            workspaces: WorkspaceMeta[];
        }>("/api/v1/workspaces").then(value => {
            if (active) {
                const available = value.workspaces.filter(w => w.enabled !== false);
                setWorkspaces(available);
                setConnectedOnce(true);
                setError(errorAfterRuntimeRecovery);
            }
        }).catch(failure => { if (active) {
            setError(errorText(failure));
            if (isRuntimeConnectionError(failure)) retry = setTimeout(() => void load(), 2500);
        } });
        void load();
        return () => { active = false; clearTimeout(retry); };
    }, [client]);
    useEffect(() => {
        // A new conversation defaults to the most recently used workspace.
        if (!workspaceId && workspaces.length > 0) setWorkspaceId(defaultWorkspaceId(workspaces));
    }, [workspaceId, workspaces]);
    useEffect(() => {
        let active = true, timer: ReturnType<typeof setTimeout>;
        let lastReadError: string | undefined;
        const load = async () => {
            let delay = 5000;
            try {
                const [{ conversations }, listed] = await Promise.all([
                    client.getJson<{ conversations: SidebarConversation[] }>("/api/v1/conversations?view=sidebar"),
                    client.getJson<{ workspaces: WorkspaceMeta[] }>("/api/v1/workspaces")]);
                // Workspaces opened, hidden or renamed outside this window (CLI, SDK, another client) follow without reopening it.
                const available = listed.workspaces.filter(w => w.enabled !== false);
                const shape = (list: WorkspaceMeta[]) => list.map(w => `${w.id}\t${w.label}\t${w.path}`).join("\n");
                if (active && shape(available) !== shape(workspaces)) setWorkspaces(available);
                if (active) {
                    setConversations(conversations);
                    setOpenedWorkspaces(current => {
                        const next = includeConversationWorkspaces(current, available, conversations);
                        if (next === current || next === null) return current;
                        writeOpenedWorkspaces(next);
                        return next;
                    });
                    const recovered = lastReadError;
                    if (recovered) setError(previous => previous === recovered ? undefined : previous);
                    lastReadError = undefined;
                }
            } catch (failure) {
                lastReadError = errorText(failure);
                if (active) setError(lastReadError);
                if (isRuntimeConnectionError(failure)) delay = 2500;
            } finally {
                if (active) timer = setTimeout(load, delay);
            }
        };
        void load();
        return () => { active = false; clearTimeout(timer); };
    }, [client, workspaces, refreshVersion]);
    useEffect(() => {
        let active = true, timer: ReturnType<typeof setTimeout> | undefined, delay = 15000, sequence = 0;
        const clear = () => { clearTimeout(timer); timer = undefined; };
        const schedule = () => {
            if (!active) return;
            clear();
            timer = setTimeout(load, delay);
        };
        async function load() {
            const current = ++sequence;
            clear();
            if (document.visibilityState === "hidden") {
                delay = 60000;
                if (active && current === sequence) schedule();
                return;
            }
            if (!recordsPageActiveRef.current) {
                try {
                    const records = await loadAllActivityRecords(client);
                    if (active) {
                        const latest = latestActivityTimestamp(records);
                        setLatestActivityMs(previous => previous === undefined ? latest : latest === undefined ? previous : Math.max(previous, latest));
                    }
                } catch { /* Keep the last watermark while the runtime reconnects. */ }
            }
            if (active && current === sequence) {
                delay = recordsPageActiveRef.current ? 15000 : Math.min(60000, Math.round(delay * 1.5));
                schedule();
            }
        }
        const wake = () => {
            if (!active || document.visibilityState === "hidden") return;
            delay = 15000;
            void load();
        };
        void load();
        window.addEventListener("focus", wake);
        document.addEventListener("visibilitychange", wake);
        return () => {
            active = false; clear();
            window.removeEventListener("focus", wake);
            document.removeEventListener("visibilitychange", wake);
        };
    }, [client]);
    useEffect(() => {
        // Per-conversation unread counts come from the desktop proxy that drives the Dock badge.
        if (!("__TAURI_INTERNALS__" in window)) return;
        let active = true, timer: ReturnType<typeof setTimeout> | undefined;
        const load = async () => {
            clearTimeout(timer);
            try {
                const { conversations: rows } = await client.getJson<{ conversations: { workspaceId: string; conversationId: string; unread: number }[] }>("/api/desktop/inbox");
                if (active) setUnread(new Map(rows.filter(row => row.unread > 0).map(row => [unreadKey(row.workspaceId, row.conversationId), row.unread])));
            } catch { /* Keep the last counts while the local service reconnects. */ }
            finally { if (active) timer = setTimeout(load, 2500); }
        };
        const onRead = () => { timer = setTimeout(load, 300); };
        void load();
        window.addEventListener("agentmesh:inbox-read", onRead);
        return () => { active = false; clearTimeout(timer); window.removeEventListener("agentmesh:inbox-read", onRead); };
    }, [client]);
    useLayoutEffect(() => {
        // Refresh the selected conversation in place; only a selection change resets its UI.
        const cached = selected ? snapshots.current.get(conversationDraftKey(workspaceId, selected)) : undefined;
        setCurrent(cached?.conversation);
        setPage(cached?.page);
        setAttachmentFocus(undefined);
        earlierRequest.current = undefined;
        setHistoryError(undefined);
        timelinePosition.current = cached?.position;
        setError(undefined);
        pendingReceipts.current = new Set();
        setReceipts(new Map());
        setSelectedReceiptId(undefined);
        setLocalProgress(undefined);
    }, [client, workspaceId, selected]);
    useEffect(() => {
        if (!current || current.workspaceId !== workspaceId || current.id !== selected) return;
        const key = conversationDraftKey(workspaceId, selected);
        const previous = snapshots.current.get(key);
        snapshots.current.delete(key);
        snapshots.current.set(key, { conversation: current, page, position: timelinePosition.current, lastChatAt: page ? previous?.lastChatAt : undefined });
        for (const old of snapshots.current.keys()) { if (snapshots.current.size <= SNAPSHOT_LIMIT) break; snapshots.current.delete(old); }
    }, [current, page, workspaceId, selected]);
    useEffect(() => {
        // Read every listed conversation in the background, newest first, so opening one shows its
        // history at once. A conversation is read again only when its last chat time changes.
        const queue = conversations.slice(0, PREFETCH_LIMIT).filter(item => {
            const key = conversationDraftKey(item.workspaceId, item.id), cached = snapshots.current.get(key);
            return !prefetching.current.has(key) && (!cached?.page || cached.lastChatAt !== item.lastChatAt);
        });
        if (!queue.length) return;
        let active = true;
        const next = async (): Promise<void> => {
            const item = queue.shift();
            if (!item || !active) return;
            const key = conversationDraftKey(item.workspaceId, item.id);
            const open = snapshots.current.get(key);
            if (selectedRef.current === key && open?.page) { open.lastChatAt = item.lastChatAt; return next(); }
            prefetching.current.add(key);
            try {
                const { conversation, history, lastPosition } = await prefetchConversation(client, item.workspaceId, item.id);
                if (selectedRef.current === key) {
                    // The open conversation's own refresh is authoritative; only fill what it has not shown yet.
                    setCurrent(previous => previous?.id === conversation.id ? previous : conversation);
                    setPage(previous => previous ?? history);
                    timelinePosition.current ??= lastPosition;
                } else {
                    snapshots.current.delete(key);
                    snapshots.current.set(key, { conversation, page: history, position: lastPosition, lastChatAt: item.lastChatAt });
                }
                const saved = snapshots.current.get(key);
                if (saved) saved.lastChatAt = item.lastChatAt;
            } catch { /* The next sidebar poll retries; the open conversation keeps its own refresh. */ }
            finally { prefetching.current.delete(key); }
            return next();
        };
        for (let i = 0; i < PREFETCH_CONCURRENCY; i++) void next();
        return () => { active = false; };
    }, [client, conversations]);
    useEffect(() => {
        let active = true, generation = 0, refreshing = false;
        const refresh = async () => {
            if (!workspaceId || !selected || refreshing)
                return;
            refreshing = true;
            const round = ++generation;
            try {
                const snapshot = await refreshConversationConnection(client, workspaceId, selected, () => active && round === generation && selectedRef.current === conversationDraftKey(workspaceId, selected), timelinePosition.current,
                    value => setCurrent(previous => previous?.id === value.id ? previous : value),
                    first => { setCurrent(previous => previous?.id === first.conversation.id ? previous : first.conversation); setPage(previous => previous ?? first.history); timelinePosition.current ??= first.lastPosition; });
                if (snapshot) {
                    const { conversation: value, history } = snapshot;
                    setCurrent(previous => previous?.id === value.id && previous.revision > value.revision ? previous : value);
                    setError(errorAfterRuntimeRecovery);
                    if (interrupted.current) { interrupted.current = false; setConnectionVersion(v => v + 1); }
                    timelinePosition.current = snapshot.lastPosition;
                    setPage(previous => mergeTimelinePages(previous, history));
                }
            }
            catch (failure) {
                if (active && round === generation) {
                    if (isRuntimeConnectionError(failure)) interrupted.current = true;
                    setError(errorText(failure));
                }
            }
            finally { refreshing = false; }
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
    const registerWorkspace = async (path: string) => {
        const workspace = await client.postJson<WorkspaceMeta>("/api/v1/workspaces", { path, requestId: crypto.randomUUID() });
        const value = await client.getJson<{ workspaces: WorkspaceMeta[] }>("/api/v1/workspaces");
        setWorkspaces(value.workspaces.filter(w => w.enabled !== false));
        return workspace;
    };
    const open = async (path: string) => {
        const generation = ++openGeneration.current;
        setBusy(true);
        setError(undefined);
        try {
            const workspace = await registerWorkspace(path);
            if (generation === openGeneration.current) {
                setWorkspaceId(workspace.id);
                setSelected("");
                setSettings(false);
                setRecordsOpen(false);
            }
        }
        catch (failure) {
            setError(errorText(failure));
        }
        finally {
            setBusy(false);
        }
    };
    const startCreate = (scope?: string) => {
        setWorkspaceId(scope ?? "");
        setSelected("");
        setCreating(true); setSettings(false); setRecordsOpen(false);
        setError(undefined);
    };
    const create = async (title: string, members: MemberChoice[], primary: number, initialText: string, files: File[], primaryCoordination: boolean, autoParticipation: boolean, permissionMode: SessionPermissionMode, confirmedFullAccess: boolean, confirmChanges?: boolean) => {
        setBusy(true);
        setError(undefined);
        const scope = workspaceId;
        try {
            const input = {
                workspaceId: scope, title, titleAuto: true, permissionMode, ...(confirmedFullAccess ? { confirmedFullAccess } : {}), ...(confirmChanges ? { confirmChanges } : {}), mode: members.length === 1 ? "single" : "team", primaryParticipantIndex: primary, primaryCoordination, ...(autoParticipation ? { coordinatorAutoParticipation: true } : {}),
                participants: members.map(memberParticipantInput),
            };
            const digest = JSON.stringify({ input, initialText, files: files.map(file => [file.name, file.size, file.type, file.lastModified]) }), request = createRequest.current?.digest === digest ? createRequest.current : { digest, requestId: crypto.randomUUID(), initialRequestId: crypto.randomUUID() };
            createRequest.current = request;
            const receipt = await client.postJson<Receipt>("/api/v1/conversations", { schemaVersion: 1, clientId: "desktop", requestId: request.requestId, input });
            if (scope) markWorkspaceOpened(scope);
            // The conversation exists now; open it right away instead of holding the create form
            // while the first message is fetched, uploaded and accepted.
            if (scope === workspaceRef.current) {
                setSelected(receipt.conversationId);
                setCreating(false);
                setRefreshVersion(value => value + 1);
            }
            try {
                const created = await client.getJson<ConversationView>(route(scope, receipt.conversationId));
                const attachmentIds = files.length ? await uploadDraftAttachments(client, created, files, request.initialRequestId) : [];
                await client.postJson<Receipt>(route(scope, receipt.conversationId, "/commands"), { schemaVersion: 1, clientId: "desktop", requestId: request.initialRequestId, workspaceId: scope, conversationId: receipt.conversationId, command: initialConversationCommand(created, initialText, attachmentIds) });
                createRequest.current = undefined;
            }
            catch (failure) {
                // The conversation is open, so report the unfinished first message there and let the
                // person send it again, rather than losing the error with the create form.
                if (scope === workspaceRef.current) setError(`会话已创建，但首条消息未发送：${conversationErrorMessage(failure)}`);
            }
            setRefreshVersion(value => value + 1);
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
            const active = current.executions?.filter(e => e.state === "active").length ?? 0, waiting = current.executions?.filter(e => ["paused", "waiting"].includes(e.state)).length ?? 0;
            setLocalProgress(`${active} 条请求执行中，${waiting} 条等待继续；${current.transport?.queue.frozen ? "会话队列冻结" : "按成员独立派发"}。`);
            setDrafts(value => ({ ...value, [key]: "" }));
            return;
        }
        const digest = JSON.stringify(result.command), previous = requestIds.current.get(key), requestId = previous?.digest === digest ? previous.requestId : crypto.randomUUID();
        requestIds.current.set(key, { digest, requestId });
        setBusy(true);
        setError(undefined);
        try {
            await client.postJson<Receipt>(route(workspaceId, selected, "/commands"), { schemaVersion: 1, clientId: "desktop", requestId, workspaceId, conversationId: selected, ...(["intent.submit", "send"].includes(result.command.kind) ? {} : { expectedRevision: current.revision }), command: result.command });
            requestIds.current.delete(key);
            setDrafts(value => value[key]?.trim() === text ? { ...value, [key]: "" } : value);
            const attachmentIds = "attachmentIds" in result.command ? result.command.attachmentIds ?? [] : [];
            const sentOptions = composerOptions[key];
            setComposerOptions(value => {
                const before = value[key] ?? { attachmentIds: [] };
                return { ...value, [key]: { ...before, attachmentIds: before.attachmentIds.filter(id => !attachmentIds.includes(id)),
                    ...(before.coordinatorParticipantId === sentOptions?.coordinatorParticipantId ? { coordinatorParticipantId: undefined } : {}),
                    ...(before.mentionIds === sentOptions?.mentionIds ? { mentionIds: undefined } : {}) } };
            });
            if (selectedRef.current === key) {
                setMessageScrollVersion(value => value + 1);
                setRefreshVersion(value => value + 1);
            }
        }
        catch (failure) {
            if (selectedRef.current === key) {
                setError(conversationErrorMessage(failure));
                setRefreshVersion(value => value + 1);
            }
        }
        finally {
            setBusy(false);
        }
    };
    // Records stay mounted and cached while another page is shown, so switching pages restores the last list state.
    // Keep their loading errors separate from the conversation error so a late response cannot overwrite another page.
    const recordsRequest = useRef(0);
    const recordsInFlight = useRef<{ token: object; promise: Promise<void>; mode: "show" | "refresh" } | null>(null);
    const markActivitySeen = (seen: number | undefined) => {
        if (seen === undefined) return;
        setActivitySeenMs(current => typeof current === "number" && current >= seen ? current : seen);
        if (isDesktopPreferencesAvailable()) void saveActivitySeenMs(seen).catch(() => {});
        else writeActivitySeenMs(seen);
    };
    const loadRecords = (mode: "show" | "refresh"): Promise<void> => {
        const currentInflight = recordsInFlight.current;
        if (currentInflight && !(mode === "show" && currentInflight.mode === "refresh")) return currentInflight.promise;
        const request = ++recordsRequest.current;
        const token = {};
        if (mode === "show") { setRecordsError(undefined); setRecords([]); }
        setRecordsLoading(true);
        const promise = (async () => {
            try {
                const listed = await loadAllActivityRecords(client);
                // Records name their workspace when the runtime provides it; older runtimes only send the id,
                // so fill the label and path from the workspace registry this window already reads.
                const next = listed.map(record => {
                    if (record.workspaceLabel && record.workspacePath) return record;
                    const workspace = workspaces.find(item => item.id === record.workspaceId);
                    return workspace ? { ...record, workspaceLabel: record.workspaceLabel ?? workspace.label, workspacePath: record.workspacePath ?? workspace.path } : record;
                });
                if (request === recordsRequest.current) {
                    setRecords(next); setRecordsError(undefined);
                    const latest = latestActivityTimestamp(next);
                    if (latest !== undefined) setLatestActivityMs(previous => previous === undefined ? latest : Math.max(previous, latest));
                    markActivitySeen(latest);
                }
            }
            catch (failure) {
                if (request === recordsRequest.current) setRecordsError(errorText(failure));
            }
            finally {
                if (recordsInFlight.current?.token === token) {
                    recordsInFlight.current = null;
                    if (request === recordsRequest.current) setRecordsLoading(false);
                }
            }
        })();
        recordsInFlight.current = { token, promise, mode };
        return promise;
    };
    const showRecords = () => loadRecords("show");
    const refreshRecords = () => loadRecords("refresh");
    const loadEvidence = useCallback(async (id: string) => {
        const pending = pendingReceipts.current;
        if (pending.has(id)) return;
        pending.add(id);
        let result: MessageEvidence | string;
        try {
            result = await client.getJson<MessageEvidence>(route(workspaceId, selected, "/messages/" + encodeURIComponent(id) + "/evidence"));
        } catch (failure) {
            result = errorText(failure);
        } finally { pending.delete(id); }
        if (pending === pendingReceipts.current && selectedRef.current === draftKey) setReceipts(previous => new Map(previous).set(id, result));
    }, [client, workspaceId, selected, draftKey]);
    const perform = async (command: ConversationCommand, revision = current?.revision, requestId: string = crypto.randomUUID()) => {
        if (!current)
            return;
        const key = draftKey;
        try {
            const commandsRoute = route(workspaceId, selected, "/commands"), conversationRoute = route(workspaceId, selected);
            const envelope = { schemaVersion: 1, clientId: "desktop", requestId, workspaceId, conversationId: selected,
              // An answer targets one confirmation by id; the conversation keeps changing while members run.
              expectedRevision: command.kind === "approval.answer" || command.kind === "question.answer" ? undefined : revision, command };
            const receipt = command.kind === "pause" || command.kind === "resume"
                ? await submitConversationControl(client, commandsRoute, conversationRoute, { ...envelope, expectedRevision: revision ?? current.revision, command },
                    view => conversationControlSettled(view, command, current))
                : await client.postJson<Receipt>(commandsRoute, envelope);
            if ((command.kind === "permission.set" || command.kind === "attachment.remove") && receipt && selectedRef.current === key) {
                setCurrent(value => value?.id === selected && value.workspaceId === workspaceId && value.revision <= receipt.revision
                    ? { ...value, revision: receipt.revision, ...(command.kind === "permission.set" ? { permissionMode: command.permissionMode } : { attachments: value.attachments?.filter(attachment => attachment.id !== command.attachmentId) }) } : value);
            }
        }
        catch (failure) { if (selectedRef.current === key) setRefreshVersion(value => value + 1); throw failure; }
        if (selectedRef.current === key)
            setRefreshVersion(value => value + 1);
    };
    const changeCoordination = async (enabled: boolean) => {
        if (!current || busy) return false;
        const key = draftKey;
        setBusy(true);
        try {
            const receipt = await client.postJson<Receipt>(route(workspaceId, selected, "/commands"), { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId, conversationId: selected, expectedRevision: current.revision, command: { kind: "coordination.set", enabled } });
            if (selectedRef.current === key) setCurrent(value => value && value.id === selected && value.revision <= receipt.revision ? { ...value, revision: receipt.revision, primaryCoordination: enabled } : value);
            return true;
        } catch (failure) {
            if (selectedRef.current === key) setError(conversationErrorMessage(failure));
            return false;
        } finally {
            setBusy(false);
            if (selectedRef.current === key) setRefreshVersion(value => value + 1);
        }
    };
    const changeAutoParticipation = async (enabled: boolean) => {
        if (!current || busy) return false;
        const key = draftKey;
        setBusy(true);
        try {
            const receipt = await client.postJson<Receipt>(route(workspaceId, selected, "/commands"), { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId, conversationId: selected, expectedRevision: current.revision, command: { kind: "participation.set", enabled } });
            if (selectedRef.current === key) setCurrent(value => value && value.id === selected && value.revision <= receipt.revision ? { ...value, revision: receipt.revision, coordinatorAutoParticipation: enabled } : value);
            return true;
        } catch (failure) {
            if (selectedRef.current === key) setError(conversationErrorMessage(failure));
            return false;
        } finally {
            setBusy(false);
            if (selectedRef.current === key) setRefreshVersion(value => value + 1);
        }
    };
    const loadEarlier = async () => {
        if (!page?.hasMore || earlierRequest.current?.before === page.nextBefore) return;
        const request = { before: page.nextBefore };
        earlierRequest.current = request;
        const isCurrent = () => selectedRef.current === draftKey && earlierRequest.current === request;
        try {
            const { history } = await readChatHistory(client, workspaceId, selected, isCurrent, request);
            if (isCurrent()) {
                setPage(value => value ? mergeTimelinePages(history, value) : history);
                setHistoryError(undefined);
            }
        } catch (failure) {
            if (isCurrent()) {
                earlierRequest.current = undefined;
                setHistoryError(`较早消息加载失败，请再向上滚动重试。${conversationErrorMessage(failure)}`);
            }
        }
    };
    const resumeAfterOpen = () => setRefreshVersion(value => value + 1);
    const openAgents = () => { setSettingsInitialTab("agents"); setSettings(true); setRecordsOpen(false); setInvite(false); };
    const reconnecting = isRuntimeConnectionError(error);
    // An empty workspace view has nothing to show, so the create form is the default surface.
    const homeActive = !recordsOpen && !settings;
    const createView = <NewConversation active={homeActive} onOpenWorkspace={registerWorkspace} onManageAgents={openAgents} tools={tools} client={client} busy={busy} workspaces={workspaces} workspaceId={workspaceId} onWorkspace={id => { setWorkspaceId(id); setSelected(""); }} onCreate={create}/>;
    const previousRecordsTab = useRef<RecordsTab>("history");
    const changeRecordsTab = (next: RecordsTab) => {
        previousRecordsTab.current = recordsTab;
        setRecordsTab(next);
    };
    const recordsModeTabs = <RecordModeTabs value={recordsTab} initialTab={previousRecordsTab.current} onChange={changeRecordsTab}/>;
    const macTitlebar = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window && window.navigator.platform.startsWith("Mac");
    const compactTitlebar = macTitlebar && !recordsOpen && !settings;
    const topbarTitle = current && !creating ? current.title : "新会话";
    const tocItems = useMemo(() => current && page ? conversationTocItems(current, page.entries, page.messages) : [], [current, page]);
    const revisionStatus = current?.messageRevisionStatus;
    const continueAnchor = revisionStatus?.continueMessageId;
    const hasStatusProjection = revisionStatus?.continueMessageId !== undefined || revisionStatus?.resumeTargets !== undefined;
    const continueTarget = revisionStatus?.resumeTargets?.find(target => target.rootMessageId === continueAnchor);
    const legacyContinueAnchor = !hasStatusProjection ? page?.messages.find(message => !message.senderParticipantId && !message.internal && !message.supersededBy
      && (message.status === "queued" || current?.executions?.some(execution => execution.state === "paused" && execution.rootMessageId === message.id)))?.id : undefined;
    const visibleContinue = !!page && !!current && current.state === "paused" && (continueAnchor ? timelineContinueVisible(page, current, continueAnchor, defaultReplyFolded) : !!legacyContinueAnchor);
    const showContinueFallback = !!page && !!current && current.state === "paused" && !visibleContinue
      && (!!continueAnchor || !hasStatusProjection && !!legacyContinueAnchor);
    const showQueueRestore = !!page && !!current && current.state === "paused" && !continueAnchor && !showContinueFallback
      && (revisionStatus?.resumeQueue?.count ?? 0) > 0;
    const homeView = creating ? createView
                : current ? <ReplyFocusProvider key={draftKey}><ReplyDisplayPreference key={draftKey}><Stack className="workspace-conversation">
        <ConversationHeader onCommand={perform} key={`header:${draftKey}`} infoOpen={compactTitlebar ? infoOpen : undefined} onInfoOpenChange={compactTitlebar ? setInfoOpen : undefined} hideInfoTrigger={compactTitlebar} conversation={current} workspace={workspaces.find(w => w.id === current.workspaceId)} tools={tools} reconnecting={reconnecting} client={client} onAttachment={openAttachment} busy={busy} onInvite={() => setInvite(true)}>
          <MemberActions conversation={current} client={client} onCommand={perform}/>
        </ConversationHeader>
        <ConversationQueueNotice conversation={current} reconnecting={reconnecting} continueBusy={busy}
          showContinue={showContinueFallback}
          continueTarget={continueTarget ? { sequence: continueTarget.sequence, preview: continueTarget.preview } : undefined}
          showQueue={showQueueRestore} queueCount={revisionStatus?.resumeQueue?.count ?? 0}
          onContinue={() => perform({ kind: "resume" })}
          onResumeQueue={() => perform({ kind: "resume", target: { kind: "queue" } })}/>
        <ActivePermissionNotice conversation={current} disabled={reconnecting || busy} onCommand={perform}/>
        {historyError && <ConversationErrorNotice message={historyError}/>}
        {!page ? <ConversationLoadingBody reconnecting={reconnecting} error={error}/> : <ConversationScrollArea key={`messages:${draftKey}`} tocItems={tocItems} messageIds={[...(page?.entries ?? []).map(entry => entry.type === "message" ? entry.message.id : `system:${entry.event.sequence}`), ...(reconnecting ? ["connection-note"] : []), ...(current.approvals ?? []).filter(a => a.state === "pending").map(a => `approval:${a.id}`), ...(current.questions ?? []).filter(q => q.state === "pending").map(q => `question:${q.id}`)]} followVersion={messageScrollVersion} onEarlier={page?.hasMore ? loadEarlier : undefined}><ConversationTimeline reconnecting={reconnecting} conversation={current} onFileLink={openWorkspaceFileLink} thumbnail={attachmentId => client.getJson<{ mimeType: string; data: string }>(`/api/v1/conversations/${encodeURIComponent(current.id)}/files?workspaceId=${encodeURIComponent(current.workspaceId)}&operation=thumbnail&attachmentId=${encodeURIComponent(attachmentId)}`)} messages={page?.messages ?? []} onEdit={message => { if (busy || composerUploading) { setError("请先等待当前发送或附件上传完成，再修改消息。"); return; } setRevisionDrafts(value => ({ ...value, [draftKey]: value[draftKey] ?? { message, text: message.text, options: revisionDraftOptions(message),
      semanticSnapshot: { revision: current.revision, primaryRevision: current.primaryRevision, primaryParticipantId: current.primaryParticipantId,
        primaryCoordination: current.primaryCoordination === true, coordinatorAutoParticipation: current.coordinatorAutoParticipation === true,
        confirmChanges: current.confirmChanges === true, commandNetwork: current.commandNetwork === true }, impact: revisionImpact(current, message) } })); }} onQueueEdit={message => { if (busy || composerUploading) return;
          if (!page || page.revision !== current.revision) { setRefreshVersion(value => value + 1); setError("排队消息状态已更新，请核对最新正文后再修改。"); return; }
          const latest = current.transport?.messages.find(item => item.id === message.id);
          if (!latest || latest.text !== message.text || (latest.messageRevision ?? 0) !== (message.messageRevision ?? 0)) { setRefreshVersion(value => value + 1); setError("排队消息已被修改，请核对最新正文后再编辑。"); return; }
          setQueueEditDraft({ message: latest, text: latest.text, revision: current.revision }); }} entries={page?.entries} onCommand={perform} onChoice={message => { const work = current.work?.find(w => w.goal.id === message.intentProposal?.targetWorkItemId); if (!work)
                    return; setControlTarget({ workspaceId, conversationId: selected, revision: current.revision, title: work.goal.title, action: message.intentProposal?.action === "work.accept" ? "accept" : "cancel", resultText: page?.messages.find(m => m.id === work.resultMessageId)?.text, command: { kind: "intent.resolve", messageId: message.id, decision: "confirm_control", expectedWorkRevision: work.goal.revision, expectedAuthorityRevision: work.authority.authorityRevision, ...(message.intentProposal?.action === "work.accept" ? { expectedResultRevision: work.resultRevision } : {}) } }); }} onEvidence={loadEvidence} receipts={receipts} onSelectReceipt={setSelectedReceiptId} onRecovery={() => { setSettings(false); setRecordsTab("recovery"); setRecordsOpen(true); void showRecords(); }} onAttachment={openAttachment}/>
            {reconnecting && <TimelineConnectionNote error={error}/>}
            {current.workspaceId === workspaceId && current.id === selected && <ConversationReadMarker key={conversationDraftKey(workspaceId, selected)} client={client} workspaceId={workspaceId} conversationId={selected} sequence={page.messages.at(-1)?.sequence ?? 0}/>}
        </ConversationScrollArea>}
        {localProgress && <Alert color="blue">{localProgress}</Alert>}
        {revisionDrafts[draftKey] ? <MessageRevisionComposer active={homeActive} onCoordinationChange={changeCoordination} onAutoParticipationChange={changeAutoParticipation} updatingCoordination={busy} key={`revision:${draftKey}:${revisionDrafts[draftKey]!.message.id}`} client={client} conversation={current} draft={revisionDrafts[draftKey]!} onDraft={draft => setRevisionDrafts(value => value[draftKey]?.message.id === draft.message.id ? { ...value, [draftKey]: draft } : value)} onCancel={() => setRevisionDrafts(value => ({ ...value, [draftKey]: undefined }))} onDone={() => { setRevisionDrafts(value => ({ ...value, [draftKey]: undefined })); setRefreshVersion(value => value + 1); setMessageScrollVersion(value => value + 1); }} onRefresh={() => setRefreshVersion(value => value + 1)}/> : <ConversationComposer active={homeActive} onPermissionCommand={perform} key={draftKey} client={client} conversation={current} text={drafts[draftKey] ?? ""} onText={text => setDrafts(value => ({ ...value, [draftKey]: text }))} options={composerOptions[draftKey] ?? { attachmentIds: [] }} onOptions={options => setComposerOptions(value => ({ ...value, [draftKey]: { ...(value[draftKey] ?? { attachmentIds: [] }), ...options } }))} busy={busy} onUploadBusy={setComposerUploading} onCoordinationChange={changeCoordination} onAutoParticipationChange={changeAutoParticipation} onControl={kind => perform({ kind })} reconnecting={reconnecting} retryMessageId={selectedReceipt && typeof selectedReceipt !== "string" && selectedReceipt.canRetry && selectedReceipt.nextAction !== "check_binding" ? selectedReceipt.messageId : undefined} onSubmit={send}/>}
      </Stack></ReplyDisplayPreference></ReplyFocusProvider> : selected ? <ConversationPending title={conversations.find(item => item.id === selected && item.workspaceId === workspaceId)?.title} reconnecting={reconnecting} error={error}/> : createView;
    if (!connectedOnce && (!error || reconnecting)) {
        return <WorkspaceStartupScreen reconnecting={!!error} macTitlebar={macTitlebar} />;
    }
    return <><DesktopQuitDialog /><ConversationQuitDialog /><WorkspaceView topbarTitle={topbarTitle} topbarInfo={compactTitlebar && !!current && current.state !== "deleted"} onOpenInfo={() => setInfoOpen(true)} workspaces={workspaces.filter(w => openedWorkspaces?.has(w.id))} recordsUpdateAvailable={activityUpdatePending(latestActivityMs, activitySeenMs)} settingsUpdateAvailable={settingsUpdateAvailable || !!initialCli?.installations.some(row => row.update_available)} workspaceId={workspaceId} conversations={conversations} unread={unread} tools={tools} selected={selected} recordsOpen={recordsOpen} settingsOpen={settings} onWorkspace={id => { setWorkspaceId(id); setCreating(false); }} onDeleteConversation={target => setDeleteTarget({ workspaceId: target.workspaceId, conversationId: target.id, title: target.title })} onRemoveWorkspace={target => setRemoveTarget({ id: target.id, label: target.label, path: target.path })} onSelect={(id, scope) => { resumeAfterOpen(); markWorkspaceOpened(scope ?? workspaceId); if (scope)
        setWorkspaceId(scope); setSelected(id); setCreating(false); setSettings(false); setRecordsOpen(false);
        window.dispatchEvent(new CustomEvent("agentmesh:conversation-opened", { detail: { workspaceId: scope ?? workspaceId, conversationId: id } })); }} onCreate={scope => void startCreate(scope)} onHome={() => { setRecordsOpen(false); setSettings(false); }} onRecords={() => { setSettings(false); if (recordsOpen) { if (recordsTab === "history") void refreshRecords(); return; } setRecordsOpen(true); void (records === undefined ? showRecords() : refreshRecords()); }} onSettings={() => { if (settings) setSettings(false); else { setSettingsInitialTab("general"); setSettings(true); } setRecordsOpen(false); }} busy={busy} error={error} inlineConnection={!settings && !recordsOpen && !creating && !!selected} panelFocus={attachmentFocus} panelKey={current && !creating ? JSON.stringify([current.workspaceId, current.id, current.executionRootId]) : undefined} panelReserved={!creating && !current && !!selected && !error} panel={!creating && current ? (onOpenFile, active) => <WorkspaceFilesPanel client={client} conversation={current} active={active} connectionVersion={connectionVersion} onConnectionError={failure => { interrupted.current = true; setError(errorText(failure)); }} focusAttachment={attachmentFocus} focusPath={workspaceFileFocus} onAttachmentOpened={() => setAttachmentFocus(undefined)} onOpenFile={onOpenFile} onReference={id => { setComposerOptions(value => { const before = value[draftKey] ?? { attachmentIds: [] }; return { ...value, [draftKey]: { ...before, attachmentIds: [...new Set([...before.attachmentIds, id])] } }; }); setRefreshVersion(v => v + 1); }}/> : undefined}>
      <div className="workspace-page-panel" hidden={recordsOpen || settings}>{homeView}</div>
      {(recordsOpen || records !== undefined) && <div className="workspace-page-panel" hidden={!recordsOpen || settings}><div className="workspace-record-page">{recordsTab === "recovery" ? <RecoveryCenter client={client} modeTabs={recordsModeTabs} visible={recordsOpen && !settings && recordsTab === "recovery"}/> : <WorkspaceActivityRecords modeTabs={recordsModeTabs} loading={recordsLoading && !records?.length} error={recordsError} onRefresh={refreshRecords} client={client} records={records ?? []} onDeleted={deleted => { setRecords(current => current?.filter(item => !(item.id === deleted.id && item.kind === deleted.kind && item.workspaceId === deleted.workspaceId))); }} onOpenConversation={(workspaceId, conversationId) => { resumeAfterOpen(); markWorkspaceOpened(workspaceId); setWorkspaceId(workspaceId); setSelected(conversationId); setRecordsOpen(false); }}/>}</div></div>}
      {settings && <div className="workspace-page-frame workspace-settings-frame"><WorkspaceSettingsView key={settingsInitialTab} client={client} initialCli={initialCli} initialTab={settingsInitialTab} onCliReport={setInitialCli} onUpdateAvailableChange={setSettingsUpdateAvailable}/></div>}
  </WorkspaceView>
    <InviteMember opened={invite && !!current} client={client} workspaceId={workspaceId} conversation={current} onClose={() => setInvite(false)} onDone={() => { setInvite(false); setRefreshVersion(value => value + 1); }} onManageAgents={openAgents}/>
    {deleteTarget && <DeleteConversationDialog key={conversationDraftKey(deleteTarget.workspaceId, deleteTarget.conversationId)} client={client} target={deleteTarget} onClose={() => setDeleteTarget(undefined)} onResult={receipt => {
                const target = deleteTarget;
                if (receipt.controlState === "deleted") {
                  setConversations(values => values.filter(value => value.id !== target.conversationId || value.workspaceId !== target.workspaceId));
                  snapshots.current.delete(conversationDraftKey(target.workspaceId, target.conversationId));
                  if (selectedRef.current === conversationDraftKey(target.workspaceId, target.conversationId)) {
                    setSelected("");
                    setCurrent(undefined);
                    setPage(undefined);
                    setAttachmentFocus(undefined);
                  }
                }
                setRefreshVersion(value => value + 1);
            }}/>}
    {removeTarget && <RemoveWorkspaceDialog key={removeTarget.id} client={client} target={removeTarget} onClose={() => setRemoveTarget(undefined)} onRemoved={() => setWorkspaces(ws => ws.filter(w => w.id !== removeTarget.id))}/>}
    <Modal centered size={controlTarget?.action === "accept" ? "var(--studio-dialog-form)" : "var(--studio-dialog-confirm)"} opened={!!controlTarget} onClose={() => setControlTarget(undefined)} title={controlTarget?.action === "accept" ? "确认采纳成果" : "确认取消工作"}><Stack><Text>{controlTarget?.action === "accept" ? `采纳"${controlTarget.title}"的以下已提交成果；版本变化会拒绝本次确认。` : `取消"${controlTarget?.title}"。活动回合停止并核对后才记为取消，已有成果和文件保留。`}</Text>{controlTarget?.action === "accept" && <Text style={{ whiteSpace: "pre-wrap", maxHeight: 300, overflow: "auto" }}>{controlTarget.resultText ?? "成果消息尚未载入，请先读取对应历史消息再采纳。"}</Text>}<Group justify="flex-end"><Button variant="default" onClick={() => setControlTarget(undefined)}>保留工作</Button><Button color={controlTarget?.action === "accept" ? "blue" : "red"} disabled={busy || controlTarget?.action === "accept" && !controlTarget.resultText} onClick={() => {
            if (!controlTarget)
                return;
            const target = controlTarget;
            setBusy(true);
            setError(undefined);
            void client.postJson<Receipt>(route(target.workspaceId, target.conversationId, "/commands"), { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId: target.workspaceId, conversationId: target.conversationId, expectedRevision: target.revision, command: target.command })
                .then(() => { setControlTarget(undefined); if (selectedRef.current === conversationDraftKey(target.workspaceId, target.conversationId))
                setRefreshVersion(value => value + 1); })
                .catch(failure => { setControlTarget(undefined); setError(conversationErrorMessage(failure)); }).finally(() => setBusy(false));
        }}>{controlTarget?.action === "accept" ? "确认采纳此成果" : "确认取消此工作"}</Button></Group></Stack></Modal>
    {queueEditDraft && <Modal centered size="var(--studio-dialog-form)" opened onClose={() => !busy && setQueueEditDraft(undefined)} title="修改排队消息"><Stack>
      <Text size="sm" c="dimmed">修改只更新这条未消费消息的正文，保留原消息 ID、队列位置、接收成员和附件。</Text>
      <Textarea aria-label="排队消息正文" minRows={5} autosize maxRows={14} value={queueEditDraft.text} onChange={event => setQueueEditDraft({ ...queueEditDraft, text: event.currentTarget.value })}/>
      <Group justify="flex-end"><Button variant="default" disabled={busy} onClick={() => setQueueEditDraft(undefined)}>取消</Button><Button loading={busy} disabled={!queueEditDraft.text.trim()} onClick={() => {
        const draft = queueEditDraft; setBusy(true); setError(undefined);
        void perform({ kind: "message.edit", messageId: draft.message.id, text: draft.text.trim() }, draft.revision).then(() => setQueueEditDraft(undefined))
          .catch(failure => setError(conversationErrorMessage(failure))).finally(() => setBusy(false));
      }}>保存修改</Button></Group>
    </Stack></Modal>}
  </>;
}
export function WorkspaceView({ workspaces, workspaceId, conversations, unread, selected, onSelect, onDeleteConversation, onRemoveWorkspace, onCreate, onHome, onRecords, onSettings, recordsOpen, settingsOpen, recordsUpdateAvailable = false, settingsUpdateAvailable, busy, error, inlineConnection, children, panel, panelReserved, panelKey, panelFocus, toolbarAction, topbarTitle, topbarInfo, onOpenInfo }: {
    /** Which full-page view the rail highlights. */
    recordsOpen?: boolean; settingsOpen?: boolean;
    /** A newer Call/Run exists after the last time the person opened Records. */
    recordsUpdateAvailable?: boolean;
    /** An available Desktop or npm CLI update is waiting in Settings → About. */
    settingsUpdateAvailable?: boolean;
    /** The conversation pane shows the reconnect notice in its own timeline. */
    inlineConnection?: boolean;
    unread?: ReadonlyMap<string, number>;
    workspaces: WorkspaceMeta[];
    workspaceId?: string;
    conversations: SidebarConversation[];
    tools: ToolOption[];
    selected?: string;
    onWorkspace?: (id: string) => void;
    onSelect: (id: string, workspaceId?: string) => void;
    onDeleteConversation?: (conversation: SidebarConversation) => void;
    onRemoveWorkspace?: (workspace: WorkspaceMeta) => void;
    onCreate: (workspaceId?: string) => void;
    /** Returns from a full-page view to the conversation/home view. */
    onHome?: () => void;
    onRecords?: () => void;
    onSettings?: () => void;
    busy?: boolean;
    error?: string;
    children?: React.ReactNode;
    panel?: React.ReactNode | ((onOpenFile: (tab: WorkspaceFilePreviewTab) => void, active: boolean) => React.ReactNode);
    /** Keep the file panel column while a selected conversation has not loaded yet, so the conversation never resizes when it arrives. */
    panelReserved?: boolean;
    panelKey?: string;
    panelFocus?: { id: string };
    /** A page-owned toggle shown at the toolbar's right edge, such as the record detail panel. */
    toolbarAction?: React.ReactNode;
    topbarTitle?: string;
    topbarInfo?: boolean;
    onOpenInfo?: () => void;
}) {
    const [preferences] = useState(readWorkspaceLayoutPreferences);
    const navigationId = useId();
    const [right, setRight] = useState(() => typeof window === "undefined" || !window.matchMedia('(max-width: 999px)').matches);
    const [navigationWidth, setNavigationWidth] = useSidebarWidth();
    const [width, setWidth] = useState(preferences.filesWidth), [previewWidth, setPreviewWidth] = useState(preferences.previewWidth);
    const [paneViewportWidth, setPaneViewportWidth] = useState(1600);
    const [resizingNavigation, setResizingNavigation] = useState(false), [resizingFiles, setResizingFiles] = useState(false), [resizingPreview, setResizingPreview] = useState(false);
    const [previewTabs, setPreviewTabs] = useState<WorkspaceFilePreviewTab[]>([]), [activePreviewKey, setActivePreviewKey] = useState<string>(), [previewOpen, setPreviewOpen] = useState(false);
    const clientRef = useRef<HTMLElement>(null), fileTrigger = useRef<HTMLButtonElement>(null);
    const navigationResizeOrigin = useRef<{ x: number; width: number } | undefined>(undefined), fileResizeOrigin = useRef<{ x: number; width: number } | undefined>(undefined), previewResizeOrigin = useRef<{ x: number; width: number } | undefined>(undefined);
    useEffect(() => {
        writeWorkspaceLayoutPreferences({ navigationClosed: false, navigationWidth, filesWidth: width, previewWidth });
    }, [navigationWidth, width, previewWidth]);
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
    useLayoutEffect(() => { setPreviewTabs([]); setActivePreviewKey(undefined); setPreviewOpen(false); }, [panelKey]);
    const openFile = useCallback((tab: WorkspaceFilePreviewTab) => {
        setPreviewTabs(current => current.some(value => value.key === tab.key) ? current.map(value => value.key === tab.key ? tab : value) : [...current, tab]);
        setActivePreviewKey(tab.key);
        setPreviewOpen(true);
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
    /** 运行记录和设置是整页视图，没有会话可对照，文件面板随之收起。 */
    const fullPage = !!recordsOpen || !!settingsOpen;
    const panelContent = typeof panel === 'function' ? panel(openFile, !fullPage && right) : panel;
    // The conversation list belongs to the home view only; full pages use the whole width.
    const showNavigation = !fullPage;
    const treeOpen = (!!panelContent || !!panelReserved) && !fullPage && right, previewVisible = !!panelContent && !fullPage && previewOpen && !!activePreview;
    const fitted = fitWorkspacePaneWidths({ navigationWidth, previewWidth, filesWidth: width }, { navigation: showNavigation, preview: previewVisible, files: treeOpen }, paneViewportWidth);
    const columns = [
        ...(showNavigation ? [`${fitted.navigationWidth}px`] : []),
        'minmax(0,1fr)',
        ...(previewVisible ? [`${fitted.previewWidth}px`] : []),
        ...(treeOpen ? [`${fitted.filesWidth}px`] : []),
    ].join(' ');
    const mainColumn = showNavigation ? 2 : 1;
    const previewColumn = previewVisible ? mainColumn + 1 : undefined;
    const filesColumn = treeOpen ? mainColumn + (previewVisible ? 2 : 1) : undefined;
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
    const macTitlebar = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window && window.navigator.platform.startsWith("Mac");
    const compactTitlebar = macTitlebar && !fullPage;
    const toggleFilesPanel = () => setRight(value => !value);
    const togglePreview = () => { if (activePreview) setPreviewOpen(value => !value); };
    const hasUnread = Array.from(unread?.values() ?? []).some(count => count > 0);
    const fileToggle = !!panelContent && !fullPage ? (compactTitlebar
        ? <button type="button" ref={fileTrigger} className="workspace-topbar-action workspace-topbar-icon" aria-label={treeOpen ? "收起文件目录" : "展开文件目录"} title={treeOpen ? "收起文件目录" : "展开文件目录"} aria-expanded={treeOpen} onClick={toggleFilesPanel}><FilesPanelIcon/></button>
        : <Button ref={fileTrigger} className="workspace-toolbar-panel" size="compact-xs" variant="subtle" aria-label={treeOpen ? "收起文件目录" : "展开文件目录"} title={treeOpen ? "收起文件目录" : "展开文件目录"} aria-expanded={treeOpen} onClick={toggleFilesPanel}><FilesPanelIcon/></Button>) : null;
    const previewToggle = !!panelContent && !fullPage ? (compactTitlebar
        ? <button type="button" className="workspace-topbar-action workspace-topbar-icon" aria-label={previewVisible ? "收起文件预览" : "展开文件预览"} title={!activePreview ? "打开文件后可以显示预览" : previewVisible ? "收起文件预览" : "展开文件预览"} aria-expanded={previewVisible} disabled={!activePreview} onClick={togglePreview}><PreviewIcon/></button>
        : <Button className="workspace-toolbar-panel" size="compact-xs" variant="subtle" aria-label={previewVisible ? "收起文件预览" : "展开文件预览"} title={!activePreview ? "打开文件后可以显示预览" : previewVisible ? "收起文件预览" : "展开文件预览"} aria-expanded={previewVisible} disabled={!activePreview} onClick={togglePreview}><PreviewIcon/></Button>) : null;
    const previewHeaderAction = compactTitlebar && previewVisible
        ? <div className="workspace-file-header-actions">{previewToggle}{!treeOpen && fileToggle}</div>
        : null;
    const panelWithHeader = compactTitlebar && treeOpen && isValidElement(panelContent)
        ? cloneElement(panelContent as React.ReactElement<{ headerAction?: React.ReactNode }>, { headerAction: fileToggle })
        : panelContent;
    return <div className={`workspace-app${compactTitlebar ? " is-compact-titlebar" : ""}`} data-mac-titlebar={macTitlebar || undefined} data-tauri-drag-region={macTitlebar || undefined}>
        {!macTitlebar && (fileToggle || previewToggle || toolbarAction) && <div className="workspace-toolbar">
            {previewToggle}
            {fileToggle}
            {toolbarAction}
        </div>}
        <div className="workspace-body">
        <nav className="workspace-rail" aria-label="应用入口">
            <div className="workspace-rail-top">
                <button type="button" aria-label="首页" title="首页" aria-pressed={!fullPage} onClick={onHome}><HomeIcon/>{hasUnread && <UnreadDot/>}</button>
                <button type="button" aria-label="运行记录" title="运行记录" aria-pressed={!!recordsOpen} disabled={busy} onClick={onRecords}><RecordsIcon/>{recordsUpdateAvailable && <span className="workspace-rail-record-dot" role="img" aria-label="有新的运行记录"/>}</button>
                <button type="button" aria-label="设置与使用手册" title="设置与使用手册" aria-pressed={!!settingsOpen} onClick={onSettings}><SettingsIcon/>{settingsUpdateAvailable && <span className="workspace-rail-update-dot" role="img" aria-label="有可用更新"/>}</button>
            </div>
        </nav>
        <main ref={clientRef} className={`workspace-client${resizingNavigation || resizingFiles || resizingPreview ? ' is-resizing-files' : ''}${treeOpen || previewVisible ? ' has-side-panel' : ''}`} style={{ gridTemplateColumns: columns }} data-studio-section="workspace-client" data-compact-titlebar={compactTitlebar || undefined}>
            {compactTitlebar && <header className="workspace-topbar workspace-topbar-conversation" style={{ gridColumn: mainColumn, gridRow: 1 }} data-tauri-drag-region>
                <span className="workspace-topbar-title" data-tauri-drag-region>{topbarTitle ?? "新会话"}</span>
                {topbarInfo && <button type="button" className="workspace-topbar-action" aria-haspopup="dialog" onClick={onOpenInfo}>会话信息</button>}
                {!previewVisible && previewToggle}
                {!previewVisible && !treeOpen && fileToggle}
            </header>}

            <aside id={navigationId} className="workspace-navigation" style={compactTitlebar ? { gridColumn: 1, gridRow: "1 / -1" } : undefined} aria-label="会话栏" hidden={!showNavigation}><WorkspaceNavigation workspaces={workspaces} conversations={conversations} unread={unread} selected={fullPage ? undefined : selected} workspaceId={workspaceId} busy={busy} onDeleteConversation={onDeleteConversation} onRemoveWorkspace={onRemoveWorkspace} onSelect={(id, scope) => onSelect(id, scope)} onCreate={onCreate}/></aside>
            {showNavigation && <div className="workspace-file-resizer workspace-navigation-resizer" role="separator" tabIndex={0} style={{ position: "absolute", left: fitted.navigationWidth - WORKSPACE_RESIZER_WIDTH / 2, top: 0, bottom: 0, width: WORKSPACE_RESIZER_WIDTH }} aria-label="拖动调整工作空间导航宽度，双击恢复默认宽度" aria-orientation="vertical" aria-valuemin={NAVIGATION_MIN_WIDTH} aria-valuemax={NAVIGATION_MAX_WIDTH} aria-valuenow={fitted.navigationWidth} title={`拖动调整导航宽度，双击恢复 ${NAVIGATION_DEFAULT_WIDTH}px`} onPointerDown={event => beginResize(event, 'navigation')} onPointerMove={resizeNavigation} onPointerUp={event => stopResize(event, 'navigation')} onPointerCancel={event => stopResize(event, 'navigation')} onDoubleClick={() => setNavigationWidth(NAVIGATION_DEFAULT_WIDTH)} onKeyDown={resizeNavigationWithKeyboard}/>}
            <section className="workspace-main" style={compactTitlebar ? { gridColumn: mainColumn, gridRow: 2 } : undefined} aria-label="统一会话">{!fullPage && error && (isRuntimeConnectionError(error) ? !inlineConnection && <ConversationConnectionNote error={error}/> : <ConversationErrorNotice message={conversationErrorMessage(error)}/>)}{children}</section>
            {previewVisible && <div className="workspace-file-resizer" role="separator" tabIndex={0} style={{ position: "absolute", right: (treeOpen ? fitted.filesWidth : 0) + fitted.previewWidth - WORKSPACE_RESIZER_WIDTH / 2, top: 0, bottom: 0, width: WORKSPACE_RESIZER_WIDTH }} aria-label="拖动调整文件预览宽度，双击恢复默认宽度" aria-orientation="vertical" aria-valuemin={FILE_PREVIEW_MIN_WIDTH} aria-valuemax={FILE_PREVIEW_MAX_WIDTH} aria-valuenow={fitted.previewWidth} title={`拖动调整预览宽度，双击恢复 ${FILE_PREVIEW_DEFAULT_WIDTH}px`} onPointerDown={event => beginResize(event, 'preview')} onPointerMove={resizePreview} onPointerUp={event => stopResize(event, 'preview')} onPointerCancel={event => stopResize(event, 'preview')} onDoubleClick={() => setPreviewWidth(FILE_PREVIEW_DEFAULT_WIDTH)} onKeyDown={resizePreviewWithKeyboard}/>}
            {previewVisible && <WorkspaceFilePreview headerAction={previewHeaderAction} style={compactTitlebar ? { gridColumn: previewColumn, gridRow: "1 / -1" } : undefined} tabs={previewTabs} activeKey={activePreview?.key} onActivate={setActivePreviewKey} onClose={closePreviewTab} onCollapse={() => setPreviewOpen(false)}/>}
            {treeOpen && <div className="workspace-file-resizer" role="separator" tabIndex={0} style={{ position: "absolute", right: fitted.filesWidth - WORKSPACE_RESIZER_WIDTH / 2, top: 0, bottom: 0, width: WORKSPACE_RESIZER_WIDTH }} aria-label="拖动调整文件面板宽度，双击恢复默认宽度" aria-orientation="vertical" aria-valuemin={FILES_PANEL_MIN_WIDTH} aria-valuemax={FILES_PANEL_MAX_WIDTH} aria-valuenow={fitted.filesWidth} title={`拖动调整文件树宽度，双击恢复 ${FILES_PANEL_DEFAULT_WIDTH}px`} onPointerDown={event => beginResize(event, 'files')} onPointerMove={resizeFiles} onPointerUp={event => stopResize(event, 'files')} onPointerCancel={event => stopResize(event, 'files')} onDoubleClick={() => setWidth(FILES_PANEL_DEFAULT_WIDTH)} onKeyDown={resizeFilesWithKeyboard}/>}
            {(panelContent || panelReserved) && <aside className="workspace-files-panel" hidden={!treeOpen} style={treeOpen && compactTitlebar ? { gridColumn: filesColumn, gridRow: "1 / -1" } : undefined} aria-label="工作空间文件树" data-tauri-drag-region>{panelWithHeader}</aside>}
        </main>
        </div>
    </div>;
}
