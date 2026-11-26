import { Alert, Button, Loader, Stack, Text, TextInput } from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import type { ConversationView, ConversationCommand } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { clearWorkspaceFilePath, readWorkspaceFilePath, writeWorkspaceFilePath } from "./storage.js";
import type { WorkspaceFilePreviewData, WorkspaceFilePreviewTab } from "./WorkspaceFilePreview.js";
import { ChevronIcon, FileIcon, FolderIcon, SearchIcon } from "./WorkspaceIcons.js";
import { isRuntimeConnectionError } from "./connection.js";
import { conversationErrorMessage } from './errors.js';

type Entry = { path: string; name: string; kind: "file" | "directory"; size: number };
type Root = { rootId: string; path: string; kind: string; scopeRevision: number };

export function fileScopeChange(conversation: ConversationView, members: string[], scopePath: string, scopeKind: 'file' | 'directory', scopeAccess: 'read' | 'edit' | 'none') {
  const existing = conversation.fileScope?.grants ?? [];
  const next = existing.filter(g => !members.includes(g.participantId) || g.path !== scopePath || g.kind !== scopeKind).map(({ participantId, path, kind, access }) => ({ participantId, path, kind, access }));
  const shrinkingMembers = conversation.participants.filter(p => members.includes(p.id) && existing.some(g => g.participantId === p.id && g.path === scopePath && g.kind === scopeKind && (scopeAccess === 'none' || g.access === 'edit' && scopeAccess === 'read')));
  const command: Extract<ConversationCommand, { kind: 'files.configure' }> = {
    kind: 'files.configure', expectedScopeRevision: conversation.fileScope?.revision ?? 0,
    grants: [...next, ...(scopeAccess === 'none' ? [] : members.map(participantId => ({ participantId, path: scopePath, kind: scopeKind, access: scopeAccess })))],
    ...(shrinkingMembers.length ? { replaceSessions: shrinkingMembers.map(p => ({ participantId: p.id, expectedEpoch: p.sessionEpoch })) } : {}),
  };
  return { command, shrinkingMembers };
}

function previewTab(client: StudioApiClient, conversation: ConversationView, root: Root, preview: WorkspaceFilePreviewData, key: string, title: string, onReference: (id: string) => void): WorkspaceFilePreviewTab {
  const route = `/api/v1/conversations/${encodeURIComponent(conversation.id)}/files?workspaceId=${encodeURIComponent(conversation.workspaceId)}`;
  return {
    key, title, preview,
    ...(preview.size > 4 * 1024 * 1024 ? {} : { reference: async () => {
      const result = await client.postJson<{ attachment: { id: string } }>(route, {
        operation: "reference", requestId: crypto.randomUUID(), expectedRevision: conversation.revision,
        rootId: root.rootId, path: preview.path, expectedVersion: preview.version,
        permissions: [{ participantId: conversation.primaryParticipantId, access: "read" }],
      });
      onReference(result.attachment.id);
    } }),
    openExternal: async () => { await import("@tauri-apps/api/core").then(({ invoke }) => invoke("desktop_open_workspace_file", { path: root.path + "/" + preview.path })); },
  };
}

