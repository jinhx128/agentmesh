import { FullAccessConfirmation, fullAccessNames, MemberPermissionSelect, PermissionMenu, type SessionPermissionMode } from "./SessionPermissions.js";
import { PrimaryCoordinationSwitch } from "./PrimaryCoordinationSwitch.js";
import { MessageActionButton } from "./MessageActionButton.js";
import { AttachmentPreview } from "./AttachmentPreview.js";
import { Alert, Button, Group, Select, Stack, Text, Textarea, TextInput, Title, type ComboboxItem, type SelectProps } from "@mantine/core";
import { AttachmentPickerButton, attachmentMimeType, draftFileError } from "./AttachmentComposer.js";
import { useEffect, useRef, useState } from "react";
import type { StudioApiClient } from "../../api/client.js";
import { WorkspacePicker } from "./WorkspacePicker.js";
import { ChevronIcon } from "./WorkspaceIcons.js";
import { defaultConversationToolId, defaultMemberName, draftMemberIssue, MAX_DRAFT_MEMBERS, memberProfileErrorMessage, memberReasoningEfforts, removeDraftMember, type MemberChoice, type ToolOption, type WorkspaceMeta } from "./model.js";
import { getToolCatalog } from "./tool-catalog.js";
import { useToolCatalog } from "./useToolCatalog.js";
import { ConversationErrorNotice } from "./ConversationErrorNotice.js";
import { conversationCreationFailure, conversationErrorMessage } from "./errors.js";


const memberComboboxProps = { attributes: { dropdown: { "data-member-config-dropdown": true } } };
const modelComboboxProps = { ...memberComboboxProps, width: "min(520px, calc(100vw - 32px))", position: "bottom-start" as const };

function MemberSelect({ data, value, onChange, comboboxProps, ...props }: Omit<SelectProps, "data" | "allowDeselect" | "searchValue" | "onSearchChange" | "onDropdownClose" | "onDropdownOpen" | "dropdownOpened"> & { data: (string | ComboboxItem)[] }) {
  const [search, setSearch] = useState<string>();
  const [opened, setOpened] = useState(false);
  const selected = data.find(option => (typeof option === "string" ? option : option.value) === value);
  const label = typeof selected === "string" ? selected : selected?.label ?? "";
  const close = () => { setOpened(false); setSearch(undefined); };
  const submit = (nextValue: string) => {
    const item = data.find(option => (typeof option === "string" ? option : option.value) === nextValue);
    const option = typeof item === "string" ? { value: item, label: item } : item;
    if (!option || option.disabled || props.disabled || props.readOnly) return;
    if (nextValue === value) { close(); return; }
    // Commit once and keep the menu open so the selected check is visible.
    // Handle submission here instead of Select's automatic close/search cycle.
    setSearch(undefined);
    onChange?.(nextValue, option);
  };
  return <Select {...props} data={data} value={value} allowDeselect={false}
    dropdownOpened={opened} onDropdownOpen={() => setOpened(true)} onDropdownClose={close}
    comboboxProps={{ ...comboboxProps, onOptionSubmit: submit }}
    searchValue={search ?? label} onSearchChange={setSearch}/>;
}

const newMember = (tools: ToolOption[]): MemberChoice => ({
  name: "",
  toolId: defaultConversationToolId(tools), model: "", reasoningEffort: "none", nameCustomized: false,
});

export function MemberTabs({ members, active, onSelect, onAdd, onRemove }: {
  members: MemberChoice[];
  active: number;
  onSelect: (index: number) => void;
  onAdd: () => void;
  onRemove: (index: number) => void;
}) {
  const addDisabled = members.length >= MAX_DRAFT_MEMBERS || members.length > 0 && !!draftMemberIssue(members);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, members.length]);
  return <div className="new-conversation-member-tabs">
    <span className="new-conversation-member-label">成员</span>
    <div ref={list} className="new-conversation-member-tab-list" role="tablist" aria-label="会话成员">
      {members.map((member, index) => <div key={index} className="new-conversation-member-tab-item" role="presentation">
        <button type="button" role="tab" aria-selected={active === index}
          aria-controls={`conversation-member-panel-${index}`} className={`new-conversation-member-tab ${active === index ? "is-active" : ""}`}
          onClick={() => onSelect(index)}>{member.name || `成员 ${index + 1}`}</button>
        <button type="button" className="new-conversation-member-remove" aria-label={`删除成员 ${member.name || `成员 ${index + 1}`}`}
          title={members.length <= 1 ? "至少保留一位成员" : "删除成员"} disabled={members.length <= 1} onClick={() => onRemove(index)}>×</button>
      </div>)}
    </div>
    <button type="button" className="new-conversation-member-add" aria-label="添加成员" title={members.length >= MAX_DRAFT_MEMBERS ? `最多 ${MAX_DRAFT_MEMBERS} 位成员` : "添加成员"} disabled={addDisabled} onClick={onAdd}>＋</button>
  </div>;
}

