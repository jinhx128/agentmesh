import type { ConversationTimelineEntry, ConversationView } from "@agentmesh/sdk";
import { replyRows, type TimelineMessage } from "./reply-rounds.js";

export interface ConversationTocItem {
  id: string;
  text: string;
  summary?: string;
}

function plainTocText(text: string): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^[-*+]\s+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain) return plain;
  const code = [...text.matchAll(/```[^\n]*\n?([\s\S]*?)```/g)].map(match => match[1] ?? "").join(" ").replace(/\s+/g, " ").trim();
  return code || (/```/.test(text) ? "代码块" : "");
}

function truncateToc(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : text;
}

/** The actual answer from a coordinator report or a regular reply, flattened for a compact preview. */
export function tocReplySummary(text: string): string | undefined {
  const head = "### 协作小结\n", divider = "\n### 详细结论\n";
  const body = text.startsWith(head) && text.includes(divider)
    ? text.slice(text.indexOf(divider) + divider.length)
    : text;
  const plain = plainTocText(body);
  return plain ? truncateToc(plain, 240) : undefined;
}

/** One TOC entry per user message shown in the conversation; replies and internal steps stay out. */
export function conversationTocItems(
  conversation: ConversationView,
  entries: ConversationTimelineEntry[],
  messages: TimelineMessage[],
): ConversationTocItem[] {
  const lookup = new Map([...(conversation.transport?.messages ?? []), ...messages].map(message => [message.id, message]));
  const timeline: ConversationTimelineEntry[] = entries.length
    ? entries
    : messages.map(message => ({ type: "message" as const, message, position: message.sequence }));
  const superseded = new Set(conversation.messageRevisionStatus?.supersededMessageIds ?? []);
  const { rounds } = replyRows(timeline, lookup, conversation.executions ?? [], true);
  const items: ConversationTocItem[] = [];
  const seen = new Set<string>();
  for (const entry of timeline) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.senderParticipantId || message.internal || message.supersededBy || message.retryOfExecutionId || superseded.has(message.id) || seen.has(message.id)) continue;
    seen.add(message.id);
    const attachmentCount = message.attachmentIds?.length ?? 0;
    const plain = plainTocText(message.text);
    const text = plain || (attachmentCount ? `发送了 ${attachmentCount} 个附件` : "");
    if (!text) continue;
    let round = rounds.get(message.id);
    const visitedRounds = new Set<string>();
    while (round) {
      const retryRootId = round.executions.find(execution => execution.retryMessageId)?.retryMessageId;
      const next = retryRootId ? rounds.get(retryRootId) : undefined;
      if (!next || visitedRounds.has(next.id)) break;
      visitedRounds.add(round.id);
      round = next;
    }
    const finalReply = round?.final ? lookup.get(round.final.messageId) : undefined;
    const reply = finalReply && !finalReply.internal && !finalReply.supersededBy
      ? finalReply
      : round?.replies.filter(value => !value.internal && !value.supersededBy && !superseded.has(value.id) && value.status === "succeeded").at(-1);
    const summary = reply ? tocReplySummary(reply.text) : undefined;
    items.push({ id: message.id, text: truncateToc(text, 240), ...(summary ? { summary } : {}) });
  }
  return items;
}
