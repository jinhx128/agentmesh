import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import type { ConversationView } from "@agentmesh/sdk";
import { ApprovalPanel, pendingApprovals, questionAnswers } from "../apps/studio-web/src/features/workspaces/ApprovalPanel.js";
import { WorkspaceNavigation } from "../apps/studio-web/src/features/workspaces/WorkspaceNavigation.js";
import { pendingPhase } from "../apps/studio-web/src/features/workspaces/PendingReply.js";
import { ActivePermissionNotice, fullAccessNames, levelOf, memberConfirms, MemberPermissionSelect, permissionLevels, PermissionMenu } from "../apps/studio-web/src/features/workspaces/SessionPermissions.js";
import { initialConversationCommand, messageRevisionCommand, parseConversationComposer } from "../apps/studio-web/src/features/workspaces/composer.js";
import { planExecutionCommand } from "../apps/studio-web/src/features/workspaces/PlanExecutionAction.js";
import type { TimelineMessage } from "../apps/studio-web/src/features/workspaces/reply-rounds.js";

const members = ["Alpha", "Beta"].map(name => ({ id: name, name, enabled: true, profileId: "direct", sessionEpoch: 1 }));
const conversation: ConversationView = { id: "c", workspaceId: "w", title: "work", state: "active", revision: 1, primaryRevision: 0,
  primaryParticipantId: "Alpha", participants: members, permissionMode: "workspace-write", capabilities: { routingVersions: [1, 2] } };
const render = (child: React.ReactElement) => renderToStaticMarkup(React.createElement(MantineProvider, {}, child));
const root: TimelineMessage = { id: "plan", sequence: 1, text: "review", primaryRevision: 0, status: "succeeded", planOnly: true,
  addressedParticipantIds: ["Beta"], deliveries: [{ turnId: "t", participantId: "Beta", state: "succeeded", outputMessageId: "proposal" }] };
const noop = () => {};

test("team control shows one of four levels, and member overrides distinguish explicit grants from following the team", () => {
  assert.match(render(React.createElement(PermissionMenu, { onChange: noop })), /模式：沿用原设置/);
  assert.match(render(React.createElement(PermissionMenu, { value: "workspace-write", onChange: noop })), /模式：工作区/);
  assert.match(render(React.createElement(PermissionMenu, { value: "approve-write", onChange: noop })), /模式：请求批准/);
  assert.doesNotMatch(render(React.createElement(PermissionMenu, { value: "workspace-write", onChange: noop })), /联网|离线|先问我/);
  assert.match(render(React.createElement(MemberPermissionSelect, { sessionLevel: "full-access", onChange: noop })), /跟随团队（完全访问）/);
  const mixed = [{ name: "A" }, { name: "B", permissionMode: "read-only" as const }, { name: "C", permissionMode: "full-access" as const }];
  assert.deepEqual(fullAccessNames(mixed, "workspace-write"), ["C"]);
  assert.deepEqual(fullAccessNames(mixed, "full-access"), ["A", "C"]);
});

test("the four levels map to the stored mode and confirmation flag", () => {
  assert.deepEqual(permissionLevels["read-only"], { label: "计划", description: "先读、先分析，不改动任何文件", mode: "read-only", confirmChanges: false });
  assert.equal(permissionLevels["workspace-write"].confirmChanges, false);
  assert.deepEqual([permissionLevels["approve-write"].mode, permissionLevels["approve-write"].confirmChanges], ["full-access", true]);
  assert.deepEqual([permissionLevels["full-access"].mode, permissionLevels["full-access"].confirmChanges], ["full-access", false]);
  assert.equal(levelOf("read-only"), "read-only");
  assert.equal(levelOf("workspace-write"), "workspace-write");
  assert.equal(levelOf("workspace-write", true), "approve-write", "a legacy workspace answer keeps asking");
  assert.equal(levelOf("full-access", true), "approve-write");
  assert.equal(levelOf("full-access"), "full-access");
  assert.equal(levelOf(undefined), undefined);
});

