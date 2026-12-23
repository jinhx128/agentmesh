import { useRef, useState } from "react";
import { Button } from "@mantine/core";
import type { ConversationCommand, ConversationView, Receipt } from "@agentmesh/sdk";
import { StudioApiError, type StudioApiClient } from "../../api/client.js";
import { ConversationComposer, type ComposerOptions } from "./ConversationComposer.js";
import { messageRevisionCommand } from "./composer.js";
import { conversationErrorMessage } from "./errors.js";
import { showStudioError } from "../../app/mutation-feedback.js";

type Message = NonNullable<ConversationView["transport"]>["messages"][number];
export function revisionImpact(conversation: ConversationView, message: Message) {
  const projected = conversation.messageRevisionStatus?.editable;
  if (!projected || projected.messageId !== message.id || !projected.impact) return undefined;
  return { consumed: projected.impact.consumed, members: projected.impact.memberIds, laterUserInputIds: projected.impact.laterUserInputIds, laterUserMessages: projected.impact.laterUserInputIds.length,
    edits: projected.impact.confirmedEditCount, external: projected.impact.externalToolCount, startedToolCount: projected.impact.startedToolCount, unconfirmedStarts: projected.impact.unconfirmedStarts };
}

export type RevisionImpactSummary = NonNullable<ReturnType<typeof revisionImpact>>;
/** Reject any semantic drift while allowing only the effective CAS to advance for draft-owned uploads. */
export function revisionSubmitGuard(refreshed: ConversationView, message: Message, semantic: RevisionSemanticSnapshot, openedImpact: RevisionImpactSummary, ownedRevision?: number): string | undefined {
  if (refreshed.revision !== semantic.revision && refreshed.revision !== ownedRevision) return "REVISION_CONFLICT";
  if ((refreshed.confirmChanges === true) !== semantic.confirmChanges || (refreshed.commandNetwork === true) !== semantic.commandNetwork) return "CONFIRM_SETTING_CHANGED";
  const current = refreshed.transport?.messages.find(item => item.id === message.id);
  if (!current || current.supersededBy) return "MESSAGE_NOT_EDITABLE";
  if (refreshed.messageRevisionStatus?.editable?.messageId !== message.id) return "MESSAGE_NOT_LATEST";
  if ((current.messageRevision ?? 0) !== (message.messageRevision ?? 0)) return "MESSAGE_REVISION_CONFLICT";
  if (refreshed.primaryRevision !== semantic.primaryRevision || refreshed.primaryParticipantId !== semantic.primaryParticipantId) return "PRIMARY_REVISION_CONFLICT";
  if ((refreshed.primaryCoordination === true) !== semantic.primaryCoordination || (refreshed.coordinatorAutoParticipation === true) !== semantic.coordinatorAutoParticipation) return "COORDINATION_SETTING_CHANGED";
  const nextImpact = revisionImpact(refreshed, current);
  if (!nextImpact || JSON.stringify(nextImpact) !== JSON.stringify(openedImpact)) return "MESSAGE_REVISION_LOCKED";
  if (refreshed.pendingControl) return "CONTROL_PENDING";
  return undefined;
}
interface PendingRevision { schemaVersion: 1; clientId: string; requestId: string; workspaceId: string; conversationId: string; expectedRevision: number; command: ConversationCommand }
export interface RevisionSemanticSnapshot { revision: number; primaryRevision: number; primaryParticipantId: string; primaryCoordination: boolean; coordinatorAutoParticipation: boolean; confirmChanges: boolean; commandNetwork: boolean }
export interface MessageRevisionDraft { message: Message; text: string; options: ComposerOptions; semanticSnapshot?: RevisionSemanticSnapshot; impact?: RevisionImpactSummary; pending?: PendingRevision }

