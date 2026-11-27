import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import type { ConversationView } from "@agentmesh/sdk";
import { ActivePermissionNotice, fullAccessNames, MemberPermissionSelect, PermissionMenu } from "../apps/studio-web/src/features/workspaces/SessionPermissions.js";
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

test("session control shows the legacy grant and member overrides distinguish explicit grants from following the session", () => {
  assert.match(render(React.createElement(PermissionMenu, { onChange: noop })), /会话操作权限：沿用原设置/);
  assert.match(render(React.createElement(MemberPermissionSelect, { sessionMode: "full-access", onChange: noop })), /跟随会话（完全访问）/);
  const mixed = [{ name: "A" }, { name: "B", permissionMode: "read-only" as const }, { name: "C", permissionMode: "full-access" as const }];
  assert.deepEqual(fullAccessNames(mixed, "workspace-write"), ["C"]);
  assert.deepEqual(fullAccessNames(mixed, "full-access"), ["A", "C"]);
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
  assert.match(notice("running"), /Beta 本次仍按完全访问运行，结束后按只读运行/);
  assert.match(notice("running"), /暂停整个会话/);
  assert.match(notice("running", true), /等待停止确认/);
  assert.match(notice("unknown"), /是否已停止仍待核对/);
  assert.doesNotMatch(notice("unknown"), /暂停整个会话|已生效/);
  assert.doesNotMatch(notice("succeeded"), /本次仍按|暂停整个会话/);
});

test("workspace package source trust accepts a single HTTPS origin and offers removal only for manually trusted hosts", async () => {
  const { TrustedPackageSources, packageSourceOrigin } = await import("../apps/studio-web/src/features/workspaces/TrustedPackageSources.js");
  assert.equal(packageSourceOrigin(" https://Registry.Example:8443/ "), "https://registry.example:8443");
  for (const input of ["https://user:token@registry.example", "https://registry.example/path", "http://registry.example", "https://registry.example?q=x", "https://registry.example#other", "https://registry.example/..", "//registry.example"]) assert.equal(packageSourceOrigin(input), undefined);
  const html = render(React.createElement(TrustedPackageSources, { conversation: { ...conversation, trustedPackageOrigins: ["https://registry.npmjs.org", "https://mirror.example"] }, onCommand: async () => {} }));
  assert.match(html, /官方源/); assert.match(html, /移除包源 https:\/\/mirror.example/); assert.doesNotMatch(html, /移除包源 https:\/\/registry.npmjs.org/);
});
