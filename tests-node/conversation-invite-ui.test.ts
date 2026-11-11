import assert from "node:assert/strict";
import test from "node:test";
import { inviteErrorMessage, loadInviteHistory } from "../apps/studio-web/src/features/workspaces/InviteMember.js";
import { createStudioApiClient, StudioApiError } from "../apps/studio-web/src/api/client.js";
import { historyCapabilityText } from "../apps/studio-web/src/features/workspaces/NewConversation.js";
import * as invitation from "../apps/studio-web/src/features/workspaces/InviteMember.js";

const messages = Array.from({ length: 40 }, (_, i) => ({ id: `m${i + 1}`, sequence: i + 1, text: `消息 ${i + 1}` }));

test("invitation refresh requests only the latest 30 records within the refreshed history boundary", async () => {
  const routes: string[] = [];
  const client = createStudioApiClient({ fetch: async input => {
    routes.push(input);
    return Response.json(input.includes("/messages?") ? { messages, hasMore: true, nextBefore: 1 } : {
      id: "c", workspaceId: "w", revision: 12, transport: { messageCount: 40, messages: [] },
    });
  } });
  const result = await loadInviteHistory(client, "w", "c", ["m1", "m39"]);
  assert.equal(routes.length, 2);
  const query = new URL(routes[1], "http://fixture").searchParams;
  assert.equal(query.get("limit"), "30");
  assert.equal(query.get("before"), "41");
  assert.equal(result.snapshot.revision, 12);
  assert.equal(result.messages.length, 30);
  assert.equal(result.messages[0].id, "m40", "the newest history record appears first");
  assert.equal(result.messages.at(-1)?.id, "m11");
  assert.deepEqual(result.selected, ["m39"], "out-of-window selections must not remain silently authorized");
  assert.equal(result.removedSelections, 1);
  assert.equal(result.selected.includes("m40"), false, "refresh must not select new messages automatically");
});

test("invitation refresh excludes messages newer than its conversation snapshot and supports empty history", async () => {
  for (const count of [0, 3]) {
    const client = createStudioApiClient({ fetch: async input => Response.json(input.includes("/messages?")
      ? { messages: messages.slice(0, 4) }
      : { id: "c", workspaceId: "w", revision: 8, transport: { messageCount: count, messages: [] } }) });
    const result = await loadInviteHistory(client, "w", "c", ["m1", "m4"]);
    assert.deepEqual(result.messages.map(message => message.id), messages.slice(0, count).reverse().map(message => message.id));
    assert.deepEqual(result.selected, count ? ["m1"] : []);
  }
});

test("invitation errors explain conflicts and refresh failures in Chinese without exposing internal errors", () => {
  const conflict = new StudioApiError({ kind: "http", status: 409, message: "REVISION_CONFLICT", url: "/commands" });
  assert.match(inviteErrorMessage(conflict), /会话.*已更新.*刷新/);
  assert.doesNotMatch(inviteErrorMessage(conflict), /StudioApiError|REVISION_CONFLICT/);
  assert.match(inviteErrorMessage(new Error("secret internal details"), true), /刷新.*失败/);
  assert.doesNotMatch(inviteErrorMessage(new Error("secret internal details")), /secret internal details/);
  assert.match(inviteErrorMessage(new Error("HISTORY_ISOLATION_UNVERIFIED")), /CLI.*版本.*配置/);
  assert.match(inviteErrorMessage(new Error("CONTROL_PROVIDER_UNVERIFIED")), /CLI.*版本.*不兼容/);
  assert.doesNotMatch(inviteErrorMessage(new Error("CONTROL_PROVIDER_UNVERIFIED")), /历史隔离|核对工具和模型/);
});

test("history support reports configuration failures without a manual probe or paid-call prompt", () => {
  assert.equal(historyCapabilityText({ state: "verified" }), "");
  assert.match(historyCapabilityText({ state: "unverified" }), /CLI.*版本.*配置/);
  assert.match(historyCapabilityText({ state: "running" }), /读取工具配置/);
  const unsupported = historyCapabilityText({ state: "unverified", code: "ISOLATION_PROBE_UNSUPPORTED" });
  assert.match(unsupported, /CLI.*版本.*配置/);
  assert.doesNotMatch(unsupported, /ISOLATION_PROBE_UNSUPPORTED|先验证/);
});