export function MessageRevisionComposer({ client, conversation, draft, onDraft, onCancel, onDone, onRefresh, onCoordinationChange, onAutoParticipationChange, updatingCoordination, active = true }: {
  onCoordinationChange?: (enabled: boolean) => Promise<boolean>; onAutoParticipationChange?: (enabled: boolean) => Promise<boolean>; updatingCoordination?: boolean;
  client: StudioApiClient; conversation: ConversationView; draft: MessageRevisionDraft;
  onDraft: (draft: MessageRevisionDraft) => void; onCancel: () => void; onDone: (receipt: Receipt) => void; onRefresh: () => void;
  active?: boolean;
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
  const target = conversation.transport?.messages.find(message => message.id === draft.message.id);
  const currentImpact = revisionImpact(conversation, draft.message);
  const initialImpact = useRef(draft.impact ?? currentImpact);
  if (!initialImpact.current && currentImpact) initialImpact.current = currentImpact;
  const semanticBase = useRef<RevisionSemanticSnapshot>(draft.semanticSnapshot ?? { revision: conversation.revision, primaryRevision: conversation.primaryRevision,
    primaryParticipantId: conversation.primaryParticipantId, primaryCoordination: conversation.primaryCoordination === true, coordinatorAutoParticipation: conversation.coordinatorAutoParticipation === true,
    confirmChanges: conversation.confirmChanges === true, commandNetwork: conversation.commandNetwork === true });
  const initialAttachmentIds = useRef(new Set(draft.options.attachmentIds ?? []));
  const ownedUploadRevision = useRef(semanticBase.current.revision);
  const stale = !!target?.supersededBy || (!!conversation.transport && !target);
  const locked = !!conversation.pendingControl || conversation.state === "deleted"
    || !!conversation.executions?.some(execution => execution.state === "active")
    || !!conversation.transport?.messages.some(message => message.status === "running");
  const notLatest = !conversation.messageRevisionStatus || conversation.messageRevisionStatus.editable?.messageId !== draft.message.id;
  const unavailableCode = stale ? "MESSAGE_NOT_EDITABLE" : notLatest ? "MESSAGE_NOT_LATEST" : locked ? "MESSAGE_REVISION_LOCKED" : undefined;
  const unavailable = unavailableCode ? conversationErrorMessage(new Error(unavailableCode)) : undefined;
  const impact = initialImpact.current ?? currentImpact;
  const submit = async () => {
    if (submitting.current || (stale || locked || notLatest) && !latest.current.pending) return;
    submitting.current = true; setBusy(true); setError(undefined);
    let pending = latest.current.pending;
    try {
      if (!pending) {
        const editing = latest.current;
        // Uploads may advance the conversation CAS. The captured message version
        // still guards against overwriting someone else's text or recipients.
        const snapshot = await client.getJson<ConversationView>(route), base = semanticBase.current, openedImpact = initialImpact.current;
        if (!openedImpact) throw new Error("MESSAGE_REVISION_LOCKED");
        const addedAttachment = editing.options.attachmentIds?.some(id => !initialAttachmentIds.current.has(id)) === true;
        const ownedRevision = addedAttachment && ownedUploadRevision.current > base.revision ? ownedUploadRevision.current : undefined;
        const conflict = revisionSubmitGuard(snapshot, editing.message, base, openedImpact, ownedRevision);
        if (conflict) throw new Error(conflict);
        const commandBase: ConversationView = { ...conversation, primaryRevision: base.primaryRevision, primaryParticipantId: base.primaryParticipantId,
          primaryCoordination: base.primaryCoordination, coordinatorAutoParticipation: base.coordinatorAutoParticipation };
        const command = messageRevisionCommand(commandBase, editing.message, editing.text, editing.options);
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
  const copyDraft = async () => {
    try { await navigator.clipboard.writeText(draft.text); }
    catch { showStudioError("未能复制草稿", "请选中输入框里的正文后复制。"); }
  };
  return <div className="message-revision-composer">
    <div className="message-revision-heading"><strong>修改消息</strong><span>
      {unavailable && !draft.pending && draft.text.trim() && <Button size="compact-xs" variant="subtle" onClick={() => void copyDraft()}>复制草稿</Button>}
      <Button size="compact-xs" variant="subtle" disabled={busy || uploading || !!draft.pending} onClick={onCancel}>放弃修改</Button>
    </span></div>
    {(error || unavailable && !draft.pending) && <p className="message-revision-error" role="alert">{draft.pending ? error : unavailable ?? error}</p>}
    {!impact ? <p className="member-settings-status">服务端未返回影响范围。请刷新会话后再提交，草稿已保留。</p> : impact.consumed ? <div className="member-settings-status" role="note">
      <p>发送后会影响 {impact.members.length || 1} 个成员；其中已绑定成员会在再次调用前恢复上下文。旧回复、验证和自动动作结果会失效。</p>
      {impact.laterUserMessages > 0 && <p>已消费后续 {impact.laterUserMessages} 条用户消息会保留为待重新提交，不会自动重放。</p>}
      {(impact.edits > 0 || impact.external > 0) && <p>已记录 {impact.edits} 个已确认文件修改和 {impact.external} 个命令或外部工具调用记录。这些实际结果不会自动撤销或自动重放。</p>}
      {impact.unconfirmedStarts > 0 && <p>另有 {impact.unconfirmedStarts} 个动作已开始但未确认完成，请先核对实际结果。</p>}
    </div> : <p className="member-settings-status">这条消息尚未发送。发送后会原地更新并只运行这一条，其他暂停项保持暂停。</p>}
    {draft.message.planOnly && <p className="member-settings-status">先出方案 · 修改后的消息及其分工仍按只读运行。</p>}
    {draft.pending && !busy && <p className="message-revision-error" role="status">提交结果尚待核对，请使用同一请求核对结果。</p>}
    {draft.pending ? <Button size="xs" loading={busy} onClick={() => void submit()}>核对提交结果</Button> : <fieldset disabled={busy}>
      <ConversationComposer active={active} client={client} conversation={conversation} text={draft.text} onText={text => changeDraft({ text })} options={draft.options} onOptions={options => changeDraft({ options })} busy={busy || !!unavailable || !!updatingCoordination} onCoordinationChange={onCoordinationChange} onAutoParticipationChange={onAutoParticipationChange} messageOnly draftScope={`revision:${draft.message.id}`} onUploadBusy={setUploading} getUploadRevision={() => ownedUploadRevision.current} onUploadedRevision={revision => { ownedUploadRevision.current = revision; }} submitLabel="发送" onSubmit={submit}/>
    </fieldset>}
  </div>;
}