test("approve-write asks before every change, and pending confirmations are listed with their member", () => {
  assert.equal(memberConfirms({ permissionMode: "workspace-write", confirmChanges: true }, {}), true);
  assert.equal(memberConfirms({ permissionMode: "read-only", confirmChanges: true }, {}), false, "read-only members never ask");
  assert.equal(memberConfirms({ permissionMode: "workspace-write", confirmChanges: true }, { confirmChanges: false }), false);
  assert.equal(memberConfirms({ permissionMode: "full-access", confirmChanges: true }, {}), true, "approve-write asks");
  const at = "2026-12-01T00:00:00.000Z";
  const waiting = { ...conversation, approvals: [
    { id: "p1", turnId: "t", participantId: "Beta", messageId: "m", kind: "command" as const, title: "npm install", detail: "目录：/w", state: "pending" as const, createdAt: at },
    { id: "p2", turnId: "t", participantId: "Alpha", messageId: "m", kind: "edit" as const, title: "src/a.ts", state: "allowed" as const, createdAt: at } ] };
  assert.deepEqual(pendingApprovals(waiting).map(a => a.id), ["p1"]);
  const html = render(React.createElement(ApprovalPanel, { conversation: waiting, onCommand: async () => {} }));
  assert.match(html, /1<\/span> 项操作待确认/); assert.match(html, /<strong>Beta<\/strong> 想运行命令/); assert.match(html, /npm install/);
  assert.match(html, />允许</); assert.match(html, />本次请求内都允许</); assert.match(html, />拒绝</);
  assert.doesNotMatch(html, /src\/a\.ts/, "answered confirmations are not shown");
  assert.equal(render(React.createElement(ApprovalPanel, { conversation, onCommand: async () => {} })).includes("等你确认"), false);
});

test("the sidebar marks a conversation waiting for confirmation or running instead of its unread dot, also on a collapsed group", () => {
  const workspaces = [{ id: "w", label: "proj", path: "/p" }] as any;
  const conversations = [{ id: "c1", workspaceId: "w", title: "修登录", state: "active" as const, lastChatAt: null, pendingApprovals: 2 }, { id: "c2", workspaceId: "w", title: "写文档", state: "active" as const, lastChatAt: null }, { id: "c3", workspaceId: "w", title: "跑测试", state: "active" as const, lastChatAt: null, running: 2 }];
  const unread = new Map([["w\u0000c1", 1], ["w\u0000c2", 1], ["w\u0000c3", 1]]);
  const html = render(React.createElement(WorkspaceNavigation, { workspaces, conversations, unread, onSelect: noop, onCreate: noop }));
  assert.match(html, /aria-label="2 项操作待确认"[^>]*>待确认</);
  assert.match(html, /aria-label="2 个成员处理中"/, "a running conversation shows a spinner");
  assert.equal((html.match(/有未读回复/g) ?? []).length, 1, "pending confirmations and running calls replace the unread dot");
  const css = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(css, /\.workspace-conversation-row>\.workspace-running::before\{width:5px;height:5px\}/);
  assert.match(css, /\.workspace-conversation-row>\.workspace-unread-dot\{[^}]*width:5px;height:5px/);
});

test("a member waiting for the workspace says who it waits on", () => {
  const message = { ...root, deliveries: [{ turnId: "t", participantId: "Beta", state: "starting" as const }] } as TimelineMessage;
  assert.equal(pendingPhase(message, "Beta"), "准备处理");
  assert.equal(pendingPhase(message, "Beta", [{ id: "t", waitingFor: "等Claude（修登录）在等你确认同一工作区" }]), "排队中：等Claude（修登录）在等你确认同一工作区");
});

