import assert from "node:assert/strict";
import { testExecutionBudget } from "./helpers/execution-budget.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DesktopInbox } from "../packages/app-server/src/desktop-inbox.js";
import { readRuntimeInbox, runRuntimeService } from "../packages/runtime/src/service/index.js";

const row = (workspaceId: string, sequence: number) => ({ workspaceId, conversationId: "chat", sequence });

test("Dock ignores existing history, retains unread from other workspaces across relaunch, and drops deleted chats", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "dock-read-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events: number[] = [], file = path.join(dir, "read.json");
  const open = () => new DesktopInbox(file, state => events.push(state));
  let inbox = open();
  const observe = (a: number[], b?: number[]) => inbox.observe((b ? [["a", a], ["b", b]] as const : [["a", a]] as const).map(([id, nums]) => {
    const head = row(id, nums.at(-1) ?? 0);
    return { ...head, incoming: nums.filter(n => n > inbox.after(head)) };
  }));
  observe([1, 5]); observe([1, 5, 7, 10], [2]);
  inbox.read(row("a", 7)); inbox = open(); observe([1, 5, 7, 10], [2, 5]);
  inbox.read(row("b", 2)); inbox.read(row("b", 1)); observe([1, 5, 7, 10]);
  assert.deepEqual(events, [0, 2, 2, 1], "two conversations, reported again by the reopened inbox, then one after b is deleted");
  inbox.read(row("a", 12)); observe([1, 5, 7, 10, 12]); observe([1, 5, 7, 10, 12, 15]);
  assert.deepEqual(events.slice(-2), [0, 1]);
});

test("authenticated Dock observation can continue through idle shutdown without starting or retaining the runtime", async t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "dock-idle-"))), directory = path.join(root, "runtime");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(await readRuntimeInbox({ directory }), undefined);
  const runtime = await runRuntimeService({ directory, idleTimeoutMs: 150, inboxHeads: () => [row("w", 8)], inboxRange: () => [4, 8] });
  t.after(() => runtime.close());
  assert.deepEqual(await readRuntimeInbox({ directory }), [row("w", 8)]);
  assert.deepEqual(await readRuntimeInbox({ directory }, () => 3), [{ ...row("w", 8), incoming: [4, 8] }]);
  const timer = setInterval(() => void readRuntimeInbox({ directory }, () => 3).catch(() => {}), 25);
  try { await Promise.race([runtime.closed, delay(2000, undefined, { ref: false }).then(() => { throw Error("Dock polling retained idle runtime"); })]); }
  finally { clearInterval(timer); }
  assert.equal(await readRuntimeInbox({ directory }), undefined);
});

