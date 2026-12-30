import { MemberSelect } from "./MemberSelect.js";
import { FullAccessConfirmation, fullAccessNames, MemberPermissionSelect, PermissionMenu, permissionLevels, levelOf, type PermissionLevel, type SessionPermissionMode } from "./SessionPermissions.js";
import { MessageActionButton } from "./MessageActionButton.js";
import { AttachmentPreview } from "./AttachmentPreview.js";
import { Alert, Button, Group, Stack, Text, Textarea, TextInput, Title } from "@mantine/core";
import { AttachmentPickerButton, attachmentMimeType, draftFileError } from "./AttachmentComposer.js";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { StudioApiClient } from "../../api/client.js";
import type { StudioAgentSummary } from "../../api/agents.js";
import { WorkspacePicker } from "./WorkspacePicker.js";
import { ChevronIcon } from "./WorkspaceIcons.js";
import { catalogMemberIssue, defaultConversationToolId, defaultMemberName, draftMemberIssue, memberChoiceFromAgent, memberChoiceWithTool, memberReasoningEfforts, memberWithDefaultTool, MAX_DRAFT_MEMBERS, removeDraftMember, uniqueMemberName, type DraftMemberIssue, type MemberChoice, type ToolOption, type WorkspaceMeta, withFirstModel } from "./model.js";
import { ManageAgentsConfirmDialog, MemberSourcePicker } from "./MemberSourcePicker.js";
import { CONTEXT_LEVEL_HELP, contextLevelForAdapter, contextLevelOptions } from "../agents/context-level.js";
import { HelpHint } from "./HelpHint.js";
import { getToolCatalog } from "./tool-catalog.js";
import { useToolCatalog } from "./useToolCatalog.js";
import { ConversationErrorNotice } from "./ConversationErrorNotice.js";
import { useGeneralSettings } from "./useGeneralSettings.js";
import { conversationCreationFailure, conversationErrorMessage } from "./errors.js";

/**
 * Switching to another conversation unmounts this page; the chosen members, draft text and
 * attachments have to survive that round trip, so keep them outside React state.
 */
interface NewConversationDraft {
  level: PermissionLevel;
  autoParticipation: boolean;
  primary: string;
  members: MemberChoice[];
  activeMember: number;
  prompt: string;
  showConfig: boolean;
  files: File[];
}
const draftCache = new Map<string, NewConversationDraft>();



const memberComboboxProps = { attributes: { dropdown: { "data-member-config-dropdown": true } } };
const modelComboboxProps = { ...memberComboboxProps, position: "bottom-start" as const };

const newMember = (tools: ToolOption[]): MemberChoice => {
  const toolId = defaultConversationToolId(tools);
  return { name: "", toolId, model: "", reasoningEffort: "none", contextLevel: contextLevelForAdapter(undefined, toolId, "conversation"), nameCustomized: false };
};