test("a member's questions show as their own card with options, free text and a skip, before confirmations", () => {
  const at = "2026-12-02T00:00:00.000Z";
  const asking = { ...conversation, questions: [{ id: "q1", turnId: "t", participantId: "Beta", messageId: "m", state: "pending" as const, createdAt: at, questions: [
    { id: "color", header: "颜色", question: "要选 red 还是 blue？", options: [{ label: "red", description: "暖色" }, { label: "blue" }], multiple: false, other: true, secret: false },
    { id: "token", header: "密钥", question: "粘贴你的 token", options: [], multiple: false, other: true, secret: true }] }],
    approvals: [{ id: "p1", turnId: "t", participantId: "Alpha", messageId: "m", kind: "command" as const, title: "npm install", state: "pending" as const, createdAt: at }] };
  const html = render(React.createElement(ApprovalPanel, { conversation: asking, onCommand: async () => {} }));
  assert.match(html, /1<\/span> 个提问待回答[\s\S]*1<\/span> 项操作待确认/, "questions come before confirmations");
  assert.match(html, /<strong>Beta<\/strong> 问你 2 个问题/); assert.match(html, /要选 red 还是 blue？/); assert.match(html, /暖色/);
  assert.match(html, /其他（自己填写）/); assert.match(html, /暂不经由会话传递，可以跳过/); assert.match(html, />提交回答</); assert.match(html, />跳过</);
  assert.deepEqual(questionAnswers(asking.questions[0], { color: ["blue"] }, { token: "sk-1" }), { color: ["blue"] }, "secret answers are never submitted");
  assert.deepEqual(questionAnswers(asking.questions[0], {}, { color: " green " }), { color: ["green"] });
  const workspaces = [{ id: "w", label: "proj", path: "/p" }] as any;
  const nav = render(React.createElement(WorkspaceNavigation, { workspaces, conversations: [{ id: "c1", workspaceId: "w", title: "修登录", state: "active" as const, lastChatAt: null, pendingQuestions: 1, pendingApprovals: 1 }],
    onSelect: noop, onCreate: noop }));
  assert.match(nav, /aria-label="1 个提问待回答，1 项操作待确认"[^>]*>待回答</);
});

test("planning is scoped to one send or revision and the execution follow-up references successful replies with fresh routing", () => {
  const parsed = parseConversationComposer("/先出方案 @所有人 review", conversation);
  assert.deepEqual(parsed, { type: "command", command: { kind: "send", text: "review", planOnly: true, participantIds: ["Alpha", "Beta"], attachmentIds: [], routingVersion: 2, expectedPrimaryRevision: 0 } });
  assert.throws(() => parseConversationComposer("/先出方案", conversation), /任务/);
  const first = initialConversationCommand(conversation, "/先出方案 review");
  assert.ok("planOnly" in first && first.planOnly && first.text === "review");
  assert.equal(messageRevisionCommand(conversation, root, "改写", {}).planOnly, true);
  const next = planExecutionCommand({ ...conversation, primaryRevision: 4 }, root);
  assert.ok(next?.kind === "send");
  assert.deepEqual(next.inputMessageIds, ["plan", "proposal"]);
  assert.equal(next.expectedPrimaryRevision, 4);
  assert.equal(next.planOnly, undefined);
  assert.deepEqual(next.participantIds, ["Beta"]);
  assert.equal(planExecutionCommand(conversation, { ...root, status: "unknown" }), undefined);
  assert.equal(planExecutionCommand({ ...conversation, participants: members.slice(0, 1) }, root), undefined);
});

test("permission notices use the individual turn's frozen permission and avoid claiming an unconfirmed exit", () => {
  const notice = (state: string, stopping = false) => render(React.createElement(ActivePermissionNotice, {
    conversation: { ...conversation, permissionMode: "read-only", turns: [{ id: "t", participantId: "Beta", messageId: "m", state, permissionMode: "full-access" }],
      ...(stopping ? { pendingControl: { kind: "pause", requestId: "r", requestedAt: "date", state: "stopping" } } : {}) }, onCommand: async () => {} }));
  assert.match(notice("running"), /Beta 本次仍按完全访问运行，结束后按计划运行/);
  assert.match(notice("running"), /暂停整个会话/);
  assert.match(notice("running", true), /等待停止确认/);
  assert.match(notice("unknown"), /是否已停止仍待核对/);
  assert.doesNotMatch(notice("unknown"), /暂停整个会话|已生效/);
  assert.doesNotMatch(notice("succeeded"), /本次仍按|暂停整个会话/);
  // A coordinator step marked as not changing files runs read-only by design: no notice for it.
  const step = (writes: boolean | undefined) => render(React.createElement(ActivePermissionNotice, { onCommand: async () => {}, conversation: { ...conversation, permissionMode: "workspace-write",
    executions: [{ id: "x", revision: 1, delegations: [{ id: "d", ownerParticipantId: "Beta", ...(writes === undefined ? {} : { writes }) }] }],
    turns: [{ id: "t", participantId: "Beta", messageId: "m", executionId: "x", delegationId: "d", state: "running", permissionMode: "read-only" }] } as any }));
  assert.doesNotMatch(step(false), /本次仍按/);
  assert.match(step(undefined), /Beta 本次仍按计划运行，结束后按工作区运行/, "a changed setting is still reported");
});
