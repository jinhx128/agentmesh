import type { ConversationCommand, ConversationView, ConversationTimelinePage, Receipt } from "@agentmesh/sdk";
import { StudioApiError, type StudioApiClient } from "../../api/client.js";
import { shouldAutoResumeOnOpen } from "./model.js";
import { replyRows } from "./reply-rounds.js";

export type ConversationMessagePage = ConversationTimelinePage;

/** The first page keeps the pagination boundary; the second wins overlapping snapshots. */
export function mergeTimelinePages(first: ConversationTimelinePage | undefined, second: ConversationTimelinePage): ConversationTimelinePage {
  if (!first) return second;
  const ordered = (first.revision ?? 0) > (second.revision ?? 0) ? [second, first] : [first, second];
  const changed = new Set(ordered.flatMap(page => page.updates ?? []).map(message => message.id));
  const updated = new Map(ordered.flatMap(page => [...page.entries.flatMap(entry => entry.type === "message" ? [entry.message] : []), ...(page.updates ?? [])]).map(message => [message.id, message]));
  const updates = [...updated.values()].filter(message => changed.has(message.id));
  const entries = [...new Map(ordered.flatMap(page => page.entries).map(entry => [entry.position, entry])).values()].sort((a, b) => a.position - b.position)
    .map(entry => entry.type === "message" && updated.has(entry.message.id) ? { ...entry, message: updated.get(entry.message.id)! } : entry);
  const boundary = first.nextBefore < second.nextBefore ? first : second;
  return { revision: Math.max(first.revision ?? 0, second.revision ?? 0), entries, updates,
    messages: entries.flatMap(entry => entry.type === "message" ? [entry.message] : []), hasMore: boundary.hasMore, nextBefore: boundary.nextBefore };
}

export function isRuntimeConnectionError(error: unknown): boolean {
  if (error instanceof StudioApiError && error.kind === "network") return true;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /Runtime connection unavailable|Desktop runtime operation unavailable|Desktop window is detached|无法连接本地 AgentMesh 服务|正在重新连接本地服务/.test(message);
}

export function errorAfterRuntimeRecovery(error: string | undefined): string | undefined {
  if (!isRuntimeConnectionError(error)) return error;
  return error?.includes("操作未收到确认") ? "刚才的操作未收到确认，请核对消息与会话状态后再试。" : undefined;
}


/** Whether a conflicting control response already shows the requested outcome. */
export function conversationControlSettled(view: ConversationView, command: ConversationCommand, before?: ConversationView): boolean {
  if (command.kind === "pause") return view.state === "paused" || view.pendingControl?.kind === "pause";
  if (command.kind !== "resume") return false;
  if (view.state !== "active" || view.pendingControl || view.transport?.queue.frozen) return false;
  const targets = view.messageRevisionStatus?.resumeTargets;
  if (command.target?.kind === "roots") {
    return command.target.rootMessageIds.every(id => targets?.some(target => target.rootMessageId === id && target.executionIds.length === 0 && target.workItemIds.length === 0));
  }
  if (command.target === undefined || command.target.kind === "default") {
    const priorDefaults = before?.messageRevisionStatus?.resumeTargets?.filter(target => target.isDefault && (target.executionIds.length > 0 || target.workItemIds.length > 0)).map(target => target.rootMessageId) ?? [];
    if (priorDefaults.length) return priorDefaults.every(id => {
      const target = targets?.find(item => item.rootMessageId === id);
      return !target || (target.executionIds.length === 0 && target.workItemIds.length === 0);
    });
    return !targets?.some(target => target.isDefault && (target.executionIds.length > 0 || target.workItemIds.length > 0));
  }
  if (command.target.kind === "queue") {
    // Queue restore also reactivates paused work whose queued origin is in the queue. Another
    // client resuming only a historical request leaves that work paused, so it is not settled yet.
    const queueIds = new Set(before?.messageRevisionStatus?.resumeQueue?.messageIds ?? []);
    const priorWork = (before?.work ?? []).filter(work => work.goal.state === "paused" && !!work.conversationSuspendedState && !work.workSuspendedState
      && !work.manualClose && queueIds.has(work.authority.originMessageId ?? ""));
    return priorWork.every(work => {
      const current = view.work?.find(item => item.goal.id === work.goal.id);
      return !current || current.manualClose || current.goal.state !== "paused" || !current.conversationSuspendedState;
    });
  }
  return true;
}