export function MemberRoster({ members, active, primary, tools, adding = false, onSelect, onAdd, onRemove }: {
  members: MemberChoice[];
  active: number;
  primary: number;
  tools: ToolOption[];
  adding?: boolean;
  onSelect: (index: number) => void;
  onAdd: () => void;
  onRemove: (index: number) => void;
}) {
  const addDisabled = members.length >= MAX_DRAFT_MEMBERS;
  const issue = draftMemberIssue(members);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, adding, members.length]);
  return <div className="new-conversation-roster">
    <div className="new-conversation-roster-head"><span>成员 {members.length}/{MAX_DRAFT_MEMBERS}</span></div>
    <div ref={list} className="new-conversation-member-list" role="tablist" aria-label="会话成员">
      {members.map((member, index) => {
        const name = member.name || `成员 ${index + 1}`;
        const initial = /^成员 \d+$/.test(name) ? String(index + 1) : name.slice(0, 1).toUpperCase();
        const toolName = tools.find(tool => tool.id === member.toolId)?.name || member.toolId || "未选工具";
        const summary = member.model ? `${toolName} · ${member.model}` : toolName;
        return <button key={index} type="button" role="tab" aria-selected={!adding && active === index}
          aria-controls={`conversation-member-panel-${index}`} className={`new-conversation-member-row ${!adding && active === index ? "is-active" : ""}`}
          onClick={() => onSelect(index)}>
          <span className="new-conversation-member-avatar" aria-hidden="true">{initial}</span>
          <span className="new-conversation-member-copy">
            <span className="new-conversation-member-name">{name}</span>
            <span className="new-conversation-member-summary" title={summary}>{summary}</span>
          </span>
          <span className="new-conversation-member-flags">
            {issue?.index === index && <span className="new-conversation-member-dot" title="需要完善配置" aria-label="需要完善配置"/>}
            {primary === index && <span className="new-conversation-primary-badge">主</span>}
            {primary !== index && members.length > 1 && (
              <button type="button" className="new-conversation-member-remove"
                aria-label="移除该成员" title="移除该成员"
                onClick={(event) => { event.stopPropagation(); onRemove(index); }}>×</button>
            )}
          </span>
        </button>;
      })}
      <button type="button" role="tab" aria-selected={adding} aria-controls="conversation-member-add-panel" disabled={addDisabled}
        title={addDisabled ? `最多 ${MAX_DRAFT_MEMBERS} 位成员` : "添加成员"} className={`new-conversation-member-row new-conversation-member-add-row ${adding ? "is-active" : ""}`} onClick={onAdd}>
        <span className="new-conversation-member-avatar is-add" aria-hidden="true">＋</span>
        <span className="new-conversation-member-copy">
          <span className="new-conversation-member-name">添加成员</span>
          <span className="new-conversation-member-summary">{addDisabled ? "已达上限" : "预设或自定义"}</span>
        </span>
      </button>
    </div>
  </div>;
}

