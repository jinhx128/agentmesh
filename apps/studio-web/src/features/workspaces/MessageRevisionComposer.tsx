import { useEffect, useRef, useState } from "react";
import { Button } from "@mantine/core";
import type { ConversationCommand, ConversationView, Receipt } from "@agentmesh/sdk";
import { StudioApiError, type StudioApiClient } from "../../api/client.js";
import { ConversationComposer, type ComposerOptions } from "./ConversationComposer.js";
import { messageRevisionCommand, revisionDraftOptions } from "./composer.js";
import { conversationErrorMessage } from "./errors.js";
import { showStudioError } from "../../app/mutation-feedback.js";
import { ChevronIcon } from "./WorkspaceIcons.js";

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
export function revisionDraftChanged(draft: Pick<MessageRevisionDraft, "message" | "text" | "options">): boolean {
  const initial = revisionDraftOptions(draft.message);
  const sameIds = (left: string[] | undefined, right: string[] | undefined) => {
    const a = [...new Set(left ?? [])].sort(), b = [...new Set(right ?? [])].sort();
    return a.length === b.length && a.every((value, index) => value === b[index]);
  };
  return draft.text.trim() !== draft.message.text.trim()
    || !sameIds(draft.options.participantIds ?? initial.participantIds, initial.participantIds)
    || !sameIds(draft.options.attachmentIds, initial.attachmentIds)
    || (draft.options.coordinatorParticipantId ?? undefined) !== (initial.coordinatorParticipantId ?? undefined);
}

export function MessageRevisionComposer({ client, conversation, draft, onDraft, onCancel, onDone, onRefresh, onCoordinationChange, onAutoParticipationChange, updatingCoordination, active = true }: {
  onCoordinationChange?: (enabled: boolean) => Promise<boolean>; onAutoParticipationChange?: (enabled: boolean) => Promise<boolean>; updatingCoordination?: boolean;
  client: StudioApiClient; conversation: ConversationView; draft: MessageRevisionDraft;
  onDraft: (draft: MessageRevisionDraft) => void; onCancel: () => void; onDone: (receipt: Receipt) => void; onRefresh: () => void;
  active?: boolean;
}) {
  const [busy, setBusy] = useState(false), [uploading, setUploading] = useState(false), [detailsOpen, setDetailsOpen] = useState(false), [error, setError] = useState<string>();
  const detailsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!detailsOpen) return;
    const closeOutside = (event: PointerEvent) => { if (!detailsRef.current?.contains(event.target as Node)) setDetailsOpen(false); };
    const closeEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setDetailsOpen(false); };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeEscape);
    return () => { document.removeEventListener("pointerdown", closeOutside); document.removeEventListener("keydown", closeEscape); };
  }, [detailsOpen]);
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
  const changed = revisionDraftChanged(draft);
  const submit = async () => {
    if (submitting.current || (!latest.current.pending && (stale || locked || notLatest || !revisionDraftChanged(latest.current)))) return;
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

  const detailText = !impact ? <p>服务端未返回影响范围，请刷新会话后再提交。</p> : impact.consumed ? <>
    <p className="message-revision-popover-lead">发送后将影响 <strong>{impact.members.length || 1} 个成员</strong>，旧回复、验证和自动动作结果将失效。</p>
    <p>已绑定成员会在再次调用前恢复上下文。</p>
    <p>实际文件、命令和外部请求不会自动回滚或重放。</p>
    {impact.laterUserMessages > 0 && <p>另有 {impact.laterUserMessages} 条后续消息待重新提交，不会自动重放。</p>}
    {(impact.edits > 0 || impact.external > 0) && <p>已记录 {impact.edits} 个文件修改和 {impact.external} 个外部调用，不会自动撤销或重放。</p>}
    {impact.unconfirmedStarts > 0 && <p className="message-revision-popover-warning">另有 {impact.unconfirmedStarts} 个动作已开始但未确认完成，请先核对实际结果。</p>}
  </> : <p>发送后仅更新并运行此消息，其他暂停项保持暂停。</p>;
  return <div className="message-revision-composer">
    <div className="message-revision-bar">
      <div className="message-revision-mode">
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m12.5 4.5 3 3M3.5 16.5l3.7-.8L16 6.9a2.1 2.1 0 0 0-3-3L4.3 12.8l-.8 3.7Z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
        <span>修改</span>
        {draft.message.planOnly && <span className="message-revision-readonly">只读</span>}
      </div>
      <span className="message-revision-divider" aria-hidden="true"/>
      <div className="message-revision-details" ref={detailsRef}>
        <button type="button" className="message-revision-details-toggle" aria-expanded={detailsOpen} aria-controls={`revision-details-${draft.message.id}`} onClick={() => setDetailsOpen(value => !value)}>详情<ChevronIcon size={12} open={detailsOpen}/></button>
        <div id={`revision-details-${draft.message.id}`} className="message-revision-popover" role="tooltip" hidden={!detailsOpen}>{detailText}</div>
      </div>
      <div className="message-revision-actions">
        {unavailable && !draft.pending && draft.text.trim() && <Button size="compact-xs" variant="subtle" onClick={() => void copyDraft()}>复制草稿</Button>}
        <Button
          size="compact-xs"
          variant="subtle"
          disabled={busy || uploading || !!draft.pending}
          onPointerDown={event => {
            if (event.button !== 0 || busy || uploading || draft.pending) return;
            const active = document.activeElement;
            if (active instanceof HTMLElement && active.matches("input, textarea, [contenteditable='true']")) {
              event.preventDefault();
              onCancel();
            }
          }}
          onClick={onCancel}
        >
          取消
        </Button>
      </div>
    </div>
    {!impact && <p className="message-revision-error" role="alert">服务端未返回影响范围。请刷新会话后再提交，草稿已保留。</p>}
    {(error || unavailable && !draft.pending) && <p className="message-revision-error" role="alert">{draft.pending ? error : unavailable ?? error}</p>}
    {draft.pending && !busy && <p className="message-revision-error" role="status">提交结果尚待核对，请使用同一请求核对结果。</p>}
    {draft.pending ? <Button size="xs" loading={busy} onClick={() => void submit()}>核对提交结果</Button> : <fieldset disabled={busy}>
      <ConversationComposer active={active} client={client} conversation={conversation} text={draft.text} onText={text => changeDraft({ text })} options={draft.options} onOptions={options => changeDraft({ options })} busy={busy || !!unavailable || !!updatingCoordination} onCoordinationChange={onCoordinationChange} onAutoParticipationChange={onAutoParticipationChange} messageOnly draftScope={`revision:${draft.message.id}`} onUploadBusy={setUploading} getUploadRevision={() => ownedUploadRevision.current} onUploadedRevision={revision => { ownedUploadRevision.current = revision; }} submitDisabled={!changed} submitLabel="发送" onSubmit={submit}/>
    </fieldset>}
  </div>;
}