export function WorkspaceFilesPanel({ client, conversation, onOpenFile, onReference, focusAttachment, onAttachmentOpened, connectionVersion = 0, onConnectionError }: {
  client: StudioApiClient;
  conversation: ConversationView;
  onOpenFile: (tab: WorkspaceFilePreviewTab) => void;
  onReference: (id: string) => void;
  focusAttachment?: { id: string };
  onAttachmentOpened?: () => void;
  connectionVersion?: number;
  onConnectionError?: (error: unknown) => void;
}) {
  const key = JSON.stringify([conversation.workspaceId, conversation.id, conversation.executionRootId]);
  const [query, setQuery] = useState(""), [root, setRoot] = useState<Root>(), [tree, setTree] = useState<Record<string, Entry[]>>({}), [expanded, setExpanded] = useState<Set<string>>(() => new Set()), [searchResults, setSearchResults] = useState<Entry[]>(), [loading, setLoading] = useState<Set<string>>(() => new Set()), [error, setError] = useState<string>();
  const route = `/api/v1/conversations/${encodeURIComponent(conversation.id)}/files?workspaceId=${encodeURIComponent(conversation.workspaceId)}`;
  const [needsConfirmation, setNeedsConfirmation] = useState(false), [confirming, setConfirming] = useState(false);
  const [manualPath, setManualPath] = useState<string>(), [reload, setReload] = useState(0);
  const generation = useRef(0), current = useRef(key), onOpenFileRef = useRef(onOpenFile);
  current.current = key; onOpenFileRef.current = onOpenFile;
  const loadedKey = useRef<string | undefined>(undefined);
  const reportFailure = (failure: unknown) => {
    if (isRuntimeConnectionError(failure) && onConnectionError) { onConnectionError(failure); return; }
    if (/\bWORKSPACE_IDENTITY_CHANGED\b/.test(String(failure))) setNeedsConfirmation(true);
    setError(conversationErrorMessage(failure, { reading: true, fallback: '工作空间文件暂时无法读取，请检查目录及访问权限后重试。' }));
  };

  const confirmDirectory = async () => {
    const scope = key;
    setConfirming(true);
    try {
      const directory = manualPath ?? await (async () => {
        if (!("__TAURI_INTERNALS__" in window)) { setManualPath(""); return null; }
        const { invoke } = await import("@tauri-apps/api/core");
        return invoke<string | null>("desktop_choose_workspace_directory");
      })();
      if (!directory || scope !== current.current) return;
      await client.postJson("/api/v1/workspaces", { path: directory, requestId: crypto.randomUUID(), confirmLegacyWorkspaceId: conversation.workspaceId });
      if (scope === current.current) { setManualPath(undefined); setReload(v => v + 1); }
    } catch (failure) { if (scope === current.current) reportFailure(failure); }
    finally { if (scope === current.current) setConfirming(false); }
  };

  const loadDirectory = async (path: string) => {
    const request = ++generation.current, scope = key;
    setLoading(value => new Set(value).add(path));
    try {
      const result = await client.getJson<{ entries: Entry[]; truncated?: boolean }>(route + "&path=" + encodeURIComponent(path));
      if (current.current === scope && request === generation.current) {
        setTree(value => ({ ...value, [path]: result.entries }));
        if (result.truncated) setError("目录内容已截断，请使用搜索缩小范围。");
      }
    }
    catch (failure) {
      if (current.current === scope) reportFailure(failure);
    }
    finally {
      if (current.current === scope) setLoading(value => { const next = new Set(value); next.delete(path); return next; });
    }
  };

  useEffect(() => {
    let live = true; const scope = key;
    const changed = loadedKey.current !== key; loadedKey.current = key;
    if (changed) { setManualPath(undefined); setConfirming(false); setQuery(""); setTree({}); setExpanded(new Set()); setSearchResults(undefined); setRoot(undefined); }
    setError(undefined); setNeedsConfirmation(false);
    void client.getJson<Root>(route + "&operation=root").then(async value => {
      if (!live || current.current !== scope) return;
      setRoot(value);
      const result = await client.getJson<{ entries: Entry[]; truncated?: boolean }>(route + "&path=");
      if (!live || current.current !== scope) return;
      setTree(previous => ({ ...previous, "": result.entries }));
      if (result.truncated) setError("目录内容已截断，请使用搜索缩小范围。");
      const restoredPath = changed && !focusAttachment ? readWorkspaceFilePath(key) : undefined;
      if (!restoredPath) return;
      try {
        const restored = await client.getJson<WorkspaceFilePreviewData>(route + "&operation=preview&path=" + encodeURIComponent(restoredPath));
        if (live && current.current === scope) {
          onOpenFileRef.current(previewTab(client, conversation, value, restored, restored.path, restored.path.split("/").pop() ?? restored.path, onReference));
          writeWorkspaceFilePath(key, restored.path);
        }
      }
      catch { clearWorkspaceFilePath(key); }
    }).catch(failure => { if (live) reportFailure(failure); });
    return () => { live = false; };
  }, [key, connectionVersion, reload]);

  useEffect(() => {
    if (!query.trim()) { setSearchResults(undefined); return; }
    let live = true; const scope = key; setSearchResults([]); const timer = setTimeout(() => {
      void client.getJson<{ entries: Entry[]; truncated?: boolean }>(route + "&operation=search&query=" + encodeURIComponent(query.trim())).then(value => {
        if (live && current.current === scope) {
          setSearchResults(value.entries);
          if (value.truncated) setError("搜索结果已截断，请输入更精确的文件名。");
        }
      }).catch(failure => { if (live) reportFailure(failure); });
    }, 180);
    return () => { live = false; clearTimeout(timer); };
  }, [key, query, connectionVersion]);

  useEffect(() => {
    if (!focusAttachment) return;
    const { id } = focusAttachment;
    let live = true; const scope = key;
    void client.getJson<WorkspaceFilePreviewData>(route + "&operation=attachment&attachmentId=" + encodeURIComponent(id)).then(preview => {
      if (live && current.current === scope) {
        onOpenFileRef.current({ key: `attachment:${id}`, title: preview.path.split("/").pop() ?? "附件", preview });
        onAttachmentOpened?.();
      }
    }).catch(failure => { if (live) reportFailure(failure); });
    return () => { live = false; };
  }, [key, focusAttachment]);

  const openFile = async (entry: Entry) => {
    if (!root) return;
    try {
      const preview = await client.getJson<WorkspaceFilePreviewData>(route + "&operation=preview&path=" + encodeURIComponent(entry.path));
      writeWorkspaceFilePath(key, entry.path);
      onOpenFile(previewTab(client, conversation, root, preview, entry.path, entry.name, onReference));
    }
    catch (failure) { reportFailure(failure); }
  };
  const toggleDirectory = (entry: Entry) => {
    const opening = !expanded.has(entry.path);
    setExpanded(value => { const next = new Set(value); if (opening) next.add(entry.path); else next.delete(entry.path); return next; });
    if (opening && !tree[entry.path]) void loadDirectory(entry.path);
  };
  const revealDirectory = async (entry: Entry) => {
    setQuery(""); setSearchResults(undefined);
    const parts = entry.path.split("/").filter(Boolean), open = new Set(expanded);
    let relative = "";
    for (const part of parts) {
      relative = relative ? `${relative}/${part}` : part;
      open.add(relative);
      if (!tree[relative]) await loadDirectory(relative);
    }
    setExpanded(open);
  };
  const renderEntry = (entry: Entry, depth: number) => {
    const directory = entry.kind === "directory", open = expanded.has(entry.path), children = tree[entry.path], busy = loading.has(entry.path);
    return <div key={entry.path} className="workspace-file-tree-node">
      <button className={`workspace-file-tree-row ${directory ? "is-directory" : "is-file"}`} style={{ paddingLeft: 8 + depth * 15 }} aria-expanded={directory ? open : undefined} title={entry.path} onClick={() => directory ? toggleDirectory(entry) : void openFile(entry)}>
        {directory ? <><span className="workspace-file-tree-caret"><ChevronIcon size={16} open={open}/></span><span className="workspace-file-tree-folder"><FolderIcon size={18} open={open}/></span></> : <><span className="workspace-file-tree-caret is-placeholder"/><span className="workspace-file-tree-file"><FileIcon size={17}/></span></>}<span>{entry.name}</span>
      </button>
      {directory && open && <div>{busy ? <div className="workspace-file-tree-loading"><Loader size={11}/>读取中</div> : children?.length ? children.map(child => renderEntry(child, depth + 1)) : <div className="workspace-file-tree-empty">空目录</div>}</div>}
    </div>;
  };
  const visible = searchResults ?? tree[""] ?? [];
  return <Stack gap="xs" className="workspace-file-tree"><TextInput className="workspace-file-search" aria-label="搜索文件名" placeholder="搜索文件名" leftSection={<SearchIcon/>} leftSectionPointerEvents="none" value={query} onChange={event => { if (!needsConfirmation) setError(undefined); setQuery(event.currentTarget.value); }}/>{error && <Alert color="red">{error}
    {needsConfirmation && <Stack gap={4} mt="xs">{manualPath !== undefined && <TextInput aria-label="原工作空间完整路径" placeholder="输入原工作空间完整路径" value={manualPath} onChange={event => setManualPath(event.currentTarget.value)}/>}<Button size="compact-xs" variant="light" loading={confirming} disabled={manualPath !== undefined && !manualPath.trim()} onClick={() => void confirmDirectory()}>{manualPath === undefined ? "重新选择原目录…" : "确认原目录"}</Button></Stack>}
  </Alert>}<div className="workspace-file-tree-list" aria-label="工作空间文件树">{visible.map(entry => searchResults ? <div key={entry.path} className="workspace-file-search-result"><button className="workspace-file-tree-row is-file" title={entry.path} onClick={() => entry.kind === "directory" ? void revealDirectory(entry) : void openFile(entry)}>{entry.kind === "directory" ? <span className="workspace-file-tree-folder"><FolderIcon size={18}/></span> : <span className="workspace-file-tree-file"><FileIcon size={17}/></span>}<span>{entry.path}</span></button></div> : renderEntry(entry, 0))}{!error && !!root && !visible.length && !loading.size && <Text size="xs" c="dimmed" className="workspace-file-tree-empty">{query ? "没有匹配文件" : "目录为空"}</Text>}</div></Stack>;
}
