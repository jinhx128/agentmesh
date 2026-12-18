import { Popover } from "@mantine/core";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { renderMarkdownBlocks } from "../../app/markdown.js";
import { formatLocalDateTime } from "../../app/time.js";
import { renderWebLinks } from "../../app/web-links.js";

export type ChatMessage = NonNullable<ConversationView["transport"]>["messages"][number];

export const CHAT_HISTORY_PAGE_SIZE = 100;
const API_MESSAGE_PAGE_LIMIT = 50;
const SUMMARY_MAX_LENGTH = 160;

export interface ConversationChatPage {
  messages: ChatMessage[];
  hasMore: boolean;
  nextBefore: number;
}

/** Chat rows keep what people and members said in the conversation, without internal bookkeeping, newest first. */
export function visibleChatMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  const seen = new Set<string>();
  return messages
    .filter((message) => !message.internal && !message.retryOfExecutionId && !message.supersededBy
      && (message.text.trim().length > 0 || !!message.attachmentIds?.length))
    .filter((message) => seen.has(message.id) ? false : (seen.add(message.id), true))
    .slice()
    .sort((a, b) => b.sequence - a.sequence);
}

export function chatMessageSummary(message: Pick<ChatMessage, "text"> & { attachmentIds?: string[] }): string {
  const text = message.text.replace(/\s+/g, " ").trim();
  if (text) {
    const characters = Array.from(text);
    return characters.length > SUMMARY_MAX_LENGTH ? `${characters.slice(0, SUMMARY_MAX_LENGTH).join("").trimEnd()}…` : text;
  }
  const count = message.attachmentIds?.length ?? 0;
  return count > 0 ? `附件 ${count} 个` : "";
}

/** Reads one chat-history page (up to 100 messages) newest first, using the API's 50-message page cap. */
export async function loadConversationChatPage(
  client: StudioApiClient,
  workspaceId: string,
  conversationId: string,
  before = Number.MAX_SAFE_INTEGER,
): Promise<ConversationChatPage> {
  const route = `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages?workspaceId=${encodeURIComponent(workspaceId)}`;
  const messages: ChatMessage[] = [];
  const seen = new Set<string>();
  let cursor = before;
  let hasMore = false;
  const maximumChunks = Math.ceil(CHAT_HISTORY_PAGE_SIZE / API_MESSAGE_PAGE_LIMIT);
  for (let chunk = 0; chunk < maximumChunks && messages.length < CHAT_HISTORY_PAGE_SIZE; chunk++) {
    const limit = Math.min(API_MESSAGE_PAGE_LIMIT, CHAT_HISTORY_PAGE_SIZE - messages.length);
    const response = await client.getJson<{ messages?: ChatMessage[]; hasMore?: boolean; nextBefore?: number }>(
      `${route}&before=${cursor}&limit=${limit}`,
    );
    const batch = response.messages ?? [];
    if (!batch.length) {
      hasMore = false;
      break;
    }
    for (const message of batch) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      messages.push(message);
    }
    hasMore = response.hasMore === true;
    const next = typeof response.nextBefore === "number" ? response.nextBefore : undefined;
    const advanced = next !== undefined && next < cursor && next > 0;
    if (advanced) cursor = next;
    if (!hasMore || !advanced) {
      hasMore = false;
      break;
    }
  }
  return {
    messages: messages.sort((a, b) => b.sequence - a.sequence),
    hasMore,
    nextBefore: cursor,
  };
}

/** Keeps reading raw pages until a visible row appears, so hidden-only pages never leave the tab blank. */
export async function loadVisibleConversationChatBatch(
  client: StudioApiClient,
  workspaceId: string,
  conversationId: string,
  before = Number.MAX_SAFE_INTEGER,
): Promise<ConversationChatPage> {
  let cursor = before;
  let hasMore = true;
  let nextBefore = before;
  const messages: ChatMessage[] = [];
  while (hasMore) {
    const page = await loadConversationChatPage(client, workspaceId, conversationId, cursor);
    messages.push(...page.messages);
    hasMore = page.hasMore;
    nextBefore = page.nextBefore;
    if (visibleChatMessages(messages).length > 0 || !hasMore) break;
    cursor = page.nextBefore;
  }
  return {
    messages: messages.sort((a, b) => b.sequence - a.sequence),
    hasMore,
    nextBefore,
  };
}