export function NewConversation({ tools, client, busy, workspaces, workspaceId, onWorkspace, onOpenWorkspace, onCreate, onManageAgents, active = true }: {
  tools: ToolOption[];
  client: StudioApiClient;
  busy: boolean;
  workspaces: WorkspaceMeta[];
  workspaceId?: string;
  onWorkspace: (workspaceId: string) => void;
  onOpenWorkspace: (path: string) => Promise<WorkspaceMeta>;
  onCreate: (title: string, members: MemberChoice[], primary: number, initialText: string, files: File[], primaryCoordination: boolean, autoParticipation: boolean, permissionMode: SessionPermissionMode, confirmedFullAccess: boolean, confirmChanges?: boolean) => Promise<void>;
  onManageAgents?: () => void;
  /** Hidden pages stay mounted to preserve drafts; only the visible page may accept desktop drops. */
  active?: boolean;
}) {
  // The draft belongs to the workspace this page was opened for; changing the target inside the
  // page keeps it with that workspace instead of leaking into another one.
  const draftKey = useRef(workspaceId ?? "").current;
  const draft = draftCache.get(draftKey);
  const generalSettings = useGeneralSettings();
  const defaultLevel = generalSettings.defaultPermissionMode;
  const levelTouched = useRef(!!draft);
  const [level, setLevel] = useState<PermissionLevel>(draft?.level ?? defaultLevel);
  useEffect(() => { if (!levelTouched.current) setLevel(defaultLevel); }, [defaultLevel]);
  const [confirmNames, setConfirmNames] = useState<string[]>();
  const [autoParticipation, setAutoParticipation] = useState(draft?.autoParticipation ?? false);
  const directory = useToolCatalog(client);
  const [primary, setPrimary] = useState(draft?.primary ?? "0"), [members, setMembers] = useState<MemberChoice[]>(draft?.members ?? []), [activeMember, setActiveMember] = useState(draft?.activeMember ?? 0);
  const [memberPickerOpen, setMemberPickerOpen] = useState(false);
  const [confirmManageAgents, setConfirmManageAgents] = useState(false);
  const [prompt, setPrompt] = useState(draft?.prompt ?? ""), [showConfig, setShowConfig] = useState(draft?.showConfig ?? false), [localError, setLocalError] = useState<string>(), [composing, setComposing] = useState(false);
  // The summary chip keeps the last committed members until the config panel closes,
  // so edits inside the panel do not make the chip jump around on every keystroke.
  const [configSnapshot, setConfigSnapshot] = useState<{ primaryName?: string; otherNames?: string }>();
  const [creationFailure, setCreationFailure] = useState<ReturnType<typeof conversationCreationFailure>>();
  const configRef = useRef<HTMLDivElement>(null);
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const suggestPlan = !composing && prompt.startsWith("/") && "/先出方案".startsWith(prompt);
  const pickPlan = () => { setPrompt("/先出方案 "); promptInput.current?.focus(); };
  const fileInput = useRef<HTMLInputElement>(null), [files, setFiles] = useState<File[]>(draft?.files ?? []);
  const [readingFiles, setReadingFiles] = useState(0), readingFilesRef = useRef(0);
  useEffect(() => { draftCache.set(draftKey, { level, autoParticipation, primary, members, activeMember, prompt, showConfig, files }); },
    [draftKey, level, autoParticipation, primary, members, activeMember, prompt, showConfig, files]);
  const filesRef = useRef(files); filesRef.current = files;
  const activeRef = useRef(active); activeRef.current = active;
  const addFiles = (added: File[]) => { const next = [...filesRef.current, ...added], error = draftFileError(next); if (error) setLocalError(error); else { filesRef.current = next; setFiles(next); setLocalError(undefined); } };
  const addFilesRef = useRef(addFiles); addFilesRef.current = addFiles;
  useEffect(() => {
    let disposed = false, release: (() => void) | undefined;
    void Promise.all([import("@tauri-apps/api/event"), import("@tauri-apps/api/core")]).then(async ([{ listen }, { invoke }]) => {
      const unlisten = await listen<{ files: Array<{ id: string; name: string; size: number }>; errors: string[] }>("agentmesh://items-dropped", event => {
        void (async () => {
          if (!activeRef.current) {
            for (const file of event.payload.files) await invoke("desktop_drop_file_release", { id: file.id }).catch(() => {});
            return;
          }
          if (event.payload.errors.length && !disposed) setLocalError(event.payload.errors.join(" · "));
          const validation = draftFileError([...filesRef.current, ...event.payload.files.map(file => ({ ...file, type: "" }))]);
          if (validation || disposed) {
            if (!disposed && validation) setLocalError(validation);
            for (const file of event.payload.files) await invoke("desktop_drop_file_release", { id: file.id }).catch(() => {});
            return;
          }
          const added: File[] = [];
          readingFilesRef.current++; setReadingFiles(readingFilesRef.current);
          for (const file of event.payload.files) {
            try {
              const error = draftFileError([{ name: file.name, size: file.size, type: "" }]);
              if (error) throw new Error(error);
              if (disposed) continue;
              const bytes = new Uint8Array(file.size);
              for (let offset = 0; offset < file.size; offset += 128 * 1024) {
                const length = Math.min(128 * 1024, file.size - offset);
                const encoded = await invoke<string>("desktop_drop_file_chunk", { id: file.id, offset, length });
                const chunk = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
                if (chunk.length !== length) throw new Error("文件已变化，请重新拖入。");
                bytes.set(chunk, offset);
              }
              if (!disposed) added.push(new File([bytes], file.name));
            } catch (error) { if (!disposed) setLocalError(conversationErrorMessage(error)); }
            finally { await invoke("desktop_drop_file_release", { id: file.id }).catch(() => {}); }
          }
          if (!disposed && added.length) addFilesRef.current(added);
          readingFilesRef.current--; if (!disposed) setReadingFiles(readingFilesRef.current);
        })();
      });
      if (disposed) unlisten(); else release = unlisten;
    }).catch(() => {});
    return () => { disposed = true; release?.(); };
  }, []);
  const closeConfig = () => {
    const issue = draftMemberIssue(members) ?? catalogMemberIssue(members, getToolCatalog(client).getSnapshot().models);
    if (issue) { setActiveMember(issue.index); return; }
    if (creationFailure?.participantIndex !== undefined) return;
    setShowConfig(false);
    setConfigSnapshot(undefined);
  };
  useEffect(() => {
    if (!showConfig) return;
    const closeOutside = (event: PointerEvent) => {
      if (configRef.current && event.composedPath().includes(configRef.current)) return;
      if (event.target instanceof Element && event.target.closest("[data-member-config-dropdown], .mantine-Modal-root")) return;
      closeConfig();
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [showConfig, members, creationFailure, client]);
  useEffect(() => {
    const first = defaultConversationToolId(tools);
    if (!first) return;
    setMembers(current => current.map(member => memberWithDefaultTool(member, first)));
  }, [tools]);
  const captureConfigSummary = () => {
    const names = members.map((member, index) => member.name || `成员 ${index + 1}`);
    const index = Math.min(Number(primary) || 0, Math.max(0, names.length - 1));
    setConfigSnapshot(names.length
      ? { primaryName: names[index], otherNames: names.filter((_, item) => item !== index).join("、") }
      : {});
  };
  const openConfig = () => {
    captureConfigSummary();
    setShowConfig(true);
    if (!members.length) setMemberPickerOpen(true);
    setLocalError(undefined);
  };
  const addMember = () => {
    setShowConfig(true);
    if (members.length >= MAX_DRAFT_MEMBERS) {
      setLocalError(`最多添加 ${MAX_DRAFT_MEMBERS} 位成员`);
      return;
    }
    setLocalError(undefined);
    setMemberPickerOpen(true);
  };
  const fillMemberPreset = (index: number, agent: StudioAgentSummary) => {
    if (!members[index]) return;
    setMembers(current => current.map((member, memberIndex) => memberIndex === index
      ? { ...memberChoiceFromAgent(agent), ...(member.permissionMode ? { permissionMode: member.permissionMode } : {}), name: uniqueMemberName(agent.label, current.filter((_, item) => item !== index).map(item => item.name)) }
      : member));
    setActiveMember(index);
    if (creationFailure?.participantIndex !== undefined) setCreationFailure(undefined);
    setLocalError(undefined);
  };
  const pickAgentPreset = (agent: StudioAgentSummary) => {
    if (members.length >= MAX_DRAFT_MEMBERS) { setLocalError(`最多添加 ${MAX_DRAFT_MEMBERS} 位成员`); return; }
    const index = members.length;
    const template = memberChoiceFromAgent(agent);
    setMembers(current => [...current, { ...template, name: uniqueMemberName(template.name, current.map(member => member.name)) }]);
    setActiveMember(index);
    setMemberPickerOpen(false);
    setShowConfig(true);
    setLocalError(undefined);
  };
  const addCustomMember = () => {
    if (members.length >= MAX_DRAFT_MEMBERS) { setLocalError(`最多添加 ${MAX_DRAFT_MEMBERS} 位成员`); setMemberPickerOpen(false); return; }
    const index = members.length;
    setMembers(current => [...current, newMember(tools)]);
    setActiveMember(index);
    setMemberPickerOpen(false);
    setShowConfig(true);
    setLocalError(undefined);
  };
  const removeMember = (index: number) => {
    const next = removeDraftMember({ members, active: activeMember, primary: Number(primary) }, index);
    setMembers(next.members);
    setActiveMember(next.active);
    setPrimary(String(next.primary));
    setMemberPickerOpen(false);
    setLocalError(undefined);
  };
  const currentMemberIssue = draftMemberIssue(members) ?? catalogMemberIssue(members, directory.models);
  const visibleMemberIssue = members.length ? currentMemberIssue : undefined;
  const activeMemberIssue = visibleMemberIssue?.index === activeMember ? visibleMemberIssue : undefined;
  const membersReady = members.length <= MAX_DRAFT_MEMBERS && !currentMemberIssue;
  const memberNames = members.map((member, index) => member.name || `成员 ${index + 1}`);
  const primaryIndex = Number(primary);
  const primaryName = memberNames[primaryIndex];
  const otherNames = memberNames.filter((_, index) => index !== primaryIndex).join("、");
  const chipPrimaryName = showConfig && configSnapshot ? configSnapshot.primaryName : primaryName;
  const chipOtherNames = showConfig && configSnapshot ? configSnapshot.otherNames : otherNames;
  const chipReady = !!chipPrimaryName;
  const send = async (confirmed = false) => {
    if (busy || readingFilesRef.current) return;
    setLocalError(undefined);
    setCreationFailure(undefined);
    if (!workspaceId) { setLocalError("发送前请先选择工作空间。"); return; }
    if (!membersReady) { const issue = draftMemberIssue(members); if (issue) setActiveMember(issue.index); else setLocalError(`最多 ${MAX_DRAFT_MEMBERS} 位成员`); setShowConfig(true); if (!members.length) setMemberPickerOpen(true); return; }
    const stale = catalogMemberIssue(members, getToolCatalog(client).getSnapshot().models);
    if (stale) { setActiveMember(stale.index); setShowConfig(true); return; }
    if (!prompt.trim() && !files.length) { setLocalError("请输入消息或选择图片、文件。"); return; }
    const plan = /^\/先出方案(?:\s+|$)/.exec(prompt.trim());
    const task = plan ? prompt.trim().slice(plan[0].length).trim() : prompt.trim();
    if (plan && !task && !files.length) { setLocalError("请输入要规划的任务或选择附件"); return; }
    const names = fullAccessNames(members, permissionLevels[level].mode);
    if (!confirmed && (names.length || permissionLevels[level].mode === "full-access")) { setConfirmNames(names); return; }
    setConfirmNames(undefined);
    const generatedTitle = task.split(/\r?\n/, 1)[0].slice(0, 60) || "新会话";
    try { await onCreate(generatedTitle, members, Number(primary), prompt.trim() || "请查看已发送的附件", files, true, autoParticipation, permissionLevels[level].mode, confirmed, permissionLevels[level].confirmChanges); draftCache.delete(draftKey); }
    catch (failure) {
      const feedback = conversationCreationFailure(failure, members);
      setCreationFailure(feedback);
      if (feedback.participantIndex !== undefined) { setActiveMember(feedback.participantIndex); setShowConfig(true); setLocalError(undefined); }
      else setLocalError(feedback.message);
    }
  };
  return <section className="new-conversation-page">
    <div className="new-conversation-center">
      <Title order={1}>想让成员做什么？</Title>
    </div>
    <div className="new-conversation-input-wrap" onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }} onDrop={event => { if (event.dataTransfer.files.length) { event.preventDefault(); event.stopPropagation(); addFiles(Array.from(event.dataTransfer.files)); } }}>
      <input ref={fileInput} type="file" multiple hidden onChange={event => { if (event.currentTarget.files) addFiles(Array.from(event.currentTarget.files)); event.currentTarget.value = ""; }}/>
      {!!files.length && <div className="composer-attachment-row" aria-label="待发送的图片和文件">{files.map((file, index) => <AttachmentPreview key={index} name={file.name} size={file.size} mimeType={attachmentMimeType(file.name, file.type)} source={file} disabled={busy} onRemove={() => { const next = filesRef.current.filter((_, item) => item !== index); filesRef.current = next; setFiles(next); }}/>)}</div>}
      {localError && <ConversationErrorNotice message={localError}>{!membersReady && <Button size="compact-xs" variant="subtle" onClick={openConfig}>配置成员</Button>}{creationFailure?.message === localError && creationFailure.refreshTools && <Button size="compact-xs" variant="subtle" loading={directory.loading} onClick={() => void getToolCatalog(client).refresh()}>刷新工具</Button>}</ConversationErrorNotice>}
      <div className="new-conversation-context">
        <WorkspacePicker workspaces={workspaces} workspaceId={workspaceId} busy={busy} onWorkspace={onWorkspace} onOpenWorkspace={onOpenWorkspace} onError={setLocalError}/>
        <button type="button" className={`new-conversation-context-chip ${chipReady ? "" : "is-missing"}`} onClick={() => { if (showConfig) closeConfig(); else openConfig(); }}
          title={chipPrimaryName ? `主 Agent：${chipPrimaryName}${chipOtherNames ? `；其他成员：${chipOtherNames}` : ""}` : undefined} aria-expanded={showConfig}>
          {chipPrimaryName ? <><span className="draft-primary-badge">主</span>
            <span className="draft-member-names"><strong>{chipPrimaryName}</strong>{chipOtherNames && `、${chipOtherNames}`}</span></>
            : "添加成员"}<ChevronIcon open size={14}/>
        </button>
      </div>
      <Textarea ref={promptInput} aria-label="新会话输入" placeholder="随心输入要交办的内容…" autosize minRows={2} maxRows={5} value={prompt} onChange={event => { setPrompt(event.currentTarget.value); setLocalError(undefined); }} onPaste={event => { if (event.clipboardData.files.length) { event.preventDefault(); addFiles(Array.from(event.clipboardData.files)); } }} onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} onKeyDown={event => { if (suggestPlan && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && (event.key === "Enter" || event.key === "Tab")) { event.preventDefault(); pickPlan(); return; } if (event.key === "Enter" && !event.shiftKey && !composing && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) { event.preventDefault(); void send(); } }}/>
      {suggestPlan && <button type="button" className="composer-routing-trigger" onClick={pickPlan}>先出方案 · 本条消息及其分工只读</button>}
      {readingFiles > 0 && <Text size="xs" c="dimmed">正在读取拖入的文件…</Text>}
      <Group className="new-conversation-actions" justify="space-between" align="center"><Group gap="xs"><AttachmentPickerButton disabled={busy || readingFiles > 0} onClick={() => fileInput.current?.click()}/><PermissionMenu value={level} disabled={busy} onChange={next => { levelTouched.current = true; setLevel(next); }}/></Group><MessageActionButton action="send" primary loading={busy} disabled={(!prompt.trim() && !files.length) || busy || readingFiles > 0} onClick={() => void send()}/></Group>
      <FullAccessConfirmation names={confirmNames} onClose={() => setConfirmNames(undefined)} onConfirm={() => void send(true)}/>
      {showConfig && <div ref={configRef} className="new-conversation-config">
        <div className="new-conversation-auto">
          <div className="new-conversation-auto-switch">
            <label className="new-conversation-auto-toggle">
              <input type="checkbox" role="switch" aria-label="主 Agent 自主组队" checked={autoParticipation} disabled={busy} onChange={event => setAutoParticipation(event.currentTarget.checked)}/>
              <span className="new-conversation-auto-track" aria-hidden="true"/>
            </label>
            <span className="new-conversation-auto-copy">
              <span className="new-conversation-auto-title">主 Agent 自主组队<HelpHint title="主 Agent 自主组队" width={310}
                label={autoParticipation ? "主 Agent 决定谁参与（单轮最多 4 位），简单问题可以自己回答。至少添加 2 名成员后生效。" : "所有被选成员都会参与，主 Agent 负责分工。至少添加 2 名成员后生效。"}/></span>
            </span>
          </div>
        </div>
        <div className="new-conversation-body">
          <MemberRoster members={members} active={activeMember} primary={primaryIndex} tools={tools} adding={memberPickerOpen} onSelect={index => { setActiveMember(index); setMemberPickerOpen(false); }} onAdd={addMember} onRemove={removeMember}/>
          <div className="new-conversation-editor">
            <div className="new-conversation-editor-head">
              {memberPickerOpen
                ? <><span className="new-conversation-editor-title">{members.length ? "添加成员" : "选择成员"}</span>
                    {visibleMemberIssue && <span className="new-conversation-editor-issue" role="alert">{visibleMemberIssue.message}</span>}</>
                : <>{visibleMemberIssue && <span className="new-conversation-editor-issue" role="alert">{visibleMemberIssue.message}</span>}
                  {!visibleMemberIssue && creationFailure?.participantIndex !== undefined && <span className="new-conversation-editor-issue" role="alert">{creationFailure.message}</span>}
                  {!visibleMemberIssue && creationFailure?.participantIndex !== undefined && creationFailure.refreshTools && <button type="button" className="new-conversation-editor-refresh" disabled={directory.loading} onClick={() => void getToolCatalog(client).refresh()}>{directory.loading ? "刷新中…" : "刷新工具"}</button>}</>}
              <div className="new-conversation-editor-actions">
                {memberPickerOpen
                  ? onManageAgents && <>
                    <button type="button" className="new-conversation-manage-agent" disabled={busy} onClick={() => setConfirmManageAgents(true)}>管理 Agent</button>
                    <ManageAgentsConfirmDialog opened={confirmManageAgents} onClose={() => setConfirmManageAgents(false)} onConfirm={() => { setConfirmManageAgents(false); onManageAgents(); }}/>
                  </>
                  : members[activeMember] && <>
                    <MemberSourcePicker client={client} tools={tools} mode="fill-menu" disabled={busy} onPick={agent => fillMemberPreset(activeMember, agent)}/>
                    {primaryIndex === activeMember
                      ? <span className="new-conversation-primary-state">✓ 主 Agent</span>
                      : <button type="button" className="new-conversation-set-primary" disabled={busy} onClick={() => setPrimary(String(activeMember))}>设为主 Agent</button>}
                  </>}
              </div>
            </div>
            {memberPickerOpen
              ? <div id="conversation-member-add-panel" role="tabpanel" className="new-conversation-inline-picker"><MemberSourcePicker client={client} tools={tools} mode="add" onPick={pickAgentPreset} onManual={addCustomMember}/></div>
              : members[activeMember] ? <div id={`conversation-member-panel-${activeMember}`} role="tabpanel" className="new-conversation-editor-panel"><MemberEditor key={activeMember} layout="panel" plain editableName sessionLevel={level} member={members[activeMember]} tools={tools} client={client} validation={activeMemberIssue} onChange={next => { if (creationFailure?.participantIndex !== undefined) setCreationFailure(undefined); setMembers(current => current.map((value, memberIndex) => memberIndex === activeMember ? next : value)); }}/></div> : <Button variant="light" onClick={addMember}>＋ 添加第一位成员</Button>}
            {!tools.some(tool => tool.found && tool.supported) && <Alert color="orange">未检测到可用于会话的工具。请安装并登录受支持的 provider CLI。</Alert>}
          </div>
        </div>
      </div>}
    </div>
  </section>;
}

