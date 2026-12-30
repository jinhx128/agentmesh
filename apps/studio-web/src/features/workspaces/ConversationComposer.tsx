import { SessionPermissionControl } from "./SessionPermissions.js";
import { ComposerRecipientPicker } from "./ComposerRecipientPicker.js";
import { MessageActionButton } from "./MessageActionButton.js";
import { ActionIcon, Alert, Button, Group, Modal, Stack, Text, Textarea } from "@mantine/core";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ConversationView, ConversationCommand } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { AttachmentComposer, AttachmentPickerButton, type AttachmentComposerHandle } from "./AttachmentComposer.js";
import { allowsEveryoneMention, everyoneMention, conversationSlashCommands, insertConversationSlash, parseConversationComposer, composerAddressing, composerRoute, composerRoutingVersion, coordinatedLabel, toggleMentionSelection, type ComposerResult, type DraftAddressing } from "./composer.js";
import { composerControl } from "./composer-control.js";
import { conversationErrorMessage } from "./errors.js";
import { contextLabel, activeContextUsage, allContextUsages } from "./context-usage.js";
import { ContextRing } from "./ContextRing.js";
import { useReplyFocus } from "./ReplyFocus.js";
const controlLabels = { reconcile: "待核对", restoring: "恢复中", deleted: "已删除" };

const commandOptions = {
    先出方案: { description: "本条消息及其分工只读，先提交方案", icon: "M4 3h12v14H4zM7 7h6M7 10h6M7 13h3" },
    进度: { description: "查看消息执行与队列状态", icon: "M3 13v-3m5 3V5m5 8V8m4 8H2" },
    暂停: { description: "暂停会话或指定请求", icon: "M5.5 4h2.5v12H5.5zM12 4h2.5v12H12z" },
    取消: { description: "取消指定请求及其子调用", icon: "M17.5 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0zM5 5l10 10" },
    重试: { description: "重试尚未启动的失败请求", icon: "M3 4v4h4M3.4 8A7 7 0 1 1 4 14" },
    邀请: { description: "添加成员并选择共享的旧记录", icon: "M12 6.5a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM2.5 16c.6-3 3-4.5 6.5-4.5 1.2 0 2.3.2 3.2.6M16 9v6m-3-3h6" },
    主: { description: "指定一位成员负责协调", icon: "m2.5 6 4 3.2L10 4l3.5 5.2 4-3.2-1.7 8H4.2zM5 17h10" },
} satisfies Record<(typeof conversationSlashCommands)[number], { description: string; icon: string }>;