export function ConversationChatHistory({ client, conversation, version, onAttachment, onOverlayOpenChange }: {
  client: StudioApiClient;
  conversation: ConversationView;
  version: number;
  onAttachment: (id: string) => void;
  onOverlayOpenChange?: (open: boolean) => void;
}) {
  const [messages, setMessages] = useState<ChatMessage[]>();
  const [loadedCount, setLoadedCount] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [nextBefore, setNextBefore] = useState(Number.MAX_SAFE_INTEGER);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const generationRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const overlayChangeRef = useRef(onOverlayOpenChange);
  overlayChangeRef.current = onOverlayOpenChange;
  const { id: conversationId, workspaceId } = conversation;
  const expectedTotal = conversation.transport?.messageCount ?? Math.max(0, ...(conversation.transport?.messages.map(message => message.sequence) ?? []));
  const totalCount = Math.max(expectedTotal, loadedCount);
  useEffect(() => () => overlayChangeRef.current?.(false), []);
  useEffect(() => {
    let current = true;
    const generation = ++generationRef.current;
    loadingMoreRef.current = false;
    setMessages(undefined);
    setLoadedCount(0);
    setFailed(false);
    setHasMore(false);
    setLoadMoreFailed(false);
    setLoadingMore(false);
    setNextBefore(Number.MAX_SAFE_INTEGER);
    void loadVisibleConversationChatBatch(client, workspaceId, conversationId)
      .then(page => {
        if (!current || generationRef.current !== generation) return;
        setMessages(visibleChatMessages(page.messages));
        setLoadedCount(page.messages.length);
        setHasMore(page.hasMore);
        setNextBefore(page.nextBefore);
        setFailed(false);
      })
      .catch(() => { if (current && generationRef.current === generation) setFailed(true); });
    return () => {
      current = false;
      generationRef.current += 1;
      loadingMoreRef.current = false;
    };
  }, [client, workspaceId, conversationId, version, retry]);

  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current) return;
    const generation = generationRef.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setLoadMoreFailed(false);
    try {
      const page = await loadVisibleConversationChatBatch(client, workspaceId, conversationId, nextBefore);
      if (generationRef.current !== generation) return;
      setMessages(previous => visibleChatMessages([...(previous ?? []), ...page.messages]));
      setLoadedCount(previous => previous + page.messages.length);
      setHasMore(page.hasMore);
      setNextBefore(page.nextBefore);
    } catch {
      if (generationRef.current === generation) setLoadMoreFailed(true);
    } finally {
      if (generationRef.current === generation) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [client, workspaceId, conversationId, nextBefore]);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasMore || loadMoreFailed || loadingMore || typeof IntersectionObserver === "undefined") return;
    const root = sentinel.closest<HTMLElement>(".info-chat-table-wrap");
    const observer = new IntersectionObserver((entries) => {
      if (entries.some(entry => entry.isIntersecting)) void loadMore();
    }, { root: root && root.contains(sentinel) ? root : null, rootMargin: "120px 0px" });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, messages, loadMore, loadMoreFailed, loadingMore]);

  return <section data-studio-section="conversation-chat-history" className="info-chat-history">
    {failed && <p role="status" className="info-activity-error">聊天记录读取失败。<button type="button" onClick={() => { setFailed(false); setRetry(n => n + 1); }}>重试</button></p>}
    {!messages && !failed && <p role="status" className="info-tab-state">正在读取聊天记录…</p>}
    {messages?.length === 0 && !hasMore && !failed && <p className="info-empty">这个会话还没有聊天消息。</p>}
    {!!messages?.length && <>
      <div className="info-chat-heading">
        <span className="info-chat-count">已加载 {loadedCount} / {totalCount} 条</span>
        {hasMore && <span className="info-chat-hint">滚动到底部加载更多</span>}
      </div>
      <div className="info-chat-table-wrap">
        <table className="info-chat-table" aria-label="聊天记录">
          <thead><tr>
            <th scope="col" className="info-chat-sequence">序号</th>
            <th scope="col" className="info-chat-sender">发送者</th>
            <th scope="col">消息内容</th>
            <th scope="col" className="info-chat-time">发送时间</th>
          </tr></thead>
          <tbody>{messages.map((message, index) => {
            const senderId = message.senderParticipantId;
            const sender = senderId ? conversation.participants.find(member => member.id === senderId)?.name ?? "已退出成员" : "你";
            const position = index + 1;
            return <tr key={message.id} className={senderId ? "is-agent" : "is-user"} data-message-id={message.id}>
              <td className="info-chat-sequence">{position}</td>
              <td className="info-chat-sender"><span title={sender}>{sender}</span></td>
              <td className="info-chat-text"><ChatMessagePreview message={message} position={position} sender={sender} senderId={senderId} conversation={conversation} onAttachment={onAttachment} onOverlayOpenChange={onOverlayOpenChange}/></td>
              <td className="info-chat-time">{message.createdAt ? <time dateTime={message.createdAt} title={formatLocalDateTime(message.createdAt)}>{formatLocalDateTime(message.createdAt).slice(5, 16)}</time> : "未记录"}</td>
            </tr>;
          })}</tbody>
        </table>
        {messages !== undefined && (loadingMore || loadMoreFailed || hasMore) && <div className="info-chat-footer">
          {loadingMore && <p role="status" className="info-chat-status">正在加载更多…</p>}
          {loadMoreFailed && <p role="status" className="info-chat-status is-error">加载更多失败。<button type="button" onClick={() => void loadMore()}>重试</button></p>}
          {hasMore && !loadingMore && !loadMoreFailed && <div ref={sentinelRef} className="info-chat-sentinel" aria-hidden="true" />}
        </div>}
      </div>
    </>}
  </section>;
}

