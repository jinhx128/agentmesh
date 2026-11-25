import { PrimaryCoordinationSwitch } from "./PrimaryCoordinationSwitch.js";
import { MessageActionButton } from "./MessageActionButton.js";
import { Alert, Button, Group, Modal, Popover, Stack, Text, Textarea } from "@mantine/core";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { AttachmentComposer, AttachmentPickerButton, type AttachmentComposerHandle } from "./AttachmentComposer.js";
import { allowsEveryoneMention, everyoneMention, conversationSlashCommands, insertConversationSlash, parseConversationComposer, coordinatedLabel, needsCoordinator, routingRecipients, type ComposerResult } from "./composer.js";
import { ChevronIcon } from "./WorkspaceIcons.js";
import { composerControl } from "./composer-control.js";
import { conversationErrorMessage } from "./errors.js";
const controlLabels = { resume: "继续", stopping: "停止中", reconcile: "待核对", restoring: "恢复中", deleted: "已删除" };

export interface ComposerOptions {
    participantIds: string[];
    attachmentIds: string[];
}
export function ConversationComposer({ client, conversation, text, onText, options, onOptions, busy, retryMessageId, onSubmit, onControl, onCoordinationChange, reconnecting, messageOnly, submitLabel, draftScope, onUploadBusy }: {
    client: StudioApiClient;
    conversation: ConversationView;
    text: string;
    onText: (text: string) => void;
    options: ComposerOptions;
    onOptions: (options: Partial<ComposerOptions>) => void;
    busy: boolean;
    retryMessageId?: string;
    onControl?: (action: "pause" | "resume") => Promise<void>;
    onCoordinationChange?: (enabled: boolean) => void;
    reconnecting?: boolean;
    onSubmit: (result: ComposerResult) => Promise<void>;
    messageOnly?: boolean;
    submitLabel?: string;
    draftScope?: string;
    onUploadBusy?: (busy: boolean) => void;
}) {
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const attachments = useRef<AttachmentComposerHandle>(null);
    const [dragging, setDragging] = useState(false);
    const [dismissed, setDismissed] = useState(false), [composing, setComposing] = useState(false), [menuIndex, setMenuIndex] = useState(0), [uploading, setUploading] = useState(false), [error, setError] = useState<string>(), [confirm, setConfirm] = useState<Extract<ComposerResult, {
        type: "command";
    }>>();
    const members = conversation.participants.filter(member => member.enabled), primary = members.find(member => member.id === conversation.primaryParticipantId), slash = /^\/([^\s]*)$/.exec(text), items = conversationSlashCommands.filter(command => !slash || command.startsWith(slash[1]));
    const participantIds = useMemo(() => messageOnly ? options.participantIds : options.participantIds.filter(id => conversation.participants.some(member => member.enabled && member.id === id)), [conversation.participants, options.participantIds, messageOnly]);
    // Revisions can retain an unavailable recipient until the user explicitly removes it.
    const recipientChoices = [...members, ...participantIds.filter(id => !members.some(member => member.id === id))
        .map(id => ({ id, name: "已退出成员（请移除或改选）" }))];
    const previewIds = useMemo(() => {
        try { const result = parseConversationComposer(text, conversation, { ...options, participantIds, messageOnly }); return result.type === "command" && result.command.kind === "send" ? result.command.participantIds ?? [] : participantIds; }
        catch { return participantIds; }
    }, [text, conversation, participantIds, options, messageOnly]);
    const attachmentRecipients = routingRecipients(conversation, previewIds);
    const attachmentHint = attachmentRecipients.length > 1
        ? `附件需授权给：${attachmentRecipients.map(id => members.find(member => member.id === id)?.name).join("、")}；可在附件图标中核对。`
        : "添加图片或文件，也可拖入或粘贴图片";
    const routingLabel = needsCoordinator(conversation, previewIds) ? coordinatedLabel(conversation, previewIds)
        : `本会话 · ${attachmentRecipients.map(id => members.find(member => member.id === id)?.name ?? "已退出成员").join("、")} 接收`;
    const lockPrimary = conversation.primaryCoordination === true && (messageOnly || !/^\/(?:主|暂停|继续|取消)(?:\s|$)/.test(text.trimStart()));
    useEffect(() => {
        // Keep the per-conversation draft selection in sync with roster changes.
        if (participantIds.length !== options.participantIds.length) onOptions({ participantIds });
    }, [participantIds, options.participantIds, onOptions]);
    useEffect(() => { onUploadBusy?.(uploading); return () => onUploadBusy?.(false); }, [uploading, onUploadBusy]);
    const showCommands = !messageOnly && !composing && !dismissed && !!slash, tail = !composing && !dismissed && !text.includes("```") ? /@([^\s@]*)$/.exec(text) : null;
    const candidates: { id: string | null; name: string; detail: string }[] = tail ? members
        .filter(member => member.name.toLowerCase().includes(tail[1].toLowerCase()))
        .map(member => ({ id: member.id, name: member.name, detail: member.profile?.model ?? "会话成员" })) : [];
    if (tail && members.length > 1 && everyoneMention.includes(tail[1]) && allowsEveryoneMention(text, messageOnly)) {
        candidates.unshift({ id: null, name: everyoneMention, detail: `全部 ${members.length} 位成员` });
    }
    const [submittingControl, setSubmittingControl] = useState(false);
    const [acknowledgedRevision, setAcknowledgedRevision] = useState<number>();
    const controlBusy = submittingControl || (acknowledgedRevision !== undefined && acknowledgedRevision === conversation.revision);
    const control = onControl && !messageOnly ? composerControl(conversation) : "send";
    const hasDraft = !!text.trim() || options.attachmentIds.length > 0;
    const canSend = hasDraft && !busy && !uploading && !controlBusy && !reconnecting && conversation.state !== "deleted" && (control === "send" || control === "pause");
    const toggleControl = async () => {
        if (!onControl || controlBusy || (control !== "pause" && control !== "resume")) return;
        setSubmittingControl(true);
        setError(undefined);
        try {
            await onControl(control);
            setAcknowledgedRevision(conversation.revision);
        }
        catch (failure) { setError(conversationErrorMessage(failure)); }
        finally { setSubmittingControl(false); }
    };
    const send = async () => {
        setError(undefined);
        try {
            const result = parseConversationComposer(text, conversation, { ...options, participantIds, retryMessageId, messageOnly });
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
    const pickCommand = (command: string) => { onText(insertConversationSlash(command, text)); setDismissed(true); setMenuIndex(0); };
    const pickMention = (id: string | null) => {
        onOptions({ participantIds: id === null ? members.map(member => member.id) : [...new Set([...participantIds, id])] });
        onText(text.slice(0, tail?.index));
        setMenuIndex(0);
        inputRef.current?.focus();
    };
    return <Stack gap="xs" className={`conversation-composer${dragging ? " is-file-dragging" : ""}`} onDragOver={event => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDragging(true); } }} onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false); }} onDrop={event => { setDragging(false); if (event.dataTransfer.files.length) { event.preventDefault(); event.stopPropagation(); attachments.current?.addFiles(Array.from(event.dataTransfer.files)); } }}>
  <AttachmentComposer key={JSON.stringify([conversation.workspaceId, conversation.id])} client={client} conversation={conversation} selectedIds={options.attachmentIds} onSelected={attachmentIds => onOptions({ attachmentIds })} onBusy={setUploading} handleRef={attachments} recipientIds={attachmentRecipients} draftScope={draftScope}/>
  {error && <Alert color="red">{error}</Alert>}
  <div className="composer-input-shell"><Textarea ref={inputRef} aria-label={`消息 · 默认给 ${primary?.name ?? "主 Agent"}`} placeholder={dragging ? "松开发送图片或文件…" : "发送消息，输入 @ 选择成员，/ 查看操作…"} value={text} onChange={event => { onText(event.currentTarget.value); setDismissed(false); setMenuIndex(0); }} onPaste={event => { const files = Array.from(event.clipboardData.files); if (files.length) { event.preventDefault(); attachments.current?.addFiles(files); } }} minRows={2} maxRows={5} autosize onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} onKeyDown={event => {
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
    {(showCommands && !!items.length || !!candidates.length) && <div className="composer-suggestion-popover" role="listbox" aria-label={showCommands ? "会话命令" : "成员候选"}>
      {showCommands ? items.map((command, index) => <button type="button" key={command} className={menuIndex % Math.max(items.length, 1) === index ? "is-active" : ""} onClick={() => pickCommand(command)}><span className="composer-suggestion-icon">/</span><span><strong>/{command}</strong><small>{commandDescription(command)}</small></span><span aria-hidden="true">›</span></button>) : candidates.map((member, index) => <button type="button" key={member.id === null ? "everyone" : `member:${member.id}`} className={index === menuIndex % candidates.length ? "is-active" : ""} onClick={() => pickMention(member.id)}><span className="composer-suggestion-icon member">@</span><span><strong>{member.name}</strong><small>{member.detail}</small></span><span aria-hidden="true">{member.id && (participantIds.includes(member.id) || lockPrimary && member.id === primary?.id) ? "✓" : "›"}</span></button>)}
    </div>}
  </div>
  <Group justify="space-between" className="composer-toolbar">
    <AttachmentPickerButton title={attachmentHint} disabled={busy} onClick={() => attachments.current?.openPicker()}/>
  <div className="composer-routing">
    <Popover position="top-end" offset={6} width="min(288px, calc(100vw - 24px))" withinPortal trapFocus>
      <Popover.Target><button type="button" className="composer-routing-trigger" title={routingLabel}>选择成员<ChevronIcon open size={14}/></button></Popover.Target>
      <Popover.Dropdown className="composer-recipient-menu">
        <div className="composer-recipient-heading">
          <span>参与成员</span>
          {members.length > 1 && conversation.primaryCoordination !== undefined
            ? <PrimaryCoordinationSwitch checked={conversation.primaryCoordination} disabled={busy || reconnecting || !onCoordinationChange} onChange={enabled => onCoordinationChange?.(enabled)}/>
            : <small>留空时发给主 Agent</small>}
        </div>
        <div className="composer-recipient-list">
          {recipientChoices.map(({ id, name }) => {
            const locked = lockPrimary && id === primary?.id;
            const selected = locked || participantIds.includes(id);
            return <label key={id} className="composer-recipient-row" title={locked ? "主 Agent 全程协调已开启" : name}>
              <input type="checkbox" checked={selected} disabled={locked} onChange={() => onOptions({ participantIds: selected ? participantIds.filter(value => value !== id) : [...participantIds, id] })}/>
              <span>{name}{id === primary?.id && <small>主</small>}</span><i aria-hidden="true"/>
            </label>;
          })}
        </div>
      </Popover.Dropdown>
    </Popover>
    <span className="composer-routing-summary" title={routingLabel}>{routingLabel}</span>
  </div>
    <Group gap="xs" className="composer-send-actions">
      {control === "pause" && hasDraft && <MessageActionButton action="send" label="发送消息" disabled={!canSend} onClick={() => void send()}/>}
      {control === "send"
        ? <MessageActionButton action="send" label={submitLabel} primary disabled={!canSend} loading={busy} onClick={() => void send()}/>
        : control === "pause" ? <MessageActionButton action="pause" label="暂停当前会话的全部成员" primary disabled={busy || reconnecting} loading={controlBusy} onClick={() => void toggleControl()}/>
        : <Button disabled={busy || reconnecting || control !== "resume"} loading={controlBusy}
            title={control === "resume" ? "继续当前会话" : undefined}
            onClick={() => void toggleControl()}>{controlLabels[control]}</Button>}
    </Group>
  </Group>
  <Modal opened={!!confirm} onClose={() => setConfirm(undefined)} title="确认命令影响" size="var(--studio-dialog-confirm)"><Stack><Text>{confirm?.confirm}</Text><Group justify="flex-end"><Button variant="default" onClick={() => setConfirm(undefined)}>保留草稿</Button><Button color="orange" disabled={busy} onClick={() => {
            if (confirm)
                void onSubmit(confirm).then(() => setConfirm(undefined)).catch(failure => { setConfirm(undefined); setError(String(failure)); });
        }}>确认执行</Button></Group></Stack></Modal>
 </Stack>;
}


function commandDescription(command: string): string {
    const descriptions: Record<string, string> = {
        进度: "查看消息执行与队列状态", 暂停: "暂停会话，或 @ 成员定位一条请求", 继续: "明确恢复会话或指定请求", 重试: "重试尚未启动的失败请求", 取消: "取消明确指定的请求及其子调用", 邀请: "邀请成员并选择历史", 主: "切换当前会话的主 Agent",
    };
    return descriptions[command] ?? "执行会话命令";
}
