import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { createStudioApiClient, StudioApiError } from "../apps/studio-web/src/api/client.js";
import { WorkspaceView } from "../apps/studio-web/src/features/workspaces/WorkspaceClient.js";
import { inviteErrorMessage } from "../apps/studio-web/src/features/workspaces/InviteMember.js";
import { memberProfileErrorMessage } from "../apps/studio-web/src/features/workspaces/model.js";
import * as errors from "../apps/studio-web/src/features/workspaces/errors.js";
const { conversationErrorMessage } = errors;
import { errorAfterRuntimeRecovery, isRuntimeConnectionError } from "../apps/studio-web/src/features/workspaces/connection.js";
import { deliveryExplanation } from '../apps/studio-web/src/features/workspaces/model.js';

function renderError(error: string) {
  return renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(WorkspaceView, {
    workspaces: [], conversations: [], tools: [], onSelect() {}, onCreate() {}, error,
  })));
}

test("conversation errors show a Chinese cause and action rather than a raw API code", () => {
  for (const [code, explanation] of [
    ["PROFILE_UNAVAILABLE", /工具配置.*读取.*重试/],
    ["TOOL_DISCOVERY_UNAVAILABLE", /工具.*读取.*刷新/],
    ["REVISION_CONFLICT", /会话.*更新.*核对/],
    ["DUPLICATE_MEMBER_NAME", /成员名称.*重复.*修改/],
    ["WORKSPACE_UNAVAILABLE", /工作空间.*目录.*权限/],
    ["WORKSPACE_IDENTITY_INVALID", /目录.*工作空间校验.*核对/],
    ["WORKSPACE_IDENTITY_CHANGED", /工作空间.*身份.*重新选择/],
    ["CONVERSATION_NOT_ACTIVE", /当前不能.*核对会话状态/],
    ["SERVICE_DRAINING", /本地服务.*停止.*重试/],
    ["ATTACHMENT_PERMISSION_SCOPE", /成员.*附件.*权限/],
  ] as const) {
    const html = renderError(code);
    assert.match(html, explanation, code);
    assert.doesNotMatch(html, new RegExp(code));
    assert.match(html, /role="alert"/);
    assert.match(html, /class="conversation-error-note"/);
    assert.match(html, /<svg class="conversation-error-icon" aria-hidden="true"/);
  }
});

test('unstarted workspace failures explain the cause next to the failed message', () => {
  assert.match(deliveryExplanation('failed', 'WORKSPACE_UNAVAILABLE'), /未启动.*工作空间.*权限/);
  assert.match(deliveryExplanation('failed', 'WORKSPACE_IDENTITY_CHANGED'), /未启动.*目录.*重新选择/);
});

test("unknown errors hide server details while existing user-facing Chinese instructions remain readable", () => {
  const html = renderError("UNEXPECTED_SERVER_FAILURE private config /Users/private/settings");
  assert.match(html, /请求未完成.*核对/);
  assert.doesNotMatch(html, /UNEXPECTED_SERVER_FAILURE|private config|Users\/private/);
  assert.match(renderError("附件上传进度异常，请重试。"), /附件上传进度异常，请重试。/);
});

test("invitation connection loss reports an unconfirmed result instead of claiming the invitation was rejected", () => {
  const failure = new StudioApiError({ kind: "network", message: "offline", url: "/commands" });
  const message = inviteErrorMessage(failure);
  assert.match(message, /操作未收到确认.*核对/);
  assert.doesNotMatch(message, /本次邀请未提交|offline|StudioApiError/);
  const refresh = inviteErrorMessage(failure, true);
  assert.match(refresh, /刷新.*失败.*保留/);
  assert.doesNotMatch(refresh, /操作未收到确认/);
});

test("profile configuration errors fit both creation and invitation and include reasoning settings", () => {
  const message = memberProfileErrorMessage(new Error("UNSUPPORTED_PROFILE"));
  assert.match(message!, /模型.*思考强度.*重新选择/);
  assert.doesNotMatch(message!, /邀请|UNSUPPORTED_PROFILE/);
});

test("provider authentication errors ask for CLI login instead of a different model", () => {
  const message = conversationErrorMessage(new StudioApiError({ kind: "http", message: "PROVIDER_AUTH_REQUIRED", status: 503, url: "" }));
  assert.match(message, /CLI.*登录.*刷新/);
  assert.doesNotMatch(message, /重新选择|模型.*不可用/);
});