export function NewConversation({ tools, client, busy, workspaces, workspaceId, onWorkspace, onOpenWorkspace, onCreate }: {
  tools: ToolOption[];
  client: StudioApiClient;
  busy: boolean;
  workspaces: WorkspaceMeta[];
  workspaceId?: string;
  onWorkspace: (workspaceId: string) => void;
  onOpenWorkspace: (path: string) => Promise<WorkspaceMeta>;
  onCreate: (title: string, members: MemberChoice[], primary: number, initialText: string, files: File[], primaryCoordination: boolean, permissionMode: SessionPermissionMode, confirmedFullAccess: boolean) => Promise<void>;
}) {
  const [permissionMode, setPermissionMode] = useState<SessionPermissionMode>("workspace-write");
  const [confirmNames, setConfirmNames] = useState<string[]>();
  const [primaryCoordination, setPrimaryCoordination] = useState(true);
  const directory = useToolCatalog(client);
  const [title, setTitle] = useState(""), [primary, setPrimary] = useState("0"), [members, setMembers] = useState<MemberChoice[]>([]), [activeMember, setActiveMember] = useState(0);
  const [prompt, setPrompt] = useState(""), [showConfig, setShowConfig] = useState(false), [localError, setLocalError] = useState<string>(), [composing, setComposing] = useState(false);
  const [creationFailure, setCreationFailure] = useState<ReturnType<typeof conversationCreationFailure>>();
  const configRef = useRef<HTMLDivElement>(null);
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const suggestPlan = !composing && prompt.startsWith("/") && "/先出方案".startsWith(prompt);
  const pickPlan = () => { setPrompt("/先出方案 "); promptInput.current?.focus(); };
  const fileInput = useRef<HTMLInputElement>(null), [files, setFiles] = useState<File[]>([]);
  const [readingFiles, setReadingFiles] = useState(0), readingFilesRef = useRef(0);
  const filesRef = useRef(files); filesRef.current = files;
  const addFiles = (added: File[]) => { const next = [...filesRef.current, ...added], error = draftFileError(next); if (error) setLocalError(error); else { filesRef.current = next; setFiles(next); setLocalError(undefined); } };
  const addFilesRef = useRef(addFiles); addFilesRef.current = addFiles;
  useEffect(() => {
    let disposed = false, release: (() => void) | undefined;
    void Promise.all([import("@tauri-apps/api/event"), import("@tauri-apps/api/core")]).then(async ([{ listen }, { invoke }]) => {
      const unlisten = await listen<{ files: Array<{ id: string; name: string; size: number }>; errors: string[] }>("agentmesh://items-dropped", event => {
        void (async () => {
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
  useEffect(() => {
    if (!showConfig) return;
    const closeOutside = (event: PointerEvent) => {
      if (configRef.current && event.composedPath().includes(configRef.current)) return;
      if (event.target instanceof Element && event.target.closest("[data-member-config-dropdown]")) return;
      setShowConfig(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [showConfig]);
  useEffect(() => {
    const first = defaultConversationToolId(tools);
    if (!first) return;
    setMembers(current => current.map(member => member.toolId ? member : { ...member, toolId: first }));
  }, [tools]);
  const openConfig = () => {
    if (!members.length) {
      setMembers([newMember(tools)]);
      setActiveMember(0);
    }
    setShowConfig(true);
    setLocalError(undefined);
  };
  const addMember = () => {
    setShowConfig(true);
    if (members.length >= MAX_DRAFT_MEMBERS) return;
    const issue = members.length ? draftMemberIssue(members) : undefined;
    if (issue) return;
    const index = members.length;
    setMembers(current => [...current, newMember(tools)]);
    setActiveMember(index);
    setLocalError(undefined);
  };
  const removeMember = (index: number) => {
    const next = removeDraftMember({ members, active: activeMember, primary: Number(primary) }, index);
    setMembers(next.members);
    setActiveMember(next.active);
    setPrimary(String(next.primary));
    setLocalError(undefined);
  };
  const membersReady = members.length <= MAX_DRAFT_MEMBERS && !draftMemberIssue(members);
  const memberNames = members.map((member, index) => member.name || `成员 ${index + 1}`);
  const primaryIndex = Number(primary);
  const primaryName = memberNames[primaryIndex];
  const otherNames = memberNames.filter((_, index) => index !== primaryIndex).join("、");
  const send = async (confirmed = false) => {
    if (busy || readingFilesRef.current) return;
    setLocalError(undefined);
    setCreationFailure(undefined);
    if (!workspaceId) { setLocalError("发送前请先选择工作空间。"); return; }
    if (!membersReady) { setLocalError("发送前请先添加成员，并选择可用的工具与模型。"); setShowConfig(true); return; }
    if (!prompt.trim() && !files.length) { setLocalError("请输入消息或选择图片、文件。"); return; }
    const plan = /^\/先出方案(?:\s+|$)/.exec(prompt.trim());
    const task = plan ? prompt.trim().slice(plan[0].length).trim() : prompt.trim();
    if (plan && !task && !files.length) { setLocalError("请输入要规划的任务或选择附件"); return; }
    const names = fullAccessNames(members, permissionMode);
    if (!confirmed && (names.length || permissionMode === "full-access")) { setConfirmNames(names); return; }
    setConfirmNames(undefined);
    const generatedTitle = title.trim() || task.split(/\r?\n/, 1)[0].slice(0, 60) || "新会话";
    try { await onCreate(generatedTitle, members, Number(primary), prompt.trim() || "请查看已发送的附件", files, primaryCoordination, permissionMode, confirmed); }
    catch (failure) {
      const feedback = conversationCreationFailure(failure, members);
      setCreationFailure(feedback); setLocalError(feedback.message);
      if (feedback.participantIndex !== undefined) { setActiveMember(feedback.participantIndex); setShowConfig(true); }
    }
  };
  return <section className="new-conversation-page">
    <div className="new-conversation-center">
      <Title order={1}>你想让成员做什么？</Title>
    </div>
    <div className="new-conversation-input-wrap" onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }} onDrop={event => { if (event.dataTransfer.files.length) { event.preventDefault(); event.stopPropagation(); addFiles(Array.from(event.dataTransfer.files)); } }}>
      <input ref={fileInput} type="file" multiple hidden onChange={event => { if (event.currentTarget.files) addFiles(Array.from(event.currentTarget.files)); event.currentTarget.value = ""; }}/>
      {!!files.length && <div className="composer-attachment-row" aria-label="待发送的图片和文件">{files.map((file, index) => <AttachmentPreview key={index} name={file.name} size={file.size} mimeType={attachmentMimeType(file.name, file.type)} source={file} disabled={busy} onRemove={() => { const next = filesRef.current.filter((_, item) => item !== index); filesRef.current = next; setFiles(next); }}/>)}</div>}
      {localError && <ConversationErrorNotice message={localError}>{!membersReady && <Button size="compact-xs" variant="subtle" onClick={openConfig}>配置成员</Button>}{creationFailure?.message === localError && creationFailure.refreshTools && <Button size="compact-xs" variant="subtle" loading={directory.loading} onClick={() => void getToolCatalog(client).refresh()}>刷新工具</Button>}</ConversationErrorNotice>}
      <div className="new-conversation-context">
        <WorkspacePicker workspaces={workspaces} workspaceId={workspaceId} busy={busy} onWorkspace={onWorkspace} onOpenWorkspace={onOpenWorkspace} onError={setLocalError}/>
        <button type="button" className={`new-conversation-context-chip ${membersReady ? "" : "is-missing"}`} onClick={openConfig}
          title={primaryName ? `主 Agent：${primaryName}${otherNames ? `；其他成员：${otherNames}` : ""}` : undefined}>
          {primaryName ? <><span className="draft-primary-badge">主</span>
            <span className="draft-member-names"><strong>{primaryName}</strong>{otherNames && `、${otherNames}`}</span></>
            : "添加成员"}<ChevronIcon open size={14}/>
        </button>
      </div>
      <Textarea ref={promptInput} aria-label="新会话输入" placeholder="随心输入要交办的内容…" autosize minRows={2} maxRows={5} value={prompt} onChange={event => { setPrompt(event.currentTarget.value); setLocalError(undefined); }} onPaste={event => { if (event.clipboardData.files.length) { event.preventDefault(); addFiles(Array.from(event.clipboardData.files)); } }} onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} onKeyDown={event => { if (suggestPlan && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && (event.key === "Enter" || event.key === "Tab")) { event.preventDefault(); pickPlan(); return; } if (event.key === "Enter" && !event.shiftKey && !composing && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) { event.preventDefault(); void send(); } }}/>
      {suggestPlan && <button type="button" className="composer-routing-trigger" onClick={pickPlan}>先出方案 · 本条消息及其分工只读</button>}
      {readingFiles > 0 && <Text size="xs" c="dimmed">正在读取拖入的文件…</Text>}
      <Group className="new-conversation-actions" justify="space-between" align="center"><Group gap="xs"><AttachmentPickerButton disabled={busy || readingFiles > 0} onClick={() => fileInput.current?.click()}/><PermissionMenu value={permissionMode} disabled={busy} onChange={setPermissionMode}/></Group><MessageActionButton action="send" primary loading={busy} disabled={(!prompt.trim() && !files.length) || busy || readingFiles > 0} onClick={() => void send()}/></Group>
      <FullAccessConfirmation names={confirmNames} onClose={() => setConfirmNames(undefined)} onConfirm={() => void send(true)}/>
      {showConfig && <div ref={configRef} className="new-conversation-config">
        <div className="new-conversation-details-row">
          <MemberSelect className="new-conversation-primary" comboboxProps={memberComboboxProps} label="主 Agent" value={primary} data={members.map((member, index) => ({ value: String(index), label: member.name || `成员 ${index + 1}` }))} onChange={value => setPrimary(value ?? "0")}/>
          <TextInput className="new-conversation-title-field" label="会话名称（可选）" placeholder="默认使用首行内容" value={title} onChange={event => setTitle(event.currentTarget.value)}/>
          {members.length > 1 && <PrimaryCoordinationSwitch checked={primaryCoordination} disabled={busy} onChange={setPrimaryCoordination}/>}
        </div>
        <MemberTabs members={members} active={activeMember} onSelect={setActiveMember} onAdd={addMember} onRemove={removeMember}/>
        <div className="new-conversation-config-body">
          {members[activeMember] ? <div id={`conversation-member-panel-${activeMember}`} role="tabpanel"><MemberEditor key={activeMember} sessionMode={permissionMode} member={members[activeMember]} tools={tools} client={client} onChange={next => { setMembers(current => current.map((value, memberIndex) => memberIndex === activeMember ? next : value)); }}/></div> : <Button variant="light" onClick={addMember}>＋ 添加第一位成员</Button>}
          {!tools.some(tool => tool.found && tool.supported) && <Alert color="orange">未检测到可用于会话的工具。请安装并登录受支持的 provider CLI。</Alert>}
        </div>
      </div>}
    </div>
  </section>;
}

export type HistoryCapability = { state: string; code?: string; error?: string };
export function historyCapabilityText(capability?: HistoryCapability): string {
  if (capability?.error) return capability.error;
  if (capability?.state === "verified") return "";
  if (!capability || capability.state === "running") return "正在读取工具配置…";
  return "当前 CLI 版本或配置无法隐藏旧历史，请检查工具设置。";
}

export function MemberHistoryIsolation({ member, client, onCapability, compact = false, needed = true, reason }: { member: MemberChoice; client: StudioApiClient; onCapability?: (capability: HistoryCapability | undefined) => void; compact?: boolean; needed?: boolean; reason?: string }) {
  const [capability, setCapability] = useState<HistoryCapability>();
  useEffect(() => { onCapability?.(capability); }, [capability, onCapability]);
  const profileRoute = `/api/v1/agents/tools/${encodeURIComponent(member.toolId)}`;
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout> | undefined; setCapability(undefined);
    const refresh = () => { if (member.toolId && member.model) void client.getJson<HistoryCapability>(`${profileRoute}/capability?model=${encodeURIComponent(member.model)}&reasoningEffort=${encodeURIComponent(member.reasoningEffort)}`).then(value => { if (live) { setCapability(value); if (value.state === "running") timer = setTimeout(refresh, 3000); } }).catch(failure => { if (live) setCapability({ state: "unavailable", error: memberProfileErrorMessage(failure) ?? "工具配置读取失败，请重新选择工具后再试。" }); }); };
    refresh();
    return () => { live = false; clearTimeout(timer); };
  }, [client, member.toolId, member.model, member.reasoningEffort]);
  if (!member.model || !needed || capability?.state === "verified") return null;
  const unavailable = capability?.state === "unavailable";
  if (compact) return <div className="invite-history-status" role={unavailable ? "alert" : "status"}>
    <span className="invite-status-icon" aria-hidden="true">i</span>
    <span>{unavailable || !capability || capability.state === "running" ? historyCapabilityText(capability) : reason ?? historyCapabilityText(capability)}</span>
  </div>;
  return unavailable ? <Alert color="orange">{historyCapabilityText(capability)}</Alert> : <Text size="xs" c="dimmed">{historyCapabilityText(capability)}</Text>;
}

export function MemberEditor({ member, tools, client, onChange, fixedTool = false, onCapability, plain = false, showHistoryIsolation = false, sessionMode }: { sessionMode?: SessionPermissionMode; member: MemberChoice; tools: ToolOption[]; client: StudioApiClient; onChange: (member: MemberChoice) => void; fixedTool?: boolean; onCapability?: (capability: HistoryCapability | undefined) => void; plain?: boolean; showHistoryIsolation?: boolean }) {
  const directory = useToolCatalog(client);
  const catalog = directory.models[member.toolId], error = directory.error ?? directory.modelErrors[member.toolId];
  const reasoningEfforts = memberReasoningEfforts(catalog, member.model);
  const updateProfile = (next: MemberChoice) => {
    if (!next.nameCustomized) next = { ...next, name: defaultMemberName(next.model) };
    onChange(next);
  };
  return <Stack className="conversation-member-editor" gap="xs" p={plain ? 0 : "sm"} style={plain ? undefined : { border: "1px solid var(--mantine-color-gray-3)", borderRadius: 8 }}>
    <div className="conversation-member-profile-row">
      <MemberSelect className="conversation-member-tool" label="CLI 工具" comboboxProps={memberComboboxProps} disabled={fixedTool} value={member.toolId || null} data={tools.map(tool => ({ value: tool.id, label: `${tool.name}${!tool.found ? "（未安装）" : !tool.supported ? "（当前不可用于会话）" : ""}`, disabled: !tool.found || !tool.supported }))} onChange={value => updateProfile({ ...member, toolId: value ?? "", model: "", reasoningEffort: "none" })} />
      <MemberSelect className="conversation-member-model" label="模型" comboboxProps={modelComboboxProps} searchable value={member.model || null} title={member.model || undefined} data={catalog?.models ?? []} placeholder={catalog ? "选择已发现的模型" : directory.loading ? "读取模型目录…" : "暂无模型，请刷新工具"} disabled={!catalog?.models.length} onChange={value => updateProfile({ ...member, model: value ?? "", reasoningEffort: memberReasoningEfforts(catalog, value ?? "").includes(member.reasoningEffort) ? member.reasoningEffort : "none" })} />
    </div>
    <div className="conversation-member-details-row">
      <MemberSelect className="conversation-member-reasoning" label="思考强度" comboboxProps={memberComboboxProps} value={member.reasoningEffort} data={reasoningEfforts.map(value => ({ value, label: value === "none" ? "工具默认" : value }))} onChange={value => updateProfile({ ...member, reasoningEffort: value ?? "none" })} />
      <TextInput className="conversation-member-name" label="成员名称（可选）" placeholder="默认使用模型自动命名" disabled={fixedTool} value={member.nameCustomized === false ? "" : member.name} onChange={event => {
        const name = event.currentTarget.value;
        onChange({ ...member, name: name.trim() ? name : defaultMemberName(member.model), nameCustomized: !!name.trim() });
      }} />
    </div>
    {!fixedTool && <MemberPermissionSelect value={member.permissionMode} sessionMode={sessionMode} onChange={permissionMode => onChange({ ...member, permissionMode })}/>}
    {(error || catalog?.diagnostic) && <Alert color="orange">{error ?? catalog?.diagnostic}<Button ml="xs" size="compact-xs" variant="subtle" loading={directory.loading} onClick={() => void getToolCatalog(client).refresh()}>刷新工具</Button></Alert>}
    {!plain && member.model && reasoningEfforts.length === 1 && !error && !catalog?.diagnostic && <Text size="xs" c="dimmed">该模型当前未提供可验证的强度选项，使用工具默认。</Text>}
    {showHistoryIsolation && <MemberHistoryIsolation member={member} client={client} onCapability={onCapability}/>}
  </Stack>;
}