/** Whether the timeline will render the paused request's own continue control (root or its visible reply round). */
export function timelineContinueVisible(page: ConversationMessagePage, conversation: ConversationView, anchor: string | null | undefined, folded: boolean): boolean {
  if (!anchor) return false;
  if (page.messages.some(message => message.id === anchor)) return true;
  const target = conversation.messageRevisionStatus?.resumeTargets?.find(item => item.rootMessageId === anchor);
  // A Work-only target has no execution status; its continue button lives on the root message only.
  if (target && target.executionIds.length === 0) return false;
  const lookup = new Map([...(conversation.transport?.messages ?? []), ...page.messages].map(message => [message.id, message]));
  const rounds = replyRows(page.entries, lookup, conversation.executions ?? [], folded).rows
    .filter((row): row is Extract<typeof row, { type: "round" }> => row.type === "round");
  return rounds.some(row => row.round.executions.some(execution => target ? target.executionIds.includes(execution.id) : execution.rootMessageId === anchor));
}

/** Pause/resume are idempotent controls. Streaming events can advance the conversation revision between render and submit, so refresh and retry the same command. */
export async function submitConversationControl(
  client: Pick<StudioApiClient, "getJson" | "postJson">,
  commandsRoute: string,
  conversationRoute: string,
  envelope: { schemaVersion: number; clientId: string; requestId: string; workspaceId: string; conversationId: string; expectedRevision: number; command: ConversationCommand },
  settled: (conversation: ConversationView) => boolean,
): Promise<Receipt | undefined> {
  let expectedRevision = envelope.expectedRevision;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await client.postJson<Receipt>(commandsRoute, { ...envelope, expectedRevision }); }
    catch (failure) {
      const conflict = failure instanceof StudioApiError && failure.status === 409 && /REVISION_CONFLICT|CONTROL_PENDING/.test(failure.message);
      if (!conflict || attempt === 2) throw failure;
      const current = await client.getJson<ConversationView>(conversationRoute);
      if (settled(current)) return undefined;
      // A resume target may have changed while the revision moved; never replay the click onto another request.
      if (envelope.command.kind === "resume") throw failure;
      expectedRevision = current.revision;
    }
  }
  return undefined;
}

/** Filter quiet events from chat while preserving the original events and pagination cursors. */
export async function readChatHistory(client: StudioApiClient, workspaceId: string, conversationId: string, isCurrent: () => boolean, { before, afterPosition }: { before?: number; afterPosition?: number } = {}) {
  const route = `/api/v1/conversations/${encodeURIComponent(conversationId)}/timeline?workspaceId=${encodeURIComponent(workspaceId)}`;
  const read = (cursor?: number) => client.getJson<ConversationMessagePage>(route + (cursor === undefined ? "" : "&before=" + cursor));
  const project = (page: ConversationMessagePage): ConversationMessagePage => ({ ...page, entries: page.entries.filter(entry => {
    if (entry.type !== "system") return true;
    const e = entry.event;
    if (e.kind === "conversation.coordination.set" || e.kind === "conversation.participation.set" || e.kind === "conversation.rebind.set" || e.kind === "conversation.network.set" || e.kind === "conversation.member.execution.set" || e.kind === "conversation.request.duration.set" || e.kind === "conversation.permission.set" || e.kind === "conversation.member.permission.set") return false;
    // Answer receipts repeat what the person just chose in the question card; the decision is still in 运行记录.
    if (e.kind === "conversation.question.answer") return false;
    if (e.kind === "queue.frozen" && e.payload?.reason === "service_restart") return false;
    const prefix = `auto-resume:${conversationId}:`;
    return !(e.kind === "conversation.resume" && e.notice?.actor === "desktop" && e.requestId?.startsWith(prefix) && /^\d+$/.test(e.requestId.slice(prefix.length)));
  }) });
  const raw = await read(before), lastPosition = raw.entries.at(-1)?.position;
  const rawPositions = new Set(raw.entries.map(entry => entry.position));
  // The server pins an older editable message onto the latest page; positions then have a hole
  // that must be backfilled before replies can be grouped with their root message.
  const hasGap = () => {
    if (rawPositions.size < 2) return false;
    let min = Infinity, max = -Infinity;
    for (const position of rawPositions) { if (position < min) min = position; if (position > max) max = position; }
    return max - min + 1 > rawPositions.size;
  };
  let history = project(raw);
  const initial = afterPosition === undefined;
  // A page full of housekeeping or a pinned message detached from its replies should not hide the last real messages on open or “load earlier”.
  while (isCurrent() && history.hasMore && (initial ? hasGap() || !history.entries.some(e => e.type === 'system' || !e.message.internal || !e.message.executionId) : history.nextBefore > afterPosition + 1)) {
    const older = await read(history.nextBefore);
    if (older.nextBefore >= history.nextBefore) throw new Error("历史分页未前进，请刷新重试。");
    for (const entry of older.entries) rawPositions.add(entry.position);
    history = mergeTimelinePages(project(older), history);
  }
  return { history, lastPosition };
}

