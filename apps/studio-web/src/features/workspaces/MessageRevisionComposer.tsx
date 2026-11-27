import { useRef, useState } from "react";
import { Button } from "@mantine/core";
import type { ConversationCommand, ConversationView, Receipt } from "@agentmesh/sdk";
import { StudioApiError, type StudioApiClient } from "../../api/client.js";
import { ConversationComposer, type ComposerOptions } from "./ConversationComposer.js";
import { messageRevisionCommand } from "./composer.js";
import { conversationErrorMessage } from "./errors.js";

type Message = NonNullable<ConversationView["transport"]>["messages"][number];
interface PendingRevision { schemaVersion: 1; clientId: string; requestId: string; workspaceId: string; conversationId: string; expectedRevision: number; command: ConversationCommand }
export interface MessageRevisionDraft { message: Message; text: string; options: ComposerOptions; pending?: PendingRevision }

export function MessageRevisionComposer({ client, conversation, draft, onDraft, onCancel, onDone, onRefresh, onCoordinationChange, updatingCoordination }: {
  onCoordinationChange?: (enabled: boolean) => Promise<boolean>; updatingCoordination?: boolean;
  client: StudioApiClient; conversation: ConversationView; draft: MessageRevisionDraft;
  onDraft: (draft: MessageRevisionDraft) => void; onCancel: () => void; onDone: (receipt: Receipt) => void; onRefresh: () => void;
}) {
  const [busy, setBusy] = useState(false), [uploading, setUploading] = useState(false), [error, setError] = useState<string>();
  const submitting = useRef(false);
  const latest = useRef(draft); latest.current = draft;
  const changeDraft = (change: { text?: string; options?: Partial<ComposerOptions> }) => {
    if (latest.current.pending || submitting.current) return;
    latest.current = { ...latest.current, ...change, options: { ...latest.current.options, ...change.options } };
    onDraft(latest.current);
  };
  const route = `/api/v1/conversations/${encodeURIComponent(conversation.id)}?workspaceId=${encodeURIComponent(conversation.workspaceId)}`;
  const submit = async () => {
    if (submitting.current) return;
    submitting.current = true; setBusy(true); setError(undefined);
    let pending = latest.current.pending;
    try {
      if (!pending) {
        const editing = latest.current;
        // Uploads may advance the conversation CAS. The captured message version
        // still guards against overwriting someone else's text or recipients.
        const snapshot = await client.getJson<ConversationView>(route);
        const command = messageRevisionCommand(conversation, editing.message, editing.text, editing.options);
        pending = { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId: conversation.workspaceId, conversationId: conversation.id, expectedRevision: snapshot.revision, command };
        latest.current = { ...latest.current, pending }; onDraft(latest.current);
      }
      const receipt = await client.postJson<Receipt>(route.replace("?", "/commands?"), pending);
      onDone(receipt);
    } catch (failure) {
      // Only an explicit rejection permits a new envelope. Unknown outcomes
      // retry the exact saved request ID, CAS and body, including after navigation.
      if (failure instanceof StudioApiError && failure.kind === "http" && failure.status && failure.status < 500) {
        latest.current = { ...latest.current, pending: undefined }; onDraft(latest.current);
      }
      setError(conversationErrorMessage(failure)); onRefresh();
    } finally { submitting.current = false; setBusy(false); }
  };
  const stale = conversation.lastUserMessageId !== draft.message.id;
  return <div className="message-revision-composer">
    <div className="message-revision-heading"><span><strong>修改第 {draft.message.sequence} 条消息</strong><small>提交后停止原请求，确认退出后复用原会话；已发生的文件变更保留。</small></span><Button size="compact-xs" variant="subtle" disabled={busy || uploading || !!draft.pending} onClick={onCancel}>放弃修改</Button></div>
    {(error || stale && !draft.pending) && <p className="message-revision-error" role="alert">{error ?? "已有更新的用户消息，当前草稿已保留，无法再修改这一条。"}</p>}
    {draft.message.planOnly && <p className="member-settings-status">先出方案 · 修改后的消息及其分工仍按只读运行。</p>}
    {draft.pending && !busy && <p className="message-revision-error" role="status">提交结果尚待核对，请使用同一请求核对结果。</p>}
    {draft.pending ? <Button size="xs" loading={busy} onClick={() => void submit()}>核对提交结果</Button> : <fieldset disabled={busy}>
      <ConversationComposer client={client} conversation={conversation} text={draft.text} onText={text => changeDraft({ text })} options={draft.options} onOptions={options => changeDraft({ options })} busy={busy || stale || !!updatingCoordination} onCoordinationChange={onCoordinationChange} messageOnly draftScope={`revision:${draft.message.id}`} onUploadBusy={setUploading} submitLabel="修改并重新发送" onSubmit={submit}/>
    </fieldset>}
  </div>;
}