test("runtime publishes only incoming chat messages, including a member reply and an SDK message", async () => {
  const { coordinationFixture } = await import("./fixtures/coordination.js");
  await coordinationFixture(async ({ api, client, value }) => {
    const receipt = await client.send(value.workspaceId, value.id, "external", "external-message");
    assert.equal(api.inboxHeads()[0].sequence, 1);
    await api.update(value.workspaceId, value.id, chat => {
      chat.transport!.messages.push({ id: "desktop", sequence: 2, text: "own", addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued" });
      chat.transport!.messages.push({ id: "internal", sequence: 3, internal: true, text: "step", addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued" });
    }, "test.bookkeeping");
    assert.equal(api.inboxHeads()[0].sequence, 1);
    await api.update(value.workspaceId, value.id, chat => {
      chat.transport!.messages.push({ id: "out", senderParticipantId: "a", inputMessageIds: [receipt.messageId!], sequence: 4, text: "reply", addressedParticipantIds: ["a"], primaryRevision: 0, status: "succeeded" });
    }, "test.reply");
    assert.equal(api.inboxHeads()[0].sequence, 4);
    assert.deepEqual(api.inboxRange(value.workspaceId, value.id, 0, 4), [1, 4]);
    assert.deepEqual(api.inboxRange(value.workspaceId, value.id, 1, 4), [4]);
  });
});

test("a coordinated round notifies once for its result, not for each progress note or member reply", async () => {
  const { createConversationApi } = await import("../packages/runtime/src/conversations/api.js");
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "dock-round-")));
  try {
    const api = createConversationApi({ root: path.join(root, "client-v1") });
    const msg = (sequence: number, extra: Record<string, unknown> = {}) => ({ id: `m${sequence}`, sequence, text: "t", addressedParticipantIds: ["a"], primaryRevision: 0, status: "succeeded", ...extra });
    const reply = (sequence: number, executionId?: string) => msg(sequence, { senderParticipantId: "a", ...(executionId ? { executionId } : {}) });
    const execution = (id: string, state: string, resultMessageId: string | null) => ({ id, rootMessageId: "m1", ownerParticipantId: "a", revision: 0, state, delegations: [], resultMessageId, closingMessageId: null,
      budget: testExecutionBudget(1, 8, 0, 300000) });
    const indexed = (messages: unknown[], executions: unknown[]) =>
      api.__incomingForTest({ id: "c", workspaceId: "w", state: "active", executions, transport: { messages, events: [] } } as any);
    assert.deepEqual(indexed([msg(1), reply(2, "e"), reply(3, "e"), reply(4, "e")], [execution("e", "completed", "m4")]), [4]);
    assert.deepEqual(indexed([msg(1), reply(2, "e"), reply(3, "e")], [execution("e", "active", null)]), [], "a round still working notifies nothing yet");
    assert.deepEqual(indexed([msg(1), reply(2, "e")], [execution("e", "active", "m2")]), [], "the coordinator's opening note is not the result yet");
    assert.deepEqual(indexed([msg(1), reply(2, "e"), reply(3, "e")], [execution("e", "waiting", null)]), [3], "a round that needs the user notifies its latest reply");
    assert.deepEqual(indexed([msg(1), reply(2, "e")], [execution("e", "failed", null)]), [2]);
    assert.deepEqual(indexed([msg(1), reply(2), msg(3), reply(4)], []), [2, 4], "direct replies still notify each");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Dock drops an unread reply the runtime no longer counts, so one request shows one badge", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "dock-retract-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events: number[] = [], inbox = new DesktopInbox(path.join(dir, "read.json"), state => events.push(state));
  const observe = (sequence: number, counted: number[]) => { const head = row("w", sequence); inbox.observe([{ ...head, incoming: counted.filter(n => n > inbox.after(head)) }]); };
  observe(33, [32, 33]); inbox.read(row("w", 33)); observe(33, [32, 33]);
  observe(34, [32, 33, 34]);
  observe(42, [32, 33, 42]);
  assert.deepEqual(events, [0, 1]);
});

test("the Dock's unread total is reported per conversation for the sidebar", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "dock-counts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inbox = new DesktopInbox(path.join(dir, "read.json"), () => {});
  const head = (conversationId: string, sequence: number) => ({ workspaceId: "w", conversationId, sequence });
  inbox.observe([{ ...head("a", 4), incoming: [] }, { ...head("b", 2), incoming: [] }]);
  inbox.observe([{ ...head("a", 9), incoming: [6, 9] }, { ...head("b", 3), incoming: [3] }]);
  assert.deepEqual(inbox.counts(), [{ workspaceId: "w", conversationId: "a", unread: 2 }, { workspaceId: "w", conversationId: "b", unread: 1 }]);
  inbox.read(head("a", 9));
  assert.deepEqual(inbox.counts(), [{ workspaceId: "w", conversationId: "b", unread: 1 }], "reading a conversation clears only its count");
});

test("the Dock badge counts conversations, not the replies or waiting members inside them", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "dock-conversations-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const badges: number[] = [], inbox = new DesktopInbox(path.join(dir, "read.json"), state => badges.push(state));
  const head = (conversationId: string, sequence: number) => ({ workspaceId: "w", conversationId, sequence, title: "t" });
  const ask = (id: string) => ({ id, member: "OpenCode", kind: "question", title: "q" });
  inbox.observe([{ ...head("a", 1), incoming: [], approvals: [] }, { ...head("b", 1), incoming: [], approvals: [] }]);
  inbox.observe([{ ...head("a", 5), incoming: [4, 5], approvals: [ask("p1"), ask("p2"), ask("p3")] }, { ...head("b", 1), incoming: [], approvals: [] }]);
  assert.deepEqual(badges, [0, 1], "two replies and three waiting members in one conversation make one badge");
  inbox.observe([{ ...head("a", 5), incoming: [4, 5], approvals: [ask("p1")] }, { ...head("b", 2), incoming: [2], approvals: [] }]);
  assert.deepEqual(badges, [0, 1, 2], "a second conversation with something waiting makes the second badge");
});

test("a finished reply asks for attention once, and existing history at launch does not", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "dock-reply-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const notices: { id: string; title: string; body: string }[] = [];
  const inbox = new DesktopInbox(path.join(dir, "read.json"), () => {}, notice => notices.push(notice));
  const head = (sequence: number, incoming: number[]) => ({ workspaceId: "w", conversationId: "c", sequence, title: "修登录", incoming });
  inbox.observe([head(4, [4])]);
  assert.equal(notices.length, 0, "history present at launch is not announced");
  inbox.observe([head(5, [5])]);
  inbox.observe([head(5, [5])]);
  assert.deepEqual(notices.map(n => [n.id, n.title, n.body]), [["reply:" + JSON.stringify(["w", "c"]) + ":5", "会话有新回复", "「修登录」的回复已完成"]]);
  inbox.observe([head(6, [5, 6])]);
  assert.equal(notices.length, 2, "the next finished reply asks again");
});

test("waiting confirmations count on the Dock and each new one asks for attention once", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "dock-approvals-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const badges: number[] = [], notices: { id: string; title: string; body: string }[] = [];
  const inbox = new DesktopInbox(path.join(dir, "read.json"), state => badges.push(state), notice => notices.push(notice));
  const head = { workspaceId: "w", conversationId: "c", sequence: 0, title: "修登录", incoming: [] as number[] };
  const ask = { id: "p1", member: "Claude", kind: "command", title: "npm install" };
  inbox.observe([{ ...head, approvals: [] }]);
  inbox.observe([{ ...head, approvals: [ask] }]);
  inbox.observe([{ ...head, approvals: [ask] }]);
  inbox.observe([{ ...head, approvals: [ask, { id: "p2", member: "Codex", kind: "edit", title: "src/a.ts" }] }]);
  inbox.observe([{ ...head, approvals: [] }]);
  assert.deepEqual(badges, [0, 1, 0], "two members waiting in one conversation are still one badge");
  assert.deepEqual(notices.map(n => [n.id, n.title, n.body]), [["p1", "Claude 等你确认", "想运行：npm install（修登录）"], ["p2", "Codex 等你确认", "想修改：src/a.ts（修登录）"]]);
});
