import assert from "node:assert/strict";
import test from "node:test";
import { inviteErrorMessage, loadInviteHistory } from "../apps/studio-web/src/features/workspaces/InviteMember.js";
import { createStudioApiClient, StudioApiError } from "../apps/studio-web/src/api/client.js";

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
  assert.equal(result.messages[0].id, "m11");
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
    assert.deepEqual(result.messages.map(message => message.id), messages.slice(0, count).map(message => message.id));
    assert.deepEqual(result.selected, count ? ["m1"] : []);
  }
});

test("invitation errors explain conflicts and refresh failures in Chinese without exposing internal errors", () => {
  const conflict = new StudioApiError({ kind: "http", status: 409, message: "REVISION_CONFLICT", url: "/commands" });
  assert.match(inviteErrorMessage(conflict), /会话.*已更新.*刷新/);
  assert.doesNotMatch(inviteErrorMessage(conflict), /StudioApiError|REVISION_CONFLICT/);
  assert.match(inviteErrorMessage(new Error("secret internal details"), true), /刷新.*失败/);
  assert.doesNotMatch(inviteErrorMessage(new Error("secret internal details")), /secret internal details/);
  assert.match(inviteErrorMessage(new Error("HISTORY_ISOLATION_UNVERIFIED")), /隔离验证/);
  assert.match(inviteErrorMessage(new Error("CONTROL_PROVIDER_UNVERIFIED")), /CLI.*版本.*不兼容/);
  assert.doesNotMatch(inviteErrorMessage(new Error("CONTROL_PROVIDER_UNVERIFIED")), /历史隔离|核对工具和模型/);
});