export function MemberEditor({ member, tools, client, onChange, fixedTool = false, plain = false, layout = "default", editableName = false, sessionLevel, validation, detailsExtra }: { sessionLevel?: PermissionLevel; member: MemberChoice; tools: ToolOption[]; client: StudioApiClient; onChange: (member: MemberChoice) => void; fixedTool?: boolean; plain?: boolean; layout?: "default" | "panel"; editableName?: boolean; validation?: DraftMemberIssue; detailsExtra?: ReactNode }) {
  const directory = useToolCatalog(client);
  const catalog = directory.models[member.toolId], error = directory.error ?? directory.modelErrors[member.toolId];
  const reasoningEfforts = memberReasoningEfforts(catalog, member.model);
  const fieldHint = (field: DraftMemberIssue["field"]) => validation && (validation.field === field || validation.field === "duplicate" && field === "name")
    ? validation.field === "duplicate" ? "名称重复" : field === "name" ? "请填写" : "请选择"
    : undefined;
  const reasoningHint = !plain && member.model && reasoningEfforts.length === 1 && !error && !catalog?.diagnostic ? "仅默认" : undefined;
  // A model or effort absent from the refreshed catalog is shown as unset at the field itself,
  // instead of looking selectable and failing only when the message is sent.
  const knownModels = catalog?.models ?? [];
  const modelUnavailable = !directory.loading && knownModels.length > 0 && !!member.model && !knownModels.includes(member.model);
  const effortUnavailable = !modelUnavailable && !!member.model && member.reasoningEffort !== "none" && !!catalog && !reasoningEfforts.includes(member.reasoningEffort);
  const updateProfile = (next: MemberChoice) => {
    if (!next.nameCustomized) next = { ...next, name: defaultMemberName(next.toolId, next.model, next.reasoningEffort) };
    onChange(next);
  };
  // Opening an editor re-reads a catalog older than a minute: a CLI may have finished activating
  // or changed its config since startup. The current options stay visible while it scans.
  useEffect(() => { void getToolCatalog(client).refreshIfStale(); }, [client]);
  // Picking a tool, or the catalog arriving later, leaves the model empty; start on the first one it offers.
  useEffect(() => {
    if (fixedTool) return;
    const first = withFirstModel(member, catalog);
    if (first) updateProfile(first);
  }, [fixedTool, member.toolId, member.model, catalog]);
  const toolField = <MemberSelect className="conversation-member-tool" comboboxProps={memberComboboxProps} disabled={fixedTool} value={member.toolId || null} label={<span className="conversation-member-tool-label">CLI 工具{fieldHint("tool") && <span className="conversation-member-label-hint">{fieldHint("tool")}</span>}{(error || catalog?.diagnostic) && <button type="button" className="conversation-member-tool-retry" title={error ?? catalog?.diagnostic} onClick={event => { event.preventDefault(); event.stopPropagation(); void getToolCatalog(client).refresh(); }}>读取失败 · 重试</button>}</span>} data={tools.map(tool => ({ value: tool.id, label: `${tool.name}${!tool.found ? "（未安装）" : !tool.supported ? "（当前不可用于会话）" : ""}`, disabled: !tool.found || !tool.supported }))} onChange={value => updateProfile(memberChoiceWithTool(member, value ?? ""))} />;
  const modelField = <MemberSelect className="conversation-member-model" label={<span className="conversation-member-tool-label">模型{modelUnavailable ? <span className="conversation-member-label-hint">当前不可用，请重新选择</span> : fieldHint("model") && <span className="conversation-member-label-hint">{fieldHint("model")}</span>}</span>} comboboxProps={modelComboboxProps} searchable value={modelUnavailable ? null : member.model || null} title={modelUnavailable ? undefined : member.model || undefined} data={(catalog?.models ?? []).map(model => ({ value: model, label: catalog?.modelLabels?.[model] || model }))} placeholder={modelUnavailable ? "原模型已不可用，请重新选择" : catalog ? "选择已发现的模型" : directory.loading ? "读取模型目录…" : "暂无模型，请刷新工具"} disabled={!catalog?.models.length} onChange={value => updateProfile({ ...member, model: value ?? "", reasoningEffort: memberReasoningEfforts(catalog, value ?? "").includes(member.reasoningEffort) ? member.reasoningEffort : "none" })} />;
  const reasoningField = <MemberSelect className="conversation-member-reasoning" label={<span className="conversation-member-tool-label">思考强度{effortUnavailable ? <span className="conversation-member-label-hint">当前不可用，请重新选择</span> : reasoningHint && <span className="conversation-member-label-hint is-muted">{reasoningHint}</span>}</span>} comboboxProps={memberComboboxProps} value={member.model && !modelUnavailable ? effortUnavailable ? null : member.reasoningEffort : null} placeholder={modelUnavailable ? "先重新选择模型" : effortUnavailable ? "原思考强度已不可用，请重新选择" : member.model ? undefined : "先选择模型"} data={member.model ? reasoningEfforts.map(value => ({ value, label: value === "none" ? "工具默认" : value })) : []} disabled={!member.model || modelUnavailable} onChange={value => updateProfile({ ...member, reasoningEffort: value ?? "none" })} />;
  const permissionField = !fixedTool && <MemberPermissionSelect value={levelOf(member.permissionMode, false)} sessionLevel={sessionLevel} levels={["read-only", "workspace-write", "full-access"]} toolId={member.toolId} onChange={level => onChange({ ...member, permissionMode: level ? permissionLevels[level].mode : undefined })}/>;
  const nameField = editableName && <TextInput className="conversation-member-name" size="xs" label={<span className="conversation-member-tool-label">名称{fieldHint("name") && <span className="conversation-member-label-hint">{fieldHint("name")}</span>}</span>} value={member.name} onChange={event => onChange({ ...member, name: event.currentTarget.value, nameCustomized: true })} />;
  const contextField = <MemberSelect className="conversation-member-context" comboboxProps={memberComboboxProps} label={<span className="conversation-member-tool-label">上下文加载<HelpHint title="上下文加载" width={360} label={CONTEXT_LEVEL_HELP}/></span>}
    data={contextLevelOptions(member.toolId, "conversation")} disabled={!member.toolId}
    value={contextLevelForAdapter(member.contextLevel, member.toolId, "conversation")}
    onChange={value => { if (value === "full" || value === "skills" || value === "lean") onChange({ ...member, contextLevel: value }); }}/>;
  const className = `conversation-member-editor${layout === "panel" ? " is-panel" : ""}`;
  if (layout === "panel") return <Stack className={className} gap={0} p={0}>
    {nameField}
    <div className="conversation-member-panel-grid">{toolField}{modelField}{reasoningField}{contextField}{permissionField}</div>
  </Stack>;
  return <Stack className={className} gap="xs" p={plain ? 0 : "sm"} style={plain ? undefined : { border: "1px solid var(--mantine-color-gray-3)", borderRadius: 8 }}>
    {nameField}
    <div className="conversation-member-profile-row">{toolField}{modelField}{reasoningField}</div>
    <div className="conversation-member-details-row">{contextField}{detailsExtra ?? permissionField}</div>
  </Stack>;
}
