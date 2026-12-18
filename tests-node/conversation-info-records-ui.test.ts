import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { chatMessageSummary, loadConversationChatPage, loadVisibleConversationChatBatch, visibleChatMessages } from "../apps/studio-web/src/features/workspaces/ConversationChatHistory.js";

test("chat records keep the conversation messages newest first and skip internal, retry and superseded rows", () => {
  const messages: any[] = [
    { id: "m1", sequence: 1, text: "你好" },
    { id: "m4", sequence: 4, text: "最新回复", senderParticipantId: "a" },
    { id: "internal", sequence: 2, text: "内部步骤", internal: true, executionId: "x" },
    { id: "retry", sequence: 3, text: "自动重试请求", retryOfExecutionId: "x" },
    { id: "old", sequence: 2, text: "旧版本", supersededBy: "m3" },
    { id: "empty", sequence: 5, text: "   " },
    { id: "m3", sequence: 3, text: "修正后的问题" },
    { id: "m1", sequence: 1, text: "你好" },
  ];
  assert.deepEqual(visibleChatMessages(messages).map(message => message.id), ["m4", "m3", "m1"]);
});

test("chat record summaries collapse whitespace, truncate long text and fall back to attachments", () => {
  assert.equal(chatMessageSummary({ text: "  第一行\n\n第二行  " }), "第一行 第二行");
  assert.equal(chatMessageSummary({ text: "x".repeat(200) }).length, 161);
  assert.match(chatMessageSummary({ text: "x".repeat(200) }), /…$/);
  assert.equal(chatMessageSummary({ text: "  ", attachmentIds: ["a", "b"] }), "附件 2 个");
  const emojiSummary = chatMessageSummary({ text: "😀".repeat(200) });
  assert.equal(Array.from(emojiSummary).length, 161);
  assert.doesNotMatch(emojiSummary, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
});

test("chat records load 100 messages per page and stop until more are requested", async () => {
  const requests: string[] = [];
  const history = Array.from({ length: 120 }, (_, i) => ({ id: `m${i + 1}`, sequence: i + 1, text: `${i + 1}` }));
  const client: any = {
    getJson: async (route: string) => {
      requests.push(route);
      const query = new URL(route, "http://fixture").searchParams;
      const before = Number(query.get("before")), limit = Number(query.get("limit"));
      assert.ok(limit <= 50);
      const available = history.filter(message => message.sequence < before);
      const page = available.slice(-limit);
      return { messages: page, hasMore: available.length > page.length, nextBefore: page[0]?.sequence ?? before };
    },
  };
  const first = await loadConversationChatPage(client, "w", "c");
  assert.equal(first.messages.length, 100);
  assert.equal(first.messages[0]!.id, "m120");
  assert.equal(first.messages.at(-1)!.id, "m21");
  assert.equal(first.hasMore, true);
  assert.equal(first.nextBefore, 21);
  assert.equal(requests.length, 2);
  assert.match(requests[0]!, /\/conversations\/c\/messages\?workspaceId=w&before=9007199254740991&limit=50$/);
  assert.match(requests[1]!, /before=71&limit=50$/);

  const second = await loadConversationChatPage(client, "w", "c", first.nextBefore);
  assert.deepEqual(second.messages.map(message => message.id), history.slice(0, 20).reverse().map(message => message.id));
  assert.equal(second.hasMore, false);
  assert.equal(requests.length, 3);
  assert.match(requests[2]!, /before=21&limit=50$/);
});

test("conversation info exposes the chat history tab beside recent activity", () => {
  const source = readFileSync("apps/studio-web/src/features/workspaces/ConversationInfoDialog.tsx", "utf-8");
  const historySource = readFileSync("apps/studio-web/src/features/workspaces/ConversationChatHistory.tsx", "utf-8");
  assert.match(source, /<Tabs\.Tab value="records">会话记录<\/Tabs\.Tab>/);
  assert.match(source, /<Tabs\.Panel value="records"><ConversationChatHistory[^>]*\/>/);
  assert.doesNotMatch(source, /<ConversationRecentActivity[^>]*full/);
  assert.match(historySource, /<table className="info-chat-table"/);
  assert.match(historySource, /已加载 \{loadedCount\} \/ \{totalCount\} 条/);
  assert.match(source, /version=\{conversation\.transport\?\.messageCount \?\? conversation\.revision\}/);
  assert.match(historySource, /onOverlayOpenChange/);
  assert.match(historySource, /onOpen=\{\(\) => onOverlayOpenChange\?\.\(true\)\} onClose=\{\(\) => onOverlayOpenChange\?\.\(false\)\}/);
  assert.match(historySource, /const position = index \+ 1;/);
  assert.match(historySource, /<td className="info-chat-sequence">\{position\}<\/td>/);
  assert.match(historySource, /className="info-chat-fulltext"/);
  assert.doesNotMatch(historySource, /Checkbox|已加载全部记录/);
  assert.match(historySource, /middlewares=\{\{ size: true \}\}/);
  assert.match(historySource, /sentinel\.closest<HTMLElement>\("\.info-chat-table-wrap"\)/);
  assert.match(historySource, /IntersectionObserver/);
});


test("chat records keep reading when a whole raw page is filtered out and never leave the tab blank", async () => {
  const requests: string[] = [];
  const pages = new Map<number, { messages: any[]; hasMore: boolean; nextBefore: number }>();
  const hidden = Array.from({ length: 100 }, (_, i) => ({ id: `hidden-${i + 1}`, sequence: i + 1, text: "内部", internal: true }));
  const visible = { id: "shown", sequence: 101, text: "真正的问题" };
  pages.set(1, { messages: hidden.slice(50), hasMore: true, nextBefore: 51 });
  pages.set(51, { messages: hidden.slice(0, 50), hasMore: true, nextBefore: 1 });
  const client: any = {
    getJson: async (route: string) => {
      requests.push(route);
      const query = new URL(route, "http://fixture").searchParams;
      const before = Number(query.get("before"));
      if (before === 51) return { messages: hidden.slice(0, 50), hasMore: true, nextBefore: 1 };
      if (before === 1) return { messages: [visible], hasMore: false, nextBefore: 1 };
      return { messages: hidden.slice(50), hasMore: true, nextBefore: 51 };
    },
  };
  const batch = await loadVisibleConversationChatBatch(client, "w", "c");
  assert.deepEqual(visibleChatMessages(batch.messages).map(message => message.id), ["shown"]);
  assert.equal(batch.hasMore, false);
  assert.equal(requests.length, 3, "keeps paging through hidden-only pages until a visible record appears");
  assert.match(requests[2]!, /before=1&limit=50$/);
});
