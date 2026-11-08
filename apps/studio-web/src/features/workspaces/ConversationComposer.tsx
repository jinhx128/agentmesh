import { Alert, Button, Checkbox, Group, Modal, MultiSelect, Select, Stack, Text, Textarea } from "@mantine/core";
import { useState } from "react";
import type { ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { AttachmentComposer } from "./AttachmentComposer.js";
import { conversationSlashCommands, insertConversationSlash, parseConversationComposer, type ComposerResult } from "./composer.js";
export interface ComposerOptions {
    participantIds: string[];
    attachmentIds: string[];
    workItemId?: string | null;
    taskId?: string;
    requireAcceptance?: boolean;
}
export function ConversationComposer({ client, conversation, text, onText, options, onOptions, busy, retryMessageId, onSubmit }: {
    client: StudioApiClient;
    conversation: ConversationView;
    text: string;
    onText: (text: string) => void;
    options: ComposerOptions;
    onOptions: (options: Partial<ComposerOptions>) => void;
    busy: boolean;
    retryMessageId?: string;
    onSubmit: (result: ComposerResult) => Promise<void>;
}) {
    const [dismissed, setDismissed] = useState(false), [composing, setComposing] = useState(false), [menuIndex, setMenuIndex] = useState(0), [uploading, setUploading] = useState(false), [error, setError] = useState<string>(), [confirm, setConfirm] = useState<Extract<ComposerResult, {
        type: "command";
    }>>();
    const members = conversation.participants.filter(member => member.enabled), primary = members.find(member => member.id === conversation.primaryParticipantId), slash = /^\/([^\s]*)$/.exec(text), items = conversationSlashCommands.filter(command => !slash || command.startsWith(slash[1]));
    const showCommands = !composing && !dismissed && !!slash, tail = !composing && !dismissed && !text.includes("```") ? /@([^\s@]*)$/.exec(text) : null, candidates = tail ? members.filter(member => member.name.toLowerCase().includes(tail[1].toLowerCase())) : [];
    const canSend = !busy && !uploading && conversation.state !== "deleted" && (!text.trim() && !options.attachmentIds.length ? false : true);
    const send = async () => {
        setError(undefined);
        try {
            const result = parseConversationComposer(text, conversation, { ...options, retryMessageId });
            if (result.type === "command" && result.confirm) {
                setConfirm(result);
                return;
            }
            await onSubmit(result);
        }
        catch (failure) {
            setError(failure instanceof Error ? failure.message : String(failure));
        }
    };
    const pickCommand = (command: string) => { onText(insertConversationSlash(command, text)); setDismissed(true); setMenuIndex(0); };
    const pickMember = (id: string) => { onOptions({ participantIds: [...new Set([...options.participantIds, id])] }); onText(text.replace(/@[^\s@]*$/, "")); setMenuIndex(0); };
    const selectedWork = options.workItemId === null ? undefined : options.workItemId ? conversation.work?.find(work => work.goal.id === options.workItemId) : conversation.work?.find(work => !["completed", "cancelled", "failed"].includes(work.goal.state));
    return <Stack gap="xs" className="conversation-composer">
  {error && <Alert color="red">{error}</Alert>}
  <details className="composer-routing"><summary>本会话 · {options.participantIds.length ? options.participantIds.map(id => members.find(m => m.id === id)?.name).join("、") : primary?.name ?? "主 Agent"} 接收 <span>定向与工作对象 ⌄</span></summary><Group grow><MultiSelect label="接收成员（留空默认主 Agent）" value={options.participantIds} data={members.map(member => ({ value: member.id, label: `@${member.name}` }))} onChange={participantIds => onOptions({ participantIds })}/>
   {!!conversation.work?.length && <Select label="命令作用对象" value={options.workItemId === null ? "conversation" : options.workItemId ?? selectedWork?.goal.id ?? "conversation"} data={[{ value: "conversation", label: "当前会话" }, ...conversation.work.map(work => ({ value: work.goal.id, label: `${work.goal.title} · ${work.goal.state}` }))]} onChange={id => onOptions({ workItemId: id === "conversation" ? null : id ?? undefined, taskId: undefined })}/>}</Group></details>
  {text.startsWith("/复核") && selectedWork && <Select label="复核步骤" value={options.taskId ?? null} data={selectedWork.tasks.map(task => ({ value: task.id, label: `${task.title} · ${task.state}` }))} onChange={id => onOptions({ taskId: id ?? undefined })}/>}
  <div className="composer-input-shell"><Textarea aria-label={`消息 · 默认给 ${primary?.name ?? "主 Agent"}`} placeholder="继续交办，或输入 / 查看命令，@ 定向成员…" value={text} onChange={event => { onText(event.currentTarget.value); setDismissed(false); setMenuIndex(0); }} minRows={3} maxRows={8} autosize onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} onKeyDown={event => {
            if (composing || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
                return;
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey || !event.shiftKey)) {
                event.preventDefault();
                if (candidates.length && !showCommands && !event.metaKey && !event.ctrlKey) {
                    pickMember(candidates[menuIndex % candidates.length].id);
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
      {showCommands ? items.map((command, index) => <button type="button" key={command} className={menuIndex % Math.max(items.length, 1) === index ? "is-active" : ""} onClick={() => pickCommand(command)}><span className="composer-suggestion-icon">/</span><span><strong>/{command}</strong><small>{commandDescription(command)}</small></span><span aria-hidden="true">›</span></button>) : candidates.map((member, index) => <button type="button" key={member.id} className={index === menuIndex % candidates.length ? "is-active" : ""} onClick={() => pickMember(member.id)}><span className="composer-suggestion-icon member">@</span><span><strong>{member.name}</strong><small>{member.responsibility || "会话成员"}</small></span><span aria-hidden="true">›</span></button>)}
    </div>}
  </div>
  {text.startsWith("/交办") && <Checkbox label="成果完成后需要我确认采纳" checked={options.requireAcceptance ?? false} onChange={event => onOptions({ requireAcceptance: event.currentTarget.checked })}/>}
  <details className="composer-attachments"><summary>＋ 附件{options.attachmentIds.length ? ` · 已选 ${options.attachmentIds.length} 个` : "与文件权限"}</summary><AttachmentComposer key={JSON.stringify([conversation.workspaceId, conversation.id])} client={client} conversation={conversation} selectedIds={options.attachmentIds} onSelected={attachmentIds => onOptions({ attachmentIds })} onBusy={setUploading}/></details>
  <Group justify="space-between"><Text size="xs" c="dimmed">未 @ 时由主 Agent 接收 · Enter 发送 · Shift+Enter 换行</Text><Button disabled={!canSend} loading={busy} onClick={() => void send()}>发送</Button></Group>
  <Modal opened={!!confirm} onClose={() => setConfirm(undefined)} title="确认命令影响"><Stack><Text>{confirm?.confirm}</Text><Group justify="flex-end"><Button variant="default" onClick={() => setConfirm(undefined)}>保留草稿</Button><Button color="orange" disabled={busy} onClick={() => {
            if (confirm)
                void onSubmit(confirm).then(() => setConfirm(undefined)).catch(failure => { setConfirm(undefined); setError(String(failure)); });
        }}>确认执行</Button></Group></Stack></Modal>
 </Stack>;
}

function commandDescription(command: string): string {
    const descriptions: Record<string, string> = {
        交办: "创建并分派一项明确工作", 补充: "向当前工作补充要求", 进度: "查看当前工作的执行进度", 暂停: "暂停当前工作", 继续: "继续已暂停的工作", 总结: "总结当前进度与未完成项", 转交: "把当前工作交给另一位成员", 复核: "指定成员复核一个步骤", 重试: "重试尚未启动的失败请求", 采纳: "采纳当前已完成的成果", 取消: "取消当前工作但保留证据", 邀请: "邀请成员并选择历史", 主: "切换当前会话的主 Agent",
    };
    return descriptions[command] ?? "执行会话命令";
}