test("creation feedback identifies the rejected member using only the local draft", () => {
  const explain = (errors as any).conversationCreationFailure;
  assert.equal(typeof explain, "function");
  const failure = new StudioApiError({ kind: "http", message: "PROFILE_UNAVAILABLE", status: 503, url: "", details: { participantIndex: 1 } } as any);
  const result = explain(failure, [{ name: "A" }, { name: "Gemini" }]);
  assert.match(result.message, /Gemini.*读取.*重试/);
  assert.equal(result.participantIndex, 1); assert.equal(result.refreshTools, true);
  const unknown = explain(new Error("PRIVATE_ERROR"), [{ name: "A" }]);
  assert.equal(unknown.participantIndex, undefined); assert.equal(unknown.refreshTools, false);
  const outside = explain(new StudioApiError({ kind: "http", message: "PROFILE_UNAVAILABLE", url: "", details: { participantIndex: 20 } }), [{ name: "A" }]);
  assert.equal(outside.participantIndex, undefined);
});

test("API errors retain only a bounded member index and discard arbitrary response details", async () => {
  for (const index of [1, -1, 32, "1", null]) {
    const client = createStudioApiClient({ fetch: async () => Response.json({ code: "PROFILE_UNAVAILABLE", participantIndex: index, privateConfig: "PRIVATE", details: { token: "PRIVATE" } }, { status: 503 }) });
    await assert.rejects(client.postJson("/api/v1/conversations", {}), error => {
      assert.ok(error instanceof StudioApiError);
      assert.deepEqual(error.details, index === 1 ? { participantIndex: 1 } : undefined);
      assert.doesNotMatch(JSON.stringify(error), /PRIVATE/);
      return true;
    });
  }
});

test("read failures clear on reconnect while unconfirmed operations remain visible", () => {
  const failure = new StudioApiError({ kind: "network", message: "offline", url: "/commands" });
  const reading = conversationErrorMessage(failure, { reading: true }), writing = conversationErrorMessage(failure);
  assert.equal(isRuntimeConnectionError(reading), true);
  assert.equal(isRuntimeConnectionError(writing), true);
  assert.equal(errorAfterRuntimeRecovery(reading), undefined);
  assert.match(errorAfterRuntimeRecovery(writing)!, /操作未收到确认/);
  const marked = new Error("正在重新连接本地服务。操作未收到确认，请核对。");
  assert.match(conversationErrorMessage(marked, { reading: true }), /操作未收到确认/);
});

test("app authentication and malformed responses have distinct Chinese recovery instructions", () => {
  const auth = conversationErrorMessage(new StudioApiError({ kind: "auth", message: "Authentication required", status: 401, url: "" }));
  assert.match(auth, /本地服务.*凭据.*重新打开/);
  assert.doesNotMatch(auth, /CLI.*登录|Authentication/);
  const parse = new StudioApiError({ kind: "parse", message: "Invalid JSON", url: "" });
  assert.match(conversationErrorMessage(parse), /操作未收到确认.*核对/);
  assert.match(conversationErrorMessage(parse, { reading: true }), /数据.*无法读取.*刷新/);
  assert.equal(conversationErrorMessage(new StudioApiError({ kind: "http", message: "内部错误 /private/config", status: 500, url: "" }), { fallback: "请核对状态。" }), "请核对状态。");
});

test("an unverified tool version names the detected and verified versions instead of a CLI error", async () => {
  const { deliveryExplanation } = await import("../apps/studio-web/src/features/workspaces/model.js");
  const text = deliveryExplanation("failed", "TOOL_VERSION_UNVERIFIED", "本机检测到 codex-cli 0.173.0，受管权限目前只验证过 codex-cli 0.167.0、codex-cli 0.172.0。");
  assert.match(text, /^本次未启动：本机检测到 codex-cli 0\.173\.0/); assert.doesNotMatch(text, /CLI 报错/);
  assert.match(deliveryExplanation("failed", "TOOL_VERSION_UNVERIFIED"), /CLI 版本缺少 AgentMesh 需要的选项/);
  assert.match(deliveryExplanation("failed", "NATIVE_OFFLINE_UNSUPPORTED"), /命令联网/);
  assert.match(deliveryExplanation("failed", "PROVIDER_AUTH_REQUIRED"), /^需要重新登录/);
});
