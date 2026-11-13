import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { StudioApiError } from "../apps/studio-web/src/api/client.js";
import { WorkspaceView } from "../apps/studio-web/src/features/workspaces/WorkspaceClient.js";
import { inviteErrorMessage } from "../apps/studio-web/src/features/workspaces/InviteMember.js";
import { memberProfileErrorMessage } from "../apps/studio-web/src/features/workspaces/model.js";
import { conversationErrorMessage } from "../apps/studio-web/src/features/workspaces/errors.js";
import { errorAfterRuntimeRecovery, isRuntimeConnectionError } from "../apps/studio-web/src/features/workspaces/connection.js";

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