/** Background read for a conversation the user has not opened yet. It never resumes a freeze:
 * only opening a conversation expresses that intent. */
export async function prefetchConversation(client: StudioApiClient, workspaceId: string, conversationId: string) {
  const route = `/api/v1/conversations/${encodeURIComponent(conversationId)}?workspaceId=${encodeURIComponent(workspaceId)}`;
  const [conversation, { history, lastPosition }] = await Promise.all([client.getJson<ConversationView>(route), readChatHistory(client, workspaceId, conversationId, () => true)]);
  return { conversation, history, lastPosition };
}

/** Reading the selected conversation expresses intent to resume a safe restart freeze.
 * onConversation receives the header/member view as soon as it arrives, before the history pages. */
export async function refreshConversationConnection(client: StudioApiClient, workspaceId: string, conversationId: string, isCurrent: () => boolean, afterPosition?: number, onConversation?: (conversation: ConversationView) => void,
  onFirstRead?: (snapshot: { conversation: ConversationView; history: ConversationTimelinePage; lastPosition?: number }) => void) {
  const route = `/api/v1/conversations/${encodeURIComponent(conversationId)}?workspaceId=${encodeURIComponent(workspaceId)}`;
  const read = async () => {
    const view = client.getJson<ConversationView>(route).then(value => { if (isCurrent()) onConversation?.(value); return value; });
    const [conversation, { history, lastPosition }] = await Promise.all([view, readChatHistory(client, workspaceId, conversationId, isCurrent, { afterPosition })]);
    return { conversation, history, lastPosition };
  };
  let snapshot = await read();
  if (!isCurrent()) return undefined;
  if (shouldAutoResumeOnOpen(snapshot.conversation)) {
    // Show the history now; the resume and its re-read only update state.
    onFirstRead?.(snapshot);
    const revision = snapshot.conversation.revision;
    try {
      await client.postJson<Receipt>(`/api/v1/conversations/${encodeURIComponent(conversationId)}/commands?workspaceId=${encodeURIComponent(workspaceId)}`, {
        schemaVersion: 1, clientId: "desktop", requestId: `auto-resume:${conversationId}:${revision}`,
        workspaceId, conversationId, expectedRevision: revision, command: { kind: "resume", target: { kind: "queue" } },
      });
      snapshot = await read();
    } catch (error) {
      // Another client may have changed the revision; the next poll reads its
      // authoritative state before attempting recovery again.
      if (!(error instanceof StudioApiError && error.status === 409 && /REVISION_CONFLICT/.test(error.message))) throw error;
    }
  }
  return isCurrent() ? snapshot : undefined;
}