test("all-history invitation resolves every message within the approved boundary, beyond the visible 30", async () => {
  const loadAll = (invitation as any).loadAllInviteHistory;
  assert.equal(typeof loadAll, "function");
  const history = Array.from({ length: 125 }, (_, i) => ({ id: `m${i + 1}`, sequence: i + 1, text: "history" }));
  const routes: string[] = [];
  const client = createStudioApiClient({ fetch: async input => {
    routes.push(input);
    const query = new URL(input, "http://fixture").searchParams;
    const before = Number(query.get("before")), limit = Number(query.get("limit"));
    assert.ok(limit <= 50);
    const available = history.filter(message => message.sequence < before), page = available.slice(-limit);
    return Response.json({ messages: page, hasMore: available.length > page.length, nextBefore: page[0]?.sequence ?? before });
  } });
  const ids = await loadAll(client, { id: "c", workspaceId: "w", transport: { messageCount: 120, messages: [] } });
  assert.equal(routes.length, 3);
  assert.deepEqual(ids, history.slice(0, 120).map(message => message.id));
  assert.equal(ids.includes("m121"), false, "new messages must not be silently added to the approved boundary");
});

test("all-history invitation rejects missing pages and the existing 1000-message grant limit", async () => {
  const loadAll = (invitation as any).loadAllInviteHistory;
  assert.equal(typeof loadAll, "function");
  let requests = 0;
  const client = createStudioApiClient({ fetch: async () => { requests++; return Response.json({ messages: [], hasMore: false, nextBefore: 1 }); } });
  const snapshot = { id: "c", workspaceId: "w", transport: { messageCount: 2, messages: [] } };
  await assert.rejects(loadAll(client, snapshot), /INVITE_HISTORY_INCOMPLETE/);
  await assert.rejects(loadAll(client, { ...snapshot, transport: { ...snapshot.transport, messageCount: 1001 } }), /INVITE_HISTORY_LIMIT/);
  assert.equal(requests, 1);
  assert.deepEqual(await loadAll(client, { ...snapshot, transport: { ...snapshot.transport, messageCount: 0 } }), []);
  assert.equal(requests, 1);
});

test("history grants require automatic support for zero or partial history and preserve explicit full selection", () => {
  const reason = (invitation as any).inviteHistoryBlockReason;
  assert.equal(typeof reason, "function");
  const snapshot = { transport: { messageCount: 2, messages: [] } }, unsupported = { state: "unverified", code: "ISOLATION_PROBE_UNSUPPORTED" };
  assert.match(reason(snapshot, [], unsupported), /工具设置/);
  assert.match(reason(snapshot, ["m1"], unsupported), /工具设置/);
  assert.equal(reason(snapshot, ["m1", "m2"], unsupported), undefined);
  assert.equal(reason(snapshot, [], { state: "verified" }), undefined);
  assert.match(reason(snapshot, [], { state: "unverified" }), /工具设置/);
  assert.equal(reason({ transport: { messageCount: 0, messages: [] } }, [], unsupported), undefined);
  assert.match(reason({ transport: { messageCount: 1001, messages: [] } }, Array.from({ length: 1001 }, (_, i) => `m${i}`), unsupported), /1000/);
  assert.match(reason({ transport: { messageCount: 1001, messages: [] } }, [], unsupported), /工具设置/);
  assert.match(reason({ transport: { messageCount: 1001, messages: [] } }, [], { state: "unverified" }), /工具设置/);
  assert.equal(reason({ transport: { messageCount: 1001, messages: [] } }, ["m1001"], { state: "verified" }), undefined);
});

test("deselecting one record revokes full-history eligibility and duplicate IDs cannot fake all-selected", () => {
  const reason = (invitation as any).inviteHistoryBlockReason;
  const snapshot = { transport: { messageCount: 65, messages: [] } };
  const ids = Array.from({ length: 65 }, (_, i) => `m${i + 1}`);
  const unsupported = { state: "unverified", code: "ISOLATION_PROBE_UNSUPPORTED" };
  assert.equal(reason(snapshot, ids, unsupported), undefined);
  assert.match(reason(snapshot, ids.slice(1), unsupported), /工具设置/);
  assert.match(reason(snapshot, Array(65).fill("m1"), unsupported), /工具设置/);
  assert.equal(reason(snapshot, ids.slice(1), { state: "verified" }), undefined);
});