export interface ComposerOptions extends DraftAddressing {
    attachmentIds: string[];
}
export function ConversationComposer({ client, conversation, text, onText, options, onOptions, busy, retryMessageId, onSubmit, onControl, onPermissionCommand, onCoordinationChange, onAutoParticipationChange, reconnecting, messageOnly, submitLabel, draftScope, onUploadBusy, active = true, getUploadRevision, onUploadedRevision, submitDisabled = false }: {
    client: StudioApiClient;
    conversation: ConversationView;
    text: string;
    onText: (text: string) => void;
    options: ComposerOptions;
    onOptions: (options: Partial<ComposerOptions>) => void;
    busy: boolean;
    retryMessageId?: string;
    onPermissionCommand?: (command: ConversationCommand, revision?: number) => Promise<void>;
    onControl?: (action: "pause" | "resume") => Promise<void>;
    onCoordinationChange?: (enabled: boolean) => Promise<boolean>;
    onAutoParticipationChange?: (enabled: boolean) => Promise<boolean>;
    reconnecting?: boolean;
    onSubmit: (result: ComposerResult) => Promise<void>;
    messageOnly?: boolean;
    submitLabel?: string;
    draftScope?: string;
    onUploadBusy?: (busy: boolean) => void;
    getUploadRevision?: () => number;
    onUploadedRevision?: (revision: number) => void;
    submitDisabled?: boolean;
    active?: boolean;
}) {
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const suggestionMenuId = useId();
    const suggestionList = useRef<HTMLDivElement>(null);
    const attachments = useRef<AttachmentComposerHandle>(null);
    const [dragging, setDragging] = useState(false);
    const [dismissed, setDismissed] = useState(false), [composing, setComposing] = useState(false), [menuIndex, setMenuIndex] = useState(0), [uploading, setUploading] = useState(false), [error, setError] = useState<string>(), [confirm, setConfirm] = useState<Extract<ComposerResult, {
        type: "command";
    }>>();
    const members = useMemo(() => conversation.participants.filter(member => member.enabled), [conversation.participants]);
    const primary = members.find(member => member.id === conversation.primaryParticipantId), slash = /^\/([^\s]*)$/.exec(text), items = conversationSlashCommands.filter(command => !slash || command.startsWith(slash[1]));
    const version = composerRoutingVersion(conversation);
    // A disappeared v2 recipient may be the promised coordinator. Keep it until the user edits the draft.
    const explicitIds = useMemo(() => messageOnly || version === 2 ? options.participantIds : options.participantIds?.filter(id => members.some(member => member.id === id)), [members, options.participantIds, messageOnly, version]);
    const addressing = composerAddressing(text, conversation, { ...options, participantIds: explicitIds, messageOnly });
    const { participantIds } = addressing;
    const unavailable = participantIds.filter(id => !members.some(member => member.id === id));
    const recipientChoices = [...members, ...unavailable.map(id => ({ id, enabled: false,
        name: `${conversation.participants.find(p => p.id === id)?.name ?? "成员"}（已退出，请移除或改选）` }))];
    const { coordinator, manual, attachmentRecipients } = composerRoute(conversation, participantIds, options.coordinatorParticipantId);
    const staleSelection = unavailable.length > 0;
    const staleNotice = "所选成员已退出，请在成员菜单中移除或改选后再发送。";
    const attachmentHint = staleSelection ? staleNotice : attachmentRecipients.length > 1
        ? `附件需授权给：${attachmentRecipients.map(id => members.find(member => member.id === id)?.name).join("、")}；可在附件图标中核对。`
        : "添加图片或文件，也可拖入或粘贴图片";
    // The round only freezes auto participation when coordination is on and the primary leads several
    // members; both switches can be set independently, so mirror the runtime's condition here.
    const autoCandidates = conversation.primaryCoordination === true && conversation.coordinatorAutoParticipation === true && participantIds.length > 1
        && participantIds.some(id => id !== conversation.primaryParticipantId);
    const routingLabel = staleSelection ? staleNotice : coordinator ? coordinatedLabel(conversation, participantIds, coordinator, autoCandidates)
        : `本会话 · ${attachmentRecipients.map(id => members.find(member => member.id === id)?.name ?? "已退出成员").join("、")} 接收`;
    const { participantId: focusedMember } = useReplyFocus();
    const liveContext = activeContextUsage(conversation, participantIds, focusedMember);
    const contextHint = liveContext ? `${liveContext.name ?? "成员"} · 上下文 ${contextLabel(liveContext.usage)}` : "";
    const lockWhenCoordinated = messageOnly === true || !/^\/(?:主|暂停|继续|取消)(?:\s|$)/.test(text.trimStart());
    useEffect(() => {
        const rosterChanged = explicitIds && options.participantIds && explicitIds.length !== options.participantIds.length;
        if (rosterChanged || (!staleSelection && options.coordinatorParticipantId !== manual)) onOptions({
            ...(rosterChanged ? { participantIds: explicitIds, mentionIds: options.mentionIds?.filter(id => explicitIds.includes(id)) } : {}), coordinatorParticipantId: manual });
    }, [explicitIds, options.participantIds, options.mentionIds, options.coordinatorParticipantId, staleSelection, manual, onOptions]);
    useEffect(() => { onUploadBusy?.(uploading); return () => onUploadBusy?.(false); }, [uploading, onUploadBusy]);
    const showCommands = !messageOnly && !composing && !dismissed && !!slash, tail = !composing && !dismissed && !text.includes("```") ? /@([^\s@]*)$/.exec(text) : null;
    const activeCommand = showCommands && items.length ? items[menuIndex % items.length] : undefined;
    const candidates: { id: string | null; name: string; detail: string }[] = tail ? members
        .filter(member => member.name.toLowerCase().includes(tail[1].toLowerCase()))
        .map(member => ({ id: member.id, name: member.name, detail: member.profile?.model !== member.name ? member.profile?.model ?? "" : "" })) : [];
    if (tail && members.length > 1 && everyoneMention.includes(tail[1]) && allowsEveryoneMention(text, messageOnly)) {
        candidates.unshift({ id: null, name: everyoneMention, detail: `全部 ${members.length} 位成员` });
    }
    const highlightedMember = candidates.length ? candidates[menuIndex % candidates.length] : undefined;
    const recipientSelected = (id: string) => participantIds.includes(id);
    const optionId = (index: number) => `${suggestionMenuId}-option-${index}`;
    const optionCount = activeCommand ? items.length : candidates.length;
    const activeOptionId = optionCount ? optionId(menuIndex % optionCount) : undefined;
    useEffect(() => {
        const list = suggestionList.current;
        if (list && list.scrollHeight > list.clientHeight) {
            list.querySelector('[data-highlighted="true"]')?.scrollIntoView({ block: "nearest" });
        }
    }, [activeOptionId, activeCommand, highlightedMember?.id]);
    const [submittingControl, setSubmittingControl] = useState(false);
    const [acknowledgedRevision, setAcknowledgedRevision] = useState<number>();
    const controlBusy = submittingControl || (acknowledgedRevision !== undefined && acknowledgedRevision === conversation.revision);
    const control = onControl && !messageOnly ? composerControl(conversation) : "send";
    const hasDraft = !!text.trim() || options.attachmentIds.length > 0;
    const canContinue = control === "send" && conversation.state === "paused" && !hasDraft && !submitDisabled && !busy && !uploading && !controlBusy && !reconnecting;
    const canSend = hasDraft && !submitDisabled && !staleSelection && !busy && !uploading && !controlBusy && !reconnecting && conversation.state !== "deleted" && (control === "send" || control === "pause");
    const resumeConversation = async () => {
        if (!onControl || !canContinue) return;
        setSubmittingControl(true);
        setError(undefined);
        try {
            await onControl("resume");
            setAcknowledgedRevision(conversation.revision);
        }
        catch (failure) {
            if (!/REVISION_CONFLICT/.test(failure instanceof Error ? failure.message : String(failure))) setError(conversationErrorMessage(failure));
        }
        finally { setSubmittingControl(false); }
    };
    const toggleControl = async () => {
        if (!onControl || controlBusy || control !== "pause") return;
        setSubmittingControl(true);
        setError(undefined);
        try {
            await onControl(control);
            setAcknowledgedRevision(conversation.revision);
        }
        catch (failure) {
            // Streaming updates can briefly race pause/resume. WorkspaceClient already refreshed and retried;
            // keep the control available instead of replacing the composer with a stale-revision banner.
            if (!/REVISION_CONFLICT/.test(failure instanceof Error ? failure.message : String(failure))) setError(conversationErrorMessage(failure));
        }
        finally { setSubmittingControl(false); }
    };
    const send = async () => {
        setError(undefined);
        try {
            const result = parseConversationComposer(text, conversation, { ...options, participantIds: explicitIds, retryMessageId, messageOnly });
            if (result.type === "command" && result.confirm) {
                setConfirm(result);
                return;
            }
            await onSubmit(result);
        }
        catch (failure) {
            setError(conversationErrorMessage(failure));
        }
    };
    const pickCommand = (command: string) => { onText(insertConversationSlash(command, text)); setDismissed(true); setMenuIndex(0); inputRef.current?.focus(); };
    const pickMention = (id: string | null) => {
        // Commit any preceding typed mentions first when completing the last @ token.
        const before = composerAddressing(text.slice(0, tail?.index), conversation, { ...options, participantIds: explicitIds, messageOnly });
        const next = toggleMentionSelection({ participantIds: before.mentioned, mentionIds: before.mentionIds, id,
            memberIds: members.map(member => member.id), routingVersion: version });
        onOptions(next);
        onText(before.withoutMentions);
        setMenuIndex(0);
        inputRef.current?.focus();
    };
    return <Stack gap="xs" className={`conversation-composer${dragging ? " is-file-dragging" : ""}`} onDragOver={event => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDragging(true); } }} onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false); }} onDrop={event => { setDragging(false); if (event.dataTransfer.files.length) { event.preventDefault(); event.stopPropagation(); attachments.current?.addFiles(Array.from(event.dataTransfer.files)); } }}>
  <AttachmentComposer key={JSON.stringify([conversation.workspaceId, conversation.id])} active={active} client={client} conversation={conversation} selectedIds={options.attachmentIds} onSelected={attachmentIds => onOptions({ attachmentIds })} onBusy={setUploading} handleRef={attachments} recipientIds={attachmentRecipients} draftScope={draftScope} onCommand={onPermissionCommand} getUploadRevision={getUploadRevision} onUploadedRevision={onUploadedRevision}/>
  {error && <Alert color="red">{error}</Alert>}
  <div className={activeOptionId ? "composer-input-shell has-suggestions" : "composer-input-shell"}><Textarea ref={inputRef} aria-controls={activeOptionId ? suggestionMenuId : undefined} aria-activedescendant={activeOptionId} aria-label="消息" placeholder={dragging ? "松开发送图片或文件…" : "发送消息，输入 @ 选择成员，/ 查看操作…"} value={text} onChange={event => { onText(event.currentTarget.value); setDismissed(false); setMenuIndex(0); }} onPaste={event => { const files = Array.from(event.clipboardData.files); if (files.length) { event.preventDefault(); attachments.current?.addFiles(files); } }} minRows={2} maxRows={5} autosize onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} onKeyDown={event => {
            if (composing || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
                return;
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey || !event.shiftKey)) {
                event.preventDefault();
                if (candidates.length && !showCommands && !event.metaKey && !event.ctrlKey) {
                    pickMention(candidates[menuIndex % candidates.length].id);
                    return;
                }
                if (showCommands && items.length && !event.metaKey && !event.ctrlKey) {
                    pickCommand(items[menuIndex % items.length]);
                    return;
                }
                if (canSend)
                    void send();
                return;
            }
            const count = showCommands ? items.length : candidates.length;
            if (count && ["ArrowDown", "ArrowUp"].includes(event.key)) {
                event.preventDefault();
                setMenuIndex(index => (index + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
                return;
            }
            if (event.key === "Escape") {
                setDismissed(true);
                return;
            }
        }}/>
    {activeCommand ? <div ref={suggestionList} id={suggestionMenuId} className="composer-suggestion-popover composer-compact-menu composer-command-menu" role="listbox" aria-label="会话命令">
      {items.map((command, index) => {
        const { description, icon } = commandOptions[command];
        return <button key={command} type="button" role="option" id={optionId(index)} data-highlighted={command === activeCommand} aria-selected={command === activeCommand} tabIndex={-1}
          title={description} onPointerMove={() => setMenuIndex(index)} onClick={() => pickCommand(command)}>
          <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icon}/></svg>
          <strong>{command === "主" ? "切换主 Agent" : command}</strong><small>{description}</small>
        </button>;
      })}
    </div> : !!candidates.length && <div ref={suggestionList} id={suggestionMenuId} className="composer-suggestion-popover composer-compact-menu composer-mention-menu" role="listbox" aria-multiselectable="true" aria-label="成员候选">
      {candidates.map((member, index) => {
        const checked = member.id === null ? members.every(item => recipientSelected(item.id)) : recipientSelected(member.id);
        return <button key={member.id ?? "@everyone"} type="button" role="option" tabIndex={-1} id={optionId(index)}
          data-highlighted={member === highlightedMember} aria-selected={checked} title={member.name}
          onPointerMove={() => setMenuIndex(index)} onClick={() => pickMention(member.id)}>
          <span className="mention-symbol" aria-hidden="true">@</span><strong>{member.name}</strong>
          {member.id !== null && member.id === primary?.id && <span className="draft-primary-badge">主</span>}
          {member.detail && <small>{member.detail}</small>}
          {checked && <span className="mention-check" aria-hidden="true">✓</span>}
        </button>;
      })}
    </div>}
  </div>
  <Group justify="space-between" className="composer-toolbar">
    <AttachmentPickerButton title={attachmentHint} disabled={busy} onClick={() => attachments.current?.openPicker()}/>
  {!messageOnly && onPermissionCommand && <SessionPermissionControl conversation={conversation} disabled={busy || reconnecting || conversation.state === "deleted"} onCommand={onPermissionCommand}/>}
  <div className="composer-routing">
    <ComposerRecipientPicker choices={recipientChoices} participantIds={participantIds} mentionIds={addressing.mentionIds} coordinatorParticipantId={manual} routingVersion={version} primaryId={conversation.primaryParticipantId} coordination={conversation.primaryCoordination}
      autoParticipation={conversation.coordinatorAutoParticipation === true}
      lockWhenCoordinated={lockWhenCoordinated}
      showParticipationSwitch={members.length > 1 && conversation.primaryCoordination === true}
      participationSwitchDisabled={busy || reconnecting === true || !onAutoParticipationChange} routingLabel={routingLabel} onApply={async (changes, coordination, autoParticipation) => {
          if (coordination !== undefined && !(await onCoordinationChange?.(coordination))) return;
          if (autoParticipation !== undefined && !(await onAutoParticipationChange?.(autoParticipation))) return;
          if (changes.participantIds && addressing.withoutMentions !== text) onText(addressing.withoutMentions);
          onOptions(changes);
      }}/>
    <span className="composer-routing-summary" tabIndex={0} title={routingLabel}>{routingLabel}</span>
  </div>
    <Group gap="xs" className="composer-send-actions">
      {liveContext && <ContextRing entries={allContextUsages(conversation)} currentId={liveContext.participantId} label={contextHint}/>}
      {control === "pause" && hasDraft && <MessageActionButton action="send" label="发送消息" primary disabled={!canSend} onClick={() => void send()}/>}
      {control === "restoring"
        ? <MessageActionButton action="send" label="正在继续会话" primary disabled loading onClick={() => {}}/>
        : control === "send"
        ? conversation.state === "paused" && !hasDraft
            ? controlBusy
                ? <MessageActionButton action="send" label="正在继续会话" primary disabled loading onClick={() => {}}/>
                : <MessageActionButton action="send" label="继续会话" primary disabled={!canContinue} onClick={() => void resumeConversation()}/>
            : <MessageActionButton action="send" label={submitLabel} primary disabled={!canSend} loading={busy} onClick={() => void send()}/>
        : control === "pause" ? controlBusy
            ? <MessageActionButton action="pause" label="正在暂停" primary disabled loading onClick={() => {}}/>
            : <MessageActionButton action="pause" label="暂停当前会话的全部成员" primary disabled={busy || reconnecting} onClick={() => void toggleControl()}/>
        : control === "stopping" ? <MessageActionButton action="pause" label="正在停止" primary disabled loading onClick={() => {}}/>
        : <Button disabled>{controlLabels[control]}</Button>}
    </Group>
  </Group>
  <Modal opened={!!confirm} onClose={() => setConfirm(undefined)} title="确认命令影响" size="var(--studio-dialog-confirm)"><Stack><Text>{confirm?.confirm}</Text><Group justify="flex-end"><Button variant="default" onClick={() => setConfirm(undefined)}>保留草稿</Button><Button color="orange" disabled={busy} onClick={() => {
            if (confirm)
                void onSubmit(confirm).then(() => setConfirm(undefined)).catch(failure => { setConfirm(undefined); setError(String(failure)); });
        }}>确认执行</Button></Group></Stack></Modal>
 </Stack>;
}