function ChatMessagePreview({
  message,
  position,
  sender,
  senderId,
  conversation,
  onAttachment,
  onOverlayOpenChange,
}: {
  message: ChatMessage;
  position: number;
  sender: string;
  senderId?: string;
  conversation: ConversationView;
  onAttachment: (id: string) => void;
  onOverlayOpenChange?: (open: boolean) => void;
}) {
  const summary = chatMessageSummary(message) || "查看详情";
  return <Popover position="bottom-start" width={640} middlewares={{ size: true }} shadow="md" radius="md" withinPortal returnFocus onOpen={() => onOverlayOpenChange?.(true)} onClose={() => onOverlayOpenChange?.(false)}>
    <Popover.Target>
      <button type="button" className="info-chat-preview" aria-label={`查看第 ${position} 条消息详情`} title={summary}>{summary}</button>
    </Popover.Target>
    <Popover.Dropdown className="info-chat-fulltext" aria-label={`第 ${position} 条消息详情`}>
      <div className="info-chat-fulltext-heading">
        <span>{sender}{message.createdAt ? ` · ${formatLocalDateTime(message.createdAt)}` : ""}</span>
        <span>序号 {position}</span>
      </div>
      <div className={`info-chat-fulltext-content${senderId ? "" : " info-chat-fulltext-plain"}`}>
        {message.text.trim() ? (senderId
          ? <div className="info-chat-body timeline-markdown">{renderMarkdownBlocks(message.text, { preserveLineBreaks: true })}</div>
          : <div className="info-chat-body">{renderWebLinks(message.text, false, message.id)}</div>) : null}
        {!!message.attachmentIds?.length && <div className="timeline-message-files">{message.attachmentIds.map((attachmentId) => {
          const attachment = conversation.attachments?.find(item => item.id === attachmentId);
          return <button key={attachmentId} type="button" className="timeline-file-reference" onClick={() => onAttachment(attachmentId)}>{attachment?.name ?? "附件"}</button>;
        })}</div>}
      </div>
    </Popover.Dropdown>
  </Popover>;
}
