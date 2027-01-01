import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderMarkdownBlocks } from "../apps/studio-web/src/app/markdown.js";
import { workflowStageDescription } from "../apps/studio-web/src/app/stages.js";
import { filePreviewHref, renderWebLinks } from "../apps/studio-web/src/app/web-links.js";
import { formatFileSize } from "../apps/studio-web/src/app/file-size.js";
import { workspaceRelativeFilePath } from "../apps/studio-web/src/features/workspaces/workspace-file-links.js";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient, type Workspace } from "../packages/sdk/src/client.js";
import { requestRuntimeService } from "../packages/runtime/src/service/client.js";
import { WorkspaceNavigation, type SidebarConversation } from "../apps/studio-web/src/features/workspaces/WorkspaceNavigation.js";
import { WorkspaceStartupScreen, WorkspaceView, activityUpdatePending, includeConversationWorkspaces, latestActivityTimestamp } from "../apps/studio-web/src/features/workspaces/WorkspaceClient.js";
import { ActivityRecordDetail, allActivityRecordRoutes, detailArtifactStatus, formatAgentDisplayName, formatAgentLabel, formatWorkflowDisplayName, loadAllActivityRecords, RecordAttachmentPreviewPanel, recordDetailAttachments, tokenUsageLabel, WorkspaceActivityRecords, promptSourceLabel, type ActivityRecordView } from "../apps/studio-web/src/features/workspaces/WorkspaceActivityRecords.js";
import { FilePreviewContent, SPREADSHEET_MIME, WorkspaceFilePreview, parseDelimitedPreview, parseSpreadsheetPreview, syntaxLanguage } from "../apps/studio-web/src/features/workspaces/WorkspaceFilePreview.js";
import { AttachmentPreview } from "../apps/studio-web/src/features/workspaces/AttachmentPreview.js";
import { WorkspaceSettingsView } from "../apps/studio-web/src/features/workspaces/WorkspaceSettingsView.js";
import { MemberEditor, MemberRoster, NewConversation } from "../apps/studio-web/src/features/workspaces/NewConversation.js";
import { memberConfigCommand, memberSettingsProfile, pendingMemberConfigText } from "../apps/studio-web/src/features/workspaces/MemberActions.js";
import { ConversationComposer } from "../apps/studio-web/src/features/workspaces/ConversationComposer.js";
import { ConversationTimeline } from "../apps/studio-web/src/features/workspaces/ConversationTimeline.js";
import { ConversationToc } from "../apps/studio-web/src/features/workspaces/ConversationToc.js";
import { conversationTocItems, tocReplySummary } from "../apps/studio-web/src/features/workspaces/conversation-toc.js";
import { inviteCanSubmit } from "../apps/studio-web/src/features/workspaces/InviteMember.js";
import { contextLevelForAdapter, contextLevelOptions } from "../apps/studio-web/src/features/agents/context-level.js";
import { DetailPanelIcon, PreviewIcon } from "../apps/studio-web/src/features/workspaces/WorkspaceIcons.js";
import { RecordModeTabs } from "../apps/studio-web/src/features/workspaces/RecordModeTabs.js";
import { conversationDraftKey, defaultConversationToolId, defaultMemberName, defaultWorkspaceId, deliveryExplanation, draftMemberIssue, memberChoiceFromAgent, memberChoiceWithTool, memberParticipantInput, memberWithDefaultTool, removeDraftMember, uniqueMemberName, shouldAutoResumeOnOpen, withFirstModel } from "../apps/studio-web/src/features/workspaces/model.js";
import { MemberSourcePicker } from "../apps/studio-web/src/features/workspaces/MemberSourcePicker.js";
import { activeContextUsage, allContextUsages, contextLabel, contextUsageState, latestUsage, memberSpend, spendLabel, spendTotal } from "../apps/studio-web/src/features/workspaces/context-usage.js";
import { ContextRing } from "../apps/studio-web/src/features/workspaces/ContextRing.js";
import { spawn } from "node:child_process";
import { testExecutionBudget } from "./helpers/execution-budget.js";
import { isOrdinaryRun, MessageExecutionStatus, sessionDecisionsForExecution } from "../apps/studio-web/src/features/workspaces/MessageExecutionStatus.js";
import { executionBudgetExpansion, executionBudgetLabel } from "../apps/studio-web/src/features/workspaces/execution-budget.js";
import { discoverService } from "../packages/sdk/src/discovery.js";
import { groupedScenarios } from "./helpers/grouped-tests.js";

test("workspace conversation ui scenarios", groupedScenarios([
  ["user messages offer server revision or independent queue edit without an inline cancel action", () => {
  const paused: any = { id: "c", workspaceId: "w", title: "queue", state: "paused", revision: 1, primaryParticipantId: "a", participants: [{ id: "a", name: "A" }], work: [],
    messageRevisionStatus: { supersededMessageIds: [], waitingMessageIds: [], continueMessageId: null, editable: { messageId: "m", impact: { consumed: false, memberIds: ["a"], laterUserInputIds: [], startedToolCount: 0, confirmedEditCount: 0, externalToolCount: 0, unconfirmedStarts: 0 } } },
    capabilities: { messageRevisions: true }, transport: { queue: { frozen: true, reason: "user" }, messages: [] } };
  const message: any = { id: "m", text: "queued text", sequence: 1, primaryRevision: 0, addressedParticipantIds: ["a"], status: "queued" };
  const render = (c: any, m: any) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, { conversation: c, messages: [m], onCommand: async () => {}, onEdit() {}, onQueueEdit() {}, onChoice() {}, onEvidence() {}, onRecovery() {}, onAttachment() {} })));
  assert.match(render(paused, message), /aria-label="修改消息"[^>]*>.*<svg/s);
  assert.doesNotMatch(render(paused, message), /aria-label="修改消息"[^>]*>修改</);
  assert.doesNotMatch(render(paused, message), /取消排队/);
  assert.match(render({ ...paused, state: "active", messageRevisionStatus: { ...paused.messageRevisionStatus, editable: null }, transport: { queue: { frozen: false, reason: "none" }, messages: [message] } }, message), /aria-label="修改消息"/, "the active unconsumed item keeps the independent queue-edit path");
  assert.doesNotMatch(render(paused, { ...message, senderParticipantId: "a" }), /aria-label="修改消息"/);
  assert.doesNotMatch(render(paused, { ...message, internal: true }), /aria-label="修改消息"/);
  assert.doesNotMatch(render(paused, { ...message, status: "unknown" }), /aria-label="修改消息"/);
}],
  ["legacy undelivered messages offer direct delivery without classification or a type choice", () => {
  const c: any = { id: "c", workspaceId: "w", title: "queue", state: "active", revision: 1, primaryParticipantId: "a", participants: [{ id: "a", name: "A" }], work: [] };
  const m: any = { id: "m", text: "1", sequence: 1, primaryRevision: 0, addressedParticipantIds: ["a"], status: "failed", intentStatus: "failed", classificationAttempts: [{ id: "a", state: "failed", code: "INTENT_CLASSIFIER_QUEUE_TIMEOUT", startedAt: new Date().toISOString(), endedAt: new Date().toISOString() }] };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, { conversation: c, messages: [m], onCommand: async () => {}, onChoice() {}, onEvidence() {}, onRecovery() {}, onAttachment() {} })));
  assert.match(html, /发送给原成员/);
  assert.match(html, /无需选择消息类型/);
  assert.match(html, /class="message-delivery-note/);
  assert.match(html, /<svg/);
  assert.doesNotMatch(html, /mantine-Alert-root/);
  assert.doesNotMatch(html, /INTENT_CLASSIFIER_QUEUE_TIMEOUT|作为普通讨论|明确新建工作|请查看该消息的实际调用证据/);
}],
  ["message execution status exposes bounded controls and hides internal continuation prompts", () => {
  const execution: any = { id: "x", rootMessageId: "m", ownerParticipantId: "a", revision: 2, state: "waiting", waitingReason: "budget", budget: testExecutionBudget(8, 8, 1000, 300000), delegations: [] };
  const c: any = { id: "c", workspaceId: "w", state: "active", revision: 2, participants: [{ id: "a", name: "A" }], executions: [execution] };
  const messages: any[] = [{ id: "m", text: "ordinary request", sequence: 1, addressedParticipantIds: ["a"], status: "succeeded" }, { id: "internal", text: "PRIVATE_RUNTIME_CONTINUATION", internal: true, executionId: "x", addressedParticipantIds: ["a"], status: "queued" }];
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, { conversation: c, messages, onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {} })));
  assert.match(html, /额度已用尽/); assert.doesNotMatch(html, /本次执行额度已用尽/); assert.match(html, /execution-budget-resume[\s\S]*?>继续<\/span>/); assert.doesNotMatch(html, /再加 |取消本次请求|暂停本次请求/);
  assert.doesNotMatch(html, /PRIVATE_RUNTIME_CONTINUATION|选择工作|等待分类/);
}],
  ["failed team deliveries display each member's own startup or protocol cause", () => {
  const execution = (id: string, ownerParticipantId: string): any => ({ id, rootMessageId: "m", ownerParticipantId, revision: 1, state: "failed", budget: testExecutionBudget(1, 8, 0, 300000), delegations: [] });
  const message: any = { id: "m", sequence: 1, text: "request", addressedParticipantIds: ["a", "b"], status: "failed",
    deliveries: [{ participantId: "a", turnId: "ta", state: "failed" }, { participantId: "b", turnId: "tb", state: "failed" }],
    attempts: [{ id: "tb", state: "failed", code: "PROVIDER_PROTOCOL_INVALID" }, { id: "ta", state: "failed", code: "NATIVE_BINDING_CONFIG_CHANGED" }] };
  const c: any = { id: "c", workspaceId: "w", state: "active", revision: 1, participants: [{ id: "a", name: "Gemini" }, { id: "b", name: "OpenCode" }], executions: [execution("xa", "a"), execution("xb", "b")], transport: { queue: { frozen: false }, messages: [message] } };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, { conversation: c, messages: [message], onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {} })));
  assert.match(html, /Gemini · 服务配置与原会话不同，本次未发送/);
  assert.match(html, /OpenCode · 回复校验未通过/);
  assert.match(html, /服务配置与该成员原会话不同/); assert.match(html, /原生工具活动/);
  assert.doesNotMatch(html, /请查看该消息的实际调用证据和恢复状态/);
}],
  ["native recovery explains each failed or cancelled delivery beside that member", () => {
  const render = (code: string, state = "failed", pending = false) => {
    const execution: any = { id: "x", rootMessageId: "m", ownerParticipantId: "a", revision: 1, state, budget: testExecutionBudget(1, 8, 0), delegations: [] };
    const conversation: any = { state: "active", participants: [{ id: "a", name: "A", enabled: true, sessionEpoch: 1, profile: { toolId: "codex-cli", model: "test", reasoningEffort: "none" }, ...(pending ? { pendingConfig: { replaceSession: true, expectedEpoch: 1 } } : {}) }],
      transport: { queue: { frozen: false }, messages: [{ id: "m", deliveries: [{ participantId: "a", turnId: "ta" }], attempts: [{ id: "ta", epoch: 1, code, state }] }] } };
    return renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, { execution, conversation, onCommand: async () => {} })));
  };
  const missing = render("NATIVE_SESSION_UNAVAILABLE");
  assert.match(missing, /class="message-session-notice"/);
  assert.match(missing, /原工具会话[^]*?class="message-execution-actions"[^]*?aria-expanded="false"[^>]*>查看详情/, "the cause is shown above, so the details start collapsed on the same row as the actions");
  assert.match(missing, /class="execution-detail-body" hidden=""/);
  assert.match(missing, /新建工具会话/);
  assert.doesNotMatch(render("NATIVE_BINDING_BLOCKED"), /旧版记录未细分原因|新建工具会话<\/span>|新建工具会话<\/button>/);
  assert.match(render("CANCELLED_SESSION_REUSABLE", "cancelled"), /下条消息.*原工具会话/);
  assert.match(render("CANCELLED_SESSION_UNCONFIRMED", "cancelled"), /尚未确认/);
  const format = render("PROVIDER_RESPONSE_INVALID");
  assert.match(format, /A · 成员回复格式有误/);
  assert.match(format, /其中的操作未执行.*原工具会话已保留.*修改消息后重新发送/);
  assert.doesNotMatch(format, /会话身份或原生工具活动|新建工具会话<\/button>/);
  assert.match(render("NATIVE_SESSION_UNAVAILABLE", "failed", true), /下次发送.*新会话/);
}],
  ["unusable native sessions ask whether to create a new one and offer declining without a member-settings switch", () => {
  const render = (code: string, options: { previousConfig?: unknown; decisions?: boolean; extra?: Record<string, unknown> } = {}) => {
    const execution: any = { id: "x", rootMessageId: "m", ownerParticipantId: "a", revision: 1, state: options.decisions === false ? "succeeded" : "failed", budget: testExecutionBudget(1, 8, 0), delegations: [] };
    const conversation: any = { state: "active", participants: [{ id: "a", name: "A", enabled: true, sessionEpoch: 1, profile: { toolId: "codex-cli", model: "test", reasoningEffort: "low" }, ...options.extra }],
      sessionDecisions: options.decisions === false ? [] : [{ id: "sd-ta", participantId: "a", messageId: "m", attemptId: "ta", epoch: 1, failureCode: code, ...(options.previousConfig ? { previousConfig: options.previousConfig } : {}) }],
      transport: { queue: { frozen: false }, messages: [{ id: "m", deliveries: [{ participantId: "a", turnId: "ta" }], attempts: [{ id: "ta", epoch: 1, code, state: "failed", unspawned: true, startedAt: null, endedAt: null }] }] } };
    return renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, { execution, conversation, onCommand: async () => {} })));
  };
  const missing = render("NATIVE_SESSION_UNAVAILABLE");
  assert.match(missing, /是否为该成员新建工具会话并继续当前消息/);
  assert.match(missing, /新建工具会话并继续/);
  assert.match(missing, /取消本次/);
  assert.doesNotMatch(missing, /取消并恢复原配置/);
  const incompatible = render("NATIVE_PROFILE_SWITCH_UNSUPPORTED", { previousConfig: { profile: { toolId: "codex-cli", model: "test", reasoningEffort: "high" }, hash: "a".repeat(64), revision: 0 } });
  assert.match(incompatible, /当前工具会话不支持直接切换到新配置/);
  assert.match(incompatible, /新建工具会话并继续/);
  assert.match(incompatible, /取消并恢复原配置/);
  const unrelated = render("PROVIDER_PROTOCOL_INVALID", { decisions: false });
  assert.doesNotMatch(unrelated, /是否新建工具会话继续当前消息|新建工具会话并继续/);
  assert.doesNotMatch(render("NATIVE_SESSION_UNAVAILABLE", { decisions: false }), /新建工具会话并继续/);
  const two = render("NATIVE_SESSION_UNAVAILABLE", { extra: {} });
  assert.match(two, /A：原工具会话无法读取/);
  // Two members fail in the same coordinated round: each delivery offers its own choice.
  const twoExecution: any = { id: "x", rootMessageId: "m", ownerParticipantId: "a", revision: 1, state: "active", budget: testExecutionBudget(2, 8, 0), delegations: [{ id: "s1", ownerParticipantId: "a", state: "running", dispatchMessageId: "m" }, { id: "s2", ownerParticipantId: "b", state: "running", dispatchMessageId: "d2" }] };
  const twoConversation: any = { state: "active", participants: [{ id: "a", name: "A", enabled: true, sessionEpoch: 1, profile: { toolId: "opencode-cli", model: "p2/other", reasoningEffort: "low" } }, { id: "b", name: "B", enabled: true, sessionEpoch: 1, profile: { toolId: "codex-cli", model: "test", reasoningEffort: "none" } }],
    sessionDecisions: [{ id: "sd-a", participantId: "a", messageId: "m", attemptId: "ta", epoch: 1, failureCode: "NATIVE_PROFILE_SWITCH_UNSUPPORTED", previousConfig: { profile: { toolId: "opencode-cli", model: "p1/test", reasoningEffort: "high" }, hash: "a".repeat(64), revision: 0 } }, { id: "sd-b", participantId: "b", messageId: "d2", attemptId: "tb", epoch: 1, failureCode: "NATIVE_SESSION_UNAVAILABLE" }],
    transport: { queue: { frozen: false }, messages: [{ id: "m", deliveries: [{ participantId: "a", turnId: "ta" }], attempts: [{ id: "ta", epoch: 1, code: "NATIVE_PROFILE_SWITCH_UNSUPPORTED", state: "failed" }] }, { id: "d2", deliveries: [{ participantId: "b", turnId: "tb" }], attempts: [{ id: "tb", epoch: 1, code: "NATIVE_SESSION_UNAVAILABLE", state: "failed" }] }] } };
  const multi = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, { execution: twoExecution, conversation: twoConversation, onCommand: async () => {} })));
  assert.match(multi, /A：当前工具会话不支持直接切换到新配置/);
  assert.match(multi, /B：原工具会话无法读取/);
  assert.match(multi, /取消并恢复原配置/);
  assert.match(multi, /取消本次/);
  const member: any = { id: "a", name: "A", enabled: true, sessionEpoch: 3, configRevision: 1,
    profile: { toolId: "opencode-cli", model: "p1/test", reasoningEffort: "high", contextLevel: "skills" },
    pendingConfig: { profile: { toolId: "opencode-cli", model: "p2/other", reasoningEffort: "low", contextLevel: "lean" }, hash: "b".repeat(64), revision: 2, expectedEpoch: 3, replaceSession: false } };
  assert.deepEqual(memberSettingsProfile(member), { name: "A", nameCustomized: true, toolId: "opencode-cli", model: "p2/other", reasoningEffort: "low", contextLevel: "lean" }, "reopening settings starts from the saved pending configuration without renaming it");
  assert.deepEqual(memberSettingsProfile({ ...member, name: "p2/other" }), { name: "OpenCode Other Low", nameCustomized: false, toolId: "opencode-cli", model: "p2/other", reasoningEffort: "low", contextLevel: "lean" }, "legacy model-only names migrate to the shared Agent display rule");
  assert.deepEqual(memberSettingsProfile({ ...member, name: "研究员" }), { name: "研究员", nameCustomized: true, toolId: "opencode-cli", model: "p2/other", reasoningEffort: "low", contextLevel: "lean" }, "custom member names remain unchanged");
  assert.deepEqual((memberConfigCommand(member, memberSettingsProfile(member)!) as any).profile, { toolId: "opencode-cli", model: "p2/other", reasoningEffort: "low", contextLevel: "lean" }, "saving unchanged keeps the pending value and epoch");
  assert.equal(memberWithDefaultTool({ name: "新成员", toolId: "", model: "", reasoningEffort: "high" }, "antigravity-cli").contextLevel, "lean", "late catalog replaces an invalid default context level");
  assert.match(pendingMemberConfigText(member) ?? "", /已保存待应用：模型 p2\/other.*上下文 精简.*当前生效：模型 p1\/test.*上下文 仅保留技能/);
  assert.equal(pendingMemberConfigText({ ...member, pendingConfig: undefined }), undefined);
  const source = readFileSync("apps/studio-web/src/features/workspaces/MemberActions.tsx", "utf8");
  assert.doesNotMatch(source, /允许在当前回合结束后|Checkbox|保存后从该成员下一条消息开始生效/);
  assert.match(source, /pendingMemberConfigText\(target\)/);
  assert.match(source, /editableName/);
  assert.doesNotMatch(source, /hideName|member-settings-remove|member-settings-identity|暂不能移除/);
  assert.match(source, /className="member-settings-role"/);
  assert.doesNotMatch(source, /接替主 Agent|replacementParticipantId/);
  assert.match(source, /setConfirmPrimary\(\{ id: target!\.id, name: target!\.name \}\)/);
  assert.match(source, /switchingPrimary \? "切换主 Agent？" : "设为主 Agent？"/);
  assert.match(source, /switchingPrimary \? "确认切换" : "确认设为主 Agent"/);
  const infoDialog = readFileSync("apps/studio-web/src/features/workspaces/ConversationInfoDialog.tsx", "utf8");
  assert.doesNotMatch(infoDialog, /移除|is-danger/);
  assert.match(infoDialog, /<dt>上下文加载<\/dt><dd>\{contextLevelLabel\(contextLevelForAdapter\(profile\.contextLevel, profile\.toolId, "conversation"\)\)\}<\/dd>/);
  assert.match(infoDialog, /<MemberPermissionLimits conversation=\{conversation\} member=\{member\} trailing=\{usageText\}\/>/);
  assert.doesNotMatch(infoDialog, /info-context-usage/);
  const css = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(css, /\.member-settings-header\{[^}]*padding:10px 20px/);
  assert.match(css, /\.member-settings-scroll\{[^}]*padding:16px 20px 20px/);
  assert.match(css, /\.member-settings-footer\{[^}]*padding:10px 20px 12px/);
}],
  ["paused executions keep declining a session choice but do not offer replacement", () => {
  const render = (state: string) => {
    const execution: any = { id: "x", rootMessageId: "m", ownerParticipantId: "a", revision: 1, state, budget: testExecutionBudget(1, 8, 0), delegations: [] };
    const conversation: any = { state: "active", participants: [{ id: "a", name: "A", enabled: true, sessionEpoch: 1, profile: { toolId: "codex-cli", model: "test", reasoningEffort: "low" } }],
      executions: [{ id: "x", state }],
      sessionDecisions: [{ id: "sd-ta", participantId: "a", messageId: "m", attemptId: "ta", epoch: 1, failureCode: "NATIVE_SESSION_UNAVAILABLE", executionId: "x" }],
      transport: { queue: { frozen: false }, messages: [{ id: "m", deliveries: [{ participantId: "a", turnId: "ta" }], attempts: [{ id: "ta", epoch: 1, code: "NATIVE_SESSION_UNAVAILABLE", state: "failed", unspawned: true, startedAt: null, endedAt: null }] }] } };
    return renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, { execution, conversation, onCommand: async () => {} })));
  };
  const paused = render("paused");
  assert.match(paused, /是否为该成员新建工具会话并继续当前消息/);
  assert.doesNotMatch(paused, />新建工具会话并继续</);
  assert.match(paused, />取消本次</);
  const active = render("active");
  assert.match(active, />新建工具会话并继续</);
}],
  ["multi-recipient session decisions stay on their own execution and work choices have a timeline entry", () => {
  const conversation: any = { state: "active", participants: [{ id: "a", name: "A", enabled: true, sessionEpoch: 1, profile: { toolId: "opencode-cli", model: "p1/test", reasoningEffort: "high" } },
    { id: "b", name: "B", enabled: true, sessionEpoch: 1, profile: { toolId: "opencode-cli", model: "p1/test", reasoningEffort: "high" } }],
    sessionDecisions: [{ id: "sa", participantId: "a", messageId: "m", attemptId: "ta", epoch: 1, failureCode: "NATIVE_SESSION_UNAVAILABLE", executionId: "e1" },
      { id: "sb", participantId: "b", messageId: "m", attemptId: "tb", epoch: 1, failureCode: "NATIVE_SESSION_UNAVAILABLE", executionId: "e2" }],
    transport: { queue: { frozen: false }, messages: [{ id: "m", addressedParticipantIds: ["a", "b"], executions: [] }], events: [] }, executions: [] };
  const execA: any = { id: "e1", rootMessageId: "m", ownerParticipantId: "a", state: "active", delegations: [] };
  const execB: any = { id: "e2", rootMessageId: "m", ownerParticipantId: "b", state: "active", delegations: [] };
  assert.deepEqual(sessionDecisionsForExecution(execA, conversation).map(decision => decision.id), ["sa"]);
  assert.deepEqual(sessionDecisionsForExecution(execB, conversation).map(decision => decision.id), ["sb"]);
  const onlyB: any = { ...conversation, sessionDecisions: [conversation.sessionDecisions[1]] };
  assert.equal(isOrdinaryRun(execA, onlyB, false), true, "another recipient's pending choice does not hide A's running state");
  assert.equal(isOrdinaryRun(execB, onlyB, false), false);

  const workConversation: any = { id: "c", workspaceId: "w", title: "work", state: "active", revision: 1, primaryParticipantId: "a", primaryRevision: 0,
    participants: [{ id: "a", name: "A", enabled: true, sessionEpoch: 1, profile: { toolId: "codex-cli", model: "test", reasoningEffort: "none" } }],
    work: [{ goal: { id: "g", title: "工作", state: "active", revision: 1 }, authority: { originMessageId: "mw", coordinatorParticipantId: "a", authorityRevision: 0 }, tasks: [] }],
    sessionDecisions: [{ id: "sw", participantId: "a", messageId: "mw", attemptId: "tw", epoch: 1, failureCode: "NATIVE_SESSION_UNAVAILABLE" }],
    executions: [], transport: { queue: { frozen: false }, messages: [], events: [] } };
  const workMessage: any = { id: "mw", sequence: 1, text: "请完成", addressedParticipantIds: ["a"], primaryRevision: 0, status: "failed", workItemId: "g", createdAt: new Date().toISOString() };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, { conversation: workConversation, messages: [workMessage],
    onCommand: async () => {}, onChoice() {}, onEvidence() {}, onRecovery() {}, onAttachment() {} })));
  assert.match(html, /是否为该成员新建工具会话并继续当前消息/);
  assert.match(html, /新建工具会话并继续/);
  assert.match(html, /取消本次/);
}],
  ["new navigation is workspace first and explains missing provider without the old Room entry", () => {
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(WorkspaceView, { workspaces: [], conversations: [], tools: [], onSelect: () => {}, onCreate: () => {} })));
  assert.match(html, /工作空间/); assert.match(html, /运行记录/);
  assert.doesNotMatch(html, /class="workspace-new" disabled/);
  assert.doesNotMatch(html, /打开工作空间|workspace-section-label/);
  assert.doesNotMatch(html, /创建协作群|单次/);
  assert.deepEqual(allActivityRecordRoutes, ["/api/v1/calls", "/api/v1/runs"]);
  assert.notEqual(conversationDraftKey("workspace-a", "same"), conversationDraftKey("workspace-b", "same"));
  for (const kind of ["connection", "authentication", "permit", "capability", "timeout"]) assert.ok(deliveryExplanation(kind).length > 5);
  assert.match(deliveryExplanation("unknown"), /核对/);
  assert.match(deliveryExplanation("failed", "CONTROL_PROVIDER_UNVERIFIED"), /该工具当前不能用于会话/);
  assert.match(deliveryExplanation("failed", "UNSUPPORTED_PROFILE"), /受支持的工具与模型/);
  const openCodeAgent = deliveryExplanation("failed", "OPENCODE_AGENT_UNAVAILABLE", "OPENCODE_AGENT_UNAVAILABLE");
  assert.match(openCodeAgent, /OpenCode 缺少 AgentMesh 需要的 agent 配置/);
  assert.doesNotMatch(openCodeAgent, /CLI 报错/);
  const frozen = { id: "c", workspaceId: "w", title: "t", state: "active", revision: 1, primaryParticipantId: "a", primaryRevision: 0, participants: [],
    transport: { queue: { frozen: true, reason: "service_restart", ownerInstanceId: "i" }, messages: [{ id: "m", sequence: 1, text: "queued", addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued" }], events: [] } } as any;
  assert.equal(shouldAutoResumeOnOpen(frozen), true);
  assert.equal(shouldAutoResumeOnOpen({ ...frozen, pendingControl: { kind: "pause" } }), false);
  assert.equal(shouldAutoResumeOnOpen({ ...frozen, transport: { ...frozen.transport, messages: [{ ...frozen.transport.messages[0], status: "unknown" }] } }), false);
}],
  ["one connection notice keeps an unconfirmed operation visible while reconnecting", () => {
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(WorkspaceView, {
    workspaces: [], conversations: [], tools: [], onSelect() {}, onCreate() {},
    error: "正在重新连接本地服务。刚才的操作未收到确认，请连接恢复后核对状态。",
  })));
  assert.match(html, /刚才的操作未收到确认/);
  assert.match(html, /role="status"/);
  assert.doesNotMatch(html, /mantine-Alert-root/);
}],
  ["startup keeps the loading screen until the local runtime connection is confirmed", () => {
  const initial = renderToStaticMarkup(React.createElement(WorkspaceStartupScreen, {}));
  assert.match(initial, /data-studio-section="workspace-startup"/);
  assert.match(initial, /正在启动 AgentMesh/);
  assert.match(initial, /正在准备本地服务，请稍候…/);
  assert.doesNotMatch(initial, /workspace-client|workspace-connection/);
  const reconnecting = renderToStaticMarkup(React.createElement(WorkspaceStartupScreen, { reconnecting: true }));
  assert.match(reconnecting, /正在重新连接本地服务，请稍候…/);
  assert.doesNotMatch(reconnecting, /操作未收到确认|读取预设失败/);
  const source = readFileSync("apps/studio-web/src/features/workspaces/WorkspaceClient.tsx", "utf8");
  assert.match(source, /setConnectedOnce\(true\)/);
  assert.match(source, /if \(!connectedOnce && \(!error \|\| reconnecting\)\)/);
}],
  ["an open conversation moves the reconnect notice from the page top into its own timeline", async () => {
  const { ConversationPending, TimelineConnectionNote } = await import("../apps/studio-web/src/features/workspaces/ConversationConnectionNote.js");
  const error = "正在重新连接本地服务。刚才的操作未收到确认，请连接恢复后核对状态。";
  const render = (element: React.ReactElement) => renderToStaticMarkup(React.createElement(MantineProvider, {}, element));
  const page = render(React.createElement(WorkspaceView, { workspaces: [], conversations: [], tools: [], selected: "c", onSelect() {}, onCreate() {}, error, inlineConnection: true }, React.createElement("div", { id: "body" })));
  assert.doesNotMatch(page, /conversation-connection-note/);
  assert.match(page, /id="body"/);
  const business = render(React.createElement(WorkspaceView, { workspaces: [], conversations: [], tools: [], selected: "c", onSelect() {}, onCreate() {}, error: "REVISION_CONFLICT", inlineConnection: true }));
  assert.doesNotMatch(business, /正在重新连接/);
  const note = render(React.createElement(TimelineConnectionNote, { error }));
  assert.match(note, /class="timeline-connection-note" role="status"/); assert.match(note, /断开前读取的记录/); assert.match(note, /刚才的操作未收到确认/);
  const pending = render(React.createElement(ConversationPending, { title: "你们好呀，兄弟们", reconnecting: true, error }));
  assert.match(pending, /class="conversation-topbar"[\s\S]*你们好呀，兄弟们/); assert.match(pending, /恢复后自动加载这段会话的历史/); assert.doesNotMatch(pending, /为一项需求开始会话/);
  // The note sits at the end of the timeline area, above a composer-shaped placeholder.
  assert.match(pending, /conversation-loading-body[\s\S]*timeline-connection-note[\s\S]*conversation-composer-placeholder/);
  const reading = render(React.createElement(ConversationPending, { title: "t", reconnecting: false }));
  // A normal read shows no loading text: history is preloaded and the gap is momentary.
  assert.doesNotMatch(reading, /正在|读取|role="status"/); assert.match(reading, /class="conversation-topbar"/);
}],
  ["new conversation config uses a member roster instead of an explicit team mode and count", async () => {
  const members = [
    { name: "成员 A", responsibility: "协作成员", toolId: "claude-code-cli", model: "claude-sonnet-5", reasoningEffort: "none" },
    { name: "成员 B", responsibility: "协作成员", toolId: "claude-code-cli", model: "claude-sonnet-5", reasoningEffort: "none" },
  ];
  const html = renderToStaticMarkup(React.createElement(MemberRoster, { members, active: 0, primary: 0, tools: [{ id: "claude-code-cli", name: "Claude Code", found: true, supported: true, version: "" }], onSelect: () => {}, onAdd: () => {}, onRemove: () => {} }));
  assert.match(html, /role="tablist"/); assert.match(html, /成员 A/); assert.match(html, /成员 B/); assert.match(html, /aria-controls="conversation-member-add-panel"/);
  assert.match(html, /new-conversation-member-add-row/);
  const { readFileSync } = await import("node:fs");
  const source = readFileSync("apps/studio-web/src/features/workspaces/NewConversation.tsx", "utf8");
  assert.doesNotMatch(source, /开始方式|成员人数/);
  assert.doesNotMatch(source, /label="职责"|responsibility/);
  assert.doesNotMatch(source, /new-conversation-title-input/);
  assert.doesNotMatch(source, /主 Agent 全程协调/);
  assert.ok(source.indexOf("主 Agent 自主组队") < source.indexOf("<MemberRoster members="));
  assert.match(source, /files, true, autoParticipation/);
}],
  ["draft member removal keeps the selected members and replaces a removed primary", () => {
  const members = ["A", "B", "C"].map(name => ({ name, responsibility: "work", toolId: "codex-cli", model: name, reasoningEffort: "none" }));
  for (const scenario of [
    { index: 0, active: 2, primary: 1, remaining: ["B", "C"], activeName: "C", primaryName: "B" },
    { index: 1, active: 1, primary: 2, remaining: ["A", "C"], activeName: "C", primaryName: "C" },
    { index: 2, active: 2, primary: 0, remaining: ["A", "B"], activeName: "B", primaryName: "A" },
    { index: 1, active: 0, primary: 1, remaining: ["A", "C"], activeName: "A", primaryName: "A" },
  ]) {
    const next = removeDraftMember({ members, active: scenario.active, primary: scenario.primary }, scenario.index);
    assert.deepEqual(next.members.map(member => member.name), scenario.remaining);
    assert.equal(next.members[next.active].name, scenario.activeName);
    assert.equal(next.members[next.primary].name, scenario.primaryName);
    for (const member of next.members) assert.equal(member, members.find(original => original.name === member.name));
  }
  assert.equal(members.length, 3);
}],
  ["Agent presets fill complete member snapshots with audit-only provenance", () => {
  const agent = { id: "a-1", label: "研究 Agent", adapter: "claude-code-cli", command: "/opt/claude", args: ["-p"], env: ["ROUTE=a"], model: "claude-opus-5.5", reasoning_effort: "high", context_level: "lean" as const };
  const choice = memberChoiceFromAgent(agent);
  assert.deepEqual(choice, { name: "研究 Agent", nameCustomized: true, toolId: "claude-code-cli", model: "claude-opus-5.5", reasoningEffort: "high", contextLevel: "lean",
    command: "/opt/claude", args: ["-p"], env: ["ROUTE=a"], sourceAgentId: "a-1" });
  assert.deepEqual(memberParticipantInput(choice), { profileId: "direct", name: "研究 Agent", sourceAgentId: "a-1",
    profile: { toolId: "claude-code-cli", model: "claude-opus-5.5", reasoningEffort: "high", contextLevel: "lean", command: "/opt/claude", args: ["-p"], env: ["ROUTE=a"] } });
  assert.deepEqual(memberParticipantInput({ ...choice, name: "现场研究员", model: "session-model", contextLevel: "full" }), {
    profileId: "direct", name: "现场研究员", sourceAgentId: "a-1",
    profile: { toolId: "claude-code-cli", model: "session-model", reasoningEffort: "high", contextLevel: "full", command: "/opt/claude", args: ["-p"], env: ["ROUTE=a"] },
  });
  const custom = memberChoiceWithTool(choice, "codex-cli");
  assert.equal(custom.sourceAgentId, "a-1");
  assert.equal(custom.command, undefined);
  assert.deepEqual(memberParticipantInput(custom), { profileId: "direct", name: "研究 Agent", sourceAgentId: "a-1",
    profile: { toolId: "codex-cli", model: "", reasoningEffort: "none", contextLevel: "lean" } });
  const antigravity = memberChoiceFromAgent({ ...agent, adapter: "antigravity-cli", context_level: "full" as const });
  assert.equal(antigravity.contextLevel, "lean", "the preset fill shows the only level the isolated conversation adapter can guarantee");
}],
  ["preset selector uses explicit actions and keeps manual entry separate", () => {
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MemberSourcePicker, {
    client: {} as any, tools: [], mode: "add", onPick: () => {}, onManual: () => {}, onManageAgents: () => {},
  })));
  assert.match(html, /aria-label="搜索预设"/);
  assert.doesNotMatch(html, /autofocus/i, "the add-member panel search box does not steal focus on open");
  assert.match(html, /从预设快速添加/);
  assert.match(html, /手动填写成员信息/);
  assert.match(html, /管理 Agent/);
  assert.doesNotMatch(html, /管理 Agents|>或<|role="tablist"|来自系统 Agents|已添加|复制为自定义/);
  const source = readFileSync("apps/studio-web/src/features/workspaces/NewConversation.tsx", "utf8");
  assert.match(source, /new-conversation-inline-picker/);
  assert.match(source, /mode="fill-menu"/);
  assert.match(source, /fillMemberPreset\(activeMember, agent\)/);
  assert.doesNotMatch(source, /replacingMember|setReplacingMember|AddMemberDialog|confirmPresetFill|cancelPresetFill|<Modal/);
  assert.match(source, /uniqueMemberName/);
  assert.doesNotMatch(source, /更换成员来源|复制为自定义|已添加/);
  assert.match(source, /onPick=\{pickAgentPreset\}/);
  const addStart = source.indexOf("const pickAgentPreset"), addEnd = source.indexOf("const addCustomMember", addStart);
  const addPreset = source.slice(addStart, addEnd);
  assert.match(addPreset, /setActiveMember\(index\)/);
  assert.match(addPreset, /setMemberPickerOpen\(false\)/);
  assert.doesNotMatch(addPreset, /index \+ 1 >= MAX_DRAFT_MEMBERS/);
  const pickerSource = readFileSync("apps/studio-web/src/features/workspaces/MemberSourcePicker.tsx", "utf8");
  assert.match(pickerSource, /member-source-action-button/);
  assert.match(pickerSource, /onMouseEnter=/);
  assert.match(pickerSource, /action = mode === "add" \? "添加" : "填入"/);
  assert.match(source, /ManageAgentsConfirmDialog/);
  assert.match(source, /setConfirmManageAgents\(true\)/);
  assert.match(pickerSource, /ManageAgentsConfirmDialog/);
  assert.match(pickerSource, /setConfirmManage\(true\)/);
  assert.match(pickerSource, /跳转到「设置 → Agents」/);
  assert.match(pickerSource, /zIndex=\{300\}/, "the confirmation dialog stacks above the add-member modal (zIndex 250)");
  assert.match(source, /closest\("\[data-member-config-dropdown\], \.mantine-Modal-root"\)/, "clicks inside the confirmation modal do not close the member configuration panel");
  assert.match(pickerSource, /onConfirmManageChange/);
  const inviteSource = readFileSync("apps/studio-web/src/features/workspaces/InviteMember.tsx", "utf8");
  assert.match(inviteSource, /closeOnEscape=\{!confirmManageOpen\}/, "Escape closes only the top confirmation dialog");
  assert.doesNotMatch(pickerSource, /existingAgentIds|onCopyAgent|role="tablist"/);
  const styles = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(styles, /width:min\(720px/);
  assert.equal(uniqueMemberName("研究", ["研究"]), "研究 2");
  assert.equal(uniqueMemberName("研究", ["研究", "研究 2"]), "研究 3");
}],
  ["invite member separates preset selection from the filled configuration receipt", () => {
  const preset = { id: "a-1", label: "Codex GPT", adapter: "codex-cli", model: "gpt-5", reasoning_effort: "high", context_level: "skills" } as any;
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MemberSourcePicker, {
    client: {} as any, tools: [], mode: "invite", pickedPreset: preset, onPick: () => {}, onManageAgents: () => {},
  })));
  assert.match(html, /从预设填充/);
  assert.match(html, /member-preset-picker-copy[\s\S]*?help-hint/);
  assert.doesNotMatch(html, /<small>只填入当前配置，之后仍可独立修改<\/small>/);
  assert.match(html, />选择预设</);
  assert.match(html, /管理 Agent/);
  assert.match(html, /已填入「Codex GPT」/);
  assert.match(html, /可继续修改，不会改动预设/);
  assert.doesNotMatch(html, /member-preset-strip|member-preset-chip|从预设快速填充/);
  const source = readFileSync("apps/studio-web/src/features/workspaces/InviteMember.tsx", "utf8");
  assert.match(source, /mode="invite" pickedPreset=\{presetOrigin\}/);
  assert.match(source, /setPresetOrigin\(agent\)/);
  assert.doesNotMatch(source, /choosingSource|invite-member-source-bar|onChangeSource/);
  const pickerSource = readFileSync("apps/studio-web/src/features/workspaces/MemberSourcePicker.tsx", "utf8");
  assert.match(pickerSource, /onClick=\{\(\) => setPickerOpen\(value => !value\)\}/);
  assert.doesNotMatch(pickerSource, /<dt>命令<\/dt>|<dt>参数<\/dt>/, "preset details omit invocation internals");
  assert.doesNotMatch(pickerSource, /<small>\{agent\.id\}<\/small>/, "preset details omit internal IDs");
  assert.match(pickerSource, /contextLevelForAdapter\(agent\.context_level, agent\.adapter, "conversation"\)/, "preset details show the level the member will actually use");
  assert.ok((pickerSource.match(/data-member-config-dropdown/g) ?? []).length >= 3, "portal popovers stay inside the member configuration outside-click guard");
  const styles = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(styles, /\.invite-member-preset-menu \.member-source-toolbar\{margin-bottom:12px\}/);
}],
  ["editing a member opens presets as an in-place dropdown trigger", () => {
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MemberSourcePicker, {
    client: {} as any, tools: [], mode: "fill-menu", disabled: false, onPick: () => {},
  })));
  assert.match(html, /class="new-conversation-fill-preset member-preset-fill-trigger"/);
  assert.match(html, /aria-expanded="false"[^>]*>从预设填充/);
  const styles = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(styles, /\.member-preset-fill-trigger\{display:inline-flex;align-items:center;gap:4px\}/);
}],
  ["member editing has no permanent preset identity row", () => {
  const tools = [{ id: "claude-code-cli", name: "Claude Code", found: true, supported: true, version: "" }];
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MemberEditor, {
    member: { name: "研究", sourceAgentId: "a-1", toolId: "claude-code-cli", model: "m", reasoningEffort: "none" }, tools, client: {} as any, onChange: () => {},
  })));
  assert.match(html, /CLI 工具/);
  assert.doesNotMatch(html, /来自系统 Agents|仅本次会话生效|更换成员|自定义成员|换成预设成员/);
}],
  ["member context is a three-level selector with help beside its label", () => {
  const tools = [{ id: "codex-cli", name: "Codex CLI", found: true, supported: true, version: "" }];
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MemberEditor, {
    member: { name: "研究", toolId: "codex-cli", model: "gpt", reasoningEffort: "none", contextLevel: "lean" }, tools, client: {} as any, onChange: () => {},
  })));
  assert.match(html, />上下文加载[\s\S]*?help-hint/);
  assert.match(html, /value="精简"/);
  assert.doesNotMatch(html, /role="switch"|精简上下文|个人扩展/);
  assert.deepEqual(contextLevelOptions("codex-cli", "conversation").map(option => option.label), ["完整加载", "仅保留技能", "精简"]);
  assert.deepEqual(contextLevelOptions("antigravity-cli", "conversation").map(option => option.value), ["lean"]);
  assert.equal(contextLevelForAdapter(undefined, "codex-cli", "conversation"), "skills", "new members default to 仅保留技能");
  assert.equal(contextLevelForAdapter(undefined, "claude-code-cli", "direct"), "skills");
  assert.equal(contextLevelForAdapter(undefined, "antigravity-cli", "conversation"), "lean", "adapters without skills fall back to their first supported level");
  assert.equal(contextLevelForAdapter("full", "codex-cli", "conversation"), "full", "explicit choices are preserved");
  const source = readFileSync("apps/studio-web/src/features/workspaces/NewConversation.tsx", "utf8");
  assert.match(source, /conversation-member-panel-grid[^\n]*\{toolField\}\{modelField\}\{reasoningField\}\{contextField\}\{permissionField\}/);
  assert.match(source, /label: catalog\?\.modelLabels\?\.\[model\] \|\| model/, "member model picker shows tool-configured model names while keeping raw model ids");
  assert.match(source, /conversation-member-context" comboboxProps=\{memberComboboxProps\}/, "context menu shares the configuration outside-click guard");
  assert.match(source, /conversation-member-details-row">\{contextField\}\{detailsExtra \?\? permissionField\}<\/div>/, "invite and member settings share one context/permission row");
  const actions = readFileSync("apps/studio-web/src/features/workspaces/MemberActions.tsx", "utf8");
  assert.match(actions, /detailsExtra=\{target \? <div className="conversation-member-permission"><SessionPermissionControl/);
  const styles = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(styles, /\.conversation-member-details-row\{grid-template-columns:repeat\(3,minmax\(0,1fr\)\)\}/);
  assert.doesNotMatch(styles, /\.conversation-member-lean/);
}],
  ["member profiles never offer history isolation probes", () => {
  for (const toolId of ["claude-code-cli", "codex-cli", "opencode-cli", "antigravity-cli"]) {
    const props = {
      member: { name: "Member", toolId, model: "model", reasoningEffort: "none" },
      tools: [{ id: toolId, name: toolId, found: true, supported: true, version: "" }],
      client: {} as any, onChange: () => {},
    };
    const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MemberEditor, props)));
    assert.doesNotMatch(html, /隐藏旧历史|验证历史隔离|验证隔离|最多 5 次|读取工具配置/);
    assert.match(html, /权限模式/);
    assert.doesNotMatch(html, /操作权限/);
  }
}],
  ["member profiles expose one context level and no separate personal extensions field", () => {
  const props = {
    member: { name: "Member", toolId: "claude-code-cli", model: "model", reasoningEffort: "none", contextLevel: "skills" as const },
    tools: [{ id: "claude-code-cli", name: "Claude Code CLI", found: true, supported: true, version: "" }],
    client: {} as any, onChange: () => {},
  };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MemberEditor, props)));
  assert.match(html, /conversation-member-details-row/);
  assert.match(html, />上下文加载[\s\S]*?仅保留技能/);
  assert.doesNotMatch(html, /使用我的个人扩展|个人扩展说明|userExtensions/);
}],
  ["draft member addition requires complete profiles and distinct names", () => {
  const member = { name: "A", responsibility: "", toolId: "codex-cli", model: "gpt-6-sol", reasoningEffort: "none" };
  assert.equal(draftMemberIssue([member]), undefined);
  assert.equal(draftMemberIssue([member, { ...member, name: "B" }]), undefined);
  for (const field of ["name", "toolId", "model"] as const) {
    const issue = draftMemberIssue([member, { ...member, name: "B", [field]: "  " }]);
    assert.equal(issue?.index, 1);
    assert.equal(issue?.field, field === "name" ? "name" : field === "toolId" ? "tool" : "model");
    assert.match(issue?.message ?? "", field === "name" ? /成员 2：请填写名称。/ : field === "toolId" ? /成员 2：请选择工具。/ : /成员 2：请选择模型。/);
  }
  const duplicate = draftMemberIssue([member, { ...member, name: " A " }]);
  assert.equal(duplicate?.index, 1);
  assert.equal(duplicate?.field, "duplicate");
  assert.match(duplicate?.message ?? "", /名称.*重复/);
  assert.ok(draftMemberIssue([]));
}],
  ["member summary stays frozen while the config panel is open", () => {
  const source = readFileSync("apps/studio-web/src/features/workspaces/NewConversation.tsx", "utf8");
  const addMember = source.slice(source.indexOf("const addMember"), source.indexOf("const removeMember"));
  assert.doesNotMatch(addMember, /captureConfigSummary/, "adding a member must not refresh the frozen summary");
  assert.match(source, /const closeConfig = \(\) => \{[\s\S]*draftMemberIssue\(members\)[\s\S]*setShowConfig\(false\);\s*setConfigSnapshot\(undefined\)/, "closing validates member config and releases the frozen summary");
}],
  ["member validation stays live when members are edited or another member is added", () => {
  const source = readFileSync("apps/studio-web/src/features/workspaces/NewConversation.tsx", "utf8");
  assert.doesNotMatch(source, /setMemberIssue/, "validation must not be cleared by editing or adding");
  assert.match(source, /const currentMemberIssue = draftMemberIssue\(members\) \?\? catalogMemberIssue\(members, directory\.models\)/);
  assert.match(source, /const visibleMemberIssue = members\.length \? currentMemberIssue : undefined/);
  assert.match(source, /memberPickerOpen[\s\S]*visibleMemberIssue && <span className="new-conversation-editor-issue"/);
}],
  ["new conversation defaults to the most recently used workspace", () => {
  const list = [
    { id: "ws-recent", path: "/tmp/recent", label: "recent", dev: 1, ino: 1 },
    { id: "ws-older", path: "/tmp/older", label: "older", dev: 1, ino: 2 },
  ];
  assert.equal(defaultWorkspaceId(list), "ws-recent");
  assert.equal(defaultWorkspaceId([]), "");
}],
  ["draft member addition stays clickable until the five-member limit", () => {
  const members = Array.from({ length: 5 }, (_, index) => ({ name: `Member ${index + 1}`, responsibility: "work", toolId: "codex-cli", model: "gpt-6-sol", reasoningEffort: "none" }));
  const props = { members, active: 0, primary: 0, tools: [], onSelect: () => {}, onAdd: () => {}, onRemove: () => {} };
  const full = renderToStaticMarkup(React.createElement(MemberRoster, props));
  assert.match(full, /aria-controls="conversation-member-add-panel"[^>]*disabled=""[^>]*title="最多 5 位成员"/);
  const belowLimit = renderToStaticMarkup(React.createElement(MemberRoster, { ...props, members: members.slice(0, 4) }));
  assert.doesNotMatch(belowLimit, /aria-controls="conversation-member-add-panel"[^>]*disabled/);
  for (const field of ["name", "toolId", "model"] as const) {
    const incomplete = renderToStaticMarkup(React.createElement(MemberRoster, { ...props, members: [{ ...members[0], [field]: " " }] }));
    assert.doesNotMatch(incomplete, /aria-controls="conversation-member-add-panel"[^>]*disabled/);
  }
  const duplicate = renderToStaticMarkup(React.createElement(MemberRoster, { ...props, members: [members[0], { ...members[1], name: members[0].name }] }));
  assert.doesNotMatch(duplicate, /aria-controls="conversation-member-add-panel"[^>]*disabled/);
}],
  ["add-member validation points at the unfinished field", () => {
  const member = { name: "", toolId: "codex-cli", model: "", reasoningEffort: "none" };
  const props = { member, tools: [{ id: "codex-cli", name: "Codex CLI", found: true, supported: true, version: "" }], client: {} as any, onChange: () => {} };
  const render = (field: "name" | "tool" | "model" | "duplicate") => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MemberEditor, { ...props, validation: { index: 0, field, message: "请先完成成员 1 的配置。" } })));
  for (const field of ["model", "tool", "name", "duplicate"] as const) assert.ok(render(field).length > 0);
  const withModel = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MemberEditor, { ...props, member: { ...member, name: "m", model: "m" } })));
  assert.match(withModel, /思考强度.*仅默认/);
  assert.doesNotMatch(withModel, /该模型当前未提供可验证的强度选项/);
}],
  ["draft member removal protects the final member in state and the editor control", () => {
  const members = [{ name: "A", responsibility: "work", toolId: "codex-cli", model: "gpt-6-sol", reasoningEffort: "none" }];
  const state = { members, active: 0, primary: 0 };
  assert.equal(removeDraftMember(state, 0), state);
  const source = readFileSync("apps/studio-web/src/features/workspaces/NewConversation.tsx", "utf8");
  assert.match(source, /\{primary !== index && members\.length > 1 && \(\s*<button type="button" className="new-conversation-member-remove"/, "the roster offers removal only for non-primary members while more than one remains");
}],
  ["zero-history invitation can submit after a valid profile is selected", () => {
  const conversation = { id: "c", workspaceId: "w", title: "t", state: "active", revision: 1, primaryParticipantId: "a", primaryRevision: 0, participants: [] } as any;
  const member = { name: "B", responsibility: "review", toolId: "claude-code-cli", model: "claude-sonnet-5", reasoningEffort: "none" };
  assert.equal(inviteCanSubmit(conversation, member, false), true);
  assert.equal(inviteCanSubmit(conversation, member, true), false);
}],
  ["workspace CLI and SDK share new UUID registration for ordinary directories", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-workspace-cli-"))), workspace = path.join(root, "workspace"), directory = path.join(root, "runtime"); mkdirSync(workspace);
  const cli = (args: string[]) => new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve("dist-node/packages/cli/src/cli.js"), ...args], { cwd: workspace, env: { ...process.env, AGENTMESH_RUNTIME_DIRECTORY: directory }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = ""; child.stdout.on("data", c => out += c); child.stderr.on("data", c => err += c); child.once("error", reject); child.once("close", code => resolve({ code, out, err }));
  });
  try {
    const opened = await cli(["workspaces", "add", workspace, "--label", "普通目录", "--json"]); assert.equal(opened.code, 0, opened.err);
    const sdk = await discoverService({ directory }); const ws = (await sdk.workspaces()).workspaces[0];
    assert.equal(JSON.parse(opened.out).workspace.id, ws.id);
    const listed = await cli(["workspaces", "list", "--json"]); assert.equal(JSON.parse(listed.out).workspaces[0].id, ws.id);
    assert.equal((await cli(["workspaces", "disable", ws.id, "--json"])).code, 0);
    assert.equal((await sdk.workspaces()).workspaces[0].enabled, false);
    assert.equal((await cli(["workspaces", "enable", ws.id, "--json"])).code, 0);
  } finally { await cli(["service", "stop", "--json"]); rmSync(root, { recursive: true, force: true }); }
}],
  ["direct tool profiles create independent participants without global registration and unsupported selection refuses", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-workspace-ui-"))), workspace = path.join(root, "中文项目"); mkdirSync(workspace);
  const marker = path.join(workspace, "must-not-run"); writeFileSync(path.join(workspace, "package.json"), JSON.stringify({ scripts: { postinstall: `touch ${marker}` } }));
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => {
    if (profile.toolId !== "claude-code-cli" || profile.model !== "test-model" || profile.reasoningEffort !== "high") throw new Error("UNSUPPORTED_PROFILE");
    return profile;
  } });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace);
    const input = { workspaceId: ws.id, title: "Profile", mode: "single" as const, primaryParticipantIndex: 0,
      participants: [{ profileId: "direct", name: "A", responsibility: "work", profile: { toolId: "claude-code-cli", model: "test-model", reasoningEffort: "high" } }] };
    const a = await client.create(input, "profile-a"), b = await client.create(input, "profile-b");
    const first = await client.show(ws.id, a.conversationId), second = await client.show(ws.id, b.conversationId);
    assert.notEqual(first.participants[0].id, second.participants[0].id);
    assert.equal(first.participants[0].profile?.model, "test-model");
    await assert.rejects(client.create({ ...input, participants: [{ ...input.participants[0], profile: { ...input.participants[0].profile, reasoningEffort: "unsupported" } }] }), /UNSUPPORTED_PROFILE/);
    const { existsSync } = await import("node:fs"); assert.equal(existsSync(marker), false);
    await client.send(ws.id, a.conversationId, "hello", "first-message");
    const history = await client.messages(ws.id, a.conversationId);
    assert.equal(history.messages[0].text, "hello"); assert.equal(history.messages[0].status, "queued");
    const current = api.store.read(ws.id, a.conversationId), message = current.transport!.messages[0];
    for (const code of ["connection", "authentication", "resource", "capability", "timeout"]) {
      message.status = "failed"; message.attempts = [{ id: `attempt-${code}`, epoch: 1, state: "failed", code,
        unspawned: code !== "timeout", startedAt: code === "timeout" ? "2026-11-07T00:00:00Z" : null, endedAt: "2026-11-07T00:00:01Z" }];
      const revision = current.revision++; await api.store.save(current, revision);
      const evidence = await client.messageEvidence(ws.id, a.conversationId, message.id);
      assert.equal(evidence.code, code); assert.ok(evidence.reason.length > 5); assert.equal(evidence.canRetry, code !== "timeout");
    }
    await assert.rejects(client.command(ws.id, a.conversationId, { kind: "retry", messageId: message.id }, "retry-unknown", current.revision), /RETRY_REQUIRES_UNSPAWNED/);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
}],
  ["approved navigation groups conversations by workspace and retains the original AgentMesh brand", ()=>{
 const props:any={workspaces:[{id:'w-a',path:'/projects/alpha',label:'alpha'},{id:'w-b',path:'/projects/beta',label:'beta'}],workspaceId:'w-a',selected:'a',conversations:[{id:'a',workspaceId:'w-a',title:'Alpha conversation',state:'active',participants:[]},{id:'b',workspaceId:'w-b',title:'Beta conversation',state:'active',participants:[]},{id:'deleted',workspaceId:'w-b',title:'Deleted conversation',state:'deleted',participants:[]}],tools:[],onSelect:()=>{},onDeleteConversation:()=>{},onCreate:()=>{}};
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(WorkspaceView,props)));
 assert.match(html,/aria-label="工作空间 alpha"/);assert.match(html,/aria-label="工作空间 beta"/);assert.match(html,/Alpha conversation/);assert.match(html,/Beta conversation/);assert.match(html,/aria-label="删除会话 Alpha conversation"/);assert.match(html,/brand\/agentmesh.svg/);assert.doesNotMatch(html,/Deleted conversation|\[已删除\]|今天|昨天|当前工作空间/);
}],
  ["sidebar orders chats within each workspace by user messages and member replies, including after restart", async () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-chat-order-')));
  const start = async () => {
    const api = createConversationApi({ root: path.join(dir, 'client-v1') });
    const service = await runRuntimeService({ directory: path.join(dir, 'runtime'), handler: api.handle, onStart: api.start, onStop: api.stop });
    return { api, service };
  };
  let runtime = await start();
  try {
    const sdk = new ConversationClient(runtime.service.endpoint);
    const workspaces: Workspace[] = [];
    for (const label of ['first', 'second']) {
      const folder = path.join(dir, label); mkdirSync(folder);
      workspaces.push(await sdk.openWorkspace(folder));
    }
    const [w, other] = workspaces;
    const create = async (workspaceId: string, title: string) => (await sdk.create({ workspaceId, title, mode: 'single', primaryParticipantIndex: 0, participants: [{ name: 'A', profileId: 'p' }] })).conversationId;
    const a = await create(w.id, 'Older chat'), b = await create(w.id, 'Newer chat');
    await create(other.id, 'Another workspace');
    const rows = async () => (await requestRuntimeService<{ conversations: SidebarConversation[] }>(runtime.service.endpoint, { path: '/api/v1/conversations?view=sidebar' })).conversations;
    const order = async () => {
      const html = renderToStaticMarkup(React.createElement(WorkspaceNavigation, { workspaces, conversations: await rows(), selected: b, workspaceId: w.id, onSelect() {}, onCreate() {} }));
      return [...html.matchAll(/class="workspace-conversation-link"[^>]*><span>([^<]+)<\/span>/g)].map(match => match[1]);
    };
    assert.deepEqual(await order(), ['Newer chat', 'Older chat', 'Another workspace']);
    const sent = await sdk.send(w.id, a, 'user message');
    assert.deepEqual(await order(), ['Older chat', 'Newer chat', 'Another workspace']);
    await sdk.send(w.id, b, 'other message');
    await runtime.api.update(w.id, a, value => {
      const messages = value.transport!.messages;
      messages.push({ id: 'internal-task', sequence: messages.length + 1, text: 'delegate', status: 'queued', internal: true, addressedParticipantIds: [value.primaryParticipantId], primaryRevision: value.primaryRevision, createdAt: new Date().toISOString() });
    }, 'internal.dispatched');
    assert.deepEqual(await order(), ['Newer chat', 'Older chat', 'Another workspace']);
    await runtime.api.update(w.id, a, value => {
      const messages = value.transport!.messages;
      messages.push({ id: 'member-reply', sequence: messages.length + 1, text: 'answer', status: 'succeeded', createdAt: new Date().toISOString(), senderParticipantId: value.primaryParticipantId, primaryRevision: value.primaryRevision, addressedParticipantIds: [value.primaryParticipantId], inputMessageIds: [sent.messageId!] });
    }, 'turn.settled');
    assert.deepEqual(await order(), ['Older chat', 'Newer chat', 'Another workspace']);
    const beforeRestart = await rows();
    assert.ok(beforeRestart.every(row => !('transport' in row)));
    await runtime.service.close(); runtime = await start();
    assert.deepEqual(await order(), ['Older chat', 'Newer chat', 'Another workspace']);
    assert.equal((await rows()).find(row => row.id === a)?.lastChatAt, beforeRestart.find(row => row.id === a)?.lastChatAt);
  } finally { await runtime.service.close(); rmSync(dir, { recursive: true, force: true }); }
}],
  ["member default name follows the Agent display rule", ()=>{
 assert.equal(defaultMemberName('claude-code-cli', 'claude-opus-4-1', 'high'),'Claude Claude Opus 4.1 High');
 assert.equal(defaultMemberName('claude-code-cli', 'claude-fable-5[1m]', 'high'),'Claude Claude Fable 5 High');
 assert.equal(defaultMemberName('claude-code-cli', 'claude-opus-5-5[1m]', 'none'),'Claude Claude Opus 5.5');
 assert.equal(defaultMemberName('codex-cli', 'gpt-6-sol', 'none'),'Codex GPT 6 Sol');
 assert.equal(defaultMemberName('opencode-cli', ' zz-tokenhub/deepseek-flash ', 'none'),'OpenCode Deepseek Flash');
 assert.equal(defaultMemberName('codex-cli', '', 'none'),'Codex');
}],
  ["an empty model starts on the first one the tool reports and never overrides a choice", ()=>{
 const catalog={toolId:'codex-cli',models:['gpt-6-sol','gpt-6-astra'],reasoningEfforts:['none','high']};
 const empty={name:'',toolId:'codex-cli',model:'',reasoningEffort:'high',nameCustomized:false};
 assert.deepEqual(withFirstModel(empty,catalog),{...empty,model:'gpt-6-sol',reasoningEffort:'none'});
 assert.equal(withFirstModel({...empty,model:'gpt-6-astra'},catalog),undefined,'a model the person already chose stays');
 assert.equal(withFirstModel(empty,undefined),undefined,'nothing to pick before the catalog arrives');
 assert.equal(withFirstModel(empty,{...catalog,models:[]}),undefined,'a tool without models stays empty');
 const source=readFileSync("apps/studio-web/src/features/workspaces/NewConversation.tsx","utf8");
 assert.match(source,/const first = withFirstModel\(member, catalog\);\s*if \(first\) updateProfile\(first\);/,'the editor applies it when the tool changes or the catalog arrives');
}],
  ["new members default to the first available CLI in catalog order", ()=>{
 const tools=[{id:'codex-cli',name:'Codex CLI',found:true,supported:true,version:'1'},{id:'claude-code-cli',name:'Claude Code CLI',found:true,supported:true,version:'1'},{id:'opencode-cli',name:'OpenCode CLI',found:true,supported:true,version:'1'}];
 assert.equal(defaultConversationToolId(tools),'codex-cli');
 assert.equal(defaultConversationToolId([{...tools[0],found:false},tools[1]]),'claude-code-cli');
 assert.equal(defaultConversationToolId(tools.filter(tool=>!tool.supported)),'');
}],
  ["an empty workspace opens the new-conversation form instead of a placeholder page", ()=>{
 const source=readFileSync("apps/studio-web/src/features/workspaces/WorkspaceClient.tsx","utf8");
 assert.doesNotMatch(source,/为一项需求开始会话/);
 assert.match(source,/const createView = <NewConversation/);
 assert.ok(source.includes("selected ?") && source.includes("createView"));
}],
  ["conversations created outside the window reopen a workspace whose cached opened set was empty", ()=>{
 const workspaces=[{id:"w1",path:"/projects/one",label:"one"},{id:"w2",path:"/projects/two",label:"two"}] as any;
 const conversations=[{id:"c1",workspaceId:"w1",title:"CLI 创建",state:"active",lastChatAt:null},{id:"c2",workspaceId:"w2",title:"已删除",state:"deleted",lastChatAt:null}] as any;
 const fromStaleEmpty=includeConversationWorkspaces(new Set(),workspaces,conversations);
 assert.deepEqual([...fromStaleEmpty!],["w1"]);
 assert.equal(includeConversationWorkspaces(null,workspaces,[]),null,"an empty runtime must not persist an empty set before conversations arrive");
 assert.deepEqual([...includeConversationWorkspaces(null,workspaces,conversations)!],["w1"]);
}],
  ["workspace starts with a collapsible folder group and the file pane open", ()=>{
 const props:any={workspaces:[{id:'w',path:'/projects/alpha',label:'alpha'}],workspaceId:'w',selected:'c',conversations:[{id:'c',workspaceId:'w',title:'Conversation',state:'active',participants:[]}],tools:[],onSelect:()=>{},onCreate:()=>{},panel:React.createElement('div',{},'panel content')};
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(WorkspaceView,props)));
 assert.match(html,/拖动调整工作空间导航宽度/);
 assert.match(html,/aria-valuemin="240"/);
 assert.match(html,/aria-valuemax="420"/);
 assert.match(html,/aria-valuenow="260"/);
 assert.match(html,/aria-label="收起文件目录"/);
 assert.match(html,/拖动调整文件面板宽度|panel content/);
 assert.match(html,/aria-controls="workspace-w"/);
 assert.match(html,/class="workspace-group-chevron"/);
 const toggleAt=html.indexOf('class="workspace-group-toggle"'),chevronAt=html.indexOf('class="workspace-group-chevron"'),labelAt=html.indexOf('class="workspace-group-label"',toggleAt);
 assert.ok(chevronAt>toggleAt&&chevronAt<labelAt,"折叠箭头排在标题前面");
 assert.match(html,/class="workspace-client[^"]*has-side-panel"/,"文件面板打开时隐藏会话目录");
 const noPanel=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(WorkspaceView,{...props,panel:undefined})));
 assert.doesNotMatch(noPanel,/has-side-panel/,"只有左右两列时显示会话目录");
 assert.doesNotMatch(html,/class="workspace-chevron"/);
 const css=readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css","utf8");
 assert.match(css,/\.workspace-group-toggle:not\(:disabled\):not\(\[aria-disabled="true"\]\)\{cursor:default\}/,"workspace group toggle keeps the arrow cursor");
}],
  ["a selected conversation reserves the file panel before its view loads", ()=>{
 const props:any={workspaces:[{id:'w',path:'/projects/alpha',label:'alpha'}],workspaceId:'w',selected:'c',conversations:[{id:'c',workspaceId:'w',title:'Conversation',state:'active',participants:[]}],tools:[],onSelect:()=>{},onCreate:()=>{},panelReserved:true};
 const pending=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(WorkspaceView,props)));
 assert.match(pending,/class="workspace-client[^"]*has-side-panel"/,"reserve the column before the conversation view arrives");
 assert.match(pending,/class="workspace-files-panel"/);
 assert.match(pending,/拖动调整文件面板宽度/);
 const fullPage=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(WorkspaceView,{...props,recordsOpen:true})));
 assert.doesNotMatch(fullPage,/has-side-panel/,"full-page views still collapse the reserved column");
 assert.match(fullPage,/class="workspace-files-panel"[^>]*hidden/);
 const client=readFileSync("apps/studio-web/src/features/workspaces/WorkspaceClient.tsx","utf8");
 assert.match(client,/panelReserved=\{!creating && !current && !!selected && !error\}/);
 assert.match(client,/useLayoutEffect\(\(\) => \{\s*\/\/ Refresh the selected conversation in place/,"swap cached conversation content before paint");
 assert.match(client,/useLayoutEffect\(\(\) => \{ setPreviewTabs\(\[\]\); setActivePreviewKey\(undefined\); setPreviewOpen\(false\); \}, \[panelKey\]\)/,"collapse stale preview before paint");
}],
  ["conversation toc lists only user messages and previews their replies", ()=>{
 const conversation:any={id:'c',workspaceId:'w',state:'active',revision:1,primaryParticipantId:'a',primaryRevision:0,participants:[{id:'a',name:'A'}],executions:[],transport:{messages:[]},messageRevisionStatus:{supersededMessageIds:['u-old'],waitingMessageIds:[]}};
 const messages:any[]=[
  {id:'u1',text:'第一条问题\n包含换行',sequence:1,status:'succeeded',addressedParticipantIds:['a'],primaryRevision:0,deliveries:[{outputMessageId:'a1'}]},
  {id:'a1',text:'这是回复摘要。',sequence:2,status:'succeeded',senderParticipantId:'a',primaryRevision:0},
  {id:'u-old',text:'旧版本',sequence:3,status:'succeeded',addressedParticipantIds:['a'],primaryRevision:0,supersededBy:'u1'},
  {id:'internal',text:'内部步骤',sequence:4,internal:true,executionId:'x',addressedParticipantIds:['a'],primaryRevision:0},
  {id:'u2',text:'第二条问题',sequence:5,status:'queued',addressedParticipantIds:['a'],primaryRevision:0},
  {id:'u3',text:'```ts\nconst answer = 42;\n```',sequence:6,status:'succeeded',addressedParticipantIds:['a'],primaryRevision:0},
 ];
 const entries=messages.map(message=>({type:'message' as const,message,position:message.sequence}));
 const items=conversationTocItems(conversation,entries,messages);
 assert.deepEqual(items.map(item=>item.id),['u1','u2','u3'],'目录只列出我发送的当前消息');
 assert.equal(items[0]!.text,'第一条问题 包含换行');
 assert.match(items[0]!.summary!,/这是回复摘要/);
 assert.equal(items[1]!.summary,undefined);
 assert.match(items[2]!.text,/const answer = 42;/,'仅含代码块的消息仍有目录入口');
 assert.equal(tocReplySummary('### 协作小结\n已完成\n### 详细结论\n最终结论内容'),'最终结论内容');
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ConversationToc,{items,activeId:'u1',onSelect:()=>{}})));
 assert.match(html,/aria-label="我发送的消息目录"/);
 assert.match(html,/class="conversation-toc-bar"/);
 assert.match(html,/aria-current="true"/);
 const css=readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css","utf8");
 assert.match(css,/\.workspace-client\.has-side-panel \.conversation-toc\{display:none\}/);
 assert.match(css,/@container chat \(max-width: 979px\)\{\.conversation-toc\{display:none\}\}/);
}],
  ["full-page views collapse the file pane and clear the sidebar selection", ()=>{
 const props:any={workspaces:[{id:'w',path:'/projects/alpha',label:'alpha'}],workspaceId:'w',selected:'c',conversations:[{id:'c',workspaceId:'w',title:'Conversation',state:'active',participants:[]}],tools:[],onSelect:()=>{},onCreate:()=>{},panel:React.createElement('div',{},'panel content')};
 const conversation=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(WorkspaceView,props)));
 assert.match(conversation,/aria-current="page"/);
 for (const flag of ["recordsOpen","settingsOpen"] as const) {
  const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(WorkspaceView,{...props,[flag]:true})));
  assert.match(html,/class="workspace-files-panel"[^>]*hidden/,"整页视图隐藏文件面板但保留其状态");
  assert.doesNotMatch(html,/aria-label="收起文件目录"/,flag);
  assert.doesNotMatch(html,/aria-current="page"/,`${flag} keeps the previous conversation unhighlighted`);
 }
 assert.match(conversation,/aria-label="设置与使用手册"/,"设置和使用手册合并为顶栏的一个入口");
 assert.doesNotMatch(conversation,/aria-label="设置与恢复"|aria-label="使用手册"/,"顶栏不再分别暴露设置和手册入口");
 assert.match(conversation,/aria-label="收起文件目录"/,"回到会话后文件面板默认展开");
}],
  ["timeline hides control lifecycle notices while retaining message-level recovery actions", () => {
  const conversation: any = { id: "c", workspaceId: "w", title: "pause", state: "paused", revision: 2, primaryParticipantId: "a", participants: [{ id: "a", name: "A", enabled: true }], transport: { queue: { frozen: true, reason: "user", ownerInstanceId: "i" }, messages: [], events: [] } };
  const notice = (sequence: number, title: string) => ({ type: "system" as const, position: sequence, event: { sequence, kind: "conversation.command", requestId: null, payload: {}, notice: { category: "control" as const, title, details: [], actor: "desktop" as const } } });
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, {
    conversation, messages: [], entries: [notice(1, "正在停止会话"), notice(2, "会话已暂停"), notice(3, "消息执行控制已完成"), notice(4, "修改了第 13 条消息"), notice(5, "会话已恢复"), notice(6, "会话已暂停"), notice(7, "已继续第 59 条消息的执行")], onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {},
  })));
  assert.doesNotMatch(html, /正在停止会话|消息执行控制已完成|修改了第 13 条消息|会话已恢复|会话已暂停|已继续第 59 条消息的执行/);
}],
  ["timeline keeps only the direct-answer retry from an old rejection loop", () => {
  const conversation: any = { id: "c", workspaceId: "w", title: "retry", state: "active", revision: 2, primaryParticipantId: "a",
    participants: [{ id: "a", name: "A", enabled: true }], executions: [{ id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "completed", revision: 1, delegations: [], budget: testExecutionBudget(3, 8, 1, 1000) }],
    transport: { queue: { frozen: false }, messages: [] } };
  const at = (sequence: number) => new Date(Date.UTC(2026, 11, 23, 10, sequence)).toISOString();
  const rejected = (sequence: number, text: string) => [
    { id: `source-${sequence}`, sequence, text: "plan", internal: true, executionId: "x", addressedParticipantIds: ["a"], status: "failed", createdAt: at(sequence),
      deliveries: [{ participantId: "a", turnId: `turn-${sequence}`, state: "failed", outputMessageId: `reply-${sequence}` }], attempts: [{ id: `turn-${sequence}`, state: "failed", code: "DELEGATION_WAIT_CYCLE" }] },
    { id: `reply-${sequence}`, sequence: sequence + 1, text, senderParticipantId: "a", executionId: "x", addressedParticipantIds: ["a"], status: "succeeded", createdAt: at(sequence + 1) },
  ];
  const final = { id: "final", sequence: 8, text: "最终有效回复", senderParticipantId: "a", executionId: "x", addressedParticipantIds: ["a"], status: "succeeded", createdAt: at(8) };
  const messages: any[] = [
    { id: "root", sequence: 1, text: "问题", addressedParticipantIds: ["a"], status: "succeeded", createdAt: at(1) },
    ...rejected(2, "第一次被拒绝的中间回复"), ...rejected(4, "第二次被拒绝后的直接答复"), ...rejected(6, "第三次被拒绝的中间回复"), final,
  ];
  conversation.transport.messages = messages;
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, {
    conversation, messages, entries: messages.map((message, index) => ({ type: "message" as const, message, position: index + 1 })),
    onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {},
  })));
  assert.doesNotMatch(html, /第一次被拒绝的中间回复|第三次被拒绝的中间回复|最终有效回复/);
  assert.match(html, /第二次被拒绝后的直接答复/);
}],
  ["a pause-time new message shows live progress under its own dispatch grant", () => {
  const root: any = { id: "m", sequence: 1, text: "new request", status: "running", addressedParticipantIds: ["a", "b"], routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "a", coordinatorAutoParticipation: false },
    primaryRevision: 0, createdAt: new Date().toISOString(), deliveries: [{ participantId: "a", turnId: "t", state: "running" }], attempts: [{ id: "t", state: "running" }] };
  const execution: any = { id: "x", rootMessageId: "m", ownerParticipantId: "a", revision: 1, state: "active", delegations: [], budget: testExecutionBudget(1, 8, 100, 1000) };
  const conversation: any = { id: "c", workspaceId: "w", state: "paused", revision: 2, primaryParticipantId: "a", participants: [{ id: "a", name: "A", enabled: true }, { id: "b", name: "B", enabled: true }],
    executions: [execution], dispatchGrants: [{ id: "g", rootMessageId: "m", state: "active", createdAt: new Date().toISOString() }], transport: { queue: { frozen: true, reason: "user" }, messages: [root], events: [] } };
  assert.equal(isOrdinaryRun(execution, conversation, false), true);
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, { conversation, messages: [root], onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {} })));
  assert.match(html, /A协调中/);
  assert.match(html, /aria-expanded="true"[^>]*>详细记录|详细记录[^<]*[\s\S]*?aria-expanded="true"/);
  assert.doesNotMatch(html, />A · 成员处理中</);
  const stale: any = { ...conversation, executions: [{ ...execution, state: "paused", suspendedState: "active" }],
    transport: { ...conversation.transport, queue: { frozen: true, reason: "service_restart" }, messages: [{ ...root, status: "cancelled" }] } };
  assert.equal(isOrdinaryRun(stale.executions[0], stale, false), false);
  const staleHtml = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, { conversation: stale, messages: stale.transport.messages, onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {} })));
  assert.doesNotMatch(staleHtml, /A协调中|成员处理中/);
}],
  ["paused member execution keeps its concise paused status until a follow-up action changes it", () => {
  const conversation: any = { id: "c", workspaceId: "w", state: "paused", revision: 1, primaryParticipantId: "a", participants: [{ id: "a", name: "A", enabled: true }], transport: { queue: { frozen: true, reason: "user", ownerInstanceId: "i" }, messages: [] } };
  const execution: any = { id: "x", rootMessageId: "m", ownerParticipantId: "a", revision: 1, state: "paused", suspendedState: "active", delegations: [], budget: testExecutionBudget(1, 8, 100, 1000) };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, { execution, conversation, messages: new Map(), onCommand: async () => {} })));
  assert.match(html, />会话已暂停</);
  assert.match(html, /class="execution-action-row"[\s\S]*?execution-resume-action[\s\S]*?>继续<\/span>/);
}],
  ["file directory and preview use independent open and close controls", () => {
  const source = readFileSync("apps/studio-web/src/features/workspaces/WorkspaceClient.tsx", "utf8");
  assert.match(source, /const toggleFilesPanel = \(\) => setRight\(value => !value\)/);
  assert.match(source, /const togglePreview = \(\) => \{ if \(activePreview\) setPreviewOpen\(value => !value\); \}/);
  const openFileBody = source.slice(source.indexOf("const openFile = useCallback"), source.indexOf("const activePreview ="));
  assert.doesNotMatch(openFileBody, /setRight\(/);
  assert.doesNotMatch(source, /if \(panelFocus\) setRight/);
  assert.match(source, /aria-label=\{treeOpen \? "收起文件目录" : "展开文件目录"\}/);
  assert.match(source, /aria-label=\{previewVisible \? "收起文件预览" : "展开文件预览"\}/);
  const toolbar = source.slice(source.indexOf('<div className="workspace-toolbar">'), source.indexOf('</div>}', source.indexOf('<div className="workspace-toolbar">')));
  assert.ok(toolbar.indexOf("{previewToggle}") < toolbar.indexOf("{fileToggle}"), "预览按钮排在目录按钮前面");
  assert.match(source, /const previewHeaderAction = compactTitlebar && previewVisible[\s\S]*?<div className="workspace-file-header-actions">\{previewToggle\}\{!treeOpen && fileToggle\}<\/div>/, "the preview toggle lives in the preview header and the folder toggle joins it only when the file pane is closed");
  assert.match(source, /const panelWithHeader = compactTitlebar && treeOpen && isValidElement\(panelContent\)[\s\S]*?headerAction: fileToggle/);
  assert.match(source, /<WorkspaceFilePreview headerAction=\{previewHeaderAction\} style=\{compactTitlebar \? \{ gridColumn: previewColumn, gridRow: "1 \/ -1" \}/);
  assert.match(source, /hidden=\{!treeOpen\} style=\{treeOpen && compactTitlebar \? \{ gridColumn: filesColumn, gridRow: "1 \/ -1" \}/);
  assert.doesNotMatch(source, /className="workspace-topbar workspace-topbar-(?:preview|files)"/);
  assert.match(source, /\{!previewVisible && previewToggle\}[\s\S]*?\{!previewVisible && !treeOpen && fileToggle\}/, "closed toggles sit in the conversation topbar");
  assert.doesNotMatch(source, /workspace-titlebar-toggles|data-right-panel|rightPanel/, "toggles no longer float over unrelated panel headers");
  const filesPanel = readFileSync("apps/studio-web/src/features/workspaces/WorkspaceFilesPanel.tsx", "utf8");
  assert.match(filesPanel, /workspace-file-tree-header[\s\S]*workspace-file-search[\s\S]*\{headerAction\}/);
  const workspaceCss = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(workspaceCss, /is-compact-titlebar \.workspace-file-search \.mantine-TextInput-input\{height:28px/);
  assert.match(workspaceCss, /\.workspace-app\.is-compact-titlebar \.workspace-topbar\{[^}]*padding:0 10px 0 18px/, "topbar buttons keep the same right offset as panel headers");
  assert.match(workspaceCss, /\.workspace-file-header-actions\{display:flex;align-items:center;gap:8px;flex:none;margin-right:10px\}/, "preview header toggles match the topbar spacing and right offset");
  assert.match(workspaceCss, /\.workspace-file-tree-header\{[^}]*padding:0 9px/);
  assert.match(workspaceCss, /\.workspace-file-tree-header>\.workspace-topbar-action\{flex:none;margin-right:1px\}/, "folder toggle keeps the same right edge as the topbar toggle");
  assert.doesNotMatch(source, /<DetailPanelIcon collapsed=\{!previewVisible\}\/>/);
  assert.match(renderToStaticMarkup(React.createElement(PreviewIcon)), /<svg[^>]*viewBox="0 0 22 22"/);
}],
  ["file directory and preview headers match the conversation top bar background and divider", ()=>{
 const css=readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css","utf8");
 assert.match(css, /\.workspace-file-preview-header\{background:#fff\}/);
 assert.match(css, /\.workspace-file-tree-header\{[^}]*border-bottom:1px solid var\(--workspace-border\)[^}]*background:#fff/);
 assert.match(css, /\.workspace-file-tab\{border-color:var\(--studio-n-2\);background:#fff/, "inactive file tabs retain a visible outline");
}],
  ["file preview renders multiple tabs and each tab can be closed", ()=>{
 const preview={path:'src/index.ts',size:12,hash:'a'.repeat(64),version:'v',mimeType:'text/plain',text:'console.log(1)',truncated:false,binary:false};
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(WorkspaceFilePreview,{tabs:[{key:'src/index.ts',title:'index.ts',preview},{key:'README.md',title:'README.md',preview:{...preview,path:'README.md',text:'# AgentMesh'}}],activeKey:'src/index.ts',onActivate:()=>{},onClose:()=>{},onCollapse:()=>{},headerAction:React.createElement('button',{},'切换预览')})));
 assert.match(html,/role="tablist"/);assert.match(html,/index\.ts/);assert.match(html,/README\.md/);assert.match(html,/aria-label="关闭 README\.md"[^>]*><svg/);assert.doesNotMatch(html,/aria-label="关闭 README\.md"[^>]*>×</);assert.match(html,/workspace-file-preview-header[\s\S]*切换预览<\/button><\/header>/);
}],
  ["Excel preview uses a spreadsheet grid with sheet tabs, cell coordinates and selection", () => {
  const text = "## 销售数据\n\n订单编号\t日期\nORD-001\t2026-12-23\n\n## 汇总\n\n区域\t订单数\n华东\t1";
  assert.deepEqual(parseSpreadsheetPreview(text).map(sheet => [sheet.name, sheet.rows.length]), [["销售数据", 2], ["汇总", 2]]);
  const preview = { path: "随机示例数据.xlsx", size: 1024, hash: "c".repeat(64), version: "v", mimeType: SPREADSHEET_MIME, text, truncated: false, binary: true };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(WorkspaceFilePreview, { tabs: [{ key: "file:xlsx", title: "随机示例数据.xlsx", preview }], activeKey: "file:xlsx", onActivate() {}, onClose() {}, onCollapse() {} })));
  assert.match(html, /workspace-spreadsheet-grid/);
  assert.match(html, /aria-label="工作表"/);
  assert.match(html, />销售数据<\/button>/);
  assert.match(html, />汇总<\/button>/);
  assert.match(html, /aria-label="当前单元格 A1"/);
  assert.match(html, />1 KB</);
  assert.doesNotMatch(html, /字节/);
  assert.match(html, /aria-label="选择单元格 B2"/);
  assert.match(html, /aria-pressed="true"[^>]*>订单编号/);
  assert.doesNotMatch(html, /<pre[^>]*>## 销售数据/);
}],
  ["file previews use format-specific layouts, syntax highlighting and readable size units", () => {
  assert.equal(formatFileSize(10_613), "10.4 KB");
  assert.equal(formatFileSize(5 * 1024 * 1024), "5 MB");
  assert.equal(formatFileSize(64 * 1024 * 1024), "64 MB");
  for (const [path, label] of [["Main.java", "Java"], ["app.py", "Python"], ["index.html", "HTML"], ["component.tsx", "TypeScript"], ["config.yaml", "YAML"], ["query.sql", "SQL"]]) assert.equal(syntaxLanguage(path)?.label, label);
  const base = { size: 10613, hash: "d".repeat(64), version: "v", truncated: false, binary: false };
  const render = (path: string, text: string, mimeType = "text/plain") => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(WorkspaceFilePreview, { tabs: [{ key: path, title: path.split("/").at(-1)!, preview: { ...base, path, text, mimeType } }], activeKey: path, onActivate() {}, onClose() {}, onCollapse() {} })));
  const java = render("Main.java", "public class Main { String value = \"ok\"; }");
  assert.match(java, /workspace-code-preview/); assert.match(java, /language-java/); assert.match(java, /hljs-keyword/); assert.match(java, /workspace-code-preview-heading[\s\S]*Main\.java[\s\S]*10\.4 KB · Java · 1 行<\/span><span class="workspace-code-preview-copy"><button[^>]*aria-label="复制文件内容"[^>]*>[\s\S]*?<svg width="13" height="13"/); assert.doesNotMatch(java, /workspace-file-preview-meta/); assert.doesNotMatch(java, /字节/);
  const truncated = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(WorkspaceFilePreview, { tabs: [{ key: "big.txt", title: "big.txt", preview: { ...base, path: "big.txt", text: "partial", mimeType: "text/plain", truncated: true } }], activeKey: "big.txt", onActivate() {}, onClose() {}, onCollapse() {} })));
  assert.match(truncated, /· 已截断 · 纯文本/); assert.match(truncated, /<button[^>]*aria-label="文件内容已截断，无法复制完整文件"[^>]*disabled=""/);
  const python = render("app.py", "def hello(name):\n    return f'hello {name}'");
  assert.match(python, /language-python/); assert.match(python, /hljs-keyword/);
  const html = render("index.html", "<!doctype html><main><h1>Hello</h1></main>");
  assert.match(html, /language-xml/); assert.match(html, /hljs-tag/);
  const markdown = render("README.md", "# 标题\n\n正文");
  assert.match(markdown, /workspace-markdown-preview/); assert.match(markdown, /<h1>标题<\/h1>/);
  const word = render("方案.docx", "第一段\n第二段", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.match(word, /workspace-document-preview/); assert.match(word, /workspace-document-kind">Word/);
  assert.deepEqual(parseDelimitedPreview('a,b\n"x,y","q"'), [["a", "b"], ["x,y", "q"]]);
  const csv = render("data.csv", 'a,b\n"x,y",2');
  assert.match(csv, /workspace-spreadsheet-grid/); assert.match(csv, /x,y/);
  const largeCsv = render("large.csv", Array.from({ length: 2001 }, (_, index) => `${index},value`).join("\n"));
  assert.match(largeCsv, /仅显示前 2000 行/);
  const quotedLargeCsv = render("quoted-large.csv", `${Array.from({ length: 2000 }, (_, index) => `${index},value`).join("\n")}\n""`);
  assert.match(quotedLargeCsv, /仅显示前 2000 行/);
  const reveal = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(WorkspaceFilePreview, { tabs: [{ key: "a", title: "a.xlsx", preview: { ...base, path: "a.xlsx", text: "## S\n\na", mimeType: SPREADSHEET_MIME, binary: true }, reveal: async () => {}, revealLabel: "在访达中显示" }], activeKey: "a", onActivate() {}, onClose() {}, onCollapse() {} })));
  assert.match(reveal, />在访达中显示</); assert.doesNotMatch(reveal, />外部打开</);
}],
  ["composer images and the image preview can be opened full screen", ()=>{
 const composer=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(AttachmentPreview,{name:'pool.png',size:2048,mimeType:'image/png',source:'/api/v1/attachments/a/content',onRemove:()=>{}})));
 assert.match(composer,/aria-label="放大查看 pool\.png"/);assert.match(composer,/class="composer-image-zoom"/);
 const image={path:'shots/pool.png',size:4096,hash:'b'.repeat(64),version:'v',mimeType:'image/png',text:null,data:'eA==',truncated:false,binary:true};
 const preview=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(WorkspaceFilePreview,{tabs:[{key:'attachment:a',title:'pool.png',preview:image}],activeKey:'attachment:a',onActivate:()=>{},onClose:()=>{},onCollapse:()=>{}})));
 assert.match(preview,/aria-label="放大查看 shots\/pool\.png"/);assert.match(preview,/class="workspace-file-image-zoom"/);
}],
  ["workspace settings restores the full resource and platform sections", ()=>{
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(WorkspaceSettingsView,{client:{} as any})));
 assert.match(html,/配置会话默认值以及 Run 默认策略/);assert.match(html,/通用/);assert.match(html,/资源/);assert.doesNotMatch(html,/>高级/);assert.match(html,/关于/);assert.match(html,/使用手册/);assert.doesNotMatch(html,/管理资源、环境集成、版本信息和使用说明/);assert.doesNotMatch(html,/设置与恢复<\/h2>/);
 assert.match(html,/class="settings-sidebar"/);assert.match(html,/class="workspace-brand"[\s\S]*\/brand\/agentmesh\.svg[\s\S]*AgentMesh/,"设置页左侧栏顶部显示 AgentMesh logo");
 assert.match(html,/拖动调整设置导航宽度/);assert.match(html,/aria-valuenow="260"/);assert.match(html,/--workspace-sidebar-width/,"设置页左侧栏共享同一可调宽度");
 const css=readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css","utf8");
 assert.match(css,/\.workspace-settings-page \.settings-sidebar>\.mantine-Tabs-list \.mantine-Tabs-tab\{[^}]*cursor:default\}/,"settings sidebar tabs do not show a hand cursor");
}],
  ["activity records use a compact master list and expose call/run filters", ()=>{
 const records=[{id:'call-a',kind:'call' as const,workspaceId:'w',conversationId:null,status:'success',title:'Review implementation',workspaceLabel:'agentmesh',createdAt:'2026-11-08T01:02:03Z',agentLabel:'codex-cli · gpt-5.5'},{id:'run-a',kind:'run' as const,workspaceId:'w',conversationId:null,status:'completed',title:'Release workflow',workspaceLabel:'agentmesh',createdAt:'2026-11-07T01:02:03Z'}];
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(WorkspaceActivityRecords,{client:{} as any,records,onOpenConversation:()=>{}})));
 assert.match(html,/运行记录/);assert.match(html,/Review implementation/);assert.match(html,/>Call</);assert.match(html,/>Run</);
 assert.match(html,/workspace-record-kind-control/,"Call/Run 筛选使用紧凑胶囊样式");
 assert.match(html,/class="workspace-record-list-header"[\s\S]*class="workspace-brand"[\s\S]*\/brand\/agentmesh\.svg[\s\S]*运行记录/,"运行记录左侧栏顶部显示 AgentMesh logo");
 const tabs=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(RecordModeTabs,{value:"history",onChange:()=>{}})));assert.match(tabs,/aria-label="本机保存的 Call/);
 assert.doesNotMatch(html,/全部 \d+/,"the list opens on one kind instead of an all-types tab");
 assert.doesNotMatch(html,/>CALL<|>RUN</,"the row no longer repeats the type as a badge");
 assert.doesNotMatch(html,/Release workflow/,"the run is behind its own tab");
 assert.match(html,/从左侧选择一条记录查看详情/,"the detail column stays beside the list before a record is picked");
 assert.match(html,/aria-label="删除运行记录 Review implementation"/,"every row keeps a delete action");
 assert.doesNotMatch(html,/全选本页|上一页|下一页/,"the list scrolls and grows in place instead of paging");
 assert.doesNotMatch(html,/>批量删除</,"records are deleted one at a time");
 assert.doesNotMatch(html,/>全部收起</,"each day folds on its own header");
 assert.doesNotMatch(html,/mantine-Badge/,"the title no longer repeats the total as a badge");
 assert.doesNotMatch(html,/workspace-record-check/,"rows show no checkboxes");
 assert.match(html,/workspace-record-tools[\s\S]*aria-label="刷新运行记录"[\s\S]*class="workspace-record-list/,"refresh sits on the filter row above the list");
 assert.doesNotMatch(html,/workspace-record-batchbar/,"the extra action row is gone");
 const loadingHtml=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(WorkspaceActivityRecords,{client:{} as any,records:[],loading:true,onOpenConversation:()=>{}})));
 assert.match(loadingHtml,/读取运行记录/);assert.doesNotMatch(loadingHtml,/没有匹配的运行记录/,'the empty state waits for loading to finish');
 assert.equal(typeof loadAllActivityRecords,'function');
}],
  ["prompt source labels explain where a Call prompt came from", ()=>{
 assert.equal(promptSourceLabel("file"),"文件");
 assert.equal(promptSourceLabel("inline"),"直接输入");
 assert.equal(promptSourceLabel("stdin"),"标准输入");
 assert.equal(promptSourceLabel("generated"),"自动生成");
 assert.equal(promptSourceLabel("unknown"),"未知");
 assert.equal(promptSourceLabel("custom"),"custom");
}],
  ["token usage shows readable separators and an explicit unit", ()=>{
 assert.equal(tokenUsageLabel(14943,3709),"输入 14,943 Token\u00a0\u00a0输出 3,709 Token");
 assert.equal(tokenUsageLabel(null,75),"输入 未知\u00a0\u00a0输出 75 Token");
}],
  ["activity records group by day and keep each day to five rows until expanded", ()=>{
 const sameDay=Array.from({length:120},(_,index)=>({id:`call-${index}`,kind:'call' as const,workspaceId:'w',conversationId:null,status:'success',title:`Record ${index}`,createdAt:'2026-11-08T01:02:03Z'}));
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(WorkspaceActivityRecords,{client:{} as any,records:sameDay,onOpenConversation:()=>{}})));
 assert.equal((html.match(/aria-label="删除运行记录 /g)??[]).length,5,'each day previews five rows');
 assert.match(html,/workspace-record-date-header/);assert.match(html,/workspace-record-date-header[\s\S]*<small[^>]*>120<\/small>/);
 assert.match(html,/共 120 条/,"顶部数量显示共 N 条");assert.doesNotMatch(html,/\d+ 条<\/small>/,"日期头只保留数字");
 assert.match(html,/class="workspace-record-date-toggle" aria-expanded="true"/,"each day header folds its day");
 assert.match(html,/workspace-record-date-rows/,"a day's rows sit indented under its header");
 assert.match(html,/aria-expanded="false"[^]*展开余下 115 条/);
 assert.doesNotMatch(html,/Record 119|再显示 100 条/);
 const mixed=[...sameDay.slice(0,1).map(record=>({...record,createdAt:'2026-11-09T01:02:03Z'})),...sameDay.slice(0,6).map(record=>({...record,id:`${record.id}-old`,createdAt:'2026-11-07T01:02:03Z'}))];
 const grouped=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(WorkspaceActivityRecords,{client:{} as any,records:mixed,onOpenConversation:()=>{}})));
 const headers=[...grouped.matchAll(/workspace-record-date-toggle"[^>]*>(?:<svg[^]*?<\/svg>)<span>(\d{4}-\d{2}-\d{2})/g)].map(match=>match[1]);
 assert.equal(headers.length,2,'one header per day');
 assert.ok(headers[0]>headers[1],'days are newest first');
 assert.equal((grouped.match(/展开余下 1 条/g)??[]).length,1,'only the day with more than five rows offers the rest');
 const css=readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css","utf8");
 assert.match(css,/\.workspace-record-date-toggle:not\(:disabled\):not\(\[aria-disabled="true"\]\)\{cursor:default\}/,"record date headers do not show a hand cursor");
 assert.doesNotMatch(css,/is-folded[^{]*\{[^}]*background:var\(--studio-n-0\)/,"collapsed record date groups keep their header color");
 assert.match(css,/\.workspace-record-row-wrap:hover \.workspace-record-row-time[^}]*opacity:0/,"hovering a record row swaps the time for the delete action");
 assert.match(css,/\.workspace-record-row-wrap \.workspace-record-row-leading\{[^}]*padding:6px 10px\}/,"record row time aligns with the delete button slot on the right");
}],
  ["modern call detail shows a structured summary and falls back to task/process/result without hiding the overview", ()=>{
 const record={id:'call-summary',kind:'call' as const,workspaceId:'w',conversationId:null,status:'completed',title:'接口复核',workspaceLabel:'agentmesh',workspacePath:'/ws',createdAt:'2026-12-28T09:00:00Z',result:{stdout:'',stderr:'',exitCode:0}};
 const render=(call:any)=>renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:{call} as any},onOpenConversation:()=>{}})));
 const summary={version:1,task:'核对接口变更',outcome:'通过，无需回滚',process:'检查 diff 与测试',source:'caller',generated_at:'2026-12-28T09:01:00Z',source_ref:'output.md',agent_id:null};
 const accepted=render({title:'接口复核',status:'success',result_status:'accepted',agent_id:'a-978c3779',summary});
 assert.match(accepted,/class="wsc-run-brief" aria-label="调用概览"/);
 assert.doesNotMatch(accepted,/<h3>调用概览<\/h3>/,"Call overview heading is omitted inside the unified card");
 assert.match(accepted,/<dt>任务<\/dt><dd title="核对接口变更">核对接口变更<\/dd>/);
 assert.match(accepted,/<dt>过程<\/dt><dd title="检查 diff 与测试">检查 diff 与测试<\/dd>/);
 assert.match(accepted,/<dt>结果<\/dt><dd title="通过，无需回滚">通过，无需回滚<\/dd>/);
 assert.ok(accepted.indexOf('<dt>任务</dt>')<accepted.indexOf('<dt>过程</dt>')&&accepted.indexOf('<dt>过程</dt>')<accepted.indexOf('<dt>结果</dt>'),"Call overview always orders task, process, result");
 assert.doesNotMatch(accepted,/wsc-run-brief-badge/);
 assert.match(accepted,/<dt>Agent<\/dt><dd>a-978c3779<\/dd>/,"call headline shows the agent without a parenthesized id");
 assert.match(accepted,/<dt>Agent ID<\/dt><dd title="a-978c3779" class="is-nowrap">a-978c3779<\/dd>/,"call agent id lives in 更多信息");
 const callFacts=accepted.slice(accepted.indexOf('<div class="call-summary-facts">'),accepted.indexOf('workspace-record-artifact-tabs'));
 assert.match(callFacts,/aria-label="调用概览"/,"Call overview shares the top summary card");
 assert.equal((accepted.match(/class="call-summary-facts"/g)??[]).length,1,"call facts and overview use one frame");
 assert.ok(accepted.indexOf('aria-label="调用概览"')<accepted.indexOf('workspace-record-artifact-tabs'),"Call overview sits above the tabs");
 const acceptedTabs=accepted.match(/<div class="workspace-record-artifact-tabs"[^>]*role="tablist"[^>]*>([\s\S]*?)<\/div>/)?.[1]??"";
 assert.doesNotMatch(acceptedTabs,/概览/,"Call overview is not a tab");
 assert.match(acceptedTabs,/aria-selected="true"[^>]*><strong>Prompt<\/strong>/);
 assert.ok(acceptedTabs.indexOf("<strong>Prompt<\/strong>")<acceptedTabs.indexOf("<strong>Output<\/strong>"),"Prompt is the first Call tab");
 const rejected=render({title:'接口复核',status:'success',result_status:'rejected',summary});
 assert.match(rejected,/wsc-run-brief-badge">未采纳<\/span>/);
 assert.match(rejected,/<dt>结果<\/dt><dd title="通过，无需回滚">通过，无需回滚<\/dd>/);
 const runtime=render({title:'接口复核',status:'failed',result_status:'unprocessed',summary:{...summary,source:'runtime',origin:'runtime',status:'failed'}});
 assert.match(runtime,/<dt>结果<\/dt><dd title="通过，无需回滚">通过，无需回滚<\/dd>/);
 assert.doesNotMatch(runtime,/运行时整理|wsc-stage-summary-origin|wsc-run-brief-badges/,"runtime summaries do not show internal provenance badges");
 for (const invalid of [
  {summary:{...summary,version:2},task:"接口复核"},
  {summary:{...summary,task:'  '},task:"接口复核"},
  {summary:{...summary,outcome:''},task:"核对接口变更"},
 ]) {
  const html=render({title:'接口复核',status:'success',result_status:'accepted',summary:invalid.summary});
  assert.match(html,/class="wsc-run-brief" aria-label="调用概览"/,"invalid summaries keep the overview panel");
  assert.match(html,new RegExp(`<dt>任务</dt><dd title="${invalid.task}">${invalid.task}</dd>`),"missing task falls back to the call title");
  assert.match(html,/<dt>过程<\/dt>/);
  assert.match(html,/<dt>结果<\/dt>/);
  assert.match(html,/aria-selected="true"[^>]*><strong>Prompt<\/strong>/,"Call falls back to Prompt");
 }
 assert.match(render({title:'接口复核',status:'success',result_status:'accepted',summary:{...summary,version:2}}),/<dt>结果<\/dt><dd title="已完成，详见输出">已完成，详见输出<\/dd>/,"invalid summary versions fall back to runtime outcome metadata");
 assert.match(render({title:'接口复核',status:'success',result_status:'accepted',summary:{...summary,task:'  '}}),/<dt>结果<\/dt><dd title="通过，无需回滚">通过，无需回滚<\/dd>/,"field-wise fallback keeps valid outcome when task is missing");
}],
  ["call attachments preview from the prompt file path instead of a standalone attachment chip", ()=>{
 const record={id:'call-att',kind:'call' as const,workspaceId:'w',conversationId:null,status:'completed',title:'附图讨论',workspaceLabel:'agentmesh',workspacePath:'/ws',createdAt:'2026-12-28T09:00:00Z'};
 const staged='/Users/zz/.local/share/agentmesh/client-v1/activity/w/calls/call-att/attachments/7.webp';
 const stagedWithSpace='/Users/zz/.local/share/agentmesh/client-v1/activity/w/calls/call-att/attachments/screen shot.webp';
 const modern={call:{title:'附图讨论',status:'success',attachments:[{name:'7.webp',path:'attachments/7.webp',mime_type:'image/webp',size:156528},{name:'screen shot.webp',path:'attachments/screen shot.webp',mime_type:'image/png',size:2048}]},prompt:{text:`## Manifest\n\n- 7.webp\n\n## File: 7.webp\n\nImage file: ${staged}\n\n## File: screen shot.webp\n\nImage file: ${stagedWithSpace}`,truncated:false,size:200}};
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:modern as any},onOpenConversation:()=>{}})));
 assert.doesNotMatch(html,/workspace-record-related"><span>附件/,"staged attachments are not repeated as a standalone chip");
 assert.match(html,/class="studio-web-link studio-workspace-file-link" href="file:\/\/\/Users\/zz\/\.local\/share\/agentmesh\/client-v1\/activity\/w\/calls\/call-att\/attachments\/7\.webp"/,"attachment path inside the prompt is clickable");
 assert.match(html,/href="file:\/\/\/Users\/zz\/\.local\/share\/agentmesh\/client-v1\/activity\/w\/calls\/call-att\/attachments\/screen%20shot\.webp"/,"attachment paths with spaces stay fully clickable");
 assert.match(readFileSync("apps/studio-web/src/features/workspaces/WorkspaceActivityRecords.tsx","utf8"),/encoding[=:]\s*"?base64/,"attachment previews load binary image data");
}],
  ["call and run details open attachments from the header toggle into an ordered right-side preview column", ()=>{
 const callRecord={id:'call-att-row',kind:'call' as const,workspaceId:'w',conversationId:null,status:'completed',title:'附图讨论',workspaceLabel:'agentmesh',workspacePath:'/ws',createdAt:'2026-12-28T09:00:00Z'};
 const attachments=[
  {name:'shot.webp',path:'attachments/shot.webp',mime_type:'image/webp',size:1200,sha256:'a'.repeat(64)},
  ...Array.from({length:8},(_,index)=>({name:`需求文档-${index+1}.pdf`,path:`attachments/需求文档-${index+1}.pdf`,mime_type:'application/pdf',size:2048+index})),
 ];
 const callDetail={call:{title:'附图讨论',status:'success',attachments},prompt:{text:'问题',truncated:false,size:20}};
 const callHtml=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record:callRecord,state:{status:'ready',modern:callDetail as any},onOpenConversation:()=>{}})));
 const callBrief=callHtml.match(/class="wsc-run-brief" aria-label="调用概览"[\s\S]*?<\/section>/)?.[0]??"";
 assert.doesNotMatch(callBrief,/<dt>附件<\/dt>|record-attachments|record-attachment-chip|record-attachment-thumb/,"overview cards no longer list attachments");
 const callMore=callHtml.match(/class="call-summary-more-list"[\s\S]*?<\/dl>/)?.[0]??"";
 assert.doesNotMatch(callMore,/<dt>附件<\/dt>/,"the more-info popover no longer repeats attachment names");
 const toggle=React.createElement('button',{type:'button',className:'workspace-topbar-action workspace-topbar-icon record-attachment-toggle','aria-label':'展开附件预览',title:'展开附件预览','aria-expanded':false});
 assert.match(callHtml,/<dt>附件<\/dt><dd>9 个<\/dd>/,"Call summary shows the attachment count in the top facts row");
 const callFacts=callHtml.match(/<dl class="call-summary-row">[\s\S]*?<\/dl>/)?.[0]??"";
 assert.match(callFacts,/<dt>工作空间<\/dt>[\s\S]*?<dt>附件<\/dt><dd>9 个<\/dd>/,"Call attachment count sits right after the workspace");
 const toggledHtml=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record:callRecord,state:{status:'ready',modern:callDetail as any},onOpenConversation:()=>{},previewToggle:toggle})));
 assert.match(toggledHtml,/class="call-summary-actions">[\s\S]*record-attachment-toggle/,"the detail header carries the attachment preview toggle");
 assert.match(toggledHtml,/<dt>附件<\/dt><dd>9 个<\/dd>/,"the toggle keeps the summary attachment count");
 const emptyHtml=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record:{...callRecord,id:'call-empty'},state:{status:'ready',modern:{call:{title:'无附件',status:'success'},prompt:{text:'问题',truncated:false,size:20}} as any},onOpenConversation:()=>{}})));
 assert.doesNotMatch(emptyHtml,/<dt>附件<\/dt>/,"records without attachments render no attachment row");
 assert.deepEqual(recordDetailAttachments(callRecord,{status:'ready',modern:callDetail as any}).map(item=>item.name),attachments.map(item=>item.name),"call attachments keep manifest order");

 const runRecord={id:'run-att-row',kind:'run' as const,workspaceId:'w',conversationId:null,status:'completed',title:'带附件运行',workspaceLabel:'agentmesh',workspacePath:'/ws',createdAt:'2026-12-28T09:00:00Z'};
 const runAttachment={name:'需求.pdf',path:'attachments/需求.pdf',mime_type:'application/pdf',size:4096};
 const runDetail={
  runStatus:{run_status:'completed',title:'带附件运行',stages:['review'],stage_nodes:[{id:'review',type:'review',occurrence:1}],stage_status:{review:'completed'},stage_assignments:{review:['a-1']},stage_attempts:{review:[{lane_id:'review:a-1',primary_agent:'a-1',actual_agent:'a-1',attempt:1,status:'completed'}]},stage_summaries:{review:[{version:1,task:'审查',outcome:'通过',process:'核对附件',source:'stage',origin:'producer',status:'completed',node_id:'review',agent_id:'a-1'}]},attachments:[runAttachment]},
  artifacts:[{key:'attachments',name:'attachments',path:'attachments.md',kind:'attachment',stage:'run'},{key:'request',name:'request',path:'request.md',kind:'request',stage:'run'}],
  events:[],
 };
 const runHtml=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record:runRecord,state:{status:'ready',modern:runDetail as any},onOpenConversation:()=>{}})));
 const runBrief=runHtml.match(/class="wsc-run-brief is-panel" aria-label="运行概览"[\s\S]*?<\/section>/)?.[0]??"";
 assert.doesNotMatch(runBrief,/<dt>附件<\/dt>|record-attachments|record-attachment-chip/,"run overview shares the attachment-free card");
 assert.deepEqual(recordDetailAttachments(runRecord,{status:'ready',modern:runDetail as any}).map(item=>item.name),['需求.pdf'],"run attachments are listed from status.json");
 assert.deepEqual(recordDetailAttachments(callRecord,{status:'loading'}),[],"attachments stay hidden until detail loads");
 const runFacts=runHtml.match(/<dl class="run-facts-row">[\s\S]*?<\/dl>/)?.[0]??"";
 assert.match(runFacts,/<dt>工作空间<\/dt>[\s\S]*?<dt>附件<\/dt><dd>1 个<\/dd>/,"Run summary shows the attachment count after the workspace");
 assert.doesNotMatch(runHtml,/wsc-stage-detail-attachments|含附件 1 个/,"stage cards no longer repeat the attachment count");
 assert.match(runHtml,/title="attachments · 附件清单与摘录（模型视角） · 运行"/,"the attachments artifact is labelled as the model-facing manifest");
 const source=readFileSync("apps/studio-web/src/features/workspaces/WorkspaceActivityRecords.tsx","utf8");
 assert.match(source,/const collection = record\.kind === "call" \? "calls" : "runs"/,"previews and downloads address both calls and runs");
 assert.doesNotMatch(source,/record\.legacy \? `\/api\//,"record attachment URLs use only the current API endpoint");
 assert.doesNotMatch(source,/record\.legacy \? "attachments"/,"record attachments have no legacy endpoint fallback");
 assert.match(source,/if \(state\.status !== "ready" \|\| !state\.modern\) return \[\]/,"attachment previews only read modern record details");
 assert.match(source,/const recordAttachmentKey = \(record: AttachmentRecordIdentity, attachment: CallAttachmentMeta\) =>[\s\S]*?record\.workspaceId[\s\S]*?record\.kind[\s\S]*?record\.id[\s\S]*?record\.createdAt[\s\S]*?attachment\.sha256[\s\S]*?attachment\.size/,"attachment preview cache keys include workspace, record time and attachment version");
 assert.match(source,/const key = recordAttachmentKey\(record, attachment\);[\s\S]*?recordAttachmentImageCache\.get\(key\)/,"image preview cache shares the versioned attachment key");
 assert.match(source,/const attachmentCachePrefix = \(record: Pick<ActivityRecordView, "workspaceId" \| "kind" \| "id">\)/,"deleted records purge attachment caches by record prefix");
 assert.match(source,/for \(const key of recordAttachmentImageCache\.keys\(\)\) if \(key\.startsWith\(prefix\)\) recordAttachmentImageCache\.delete\(key\)/,"image cache entries are cleared when a record is deleted");
 assert.match(source,/const epoch = attachmentEpoch\.current;[\s\S]*?const current = \(\) => attachmentEpoch\.current === epoch && attachmentRequests\.current\.has\(tab\.key\)/,"preview completions verify their generation and request are still current");
 assert.match(source,/if \(recordAttachmentImageCache\.get\(key\) === pending\) recordAttachmentImageCache\.delete\(key\)/,"a failed image request only removes its own cache entry");
 assert.match(source,/selected\?\.createdAt/,"detail loading and attachment tabs refresh when the record version changes");
 assert.match(source,/recordAttachmentKey\(selectedAttachmentRecord, attachment\)/,"preview tabs use the versioned attachment key");
 assert.doesNotMatch(source,/legacy: selected\.legacy === true|legacy: true, createdAt: (?:call|run)\./,"record attachment requests carry no legacy flag");
 assert.doesNotMatch(source,/legacyAttachmentMatch|readLegacyAttachment|prepareLegacyAttachmentRevealPath/,"legacy attachment compatibility is removed");
 assert.match(source,/preview: "1"/,"record attachments request the same extracted preview as conversation files");
 assert.match(source,/locate: "1"/,"reveal resolves a safe copy path on the runtime instead of exposing private activity storage");
 assert.doesNotMatch(source,/recordAttachmentDownloadUrl|下载附件原始文件|>下载附件</,"record attachment previews no longer render a download button");
 assert.match(source,/FilePreviewContent preview=\{preview\}/,"record attachment previews reuse the conversation file preview renderer");
 assert.match(source,/ATTACHMENT_IMAGE_PREVIEW_MAX_BYTES = 16 \* 1024 \* 1024/,"image previews stop at the server base64 limit");
 assert.match(source,/onOpenAttachment=\{openAttachment\}/,"record details open attachments in the page-level right preview column");
 assert.match(source,/const selectedAttachments = selected && detailKeyRef\.current === selectedRecordKey \? recordDetailAttachments\(selected, detail\) : \[\]/,"the preview column lists all attachments of the selected record only after its detail loads");
 assert.match(source,/const attachmentTabs = allAttachmentTabs\.filter\(tab => !closedAttachmentKeys\.includes\(tab\.key\)\)/,"open attachments keep their manifest order");
 assert.match(source,/aria-label=\{attachmentPreviewVisible \? "收起附件预览" : "展开附件预览"\}/,"the toggle mirrors the conversation preview button labels");
 assert.match(source,/disabled=\{!selectedAttachments\.length\}/,"the toggle is disabled when the record has no attachments");
 assert.match(source,/previewToggle=\{attachmentPreviewVisible \? undefined : attachmentToggle\}/,"the toggle moves from the detail header into the preview header when open");
 assert.match(source,/RecordAttachmentPreviewPanel client=\{client\} headerAction=\{attachmentToggle\} tabs=\{attachmentTabs\} activeKey=\{activeTabKey\}/,"the records page renders a right-side preview column with header action");
 assert.match(source,/locate: "1"/,"reveal resolves a safe copy path on the runtime instead of exposing private activity storage");
 assert.match(source,/desktop_reveal_workspace_file/,"reveal uses the desktop Finder/Folder reveal command like conversation files");
 assert.match(source,/\/Mac\/i\.test\(navigator\.platform\) \? "在访达中显示" : "在文件夹中显示"/,"reveal label follows the desktop platform like the workspace file preview");
 assert.match(source,/has-preview/,"the shell adds a third column only while attachments are open");
 assert.doesNotMatch(source,/RecordAttachmentList|RecordAttachmentThumbnail|RecordAttachmentChip|RecordAttachmentModalBody|useRecordAttachmentPreview/,"the overview attachment list and modal preview are gone");
 const sheetHtml=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(FilePreviewContent,{preview:{path:'销售.xlsx',size:120,hash:'h',version:'v',mimeType:SPREADSHEET_MIME,text:'## 销售数据\n订单编号\t产品\nORD-001\t智能手表',truncated:false,binary:true},contentKey:'xlsx'})));
 assert.match(sheetHtml,/aria-label="表格预览"/,"shared preview renders extracted spreadsheet sheets");
 assert.match(sheetHtml,/ORD-001/);
 const previewSource=readFileSync("apps/studio-web/src/features/workspaces/WorkspaceFilePreview.tsx","utf8");
 assert.match(previewSource,/export function FilePreviewContent/);
 assert.match(previewSource,/export function FileTabIcon/,"the records preview column reuses the file tab icons");
 const panelRecord={id:'run-att-panel',kind:'run' as const,workspaceId:'w'};
 const panelAttachment={name:'销售.xlsx',path:'attachments/销售.xlsx',mime_type:SPREADSHEET_MIME,size:120,sha256:'a'.repeat(64)};
 const panelTabs=[
   {key:'run:run-att-panel:attachments/销售.xlsx',title:'销售.xlsx',record:panelRecord,attachment:panelAttachment,state:'ready' as const,preview:{path:'销售.xlsx',size:120,hash:'h',version:'v',mimeType:SPREADSHEET_MIME,text:'## 销售数据\n订单编号\t产品\nORD-001\t智能手表',truncated:false,binary:true}},
   {key:'run:run-att-panel:attachments/需求.pdf',title:'需求.pdf',record:panelRecord,attachment:{name:'需求.pdf',path:'attachments/需求.pdf',mime_type:'application/pdf',size:200},state:'loading' as const},
 ];
 const panelHtml=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(RecordAttachmentPreviewPanel,{
  client:{} as any,
  desktopCapability:true,
  tabs:panelTabs,
  activeKey:'run:run-att-panel:attachments/销售.xlsx',onActivate:()=>{},onClose:()=>{},
  headerAction:React.createElement('button',{type:'button',className:'workspace-topbar-action workspace-topbar-icon record-attachment-toggle','aria-label':'收起附件预览','aria-expanded':true}),
 })));
 assert.match(panelHtml,/class="workspace-file-preview record-attachment-preview-panel" aria-label="附件预览"/,"the preview column follows the conversation file preview layout");
 assert.match(panelHtml,/role="tab" aria-selected="true"[^>]*><span class="workspace-file-tab-type is-sheet"[\s\S]*?<span class="workspace-file-tab-title">销售\.xlsx<\/span>/,"open attachments appear as tabs with type icons");
 assert.ok(panelHtml.indexOf('workspace-file-tab-title">销售.xlsx')<panelHtml.indexOf('workspace-file-tab-title">需求.pdf'),"tabs keep the manifest order");
 assert.match(panelHtml,/aria-label="关闭 销售\.xlsx"/,"tabs can be closed from the preview column");
 assert.match(panelHtml,/aria-label="收起附件预览"/,"the preview header keeps the collapse toggle like conversation");
 assert.doesNotMatch(panelHtml,/download=1|下载附件/,"the preview column no longer offers a download action");
 assert.match(panelHtml,/aria-label="表格预览"/,"the right column renders extracted spreadsheets");
 assert.match(panelHtml,/ORD-001/);
 assert.match(panelHtml,/在(?:访达|文件夹)中显示/,"the panel offers Finder/Folder reveal like conversation previews");
 const browserPanelHtml=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(RecordAttachmentPreviewPanel,{client:{} as any,tabs:panelTabs,activeKey:'run:run-att-panel:attachments/销售.xlsx',onActivate:()=>{},onClose:()=>{}})));
 assert.doesNotMatch(browserPanelHtml,/在(?:访达|文件夹)中显示/,"browser-hosted Studio does not offer a Desktop reveal action without Tauri IPC");
 const truncatedPanelHtml=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(RecordAttachmentPreviewPanel,{client:{} as any,desktopCapability:true,tabs:[{...panelTabs[0]!,preview:{...panelTabs[0]!.preview!,truncated:true}}],activeKey:panelTabs[0]!.key,onActivate:()=>{},onClose:()=>{}})));
 assert.match(truncatedPanelHtml,/已截断/,"truncated document and markdown previews surface the cut-off in the attachment header");
 assert.doesNotMatch(panelHtml,/复制暂存路径/,"the staged-path copy button is removed from the preview actions");
 const css=readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css","utf8");
 assert.match(css,/\.record-attachment-preview-panel \.workspace-file-preview-header\{height:44px;min-height:44px\}/,"the attachment preview header matches the 44px conversation topbar");
 assert.match(css,/\.record-attachment-preview-panel \.workspace-file-preview-header>\.workspace-topbar-action\{margin-right:22px\}/,"the toggle keeps the same right offset after moving into the preview header");
 assert.match(css,/\.record-attachment-toggle:disabled\{/,"the attachment toggle greys out when disabled");
 assert.match(css,/\.workspace-record-detail-body \.call-summary-headline,\.workspace-record-detail-body \.run-summary-headline\{box-sizing:border-box;height:44px;min-height:44px/,"call and run detail top bands share the conversation topbar height");
 assert.match(css,/\.workspace-record-detail-column>header\{box-sizing:border-box;height:44px;min-height:44px/,"recovery center detail headers share the same height");
 assert.match(css,/\.workspace-record-detail-body \.call-summary-title dd,\.workspace-record-detail-body \.run-summary-title dd,\.workspace-record-detail-title\{font-size:var\(--studio-fs-xl\);font-weight:700;line-height:1\.4;letter-spacing:-\.25px;color:var\(--studio-n-9\)\}/,"call, run and recovery titles share the conversation topbar typography");
}],
  ["modern call detail unwraps JSON output, keeps stderr available, and gives ID/title/directory two columns", ()=>{
 const record={id:'call-2',kind:'call' as const,workspaceId:'w',conversationId:null,status:'completed',title:'预设讨论',workspaceLabel:'agentmesh',workspacePath:'/ws',createdAt:'2026-12-18T01:59:29Z',result:{stdout:JSON.stringify({schema_version:2,call_id:'call-2',status:'success',result_status:'accepted',exit_code:0,output:'## 结论\n\n- 保留 Agent'}),stderr:'',exitCode:0}};
 const modern={call:{title:'预设讨论',status:'success',cwd:'/Users/zz/project',created_at:'2026-12-18T01:59:29Z'},prompt:{text:'问题',truncated:false,size:2048},stderr:{text:'provider banner',truncated:false,size:1536}};
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:modern as any},onOpenConversation:()=>{}})));
 assert.match(html,/<h2>结论<\/h2>/,"Output 解包为 Markdown 渲染");
 assert.match(html,/<li>保留 Agent<\/li>/);
 assert.doesNotMatch(html,/schema_version/,"Output 解包后不展示 JSON 外壳");
 assert.match(html,/Prompt、Output 与 Stderr/);assert.match(html,/provider banner/,"成功调用也保留 Stderr 标签及内容");
 assert.match(html,/2\.0 KB · prompt\.md/);assert.match(html,/1\.5 KB · stderr\.txt/);
 assert.doesNotMatch(html,/wsc-run-brief-badge/,"未采纳 marker stays hidden when a call was not rejected");
  assert.match(html,/class="wsc-run-brief" aria-label="调用概览"/,"a call without a persisted summary still shows a metadata fallback overview");
 assert.match(html,/<dt>任务<\/dt><dd title="预设讨论">预设讨论<\/dd>/);
 assert.match(html,/<dt>过程<\/dt><dd title="未记录执行过程">未记录执行过程<\/dd>/);
 assert.match(html,/<dt>结果<\/dt><dd title="已完成，详见输出">已完成，详见输出<\/dd>/);
 assert.doesNotMatch(html,/<strong>概览<\/strong>/,"a call without a persisted summary keeps the overview in the summary card");
 assert.match(html,/aria-selected="true"[^>]*><strong>Prompt<\/strong>/,"Prompt remains the default Call tab without a summary");
 assert.match(html,/<dt>CLI 工具<\/dt><dd>—<\/dd>/,"modern call shows a dedicated CLI tool field");
 assert.match(html,/<dt>Call ID<\/dt>/);assert.match(html,/<dt>标题<\/dt>/);assert.match(html,/<dt>状态<\/dt>/);
 assert.ok(html.indexOf('<dt>标题</dt>')<html.indexOf('<dt>状态</dt>'),"状态排在标题之后");
 assert.match(html,/call-summary-more-list/,"更多信息以气泡列表展示");
 assert.match(html,/<dt>工作空间<\/dt><dd title="agentmesh">agentmesh<\/dd>/);
 assert.match(html,/<dt>执行目录<\/dt><dd title="\/Users\/zz\/project">\/Users\/zz\/project<\/dd>/);
}],
  ["activity records distinguish Call outcomes from worker exits in the list and details", () => {
  const call = {
    id: "call-failed", title: "资源忙", kind: "call" as const, workspaceId: "w", conversationId: null,
    status: "completed", outcome: { status: "failed", exitCode: null },
    result: { stdout: "", stderr: "provider diagnostics", exitCode: 1 },
  };
  const timeout = { ...call, id: "call-timeout", title: "等待超时", outcome: { status: "timeout", exitCode: null } };
  const missing = { ...call, id: "call-missing", title: "无产物", outcome: undefined };
  const stale = { ...call, id: "call-stale", title: "残留状态", outcome: { status: "running" }, status: "unknown" };
  const unstarted = { ...missing, id: "call-unstarted", title: "无法启动", status: "not_spawned", result: undefined };
  const starting = { ...unstarted, id: "call-starting", title: "启动中", status: "running", createdAt: "2026-12-25T12:00:00Z" };
  const unexpected = { ...call, id: "call-unexpected", title: "未知状态", outcome: { status: "completed" }, createdAt: "2026-12-25T12:00:00Z" };
  const render = (element: React.ReactElement) => renderToStaticMarkup(React.createElement(MantineProvider, {}, element));
  const list = render(React.createElement(WorkspaceActivityRecords, {
    client: {} as any, records: [call, timeout, missing, stale, unstarted, starting, unexpected], onOpenConversation() {},
  }));
  assert.match(list, /title="资源忙 · 失败"[^>]*><span[^>]*><span class="workspace-record-status-dot is-red"/);
  assert.match(list, /title="等待超时 · 已超时"[^>]*><span[^>]*><span class="workspace-record-status-dot is-red"/);
  assert.match(list, /title="无产物 · 结果未知"/);
  assert.match(list, /title="残留状态 · 结果未知"/);
  assert.match(list, /title="无法启动 · 未启动"/);
  assert.match(list, /title="启动中 · 启动中"[^>]*><span[^>]*><span class="workspace-record-status-dot is-blue"/);
  assert.match(list, /title="未知状态 · 结果未知"[^>]*><span[^>]*><span class="workspace-record-status-dot is-gray"/);

  const detail = (record: ActivityRecordView, modern: { call?: { status?: string; exit_code?: number | null; error_kind?: string; error_summary?: string } }) =>
    render(React.createElement(ActivityRecordDetail, {
      client: {} as any, record, state: { status: "ready", modern }, onOpenConversation() {},
    }));
  const html = detail(call, { call: { status: "failed", exit_code: null, error_kind: "adapter_error", error_summary: "invocation resource is busy" } });
  assert.match(html, /<dt>状态<\/dt><dd title="失败" data-tone="danger">失败/);
  assert.match(html, /<dt>Call 退出码<\/dt><dd title="未记录" data-tone="muted">未记录/);
  assert.match(html, /<dt>CLI Worker 状态<\/dt><dd title="已退出" data-tone="muted">已退出/);
  assert.match(html, /<dt>CLI Worker 退出码<\/dt><dd title="1" data-tone="danger">1/);
  assert.match(html, /<dt>错误<\/dt><dd title="Agent 调用失败 · invocation resource is busy" data-tone="danger">/);
  assert.equal((html.match(/<dt>错误<\/dt>/g) ?? []).length, 1, "one error field");
  assert.equal((html.match(/invocation resource is busy/g) ?? []).length, 4, "error text appears in its text and tooltip plus the fallback result");
  assert.match(html, /provider diagnostics/);
  assert.match(detail(timeout, { call: { status: "timed_out" } }), /<dt>状态<\/dt><dd title="已超时" data-tone="danger">/);
  assert.match(detail(timeout, { call: { error_kind: "timeout", error_summary: " 调用超时 " } }), /<dt>错误<\/dt><dd title="调用超时" data-tone="danger">/);
  const interrupted = { ...call, status: "unknown", result: { ...call.result, exitCode: 1, code: "WAITING_RECONCILE" } };
  assert.match(detail(interrupted, {}), /<dt>CLI 返回码<\/dt><dd title="1" data-tone="danger">/);
  assert.doesNotMatch(detail(interrupted, {}), /CLI Worker 退出码/);
  assert.match(detail(missing, {}), /<dt>状态<\/dt><dd title="结果未知" data-tone="muted">/);
  assert.doesNotMatch(detail(stale, { call: { status: "running" } }), /仍在执行/);
}],
  ["activity detail tolerates malformed modern Run stages", () => {
  const record = { id: "old", kind: "run" as const, workspaceId: "w", conversationId: null, status: "completed" };
  const render = (record: ActivityRecordView, state: React.ComponentProps<typeof ActivityRecordDetail>["state"]) =>
    renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ActivityRecordDetail, {
      client: {} as any, record, state, onOpenConversation() {},
    })));
  const html = render(record, {
    status: "ready", modern: { runStatus: { run_status: "success", stages: {} } } as any,
  });
  assert.match(html, /<dt>运行状态<\/dt><dd title="结果未知" data-tone="muted">/);
  assert.doesNotMatch(html, /阶段进度|产物（0）|事件（0）/);
  assert.match(html, /还没有可读取的产物清单/);
}],
  ["long stderr artifact content is shown in full without a frontend cutoff", ()=>{
 const record={id:'call-3',kind:'call' as const,workspaceId:'w',conversationId:null,status:'success',title:'长 stderr',createdAt:'2026-12-18T01:59:29Z'};
 const tail='STDERR_TAIL_MARKER_END';
 const modern={call:{title:'长 stderr',status:'success',cwd:'/Users/zz/project'},prompt:{text:'问题'},stderr:{text:'x'.repeat(70_000)+tail,truncated:false}};
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:modern as any},onOpenConversation:()=>{}})));
 assert.match(html,new RegExp(tail));
 assert.doesNotMatch(html,/内容已截断/);
 const many = Array.from({length:1205}, (_, index) => `line ${index + 1}`).join("\n");
 const manyHtml = renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:{call:{title:'大量日志',status:'success'},prompt:{text:'问题'},stderr:{text:many,truncated:false}} as any},onOpenConversation:()=>{}})));
 assert.match(manyHtml,/已显示前 1000 行，共 1205 行/);
 assert.match(manyHtml,/>展开全部<\/button>/);
 assert.doesNotMatch(manyHtml,/line 1001/);
}],
  ["output.md preserves business JSON fields instead of unwrapping them", ()=>{
 const record={id:'call-4',kind:'call' as const,workspaceId:'w',conversationId:null,status:'success',title:'业务输出',createdAt:'2026-12-18T01:59:29Z'};
 const payload={schema_version:2,call_id:'call-4',status:'success',result_status:'accepted',exit_code:0,output:'agent text',extra_field:'KEEP_ME'};
 const modern={call:{title:'业务输出',status:'success'},result:{stdout:JSON.stringify(payload)},output:{text:JSON.stringify(payload),truncated:false}};
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:modern as any},onOpenConversation:()=>{}})));
 assert.match(html,/extra_field/,"output.md 原样展示");
 assert.match(html,/KEEP_ME/);
}],
  ["modern record detail reads status.json and events.jsonl artifacts for runs", ()=>{
 const record={id:'run-1',kind:'run' as const,workspaceId:'w',conversationId:'c-1',status:'completed',createdAt:'2026-12-05T00:00:00Z'};
 const detail={runStatus:{run_status:'failed',title:'发版校验',current_stage:'review',stages:['plan','execute','review'],stage_status:{plan:'completed',execute:'completed',review:'failed'},stage_timing:{plan:{duration_ms:1200,attempt_count:1},review:{duration_ms:61000,attempt_count:2}},stage_assignments:{plan:['claude-code'],review:['codex-cli']},created_at:'2026-12-05T00:00:00Z',updated_at:'2026-12-05T00:01:00Z',user_gate:true,usage_summary:{recorded_attempts:2,measured_attempts:2,input_total:1200,output_total:75,input_coverage:'complete',output_coverage:'complete'}},
  artifacts:[{key:'plan-result',name:'plan-result',path:'plan-result.md',kind:'markdown',stage:'plan',agent:'claude-code'}],
  events:[{event:'stage.failed',timestamp:'2026-12-05T00:01:00Z',stage:'review',agent:'codex-cli'},{event:'stage.completed',timestamp:'2026-12-05T00:00:30Z',stage:'execute',agent:'claude-code'}]};
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:detail as any},onOpenConversation:()=>{}})));
 assert.match(html,/关联会话/);assert.match(html,/运行状态/);assert.match(html,/失败/);assert.match(html,/审查/);
 assert.match(html,/尝试<\/em>2 次/);assert.match(html,/1分01秒/);assert.match(html,/用户门禁/);assert.match(html,/启用/);
 assert.match(html,/<div><dt>更新<\/dt><dd>2026-12-05 \d\d:\d\d:\d\d<\/dd><\/div><div class="is-duration"><dt>耗时<\/dt><dd>1分00秒<\/dd><\/div><div><dt>输入<\/dt><dd title="1,200">1\.2K Token<\/dd>/,"run overview shows elapsed time between update time and tokens");
 assert.match(html,/<dt>输出<\/dt><dd title="75">75 Token<\/dd>/);
 assert.match(html,/产物（1）/);assert.match(html,/plan-result/);assert.match(html,/读取产物/);
 assert.match(html,/stage\.failed/);assert.match(html,/codex-cli/);
}],
  ["modern Run status and release verdict are independent of its creation worker", () => {
  const record = {
    id: "run-active", kind: "run" as const, workspaceId: "w", conversationId: null, status: "completed",
    result: { stdout: "", stderr: "", exitCode: 0 },
  };
  const render = (release_verdict: { value?: string | null; diagnostic?: string }) =>
    renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ActivityRecordDetail, {
      client: {} as any, record, state: { status: "ready", modern: { runStatus: {
        run_status: "awaiting_current", stages: ["plan", "review"], stage_status: { plan: "completed", review: "needs_decision", extra: "completed" }, release_verdict,
      } } }, onOpenConversation() {},
    })));
  const html = render({ value: "needs_decision" });
  assert.match(html, /<dt>运行状态<\/dt><dd title="等待决策" data-tone="warning">/);
  assert.match(html, /<dt>阶段进度<\/dt><dd title="1\/2" data-tone="warning">/);
  assert.match(html, /<dt>CLI Worker 状态<\/dt><dd title="已退出" data-tone="muted">/);
  assert.match(html, /<dt>发布结论<\/dt><dd title="需要决策" data-tone="warning">/);
  assert.match(render({ value: "ready" }), /<dt>发布结论<\/dt><dd title="可发布" data-tone="success">/);
  assert.match(render({ value: null, diagnostic: "unreadable verdict" }), /<dt>发布结论<\/dt><dd title="无效结论" data-tone="danger">/);
  const repeated = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ActivityRecordDetail, {
    client: {} as any, record, state: { status: "ready", modern: { runStatus: {
      run_status: "running", stages: ["review", "review"], stage_nodes: [{ id: "review", type: "review", occurrence: 1 }, { id: "review_2", type: "review", occurrence: 2 }],
      stage_status: { review: "completed", review_2: "planned" },
    } } }, onOpenConversation() {},
  })));
  assert.match(repeated, /<dt>阶段进度<\/dt><dd title="1\/2" data-tone="warning">/, "repeated stages count each stage node separately");
  assert.equal((repeated.match(/class="wsc-stage-flow-node/g) ?? []).length, 2);
  assert.doesNotMatch(repeated, /run-facts-members|wsc-stage-participants|wsc-stage-members/, "runs without stage assignments omit the member row");
}],
  ["modern Run detail uses a Call-style summary, compact stages, grouped artifacts, and collapsible logs", ()=>{
 const record={id:'run-ui',kind:'run' as const,workspaceId:'w',conversationId:'c-1',status:'completed',title:'全部未提交改动审查',workspaceLabel:'agentmesh',workspacePath:'/ws',createdAt:'2026-12-28T06:11:48Z',result:{stdout:'run stdout',stderr:'run failed detail',exitCode:0}};
 const detail={
  runStatus:{run_status:'failed',title:'全部未提交改动审查',workflow:'w-9d94d0db',stages:['review','decide'],stage_status:{review:'completed',decide:'failed'},stage_timing:{review:{duration_ms:377000,attempt_count:1,started_at:'2026-12-28T06:11:51Z',completed_at:'2026-12-28T06:18:09Z'},decide:{duration_ms:0,attempt_count:1,started_at:'2026-12-28T06:22:28Z',completed_at:'2026-12-28T06:22:28Z'}},stage_assignments:{review:['a-978c3779','a-ec0466d8'],decide:['current']},stage_attempts:{review:[{lane_id:'review:a-978c3779',primary_agent:'a-978c3779',actual_agent:'a-978c3779',attempt:1,status:'completed',started_at:'2026-12-28T06:11:51.906Z',completed_at:'2026-12-28T06:14:32.079Z',exit_code:0,usage:{input_total:2693267,output_total:0}}],decide:[]},user_gate:false,release_verdict:{value:null,diagnostic:'none'},created_at:'2026-12-28T06:11:48Z',updated_at:'2026-12-28T06:22:28Z',usage_summary:{recorded_attempts:2,measured_attempts:2,input_total:5873450,output_total:6559,input_coverage:'complete',output_coverage:'complete'}},
  artifacts:[
   {key:'assignment',name:'assignment',path:'assignment.toml',kind:'assignment',stage:'run'},
   {key:'decision',name:'decision',path:'decision.md',kind:'markdown',stage:'decide',agent:'current'},
   {key:'findings',name:'findings',path:'findings.md',kind:'markdown',stage:'review'},
   {key:'review_a',name:'review_a-978c3779',path:'reviews/a.md',kind:'review-output',stage:'review',agent:'a-978c3779'},
   {key:'request',name:'request',path:'request.md',kind:'request',stage:'run'},
   {key:'status',name:'status',path:'status.json',kind:'status',stage:'run'},
  ],
  events:[{event:'stage.failed',timestamp:'2026-12-28T06:22:28Z',stage:'decide',agent:'current'}],
 };
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:detail as any},onOpenConversation:()=>{}})));
 assert.match(html,/class="run-summary"/);
 assert.doesNotMatch(html,/run-summary-identity/);
 const moreList=html.match(/class="call-summary-more-list"[\s\S]*?<\/dl>/)?.[0]??"";
 assert.match(moreList,/<dt>Run ID<\/dt><dd title="run-ui" class="is-nowrap">run-ui<\/dd>/);
 assert.match(moreList,/<dt>工作流 ID<\/dt><dd title="w-9d94d0db">w-9d94d0db<\/dd>/);
 const detailSource=readFileSync("apps/studio-web/src/features/workspaces/WorkspaceActivityRecords.tsx","utf8");
 assert.match(detailSource,/\["工作流名称", formatWorkflowDisplayName\(status\?\.workflow, workflowNames\)\]/,"workflow name is a separate more-info field");
 assert.match(detailSource,/event\.agent \? ` · \$\{formatAgentDisplayName\(event\.agent, agentLabels\)\}`/,"run log events resolve agent names");
 assert.match(detailSource,/artifactCaption\(item, agentLabels\), state\?\.path/,"artifact drawer captions resolve agent names");
 assert.match(moreList,/<dt>运行状态<\/dt><dd title="失败" data-tone="danger">失败<\/dd>/);
 assert.match(html,/<dt>阶段进度<\/dt><dd title="1\/2" data-tone="danger">/);
 assert.match(html,/<dt>当前阶段<\/dt><dd title="决策">决策<\/dd>/);
 assert.match(html,/<dt>下一阶段<\/dt><dd title="无" data-tone="muted">无<\/dd>/);
 assert.match(html,/class="run-facts-row run-facts-meta"/);
 const memberRow=html.match(/<dl class="run-facts-row run-facts-members">[\s\S]*?<\/dl>/)?.[0]??"";
 assert.match(memberRow,/<dt>成员<\/dt>/,"run overview lists participating members");
 assert.match(memberRow,/<span class="run-participant" title="current（入口 Agent）">主 Agent<\/span><span class="run-participant" title="a-978c3779">a-978c3779<\/span><span class="run-participant" title="a-ec0466d8">a-ec0466d8<\/span>/,"main agent sits first and assigned workers follow");
 assert.match(detailSource,/label: formatAgentLabel\(id, labels\), title: formatAgentDisplayName\(id, labels\)/,"run member chips omit visible agent ids while keeping them in tooltips");
 assert.match(html,/<dt>耗时<\/dt><dd>10分40秒<\/dd>/,"run overview derives elapsed time from created and updated timestamps");
 const dedupDetail = { runStatus: {
  run_status: 'completed', stages: ['review', 'decide'],
  stage_nodes: [{ id: 'review', type: 'review', occurrence: 1 }, { id: 'decide', type: 'decide', occurrence: 1 }],
  stage_assignments: { review: ['a-primary'], decide: ['current'] },
  stage_attempts: { review: [
   { lane_id: 'review:a-primary', primary_agent: 'a-primary', actual_agent: 'a-primary' },
   { lane_id: 'review:a-primary', primary_agent: 'a-primary', actual_agent: 'a-fallback' },
   { lane_id: 'review:stage-summary', primary_agent: 'a-summary' },
   { lane_id: 'review:synthesis', primary_agent: 'a-synth' },
  ], decide: [] },
} };
 const memberDedup = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ActivityRecordDetail, {
  client: {} as any, record, state: { status: 'ready', modern: dedupDetail as any }, onOpenConversation: () => {},
 })));
 const dedupRow=memberDedup.match(/<dl class="run-facts-row run-facts-members">[\s\S]*?<\/dl>/)?.[0]??"";
 assert.equal((dedupRow.match(/title="a-primary"/g)??[]).length,1,"repeated attempts do not duplicate a member");
 assert.match(dedupRow,/title="a-fallback"/,"actual fallback participant is included");
 assert.match(dedupRow,/<span class="run-participant" title="current（入口 Agent）">主 Agent<\/span>/,"main agent remains first");
 assert.doesNotMatch(dedupRow,/a-summary|a-synth/,"internal summary lanes are excluded from members");
 assert.match(html,/<dt>工作空间<\/dt><dd title="agentmesh">agentmesh<\/dd>/);
 assert.match(html,/<dt>执行目录<\/dt><dd title="\/ws">\/ws<\/dd>/);
 assert.match(html,/class="run-stage-attempt"/);
 assert.match(html,/<span class="wsc-stage-summary-agent">a-978c3779<\/span><div class="run-stage-attempt">/);
 assert.match(html,/退出码 0/);assert.match(html,/输入 2\.7M Token\u00a0\u00a0输出 0 Token/);
 assert.doesNotMatch(html,/尝试<\/em>1 次/,"single-attempt detail omits the duplicate attempt count");
 assert.doesNotMatch(html,/执行方<\/em>/);
 assert.doesNotMatch(html,/wsc-stage-participants/,"stage detail no longer repeats a participant chip row above the task");
 const reviewMembers=html.match(/class="wsc-stage-detail"[^>]*data-stage-id="review"[\s\S]*?<section class="wsc-stage-section wsc-stage-members">[\s\S]*?<\/section>/)?.[0]??"";
 assert.match(reviewMembers,/<h4>成员<\/h4><span>2 个成员<\/span>/,"stage members section uses the member label");
 assert.match(reviewMembers,/<button[^>]*role="tab"[^>]*aria-selected="true"[^>]*><span>a-978c3779<\/span><\/button>/,"attempt-only stage lists its executor as a member tab");
 const decideMembers=html.match(/class="wsc-stage-detail"[^>]*data-stage-id="decide"[\s\S]*?<section class="wsc-stage-section wsc-stage-members">[\s\S]*?<\/section>/)?.[0]??"";
 assert.match(decideMembers,/<h4>成员<\/h4><span>1 个成员<\/span><\/div><div class="wsc-stage-members-list"><div class="wsc-stage-member-tabs" role="tablist" aria-label="成员"/,"stages without cards still list their assigned member as a tab");
 assert.match(decideMembers,/<button[^>]*role="tab"[^>]*aria-selected="true"[^>]*><span>主 Agent<\/span><\/button>/,"assigned members outside cards keep the main Agent label");
 assert.match(decideMembers,/<div class="wsc-stage-member-panel" role="tabpanel"[^>]*><div class="wsc-stage-summary is-member"><div class="wsc-stage-summary-head"><span class="wsc-stage-summary-agent">主 Agent<\/span><\/div><dl class="wsc-stage-summary-rows"><div><dt>任务<\/dt><dd>汇总结论并给出最终决定<\/dd><\/div><div><dt>过程<\/dt><dd>尝试 1 次，耗时 0秒<\/dd><\/div><div><dt>结果<\/dt><dd>未产出：失败<\/dd><\/div><\/dl>/,"assigned members without attempts render the same task/process/outcome card from available stage facts");
 assert.match(html,/class="wsc-stage-detail-aside"[\s\S]*?class="wsc-stage-detail-time"[^>]*>时间 \d\d:\d\d:\d\d – \d\d:\d\d:\d\d<\/span>/,"stage time range sits in the detail header");
 assert.match(html,/class="wsc-stage-detail-head">(?:(?!<\/div><\/div>)[\s\S])*class="wsc-stage-detail-time"/,"stage time range is inside the stage detail head");
 assert.match(html,/class="wsc-stage-detail-duration">耗时 [^<]+<\/span>/,"stage duration is labelled in the detail header");
 assert.doesNotMatch(html,/时间<\/em>/,"stage meta row no longer repeats the time range");
 assert.match(html,/<button[^>]*class="wsc-stage-artifact-card"[^>]*title="查看产物 findings\.md"[^>]*aria-haspopup="dialog"/,"stage artifact cards open the drawer");
 assert.match(html,/<button[^>]*class="wsc-stage-artifact-card"[^>]*title="查看产物 findings\.md"[^>]*>[\s\S]*?findings[\s\S]*?<\/button>/);
 assert.match(html,/class="wsc-stage-artifact-list"/);
 assert.match(html,/<h4>产物<\/h4><span>2 个<\/span>[\s\S]*?class="wsc-stage-artifact-list"/);
 assert.match(html,/<dd class="wsc-stage-detail-purpose">独立审查产物并汇总问题<\/dd>/,"stage detail explains what the review node does");
 assert.match(html,/<dd class="wsc-stage-detail-purpose">汇总结论并给出最终决定<\/dd>/,"stage detail explains what the decide node does");
 assert.match(html,/<h4>事件<\/h4><span>1 条<\/span>/,"stage events render as an always-visible section with its count");
 assert.doesNotMatch(html,/执行记录/,"无摘要的执行尝试直接以卡片展示，不再折叠成执行记录");
 assert.match(html,/class="wsc-stage-flow-meta"[^>]*>2 个产物<\/span>/);
 assert.doesNotMatch(html,/2 个执行方 · 1 次尝试/,"flow cards omit routine executor and attempt metadata");
 assert.match(html,/class="wsc-stage-section-head"><h4>成员<\/h4><span>2 个成员<\/span><\/div>/,"attempt-only stage keeps its member count in the members section header");
 const reviewPanelStart = html.lastIndexOf('data-stage-id="review"'), reviewPanelEnd = html.indexOf('data-stage-id="decide"', reviewPanelStart);
 assert.doesNotMatch(html.slice(reviewPanelStart, reviewPanelEnd > reviewPanelStart ? reviewPanelEnd : undefined),/class="run-stage-meta wsc-stage-meta-line"/,"single-attempt member cards omit the extra meta divider row");
 assert.ok(html.indexOf('<h4>产物</h4>')<html.indexOf('<h4>事件</h4>'),"stage artifacts come before stage events");
 assert.match(html,/<div class="wsc-stage-summary is-attempt">/,"无摘要的执行尝试也以同样的模块卡片展示");
 assert.doesNotMatch(html,/wsc-stage-artifact-preview/,"stage artifacts no longer render inline previews");
 assert.match(html,/<button[^>]*aria-selected="true"[^>]*data-stage-id="review"/);
 assert.match(html,/<button[^>]*aria-selected="false"[^>]*data-stage-id="decide"/);
 assert.match(html,/class="wsc-stage-flow-link" data-link="done"/);
 assert.equal((html.match(/class="wsc-stage-detail"/g)??[]).length,2);
 assert.match(html,/<dt>输入<\/dt><dd title="5,873,450">5\.9M Token<\/dd>/);assert.match(html,/<dt>输出<\/dt><dd title="6,559">6\.6K Token<\/dd>/);
 assert.match(html,/class="wsc-stage-flow"/);
 assert.equal((html.match(/class="wsc-stage-flow-node/g)??[]).length,2);
 assert.match(html,/class="run-artifact-browser"/);
 const topTablist=html.match(/<div class="workspace-record-artifact-tabs run-section-tabs"[^>]*>([\s\S]*?)<\/div>/)?.[1]??"";
 assert.match(topTablist,/aria-selected="true"[^>]*><strong>运行<\/strong><small>1\/2<\/small>/);
 assert.match(topTablist,/aria-selected="false"[^>]*><strong>产物（6）<\/strong>/);
 assert.match(topTablist,/aria-selected="false"[^>]*><strong>日志<\/strong>/);
 assert.ok(topTablist.indexOf("<strong>运行<\/strong>")<topTablist.indexOf("<strong>产物（6）<\/strong>"),"run tab comes before artifacts");
 assert.deepEqual([...html.matchAll(/class="run-section-panel"([^>]*)>/g)].map(match=>/hidden/.test(match[1]??"")),[false,true,true],"stages tab is active and artifacts/logs start hidden");
 assert.match(html,/class="run-artifact-group-label">主要结果<\/div>/);
 assert.match(html,/class="run-artifact-group-label">审查记录<\/div>/);
 assert.match(html,/class="run-artifact-group-label">任务输入<\/div>/);
 assert.match(html,/class="run-artifact-group-label">运行信息<\/div>/);
 const artifactNav=html.match(/<div class="run-artifact-nav"[^>]*>[\s\S]*?<\/div><div class="run-artifact-preview"/)?.[0]??"";
 const activeArtifact=artifactNav.match(/<button[^>]*aria-selected="true"[^>]*>[\s\S]*?<\/button>/)?.[0]??"";
 assert.match(activeArtifact,/findings/,"main findings artifact is selected by default");
 assert.match(html,/<strong>日志<\/strong>/);assert.match(html,/标准输出 stdout/);assert.match(html,/错误输出 stderr/);
 const bodies=[...html.matchAll(/class="run-disclosure-body"([^>]*)>/g)].map(match=>match[1]??"");
 assert.equal(bodies.length,3,"three run log disclosures; stage events stay flat without a toggle");
 for (const body of bodies) assert.doesNotMatch(body,/hidden/,"stage execution details and logs expand by default");
 assert.doesNotMatch(html,/run-disclosure-toggle[^>]*>[\s\S]*?阶段事件/,"stage events no longer use a collapse toggle");
 assert.match(html,/<h4>事件<\/h4><span>0 条<\/span>[\s\S]*?<div class="wsc-stage-empty-note">暂无阶段事件<\/div>/,"stages without events still list the events section with an empty note");
}],
  ["stage nodes carry a short plain-language purpose, including repeated stages", ()=>{
 assert.equal(workflowStageDescription("plan"),"明确实施步骤与验收口径");
 assert.equal(workflowStageDescription("verify",1),"进行功能与回归验证，记录结果与残余风险");
 assert.equal(workflowStageDescription("verify",2),"针对审查问题的回归验证");
 assert.equal(workflowStageDescription("review_2",2),"复审修复结果并给出结论");
 assert.equal(workflowStageDescription("archive"),"整理归档清单与校验信息");
 assert.equal(workflowStageDescription("custom"),"");
}],
  ["stage overview distinguishes synthesized results, member fallbacks and attempt-only members", ()=>{
 const record={id:'run-stage-hierarchy',kind:'run' as const,workspaceId:'w',conversationId:null,status:'completed',title:'阶段层级',workspaceLabel:'agentmesh',workspacePath:'/ws',createdAt:'2026-12-29T02:00:00Z',result:{stdout:'',stderr:'',exitCode:0}};
 const renderRun=(runStatus:any)=>renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:{runStatus,artifacts:[],events:[]} as any},onOpenConversation:()=>{}})));
 const base={run_status:'completed',title:'阶段层级',workflow:'w-9d94d0db',stages:['review'],stage_nodes:[{id:'review',type:'review',occurrence:1}],stage_status:{review:'completed'},stage_assignments:{review:['a-1']},stage_attempts:{review:[]}};
 const member={version:1,task:'审查改动',outcome:'发现 1 个问题',process:'核对 diff',source:'stage',generated_at:'2026-12-29T02:01:00Z',source_ref:'reviews/a-1.md',node_id:'review',agent_id:'a-1'};
 const fallback=renderRun({...base,stage_summaries:{review:[member]}});
 assert.doesNotMatch(fallback,/<h4>阶段汇总<\/h4>|<h4>阶段概览<\/h4>|wsc-stage-overview/,"stage detail no longer renders an aggregate heading row");
 assert.match(fallback,/<h4>成员<\/h4><span>1 个成员<\/span>/);
 assert.match(fallback,/<div class="wsc-stage-member-tabs" role="tablist" aria-label="成员" aria-orientation="horizontal"><button[^>]*role="tab"[^>]*aria-selected="true"[^>]*><span>a-1<\/span><\/button><\/div>/,"a single member keeps the member tab strip");
 assert.match(fallback,/<div class="wsc-stage-member-panel" role="tabpanel"[^>]*><div class="wsc-stage-summary">/,"single member renders in its tab panel");
 assert.match(fallback,/<dd class="wsc-stage-detail-result">发现 1 个问题<\/dd>/);
 const decideSummary={version:1,task:'裁决改动',outcome:'通过',process:'复核结论',source:'stage',generated_at:'2026-12-29T02:03:00Z',source_ref:'decision.md',node_id:'decide',agent_id:'current'};
 const decide=renderRun({...base,stages:['decide'],stage_nodes:[{id:'decide',type:'decide',occurrence:1}],stage_status:{decide:'completed'},stage_assignments:{decide:['current']},stage_attempts:{decide:[]},stage_summaries:{decide:[decideSummary]}});
 assert.match(decide,/<button[^>]*role="tab"[^>]*aria-selected="true"[^>]*><span>主 Agent<\/span><\/button>/,"current shows as the main Agent in member tabs");
 assert.match(decide,/<span class="wsc-stage-summary-agent">主 Agent<\/span>/,"current member card uses the main Agent label");
 const retry=renderRun({...base,stage_assignments:{review:['a-retry']},stage_attempts:{review:[
  {lane_id:'review:a-retry',primary_agent:'a-retry',actual_agent:'a-retry',attempt:1,status:'failed',exit_code:1},
  {lane_id:'review:a-retry',primary_agent:'a-retry',actual_agent:'a-retry',attempt:2,status:'completed',exit_code:0},
 ]}});
 assert.doesNotMatch(retry,/<h4>阶段汇总<\/h4>|<h4>阶段概览<\/h4>|wsc-stage-overview/);
 assert.match(retry,/<h4>成员<\/h4><span>1 个成员<\/span>/,"retry attempts keep the member header without inflating the member count");
 assert.equal((retry.match(/class="wsc-stage-summary is-attempt"/g)??[]).length,2);
 assert.match(retry,/class="wsc-stage-member-tabs"[^>]*role="tablist"|role="tablist"[^>]*class="wsc-stage-member-tabs"/,"retry attempts are switchable member tabs");
 assert.match(retry,/>a-retry · 第 1 次<\/span>/);
 assert.match(retry,/>a-retry · 第 2 次<\/span>/);
 const running=renderRun({...base,run_status:'running',stage_status:{review:'running'},stage_assignments:{review:['a-978c3779','a-ec0466d8']},stage_attempts:{review:[
  {lane_id:'review:a-978c3779',primary_agent:'a-978c3779',actual_agent:'a-978c3779',attempt:1,status:'running',started_at:'2026-12-29T02:01:00Z'},
 ]}});
 assert.match(running,/<h4>成员<\/h4><span>2 个成员<\/span>/);
 assert.match(running,/<button[^>]*role="tab"[^>]*aria-selected="true"[^>]*><span>a-978c3779<\/span><\/button>/);
 assert.match(running,/<button[^>]*role="tab"[^>]*aria-selected="false"[^>]*><span>a-ec0466d8<\/span><\/button>/,"assigned member without an attempt stays listed while the stage is running");
 assert.match(running,/data-status="pending"[^>]*><span>a-ec0466d8<\/span>/);
 assert.match(running,/<span class="wsc-stage-summary-agent">a-ec0466d8<\/span>/);
 assert.match(running,/<div><dt>过程<\/dt><dd>尚未开始<\/dd><\/div>/);
 const direct=renderRun({...base,stage_assignments:{review:[]},stage_results:{review:{version:1,task:'汇总审查',outcome:'阶段已完成',process:'综合成员结果',source:'stage',generated_at:'2026-12-29T02:02:00Z',source_ref:'outputs/review/stage-summary.md',node_id:'review'}}});
 assert.doesNotMatch(direct,/<h4>阶段汇总<\/h4>|<h4>阶段概览<\/h4>|wsc-stage-overview/);
 assert.doesNotMatch(direct,/wsc-stage-members|wsc-stage-summary-list/,"stages without member cards hide the member group");
 const empty=renderRun({...base,stage_assignments:{review:[]}});
 assert.doesNotMatch(empty,/<h4>阶段汇总<\/h4>|<h4>阶段概览<\/h4>|wsc-stage-overview/);
 assert.doesNotMatch(empty,/wsc-stage-members|wsc-stage-summary-list/);
 assert.match(empty,/<h4>产物<\/h4><span>0 个<\/span><\/div><div class="wsc-stage-empty-note">暂无阶段产物<\/div>/,"stages without artifacts still list the artifacts section with an empty note");
 assert.match(empty,/<h4>事件<\/h4><span>0 条<\/span>[\s\S]*?<div class="wsc-stage-empty-note">暂无阶段事件<\/div>/,"stages without events still list the events section with an empty note");
}],
  ["stage detail prefers persisted stage summaries and falls back to the static purpose", ()=>{
 const record={id:'run-stage-summaries',kind:'run' as const,workspaceId:'w',conversationId:null,status:'completed',title:'阶段摘要展示',workspaceLabel:'agentmesh',workspacePath:'/ws',createdAt:'2026-12-29T02:00:00Z',result:{stdout:'',stderr:'',exitCode:0}};
 const summary=(agent_id:string,outcome:string,process:string)=>({version:1,task:'审查改动',outcome,process,source:'stage',generated_at:'2026-12-29T02:01:00Z',source_ref:`reviews/${agent_id}.md`,node_id:'review',agent_id});
 const detail={
  runStatus:{run_status:'completed',title:'阶段摘要展示',workflow:'w-f43236a0',stages:['review','decide'],stage_nodes:[{id:'review',type:'review',occurrence:1},{id:'decide',type:'decide',occurrence:1}],
   stage_status:{review:'completed',decide:'completed'},stage_assignments:{review:['a-978c3779','a-ec0466d8'],decide:['current']},stage_attempts:{review:[],decide:[]},
   stage_summaries:{review:[summary('a-978c3779','发现 2 个问题','核对 diff'),summary('a-ec0466d8','无阻塞问题','运行测试')]},
   stage_results:{review:{version:1,task:'汇总审查',outcome:'两位成员均确认存在需修正问题',process:'综合成员结果',source:'stage',generated_at:'2026-12-29T02:02:00Z',source_ref:'outputs/review/stage-summary.md',node_id:'review',agent_id:'a-978c3779'}},
  },
  artifacts:[
   {key:'findings',name:'findings',path:'findings.md',kind:'markdown',stage:'review'},
   {key:'decision',name:'decision',path:'decision.md',kind:'markdown',stage:'decide'},
  ],
  events:[],
 };
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:detail as any},onOpenConversation:()=>{}})));
 assert.match(html,/<dl class="wsc-stage-detail-brief"><div><dt>任务<\/dt>/,"stage detail starts directly with the task, process and result rows");
 assert.doesNotMatch(html,/<h4>阶段汇总<\/h4>|<h4>阶段概览<\/h4>|wsc-stage-overview/,"stage detail no longer renders an aggregate heading row");
 assert.match(html,/<section class="wsc-stage-section wsc-stage-members"><div class="wsc-stage-section-head"><h4>成员<\/h4><span>2 个成员<\/span><\/div><div class="wsc-stage-members-list"><div class="wsc-stage-member-tabs" role="tablist" aria-label="成员" aria-orientation="horizontal">/,"member cards sit under a labeled group with switchable member tabs");
 const memberTabsHtml=html.match(/<div class="wsc-stage-member-tabs"[\s\S]*?<\/div><div class="wsc-stage-summary-list">/)?.[0]??"";
 assert.equal((memberTabsHtml.match(/role="tab"/g)??[]).length,2,"each member gets a tab");
 assert.match(memberTabsHtml,/<button[^>]*role="tab"[^>]*aria-selected="true"[^>]*><span>a-978c3779<\/span><\/button><button[^>]*role="tab"[^>]*aria-selected="false"[^>]*><span>a-ec0466d8<\/span><\/button>/,"member tabs show compact labels and default to the first member");
 assert.match(html,/<div class="wsc-stage-member-panel" role="tabpanel"[^>]*>.*?<div class="wsc-stage-summary">/,"selected member renders in its own panel");
 assert.match(html,/<div class="wsc-stage-member-panel" role="tabpanel"[^>]*hidden=""/,"inactive member panels start hidden");
 assert.equal((html.match(/<h4>成员<\/h4>/g)??[]).length,2,"every stage with member data renders the member group");
 assert.ok(html.indexOf('<dl class="wsc-stage-detail-brief">') < html.indexOf('<h4>成员</h4>') && html.indexOf('<h4>成员</h4>') < html.indexOf('class="wsc-stage-summary-list"'),"member group follows the stage aggregate");
 assert.match(html,/class="wsc-stage-summary-list"/);
 assert.match(html,/<span class="wsc-stage-summary-agent">a-978c3779<\/span>/);
 assert.match(html,/<span class="wsc-stage-summary-agent">a-ec0466d8<\/span>/);
 assert.match(html,/<dl class="wsc-stage-summary-rows"><div><dt>任务<\/dt><dd>审查改动<\/dd><\/div><div><dt>过程<\/dt><dd>核对 diff<\/dd><\/div><div><dt>结果<\/dt><dd>发现 2 个问题<\/dd><\/div><\/dl>/);
 assert.doesNotMatch(html,/wsc-stage-summary-toggle|wsc-stage-summary-caret/,"stage summary cards stay expanded without a collapse toggle");
 assert.match(html,/<dt>结果<\/dt><dd>无阻塞问题<\/dd>/);
 assert.match(html,/<dd class="wsc-stage-detail-purpose">汇总结论并给出最终决定<\/dd>/,"decide without a persisted summary keeps the static purpose");
 assert.match(html,/<dd class="wsc-stage-detail-purpose">独立审查产物并汇总问题<\/dd>/,"stage node purpose stays visible above member summaries");
 assert.match(html,/<dl class="wsc-stage-detail-brief"><div><dt>任务<\/dt><dd class="wsc-stage-detail-purpose">独立审查产物并汇总问题<\/dd><\/div><div><dt>过程<\/dt><dd class="wsc-stage-detail-process">综合成员结果<\/dd><\/div><div><dt>结果<\/dt><dd class="wsc-stage-detail-result">两位成员均确认存在需修正问题<\/dd><\/div><\/dl>/,"stage brief shows task, process and synthesized stage result");
 assert.ok(html.indexOf('独立审查产物并汇总问题') < html.indexOf('class="wsc-stage-summary-list"'),"stage purpose comes before member task cards");
 assert.equal((html.match(/独立审查产物并汇总问题/g)??[]).length,1,"stage purpose is shown once above member task cards");
 assert.ok(html.indexOf('class="wsc-stage-detail-result"') < html.indexOf('class="wsc-stage-summary-list"'),"stage result comes before member task cards");
 assert.equal((html.match(/class="wsc-stage-detail-result"/g)??[]).length,2,"every stage shows a result row in its brief");
 assert.match(html,/<dd class="wsc-stage-detail-result">已完成，详见阶段产物<\/dd>/,"decide without persisted results falls back to the stage outcome");
 const stageBrief=html.match(/<dl class="wsc-stage-detail-brief">[\s\S]*?<\/dl>/)?.[0]??"";
 assert.doesNotMatch(stageBrief,/发现 2 个问题|无阻塞问题/,"stage brief uses the synthesized stage result instead of repeating member outcomes");
 const css=readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css","utf8");
 assert.match(css,/\.wsc-stage-members-names\{[^}]*flex-wrap:wrap/,"member names wrap inside the members section");
 assert.match(css,/\.wsc-stage-member-tab\[data-tone="success"\]\{[^}]*background:#F6FBF8/,"successful member tabs use a green status surface");
 assert.match(css,/\.wsc-stage-member-tab\[data-tone="danger"\]\{[^}]*background:#FFF6F8/,"failed member tabs use a red status surface");
 assert.match(css,/\.wsc-stage-member-tab\[data-tone="success"\]::before\{[^}]*background:#4A8A63/,"member tabs carry a status dot");
 assert.match(css,/\.wsc-stage-summary-rows dd\{[^}]*font-size:12px/,"stage summary rows use compact type");
 assert.match(css,/\.workspace-record-artifact-empty\{[^}]*align-items:center[^}]*justify-content:center[^}]*flex:1/,"empty artifact tab text is centered in the panel");
 assert.match(css,/\.wsc-stage-summary\{[^}]*border:1px solid #ECECF3[^}]*background:#FAFAFC/,"each stage summary card has its own surface");
 assert.match(css,/\.wsc-stage-summary-head\{[^}]*border-bottom:1px solid #F0F0F5/,"stage summary header is separated from its rows");
 assert.match(css,/\.wsc-stage-summary-agent\{[^}]*display:inline-flex[^}]*align-items:center/,"stage summary agent has a leading marker");
 assert.doesNotMatch(css,/\.wsc-stage-overview|\.wsc-stage-overview-head/,"removed stage aggregate heading styles");
 assert.match(css,/\.wsc-stage-detail-brief dt\{[^}]*width:2\.5em/,"stage brief labels stay compact");
 assert.doesNotMatch(css,/\.wsc-stage-detail-brief \.wsc-stage-detail-result\{[^}]*font-weight:600/,"stage result stays at normal text weight");
 assert.match(css,/\.wsc-stage-members-list\{min-width:0\}/,"member list has no extra wrapper spacing");
 assert.match(css,/\.wsc-stage-member-tabs\{[^}]*flex-wrap:wrap/,"member tabs wrap when there are many members");
 assert.match(css,/\.wsc-stage-member-tab\.is-active\{[^}]*background:#F3F0FF/,"active member tab uses the selected surface");
 assert.match(css,/\.wsc-stage-member-panel\[hidden\]\{display:none\}/,"inactive member panels are hidden");
 assert.match(css,/\.wsc-stage-meta-line\+\.wsc-stage-section\{border-top:0\}/,"stage sections keep a single divider after the meta row");
 assert.doesNotMatch(css,/\.wsc-stage-members-list\{[^}]*padding-left|\.wsc-stage-members-list\{[^}]*border-left/,"member cards align with the stage content without indentation or a guide rail");
 assert.doesNotMatch(css,/\.wsc-stage-summary-toggle|\.wsc-stage-summary-caret|\.wsc-stage-summary\.is-collapsed/,"removed stage summary collapse styles");
 assert.match(css,/\.call-summary-more\{position:relative\}/);
 assert.match(css,/\.call-summary-more-popover\{[^}]*left:auto;right:0/);
 assert.doesNotMatch(css,/\.call-summary-more-popover\{[^}]*max-width:100%/);
 assert.match(css,/\.call-summary-more-slot\{[^}]*margin-left:auto/);
 assert.match(css,/\.call-summary-more-slot\{display:flex;align-items:center;margin-left:auto\}/,"more info is pinned to the end of the fact row");
 assert.match(css,/\.run-summary-more-slot\{display:flex;align-items:center;margin-left:auto\}/,"run more info is pinned to the end of the fact row");
}],
  ["agent, workflow and CLI tool labels resolve display names with ids", ()=>{
 assert.equal(formatAgentLabel("a-ec0466d8",{"a-ec0466d8":"Codex GPT 6.3 Astra High"}),"Codex GPT 6.3 Astra High");
 assert.equal(formatAgentLabel("a-unknown",{"a-ec0466d8":"Codex GPT 6.3 Astra High"}),"a-unknown");
 assert.equal(formatAgentDisplayName("a-ec0466d8",{"a-ec0466d8":"Codex GPT 6.3 Astra High"}),"Codex GPT 6.3 Astra High (a-ec0466d8)");
 assert.equal(formatAgentDisplayName("a-unknown",{"a-ec0466d8":"Codex GPT 6.3 Astra High"}),"a-unknown");
 assert.equal(formatAgentDisplayName("a-ec0466d8",{}),"a-ec0466d8");
 assert.equal(formatWorkflowDisplayName("w-f43236a0",{"w-f43236a0":"Task Delivery"}),"Task Delivery");
 assert.equal(formatWorkflowDisplayName("w-unknown",{"w-f43236a0":"Task Delivery"}),"");
 assert.equal(formatWorkflowDisplayName(undefined,{}),"");
}],
  ["modern Run detail shows a persisted structured run overview", ()=>{
 const record={id:'run-brief',kind:'run' as const,workspaceId:'w',conversationId:null,status:'completed',title:'十阶段发布流水线演示',workspaceLabel:'agentmesh',workspacePath:'/ws',createdAt:'2026-12-28T09:30:15Z',result:{stdout:'',stderr:'',exitCode:0}};
 const summary={version:1,task:'为发布流水线补齐阶段级可观测性与产物归档',outcome:'可发布（ready），同意合并本次改动',process:'5 个阶段完成 4 个，审查阶段双执行方复核',source:'decider',generated_at:'2026-12-28T09:56:15Z',source_ref:'decision.md',node_id:'decide',agent_id:'current'};
 const detail={
  runStatus:{run_status:'running',title:'十阶段发布流水线演示',workflow:'w-f43236a0',created_at:'2026-12-28T09:30:15Z',updated_at:'2026-12-28T09:56:15Z',
   stages:['plan','execute','review','archive'],
   stage_status:{plan:'completed',execute:'completed',review:'completed',archive:'running'},
   summary,
  },
  artifacts:[{key:'plan',name:'plan',path:'artifacts/plan.md',kind:'markdown',stage:'plan'}],
  events:[],
 };
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:detail as any},onOpenConversation:()=>{}})));
 assert.match(html,/class="wsc-run-brief is-panel" aria-label="运行概览"/);
 assert.doesNotMatch(html,/<h3>运行概览<\/h3>/);
 assert.match(html,/<dt>任务<\/dt><dd title="为发布流水线补齐阶段级可观测性与产物归档">为发布流水线补齐阶段级可观测性与产物归档<\/dd>/);
 assert.match(html,/<dt>过程<\/dt><dd title="5 个阶段完成 4 个，审查阶段双执行方复核">5 个阶段完成 4 个，审查阶段双执行方复核<\/dd>/);
 assert.match(html,/<dt>结果<\/dt><dd title="可发布（ready），同意合并本次改动">可发布（ready），同意合并本次改动<\/dd>/);
 const tabs=html.match(/<div class="workspace-record-artifact-tabs run-section-tabs"[^>]*>([\s\S]*?)<\/div>/)?.[1]??"";
 assert.match(tabs,/aria-selected="true"[^>]*><strong>运行<\/strong>/);
 assert.doesNotMatch(tabs,/<strong>概览<\/strong>/,"run overview is not a tab");
 assert.equal((html.match(/class="wsc-run-brief is-panel"/g)??[]).length,1,"run overview renders once");
 assert.ok(html.indexOf('class="run-summary-facts"')<html.indexOf('wsc-run-brief is-panel'),"run overview shares the top summary card");
 assert.ok(html.indexOf('wsc-run-brief is-panel')<html.indexOf('class="run-section-tabs-wrap"'),"run overview sits above the tabs");
 assert.ok(html.indexOf('wsc-run-brief is-panel')<html.indexOf('class="run-section-panel"'),"run overview is not repeated in the tab panel");
 assert.deepEqual([...html.matchAll(/class="run-section-panel"([^>]*)>/g)].map(match=>/hidden/.test(match[1]??"")),[false,true,true],"stages tab is active and artifacts/logs start hidden");
 const hidden=(runStatus:any)=>renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:{runStatus,events:[],artifacts:[]} as any},onOpenConversation:()=>{}})));
 for (const runStatus of [
  {run_status:'completed',stages:['plan'],stage_status:{plan:'completed'}},
  {run_status:'completed',stages:['plan'],stage_status:{plan:'completed'},summary:{...summary,version:2}},
  {run_status:'completed',stages:['plan'],stage_status:{plan:'completed'},summary:{...summary,outcome:''}},
 ]) {
  const withoutSummary=hidden(runStatus);
  assert.match(withoutSummary,/wsc-run-brief is-panel/,"runs without a valid summary keep the overview panel");
  assert.match(withoutSummary,/<dt>任务<\/dt>/);assert.match(withoutSummary,/<dt>过程<\/dt>/);
  assert.match(withoutSummary,/<dt>结果<\/dt><dd title="已完成，详见各阶段产物">已完成，详见各阶段产物<\/dd>/,"runs without a valid outcome fall back to the completed stage result summary");
  assert.match(withoutSummary,/<dt>阶段进度<\/dt>|<dt>过程<\/dt>/);
  assert.doesNotMatch(withoutSummary,/运行时整理|wsc-run-brief-badges/);
 }
 const missingRunSummary=hidden({run_status:'completed',stages:['plan'],stage_status:{plan:'completed'}});
 assert.match(missingRunSummary,/<dt>过程<\/dt><dd title="阶段进度 1\/1">阶段进度 1\/1<\/dd>/,"missing run summaries use stage progress as process");
 const emptyOutcomeRun=hidden({run_status:'completed',stages:['plan'],stage_status:{plan:'completed'},summary:{...summary,outcome:''}});
 assert.match(emptyOutcomeRun,/<dt>过程<\/dt><dd title="5 个阶段完成 4 个，审查阶段双执行方复核">5 个阶段完成 4 个，审查阶段双执行方复核<\/dd>/,"valid summary process survives an empty outcome");
 const noStages=hidden({run_status:'completed',stages:[],stage_nodes:[],stage_status:{},summary});
 assert.doesNotMatch(noStages,/aria-selected="true"[^>]*><strong>运行<\/strong>/,"runs without stages do not render a run tab");
 assert.doesNotMatch(noStages,/<strong>概览<\/strong>/,"runs without stages keep the overview in the top card rather than a tab");
 assert.match(noStages,/wsc-run-brief is-panel/);
 assert.ok(noStages.indexOf('wsc-run-brief is-panel')<noStages.indexOf('class="run-section-tabs-wrap"'),"runs without stages still show the overview above the tabs");
}],
  ["Call and Run summary headlines keep a consistent full-width divider and fixed log panel", ()=>{
 const css=readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css","utf8");
 assert.match(css,/\.call-summary-headline\{[^}]*border-bottom:1px solid #ECECF3/,"Call headline keeps a divider");
 assert.match(css,/\.call-summary-headline\{[^}]*margin:0 calc\(-1 \* var\(--record-detail-pad-x/,"Call divider spans the padded detail body");
 assert.match(css,/\.run-summary-headline\{[^}]*border-bottom:1px solid #ECECF3/,"Run headline keeps a divider");
 assert.match(css,/\.run-summary-headline\{[^}]*margin:0 calc\(-1 \* var\(--record-detail-pad-x/,"Run divider spans the padded detail body");
 assert.match(css,/\.workspace-record-detail-body:has\(>\.run-summary\):has\(>\.run-section-tabs-wrap\)\{overflow:hidden\}/,"Run detail locks its body so tabs own the scroll area");
 assert.match(css,/\.run-diagnostics-list\{[^}]*flex:1;min-height:0/,"Log panel fills the remaining height");
 assert.match(css,/\.run-diagnostics-list\{[^}]*overflow:auto/,"Log panel scrolls inside itself even after sections collapse");
 assert.match(css,/\.call-summary-title dd\{[^}]*font-size:20px/,"Call headline title size matches Run");
 assert.match(css,/\.call-summary-title dd\{[^}]*color:#17171C/,"Call headline title color matches Run");
 assert.match(css,/\.call-summary-headline\{[^}]*gap:16px/,"Call headline spacing matches Run");
 assert.match(css,/\.call-summary-row>div\.is-wide\{flex:0 1 auto\}/,"Workspace hugs its text so the attachment count sits right after it");
 assert.match(css,/\.call-summary-row>div\.call-summary-result\{align-items:center;margin-left:auto\}/,"Call result badge stays pinned to the right edge");
 assert.match(css,/\.call-summary-row\{[^}]*gap:6px 20px/,"Call fact row spacing matches Run");
 assert.match(css,/\.run-facts-row>div\.is-duration dd\{[^}]*color:#7047FF/,"Run elapsed time matches Call duration emphasis");
 assert.match(css,/\.run-facts-members dd\{[^}]*flex-wrap:wrap/,"Run member chips wrap instead of overflowing");
 assert.match(css,/\.run-participant\{[^}]*border-radius:999px/,"Run members use compact chips");
 assert.match(css,/\.run-participant\{[^}]*font-size:11px/,"Run member chips are smaller than the surrounding facts");
 assert.match(css,/\.wsc-run-brief-rows>div\{[^}]*grid-template-columns:max-content minmax\(0,1fr\)/,"Call/Run overview labels size to content so the value sits close");
 assert.match(css,/\.wsc-stage-meta-line\{[^}]*border-bottom:1px solid #F3F2F7/,"Stage executor meta is separated from details by a divider");
 assert.match(css,/\.workspace-record-detail-body\{padding-bottom:14px\}/,"detail body keeps a slim bottom gutter");
 assert.match(css,/\.wsc-stage-flow-wrap\{display:flex;flex-direction:column;gap:8px;min-width:0;flex:1;min-height:0\}/,"Stage flow fills the panel height so the stage card border stays visible without adding extra bottom spacing");
 assert.match(css,/\.wsc-stage-flow\{[^}]*justify-content:flex-start/,"Stage flow keeps stages aligned to the left instead of centering");
 assert.match(css,/\.wsc-stage-detail\{[^}]*flex:1 1 auto;[^}]*min-height:0;padding:12px 14px 0;border:1px solid #ECECF3;border-radius:10px;background:#fff;overflow:auto\}/,"Stage detail keeps its rounded border fixed while its content scrolls like Call artifacts");
 assert.match(css,/\.wsc-stage-flow-scroll\{flex:none;min-width:0;overflow-x:auto/,"Stage flow navigation keeps its natural height when stage detail content is long");
 assert.match(css,/\.run-section-panel:has\(>\.wsc-stage-flow-wrap\)\{overflow:hidden\}/,"Stage tab panel delegates scrolling to the stage detail card");
 assert.match(css,/\.wsc-stage-detail-purpose\{[^}]*font-size:12px/,"Stage purpose is displayed as a compact line");
 assert.match(css,/\.wsc-stage-detail-brief>div\{[^}]*align-items:baseline/,"Stage brief aligns task and result labels with their values");
 assert.match(css,/\.run-disclosure-chevron\{[^}]*transform:translate\(-2\.5px,0\) rotate\(-45deg\)/,"closed disclosure chevron is optically centered");
 assert.match(css,/\.run-disclosure-toggle\[aria-expanded="true"\] \.run-disclosure-chevron\{transform:translate\(0,-2\.5px\) rotate\(45deg\)\}/,"expanded disclosure chevron is vertically centered");

 const run={id:'run-loading',kind:'run' as const,workspaceId:'w',conversationId:'c-1',status:'running',title:'加载中的运行',workspaceLabel:'agentmesh',workspacePath:'/ws'};
 const loading=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record:run,state:{status:'loading'},onOpenConversation:()=>{}})));
 assert.match(loading,/class="run-summary-headline"/,"Run loading uses the loaded headline frame");
 assert.match(loading,/加载中的运行/);
 assert.match(loading,/关联会话/);
 assert.doesNotMatch(loading,/class="workspace-record-detail-column"><header/,"Run loading no longer renders the separate 44px header");
 assert.match(loading,/读取详情/);
 assert.doesNotMatch(loading,/<dt>运行状态<\/dt>/,"Run loading omits the status badge entirely");
 assert.doesNotMatch(loading,/运行中/);

 const call={id:'call-loading',kind:'call' as const,workspaceId:'w',conversationId:'c-1',status:'running',title:'加载中的调用',workspaceLabel:'agentmesh',workspacePath:'/ws'};
 const callLoading=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record:call,state:{status:'loading'},onOpenConversation:()=>{}})));
 assert.match(callLoading,/class="call-summary-headline"/,"Call loading uses the loaded headline frame");
 assert.match(callLoading,/加载中的调用/);
 assert.match(callLoading,/class="call-summary-actions"[\s\S]*关联会话/,"conversation action stays in the headline instead of a separate header");
 assert.doesNotMatch(callLoading,/<dt>状态<\/dt>/,"loading omits the status badge entirely until the detail is read");
 assert.doesNotMatch(callLoading,/运行中/,"the list's stale running status is not shown while loading");
 const callRecord={id:'call-synced',kind:'call' as const,workspaceId:'w',conversationId:null,status:'running',title:'已成功调用'};
 assert.equal(detailArtifactStatus(callRecord,{modern:{call:{status:'success'}}}),"success","loaded detail status overrides the stale list snapshot");
 assert.equal(detailArtifactStatus({...callRecord,kind:'run'},{modern:{runStatus:{run_status:'completed'}} as any}),"completed");
 assert.equal(detailArtifactStatus(callRecord,{modern:{}}),undefined);
}],
  ["record detail toggle icon distinguishes collapsed and expanded columns", ()=>{
 const expanded=renderToStaticMarkup(React.createElement(DetailPanelIcon));
 const collapsed=renderToStaticMarkup(React.createElement(DetailPanelIcon,{collapsed:true}));
 assert.notEqual(expanded,collapsed);
 assert.match(expanded,/m9\.4 8\.4 2\.4 2\.6-2\.4 2\.6/,"expanded points right toward the column edge to collapse");
 assert.match(collapsed,/M10\.6 8\.4 8\.2 11l2\.4 2\.6/,"collapsed points left to restore the column");
}],
  ["the workspace toolbar hosts a page-owned detail toggle", ()=>{
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(WorkspaceView,{workspaces:[],conversations:[],tools:[],onSelect:()=>{},onCreate:()=>{},toolbarAction:React.createElement('button',{'aria-label':'收起运行记录详情'},'x')})));
 assert.match(html,/class="workspace-toolbar"[\s\S]*aria-label="收起运行记录详情"/);
}],
  ["new conversation is an inline page and composer suggestions render as an overlay list", ()=>{
 const workspace=[{id:'w',path:'/workspace',label:'agentmesh',dev:1,ino:1}];
 const page=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(NewConversation,{tools:[],client:{} as any,busy:false,workspaces:workspace,workspaceId:'w',onWorkspace:()=>{},onOpenWorkspace:async()=>workspace[0],onCreate:async()=>{}})));
 assert.match(page,/想让成员做什么/);assert.match(page,/添加成员/);assert.match(page,/新会话输入/);assert.doesNotMatch(page,/mantine-Modal-root|aria-label="返回"/);
 assert.doesNotMatch(page,/配置完成后点击右侧＋添加/);
 assert.doesNotMatch(readFileSync("apps/studio-web/src/features/workspaces/NewConversation.tsx", "utf8"),/配置完成后点击右侧＋添加/);
 const c:any={id:'c',workspaceId:'w',title:'Conversation',state:'active',revision:0,primaryParticipantId:'a',participants:[{id:'a',name:'A',enabled:true}],work:[]};
 const composer=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ConversationComposer,{client:{upload:async()=>{}} as any,conversation:c,text:'/',onText:()=>{},options:{participantIds:[],attachmentIds:[]},onOptions:()=>{},busy:false,onSubmit:async()=>{}})));
 assert.match(composer,/composer-suggestion-popover/);assert.match(composer,/会话命令/);assert.match(composer,/查看消息执行与队列状态/);assert.doesNotMatch(composer,/>命令 \/|创建并分派一项明确工作|命令作用对象|确认采纳/);
}],
  ["unattributed history retains sender order and the conversation roster opens member dialogs", async()=>{
 const {ConversationTimeline}=await import('../apps/studio-web/src/features/workspaces/ConversationTimeline.js'),{MemberActions}=await import('../apps/studio-web/src/features/workspaces/MemberActions.js');const c:any={id:'c',workspaceId:'w',title:'team',state:'active',revision:0,primaryParticipantId:'a',primaryRevision:0,participants:['a','b','c'].map(id=>({id,name:id.toUpperCase(),enabled:true})),work:[]};
 const messages:any[]=[{id:'u',sequence:1,text:'User request',status:'succeeded',addressedParticipantIds:['a']},...['a','b','c'].map((id,i)=>({id:'m-'+id,sequence:i+2,text:`Public result from ${id}`,senderParticipantId:id,addressedParticipantIds:[id],status:'succeeded'}))];
 const timeline=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ConversationTimeline,{conversation:c,messages,onCommand:async()=>{},onChoice:()=>{},onEvidence:()=>{},onRecovery:()=>{},onAttachment:()=>{}})));assert.match(timeline,/全部成员的统一消息记录/);assert.ok(timeline.indexOf('User request')<timeline.indexOf('Public result from a'));assert.ok(timeline.indexOf('Public result from a')<timeline.indexOf('Public result from b'));assert.ok(timeline.indexOf('Public result from b')<timeline.indexOf('Public result from c'));
 const roster=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(MemberActions,{conversation:c,client:{} as any,onCommand:async()=>{}})));assert.equal(roster.match(/aria-haspopup="dialog"/g)?.length, 3);assert.match(roster,/aria-label="A · 主 Agent"/);assert.doesNotMatch(roster,/role="tab|role="tablist/);
 const{readFileSync}=await import('node:fs');assert.deepEqual(readFileSync('apps/studio-web/src/public/brand/agentmesh.svg'),readFileSync('apps/studio-desktop/src-tauri/icons/agentmesh.svg'));
}],
  ["member replies render Markdown in the conversation while user input stays literal", () => {
  const conversation: any = { participants: [{ id: "a", name: "A" }], primaryParticipantId: "a", state: "active" };
  const message = { id: "m1", sequence: 1, status: "succeeded", addressedParticipantIds: ["a"] };
  const messages: any[] = [
    { ...message, text: "请输出 **示例**" },
    { ...message, id: "m2", sequence: 2, senderParticipantId: "a", text: [
      "**保留意见**", "- 待核实", "- 已复核", "", "**接下来**", "请补充信息。", "",
      "```html", "<b>**代码原样**</b>", "```", "", "<img src=example>",
    ].join("\n") },
  ];
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, {
    conversation, messages, onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {},
  })));
  assert.ok(html.includes("<strong>接下来</strong>"), "agent bold markers should render as emphasis");
  assert.match(html, /<ul><li>待核实<\/li><li>已复核<\/li><\/ul>/);
  assert.match(html, /<strong>接下来<\/strong>(?:\n|<br\s*\/?>)请补充信息。/);
  assert.match(html, /<code[^>]*>&lt;b&gt;\*\*代码原样\*\*&lt;\/b&gt;<\/code>/);
  assert.match(html, /&lt;img src=example&gt;/);
  assert.match(html, /请输出 \*\*示例\*\*/);
}],
  ["message links keep citation labels, URL parameters, code and surrounding punctuation", () => {
  const url = "https://apps.apple.com/cn/app/%E7%8E%8B/id989673964?utm_source=openai&lang=zh";
  const text = `来源（[apps.apple.com](${url})）。另见 https://example.org/wiki/Title_(game)。\n\n` +
    "- `[保留](https://code.example)`\n- [无效](javascript:alert)\n\n```txt\nhttps://code.example\n```";
  const message = { id: "m", sequence: 1, text, status: "succeeded", addressedParticipantIds: ["a"] };
  const conversation: any = { participants: [{ id: "a", name: "成员" }], primaryParticipantId: "a", state: "active" };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, {
    conversation, messages: [{ ...message, senderParticipantId: "a" }, { ...message, id: "mine", text: "原文 **保留** https://example.org/mine。" }] as any,
    onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {},
  })));
  assert.equal((html.match(/<a\b/g) ?? []).length, 3);
  assert.match(html, /href="https:\/\/apps\.apple\.com\/cn\/app\/%E7%8E%8B\/id989673964\?utm_source=openai&amp;lang=zh"[^>]*>apps\.apple\.com<\/a>）。/);
  assert.match(html, /href="https:\/\/example\.org\/wiki\/Title_\(game\)"/);
  assert.match(html, /原文 \*\*保留\*\* <a\b/);
  assert.equal((html.match(/aria-label="复制消息"/g) ?? []).length, 2);
}],
  ["the sidebar marks each conversation with unread replies by a dot, and a collapsed workspace by one dot", async () => {
  const { WorkspaceNavigation, unreadKey } = await import("../apps/studio-web/src/features/workspaces/WorkspaceNavigation.js");
  const workspaces = [{ id: "w", label: "study", path: "/study" }] as any;
  const conversations = [{ id: "a", workspaceId: "w", title: "你们好呀，好兄弟", state: "active", lastChatAt: null }, { id: "b", workspaceId: "w", title: "安静的会话", state: "active", lastChatAt: null }] as any;
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(WorkspaceNavigation, { workspaces, conversations, onSelect() {}, onCreate() {}, onDeleteConversation() {},
    unread: new Map([[unreadKey("w", "a"), 120], [unreadKey("w", "b"), 0]]) })));
  const rows = html.split('class="workspace-conversation-row').slice(1);
  const unread = rows.find(row => row.includes('title="你们好呀，好兄弟"'))!, quiet = rows.find(row => row.includes('title="安静的会话"'))!;
  assert.match(unread, /class="workspace-unread-dot" role="img" aria-label="有未读回复"/);
  assert.doesNotMatch(unread, /删除会话 你们好呀，好兄弟/, "the unread dot takes the trailing action slot ahead of delete");
  assert.doesNotMatch(quiet, /workspace-unread-dot/);
  assert.match(quiet, /aria-label="删除会话 安静的会话"/, "a read conversation keeps delete in the trailing slot");
  assert.doesNotMatch(html, />\s*(?:120|99\+)\s*</, "no count is shown, only a dot");
  assert.doesNotMatch(html, /workspace-group-toggle[^>]*>(?:(?!<\/button>)[\s\S])*workspace-unread-dot/, "an open workspace marks its rows, not its heading");
}],
  ["a running conversation replaces the delete control with a pulsing grey dot", () => {
  const workspaces = [{ id: "w", label: "study", path: "/study" }] as any;
  const conversations = [{ id: "live", workspaceId: "w", title: "正在运行", state: "active", lastChatAt: null, running: 1 }, { id: "idle", workspaceId: "w", title: "已结束", state: "active", lastChatAt: null }] as any;
  const html = renderToStaticMarkup(React.createElement(WorkspaceNavigation, { workspaces, conversations, onSelect() {}, onCreate() {}, onDeleteConversation() {} }));
  const rows = html.split('class="workspace-conversation-row').slice(1);
  const live = rows.find(row => row.includes('title="正在运行"'))!;
  const idle = rows.find(row => row.includes('title="已结束"'))!;
  assert.match(live, /class="workspace-running"/);assert.doesNotMatch(live, /删除会话/);
  assert.doesNotMatch(idle, /class="workspace-running"/);assert.match(idle, /aria-label="删除会话 已结束"/);
  const css = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(css, /\.workspace-running::before\{[^}]*width:8px;height:8px;border-radius:50%;background:var\(--studio-n-5\);animation:workspace-running-pulse/,"running conversations use a pulsing grey dot instead of a spinner");
  assert.match(css, /@keyframes workspace-running-pulse\{0%,100%\{opacity:\.35\}50%\{opacity:1\}\}/);
  assert.doesNotMatch(css, /workspace-running-spin/);
}],
  ["the app rail gives conversations, records, and settings separate red indicators", () => {
  const view = (props: Record<string, unknown> = {}) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(WorkspaceView, {
    workspaces: [], conversations: [], tools: [], onSelect() {}, onCreate() {}, ...props } as any)));
  const buttons = (html: string) => Object.fromEntries(["首页", "运行记录", "设置与使用手册"].map(label =>
    [label, html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>[\\s\\S]*?<\\/button>`))?.[0] ?? ""]));
  const unreadHtml = view({ unread: new Map([["w\u0000c", 2]]) }), unreadButtons = buttons(unreadHtml);
  assert.match(unreadButtons["首页"], /workspace-unread-dot/);
  assert.doesNotMatch(unreadHtml, /workspace-rail-record-dot|workspace-rail-update-dot/);
  const recordHtml = view({ recordsUpdateAvailable: true }), recordButtons = buttons(recordHtml);
  assert.match(recordButtons["运行记录"], /workspace-rail-record-dot/);
  assert.match(recordButtons["运行记录"], /有新的运行记录/);
  assert.doesNotMatch(recordHtml, /workspace-unread-dot|workspace-rail-update-dot/);
  const updateHtml = view({ settingsUpdateAvailable: true }), updateButtons = buttons(updateHtml);
  assert.match(updateButtons["设置与使用手册"], /workspace-rail-update-dot/);
  assert.match(updateButtons["设置与使用手册"], /有可用更新/);
  assert.doesNotMatch(updateHtml, /workspace-unread-dot|workspace-rail-record-dot/);
  assert.doesNotMatch(view({ unread: new Map() }), /workspace-unread-dot/);
  const css = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(css, /\.workspace-unread-dot\{[^}]*background:var\(--studio-info-6\)/);
  assert.match(css, /\.workspace-rail-record-dot,\.workspace-rail-update-dot\{[^}]*background:var\(--studio-info-6\)/);
  assert.equal(latestActivityTimestamp([{ createdAt: "2026-12-22T00:00:00.000Z" }, { createdAt: "2026-12-23T00:00:00.000Z" }]), Date.parse("2026-12-23T00:00:00.000Z"));
  assert.equal(activityUpdatePending(Date.parse("2026-12-23T00:00:00.000Z"), null), true);
  assert.equal(activityUpdatePending(Date.parse("2026-12-23T00:00:00.000Z"), Date.parse("2026-12-23T00:00:00.000Z")), false);
}],
  ["a finished request keeps 查看详情 above and pairs the failure reason with its retry button below", async () => {
  const { MessageExecutionStatus } = await import("../apps/studio-web/src/features/workspaces/MessageExecutionStatus.js");
  const at = (s: number) => new Date(Date.UTC(2026, 10, 30, 6, 0, s)).toISOString();
  const execution: any = { id: "x-7864ae91", rootMessageId: "root", ownerParticipantId: "g", revision: 3, state: "failed", budget: testExecutionBudget(5, 8, 258000, 300000, "g"),
    closingMessageId: "close", resultMessageId: "final",
    delegations: [{ id: "a", ownerParticipantId: "c", state: "done", dependsOn: [] }, { id: "b", ownerParticipantId: "z", state: "failed", dependsOn: [], dispatchMessageId: "dz", failureCode: "DELEGATION_FAILED" }] };
  const conversation: any = { state: "active", participants: [{ id: "g", name: "gpt", enabled: true }, { id: "c", name: "claude", enabled: true }, { id: "z", name: "glm", enabled: true }],
    transport: { queue: { frozen: false }, messages: [
      { id: "root", text: "q", addressedParticipantIds: ["g", "c", "z"], routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "g" }, deliveries: [{ participantId: "g", turnId: "t0" }], attempts: [{ id: "t0", state: "succeeded" }] },
      { id: "dz", deliveries: [{ participantId: "z", turnId: "tz", state: "failed" }], attempts: [{ id: "tz", state: "failed", code: "timeout", startedAt: at(0), endedAt: at(61) }] },
      { id: "close", deliveries: [{ participantId: "g", turnId: "tc", outputMessageId: "final" }] }, { id: "final", senderParticipantId: "g", inputMessageIds: ["close"] }] } };
  const evidenceCalls: Array<[string, boolean, boolean | undefined]> = [];
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, { execution, conversation, onCommand: async () => {},
    renderRetry: () => null, renderEvidence: (id: string, readOnly: boolean, reasonShown?: boolean) => { evidenceCalls.push([id, readOnly, reasonShown]); return null; } } as any)));
  const row = html.slice(html.indexOf('class="message-execution-actions"'), html.indexOf('class="execution-detail-body"'));
  assert.match(row, /class="text-action message-execution-details-toggle" aria-expanded="false"[^>]*>查看详情/);
  assert.doesNotMatch(row, /execution-retry-action|>重试<\/span>|让 gpt 重试/, "retry no longer shares the details toggle row");
  const retryRow = html.slice(html.indexOf('class="message-execution-retry"'));
  assert.match(retryRow, /title="由本轮协调者 gpt 沿用已有回复，协调未完成的分工"/);
  assert.match(retryRow, /class="execution-action-state"[\s\S]*?glm 超时，未交回最终回复。[\s\S]*?execution-retry-action[\s\S]*?>重试<\/span>/, "the missing result reason sits before the compact retry button");
  assert.doesNotMatch(row, /mantine-Button-root/);
  // The timeout reason appears once; not again as a separate notice or in the details list.
  assert.equal((html.match(/用了 1 分 01 秒，这一步分到的时间用完了/g) ?? []).length, 1);
  assert.match(html, /<strong>glm<\/strong> · 未完成<\/li>/);
  assert.doesNotMatch(html, /<code>timeout<\/code>|x-7864ae91<|累计耗时/);
  assert.match(html, /title="x-7864ae91"[^>]*>调用 5\/8 · gpt 5\/8 · 本轮参与 3 人 · 本轮耗时 4分18秒/);
  assert.deepEqual(evidenceCalls.at(-1), ["dz", true, true], "the receipt is asked for only what it adds");
}],
  ["a finished round has one details toggle: 详细记录 holds the log, the extra details and the budget", async () => {
  const { MessageExecutionStatus } = await import("../apps/studio-web/src/features/workspaces/MessageExecutionStatus.js");
  const at = (s: number) => new Date(Date.UTC(2026, 10, 30, 7, 36, s)).toISOString();
  const execution: any = { id: "x-1", rootMessageId: "root", ownerParticipantId: "g", revision: 3, state: "failed", budget: testExecutionBudget(3, 8, 238000, 300000, "g"),
    delegations: [{ id: "b", ownerParticipantId: "z", state: "failed", dependsOn: [], dispatchMessageId: "dz" }] };
  const conversation: any = { state: "active", participants: [{ id: "g", name: "gpt", enabled: true }, { id: "z", name: "glm", enabled: true }],
    transport: { queue: { frozen: false }, messages: [{ id: "root", text: "q", addressedParticipantIds: ["g", "z"], routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "g" }, deliveries: [{ participantId: "g", turnId: "t0" }], attempts: [{ id: "t0", state: "succeeded" }] },
      { id: "dz", deliveries: [{ participantId: "z", turnId: "tz", state: "failed" }], attempts: [{ id: "tz", state: "failed", code: "timeout", startedAt: at(0), endedAt: at(58) }] }] } };
  const render = (open: boolean, state = "failed") => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, { execution: { ...execution, state, ...(state === "completed" ? { delegations: [{ ...execution.delegations[0], state: "done" }] } : {}) }, conversation, onCommand: async () => {},
    renderRetry: () => null, log: { open, onToggle() {}, member: (id: string) => id === "z" ? "glm" : "gpt", records: () => [{ id: "e", at: at(58), participantId: "z", action: "调用超时，未提交回复" }] } } as any)));
  const closed = render(false);
  assert.equal((closed.match(/详细记录/g) ?? []).length, 1); assert.doesNotMatch(closed, /查看详情/);
  assert.ok(closed.indexOf("调用 58 秒后") < closed.indexOf("详细记录"), "reason first, then the single actions row");
  const open = render(true);
  assert.match(open, /class="execution-detail-body is-log"><ol class="round-activity-list"[^]*glm <\/strong>调用超时/);
  assert.doesNotMatch(open, /<strong>glm<\/strong> · 未完成/, "the log already lists the member's step");
  assert.match(open, /调用 3\/8 · gpt 3\/8 · 本轮参与 2 人 · 本轮耗时 3分58秒/);
  // A clean finish keeps just the log toggle.
  assert.match(render(false, "completed"), /class="round-activity"><div class="round-activity-heading"><button[^>]*>详细记录/);
}],
  ["a budget wait offers to add only what ran out", async () => {
  const { MessageExecutionStatus } = await import("../apps/studio-web/src/features/workspaces/MessageExecutionStatus.js");
  const render = (budget: any) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, {
    execution: { id: "x", rootMessageId: "m", ownerParticipantId: "a", revision: 1, state: "waiting", waitingReason: "budget", budget, delegations: [] },
    conversation: { state: "active", participants: [{ id: "a", name: "A", enabled: true }], transport: { queue: { frozen: false }, messages: [] } }, onCommand: async () => {} } as any)));
  const timeOnly = { calls: 1, maxCalls: 8, elapsedMs: 280000, maxDurationMs: 300000, coordinator: { limit: 6, charged: 1, reserved: 0 }, members: [{ participantId: "a", limit: 2, charged: 0, reserved: 0 }] };
  const memberFull = { calls: 3, maxCalls: 8, elapsedMs: 100000, maxDurationMs: 300000, coordinator: { limit: 6, charged: 1, reserved: 0 }, members: [{ participantId: "a", limit: 2, charged: 2, reserved: 0 }] };
  assert.match(render(timeOnly), /execution-budget-resume[\s\S]*?>继续<\/span>/);
  assert.match(render(memberFull), /execution-budget-resume[\s\S]*?>继续<\/span>/);
  assert.match(render({ ...memberFull, elapsedMs: 280000 }), /execution-budget-resume[\s\S]*?>继续<\/span>/);
  const coordinatorFull = { ...memberFull, calls: 1, coordinator: { limit: 6, charged: 6, reserved: 0 }, members: [{ participantId: "a", limit: 2, charged: 0, reserved: 0 }] };
  assert.match(render(coordinatorFull), /execution-budget-resume[\s\S]*?>继续<\/span>/, "coordinator allowance uses the same short continue action");
  assert.match(render({ ...coordinatorFull, elapsedMs: 280000 }), /execution-budget-resume[\s\S]*?>继续<\/span>/);
  const html = render(memberFull);
  assert.match(html, /class="execution-budget-row"/);
  assert.match(html, /class="execution-budget-state"><svg[^>]*>.*?<span>[^<]*额度已用尽<\/span><\/span><button[^>]*class="[^"]*execution-budget-resume/);
  assert.doesNotMatch(html, /再加 /,"the budget detail stays out of the short action label");
  const css = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(css, /\.execution-budget-row\{[^}]*align-items:center[^}]*justify-content:center[^}]*flex-wrap:wrap[^}]*text-align:center/,"budget notice is centered and wraps");
  assert.match(css, /\.execution-budget-row \.mantine-Button-root\{[^}]*height:20px[^}]*background:var\(--studio-danger-0\)[^}]*color:var\(--studio-danger-7\)/,"resume control is a smaller red-tinted button");
}],
  ["layered budgets show coordination and member counters and expand the blocked bucket", async () => {
  const budget: any = { calls: 3, maxCalls: 10, elapsedMs: 100000, maxDurationMs: 300000,
    coordinator: { limit: 6, charged: 1, reserved: 0 }, members: [{ participantId: "a", limit: 2, charged: 0, reserved: 0 }, { participantId: "b", limit: 2, charged: 2, reserved: 0 }] };
  const names = new Map([["a", "gpt-6.2-sol"], ["b", "deepseek-flash"]]);
  assert.equal(executionBudgetLabel({ budget, delegations: [{}] }, names), "调用 3/10 · 协调 1/6 · gpt-6.2-sol 0/2 · deepseek-flash 2/2");
  assert.deepEqual(executionBudgetExpansion({ budget, delegations: [{}] }, names), { calls: 2, target: { kind: "member", participantId: "b" }, label: "deepseek-flash" });
  assert.equal(executionBudgetExpansion({ budget: { ...budget, calls: 1, coordinator: { limit: 6, charged: 1, reserved: 0 }, members: budget.members.map((item: any) => ({ ...item, charged: 0 })) }, delegations: [{}] }, names), undefined, "a time-only wait does not offer unnecessary calls");
  const queuedMember: any = { id: "x", rootMessageId: "m", budget: { ...budget, calls: 7, coordinator: { limit: 6, charged: 5, reserved: 0 } }, delegations: [{}] };
  assert.deepEqual(executionBudgetExpansion(queuedMember, names, [{ executionId: "x", status: "queued", delegationId: "d", addressedParticipantIds: ["b"] }]), { calls: 2, target: { kind: "member", participantId: "b" }, label: "deepseek-flash" }, "the concrete blocked member wins over a nearly full coordinator bucket");
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageExecutionStatus, {
    execution: { id: "x", rootMessageId: "m", ownerParticipantId: "a", revision: 1, state: "waiting", waitingReason: "budget", budget, delegations: [{}] },
    conversation: { state: "active", participants: [{ id: "a", name: "gpt-6.2-sol", enabled: true }, { id: "b", name: "deepseek-flash", enabled: true }], transport: { queue: { frozen: false }, messages: [] } }, onCommand: async () => {} } as any)));
  assert.match(html, /execution-budget-resume[\s\S]*?>继续<\/span>/); assert.doesNotMatch(html, /再加 /);
}],
  ["sidebar workspace rows drop the count, show a more menu when removable and say 暂无会话 when empty", () => {
  const workspaces: any[] = [{ id: "empty", path: "/tmp/empty", label: "am-web-demo", dev: 1, ino: 1 }, { id: "busy", path: "/tmp/busy", label: "agentmesh", dev: 1, ino: 2 }];
  const conversations: any[] = [{ workspaceId: "busy", id: "c1", title: "兄弟们，你们好哇", state: "active", lastChatAt: null }];
  const view = (onRemoveWorkspace?: () => void) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(WorkspaceView, {
    workspaces, conversations, tools: [], onSelect: () => {}, onCreate: () => {}, ...(onRemoveWorkspace ? { onRemoveWorkspace } : {}) } as any)));
  const html = view(() => {});
  // Rendered through WorkspaceView, so the callback must reach the sidebar.
  const empty = html.slice(html.indexOf('aria-label="工作空间 am-web-demo"'), html.indexOf('aria-label="工作空间 agentmesh"'));
  assert.match(empty, /<span>暂无会话<\/span>/);
  assert.doesNotMatch(empty, /还没有会话|workspace-remove-link|<small>/);
  assert.match(empty, /aria-label="am-web-demo 更多操作"[^>]*>⋯<\/button>/);
  assert.match(html.slice(html.indexOf('aria-label="工作空间 agentmesh"')), /aria-label="agentmesh 更多操作"/);
  assert.doesNotMatch(view(), /更多操作/, "no menu without a handler");
}],
  ["context usage only renders an explicitly measured current prompt", () => {
  const observed = { inputTokens: 322218, contextTokens: 322218, contextWindow: 258400 };
  assert.deepEqual(contextUsageState(observed), { unavailable: true, overWindow: true });
  assert.equal(contextLabel(observed), "322.2K / 258.4K 超出窗口");
  assert.deepEqual(contextUsageState({ inputTokens: 51615, contextWindow: 1000000 }), { unavailable: true }, "turn-aggregated ACP input is not current context");
  assert.equal(contextLabel({ inputTokens: 51615, contextWindow: 1000000 }), "未上报 / 1M");
  assert.deepEqual(contextUsageState({ inputTokens: 31690, contextTokens: 31690, contextWindow: 258400 }), { percent: 12, unavailable: false });
  const compacted = { turns: [
    { participantId: "g", profile: { toolId: "codex-cli", model: "gpt-6.2-sol" }, usage: { inputTokens: 178893, contextTokens: 178893, contextWindow: 258400 } },
    { participantId: "g", profile: { toolId: "codex-cli", model: "gpt-6.2-sol" }, usage: { inputTokens: 41383, contextTokens: 41383, contextWindow: 258400 } },
  ], participants: [] } as never;
  assert.equal(latestUsage(compacted, "g")?.inputTokens, 41383, "a Codex compaction reset replaces the pre-compaction reading");
  assert.equal(contextLabel(latestUsage(compacted, "g")!), "41.4K / 258.4K 16%");
  assert.equal(contextLabel({ inputTokens: 31690, contextTokens: 31690, contextWindow: 258400 }), "31.7K / 258.4K 12%");
  assert.equal(contextLabel({ inputTokens: 1200, contextTokens: 1200 }), "1.2K / 未上报");
  assert.equal(contextLabel({ inputTokens: 1200 }), "未上报");
  assert.deepEqual(contextUsageState({ inputTokens: 20, contextTokens: -1, contextWindow: 1000 }), { unavailable: true });
  assert.equal(contextLabel({ inputTokens: 20, contextTokens: 20, contextWindow: Infinity }), "20 / 未上报");
  const ring = readFileSync("apps/studio-web/src/features/workspaces/ContextRing.tsx", "utf8");
  assert.match(ring, /contextLabel\(entry\.usage\)/);
  assert.match(ring, /context-usage-percent/);
  assert.match(ring, /!overWindow && <span className=.*used === undefined \? " is-unknown"/);
  const render = (usage: typeof observed) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ContextRing, {
    entries: [{ participantId: "c", usage }], currentId: "c", label: contextLabel(usage),
  })));
  assert.match(render(observed), /超出窗口/);
  assert.match(render(observed), /<path[^>]+stroke="var\(--studio-danger-7\)"/);
  assert.doesNotMatch(render(observed), /stroke-dasharray/);
  assert.match(render({ ...observed, contextTokens: 31690 }), /stroke-dasharray/);
  const timeline = readFileSync("apps/studio-web/src/features/workspaces/ConversationTimeline.tsx", "utf8");
  assert.match(timeline, /evidence\.code === "succeeded"[^]*?return null;/, "a normal successful receipt is redundant inside 详细记录");
  const oldModel = { toolId: "codex-cli", model: "old" }, newModel = { toolId: "codex-cli", model: "new" };
  const sameModel = { turns: [
    { participantId: "a", profile: oldModel, usage: { inputTokens: 10, contextTokens: 10, contextWindow: 1000 } },
    { participantId: "a", profile: oldModel, usage: { inputTokens: 20, contextTokens: 20 } },
  ], participants: [] } as never;
  assert.equal(latestUsage(sameModel, "a")?.contextWindow, 1000);
  const changedModel = { turns: [
    { participantId: "a", profile: oldModel, usage: { inputTokens: 10, contextTokens: 10, contextWindow: 1000 } },
    { participantId: "a", profile: newModel, usage: { inputTokens: 20, contextTokens: 20 } },
  ], participants: [] } as never;
  assert.equal(latestUsage(changedModel, "a")?.contextWindow, undefined, "a new model does not inherit the old model's window");
  const styles = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(styles, /\.context-usage-bar\.is-unknown/);
  assert.match(styles, /\.context-usage-percent\s*\{[^}]*margin-left:\s*4px[^}]*color:\s*var\(--studio-n-9\)/);
}],
  ["context usage shows missing measurements for the latest turn and unreported members", () => {
  const conversation = {
    turns: [{ participantId: "g", usage: { inputTokens: 40, contextTokens: 40, contextWindow: 1000 } }, { participantId: "g", state: "completed" }],
    participants: [{ id: "g", name: "GPT", enabled: true }, { id: "c", name: "Claude", enabled: true }],
    primaryParticipantId: "g",
  } as never;
  assert.equal(latestUsage(conversation, "g"), undefined);
  for (const state of ["starting", "running"]) {
    const active = { turns: [
      { participantId: "g", state: "succeeded", usage: { inputTokens: 40, contextTokens: 40, contextWindow: 1000 } },
      { participantId: "g", state },
    ] } as never;
    assert.equal(latestUsage(active, "g")?.contextTokens, 40, `a ${state} turn without its own reading keeps the last measured context`);
    const measured = { turns: [
      { participantId: "g", state: "succeeded", usage: { inputTokens: 40, contextTokens: 40, contextWindow: 1000 } },
      { participantId: "g", state, usage: { inputTokens: 80, contextTokens: 80, contextWindow: 1000 } },
    ] } as never;
    assert.equal(latestUsage(measured, "g")?.contextTokens, 80, "a running turn's own live reading replaces the earlier one");
  }
  assert.deepEqual(allContextUsages(conversation).map(entry => entry.participantId), ["g", "c"]);
  const selected = activeContextUsage(conversation, ["c"]);
  assert.equal(selected?.participantId, "c");
  assert.equal(selected?.usage, undefined);
}],
  ["consumption is only shown for reported spend and is marked partial when some finished turns reported none", () => {
  const turn = (participantId: string, state: string, spent?: number, executionId = "x-1") => ({ participantId, state, executionId, ...(spent === undefined ? { usage: { inputTokens: 10 } } : { usage: { inputTokens: 10, spentInputTokens: spent, spentOutputTokens: 2 } }) });
  const turns = [turn("a", "succeeded", 100), turn("a", "failed"), turn("a", "running", 50), turn("b", "succeeded", 7, "x-2")];
  const conversation = { turns, participants: [] } as never;
  assert.deepEqual(memberSpend(conversation, "a"), { input: 100, output: 2, reported: 1, missing: 1 }, "a running turn is not counted, a finished one without a report is missing");
  assert.equal(spendLabel(memberSpend(conversation, "a")), "累计 100 输入 / 2 输出（部分统计）");
  assert.equal(spendLabel(memberSpend(conversation, "b")), "累计 7 输入 / 2 输出");
  assert.equal(spendLabel(memberSpend(conversation, "a", "x-9")), undefined, "a request with no reported spend shows nothing rather than zero");
  assert.equal(spendLabel(spendTotal([turn("c", "failed")])), undefined);
  // A known input with an unknown output is half a figure: it is counted but flagged as partial, so the 0 is never read as a complete figure.
  const halfKnown = spendTotal([{ participantId: "d", state: "succeeded", usage: { inputTokens: 10, spentInputTokens: 500 } }]);
  assert.deepEqual(halfKnown, { input: 500, output: 0, reported: 1, missing: 1 });
  assert.equal(spendLabel(halfKnown), "累计 500 输入 / 0 输出（部分统计）");
}],
  ["hidden pages ignore desktop drops and records errors stay isolated from the conversation", async () => {
 const read = (name: string) => readFileSync(`apps/studio-web/src/features/workspaces/${name}`, "utf8");
 const client = read("WorkspaceClient.tsx"), composer = read("AttachmentComposer.tsx"), create = read("NewConversation.tsx");
 assert.match(composer, /if \(!activeRef\.current\)/);
 assert.match(composer, /desktop_drop_file_release/);
 assert.match(create, /if \(!activeRef\.current\)/);
 assert.match(client, /const homeActive = !recordsOpen && !settings/);
 assert.ok(client.includes("active={homeActive}"), "conversation and revision composers receive visibility state");
 assert.ok(client.includes('setRecordsTab("recovery"); setRecordsOpen(true); void showRecords();'), "opening recovery also shows the records page");
 assert.match(client, /const \[error, setError\][^;]*recordsError.*setRecordsError/);
 assert.ok(client.includes("error={recordsError}"), "records page receives its own error");
 assert.match(client, /setRecordsError\(undefined\)/);
 const loadRecordsBody = client.slice(client.indexOf("const loadRecords ="), client.indexOf("const showRecords ="));
 assert.ok(loadRecordsBody.length > 0);
 assert.doesNotMatch(loadRecordsBody, /setError\(/, "record loading never touches the conversation error");
 const records = read("WorkspaceActivityRecords.tsx");
 assert.match(records, /export function WorkspaceActivityRecords\(\{[^}]*error,/);
 assert.match(records, /\{error && <Alert color="red">\{error\}<\/Alert>\}/);
}],
  ["image zoom supports touch pinch, centered pan bounds and nested Escape, and directory scrolling skips hidden scans", async () => {
 const read = (name: string) => readFileSync(`apps/studio-web/src/features/workspaces/${name}`, "utf8");
 const zoom = read("ImageZoom.tsx"), dialog = read("ConversationInfoDialog.tsx"), files = read("ConversationInfoFiles.tsx");
 assert.match(zoom, /stageBaseDelta/);
 assert.match(zoom, /pointersRef/);
 assert.match(zoom, /pointerType/);
 assert.match(zoom, /closeOnEscape=\{false\}/);
 assert.match(dialog, /closeOnEscape=\{!zoomOpen\}/);
 assert.match(files, /onZoomChange/);
 const scroll = read("ConversationScrollArea.tsx");
 assert.match(scroll, /tocElements/);
 assert.match(scroll, /getClientRects\(\)\.length === 0/);
 assert.doesNotMatch(scroll, /Array\.from\(body\.querySelectorAll<HTMLElement>\("\[data-message-id\]"\)\)\.find/);
 const panel = read("WorkspaceFilesPanel.tsx");
 assert.match(panel, /空目录/);
 assert.match(panel, /工作空间为空/);
 const timeline = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, {
  conversation: { id: "c", workspaceId: "w", state: "active", revision: 1, primaryParticipantId: "a", primaryRevision: 0, participants: [{ id: "a", name: "A" }], transport: { queue: { frozen: false }, messages: [] } } as any,
  messages: [], onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {},
 })));
 assert.match(timeline, /还没有消息。/);
 assert.doesNotMatch(timeline, /aria-label="加载中"/);
}],
  ["older unconsumed messages keep an independent queue-edit command path", () => {
  const source = readFileSync("apps/studio-web/src/features/workspaces/WorkspaceClient.tsx", "utf8");
  assert.match(source, /onQueueEdit=\{message =>/);
  assert.match(source, /kind: "message\.edit", messageId: draft\.message\.id/);
  assert.match(source, /修改排队消息/);
}],
  ["local file Markdown links open inside the current workspace preview", () => {
  const root = "/Users/zz/Documents/WebStorm/agentmesh";
  const href = "file:///Users/zz/Documents/WebStorm/agentmesh/%E9%9A%8F%E6%9C%BA%E7%A4%BA%E4%BE%8B%E6%95%B0%E6%8D%AE.xlsx";
  assert.equal(workspaceRelativeFilePath(href, root), "随机示例数据.xlsx");
  assert.equal(workspaceRelativeFilePath("file:///Users/zz/Documents/WebStorm/other/a.xlsx", root), null);
  assert.equal(workspaceRelativeFilePath("file:///C:/work/agentmesh/docs/a.md", "C:\\work\\agentmesh"), "docs/a.md");
  assert.equal(workspaceRelativeFilePath("file:///c:/work/agentmesh/docs/a.md", "C:\\work\\agentmesh"), "docs/a.md");
  assert.equal(workspaceRelativeFilePath("file:///C:/Work/AgentMesh/docs/a.md", "C:\\work\\agentmesh"), "docs/a.md");
  assert.equal(workspaceRelativeFilePath("file:///C:/docs/a.md", "C:\\"), "docs/a.md");
  assert.equal(workspaceRelativeFilePath("file:///D:/work/agentmesh/docs/a.md", "C:\\work\\agentmesh"), null);
  assert.equal(workspaceRelativeFilePath(`file://${root}/../secret.txt`, root), null);
  assert.equal(workspaceRelativeFilePath("https://example.org/a.xlsx", root), null);
  const opened: string[] = [];
  const blocks = renderMarkdownBlocks(`[随机示例数据.xlsx](${href})`, { onFileLink: value => opened.push(value) });
  const paragraph: any = blocks.find(block => block.type === "p");
  const anchor: any = React.Children.toArray(paragraph.props.children).find((child: any) => React.isValidElement(child) && child.type === "a");
  assert.equal(anchor.props.className, "studio-web-link studio-workspace-file-link");
  const anchorChildren = React.Children.toArray(anchor.props.children) as any[];
  assert.ok(anchorChildren.some(child => child.type === "svg" && child.props.className === "workspace-file-link-icon"));
  assert.equal(anchorChildren.find(child => child.type === "span").props.children, "随机示例数据.xlsx");
  let prevented = false;
  anchor.props.onClick({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(opened, [href]);
  const noHandler = renderToStaticMarkup(React.createElement(React.Fragment, null, ...renderMarkdownBlocks(`[随机示例数据.xlsx](${href})`)));
  assert.doesNotMatch(noHandler, /studio-workspace-file-link/);

  const inlinePath = `${root}/实例示例.xlsx`;
  const inlineHref = filePreviewHref(inlinePath);
  assert.equal(inlineHref, "file:///Users/zz/Documents/WebStorm/agentmesh/%E5%AE%9E%E4%BE%8B%E7%A4%BA%E4%BE%8B.xlsx");
  assert.equal(filePreviewHref("C:\\work\\agentmesh\\docs\\a.md"), "file:///C:/work/agentmesh/docs/a.md");
  const findAnchor = (node: any): any => {
    if (Array.isArray(node)) {
      for (const child of node) { const found = findAnchor(child); if (found) return found; }
      return undefined;
    }
    if (!React.isValidElement(node)) return undefined;
    if (node.type === "a") return node;
    for (const child of React.Children.toArray((node.props as any).children)) {
      const found = findAnchor(child);
      if (found) return found;
    }
    return undefined;
  };
  const collect = (content: string) => {
    const opened: string[] = [];
    const blocks = renderMarkdownBlocks(content, { onFileLink: value => opened.push(value) });
    const anchor = findAnchor(blocks[0]);
    anchor?.props.onClick({ preventDefault() {} });
    return { opened, html: renderToStaticMarkup(React.createElement(React.Fragment, null, ...blocks)) };
  };
  const inline = collect(`已生成示例 Excel 文件：\`${inlinePath}\``);
  assert.match(inline.html, /studio-workspace-file-link/);
  assert.deepEqual(inline.opened, [inlineHref]);
  const bare = collect(`已生成示例 Excel 文件：${inlinePath}`);
  assert.match(bare.html, /studio-workspace-file-link/);
  assert.deepEqual(bare.opened, [inlineHref]);
  const userOpened: string[] = [];
  const userHtml = renderToStaticMarkup(React.createElement(React.Fragment, null, ...renderWebLinks(`已生成：\`${inlinePath}\``, false, "m", value => userOpened.push(value))));
  assert.match(userHtml, /studio-workspace-file-link/);
  findAnchor(renderWebLinks(`已生成：\`${inlinePath}\``, false, "m", value => userOpened.push(value)))?.props.onClick({ preventDefault() {} });
  assert.deepEqual(userOpened, [inlineHref]);
}],
  ["stage summaries ignore malformed values and multi-agent stages show authors", ()=>{
 const record={id:'run-stage-summary-guards',kind:'run' as const,workspaceId:'w',conversationId:null,status:'completed',title:'阶段摘要兼容',workspaceLabel:'agentmesh',workspacePath:'/ws',createdAt:'2026-12-29T03:00:00Z',result:{stdout:'',stderr:'',exitCode:0}};
 const valid=(agent_id:string)=>({version:1,task:'审查改动',outcome:`${agent_id} 完成`,process:'核对 diff',source:'stage',generated_at:'2026-12-29T03:01:00Z',source_ref:`reviews/${agent_id}.md`,node_id:'review',agent_id});
 const detail={
  runStatus:{run_status:'completed',title:'阶段摘要兼容',workflow:'w-f43236a0',stages:['review','decide'],stage_nodes:[{id:'review',type:'review',occurrence:1},{id:'decide',type:'decide',occurrence:1}],
   stage_status:{review:'completed',decide:'completed'},stage_assignments:{review:['a-978c3779','a-ec0466d8'],decide:['current']},stage_attempts:{review:[],decide:[]},
   stage_summaries:{review:{not:'an array'},decide:[valid('a-978c3779')].map(item=>({...item,version:2}))},
   stage_results:{review:{version:2,task:'汇总审查',outcome:'无效结果',source:'stage'}},
  },
  artifacts:[],events:[],
 };
 const malformed=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:detail as any},onOpenConversation:()=>{}})));
 assert.match(malformed,/<dd class="wsc-stage-detail-purpose">独立审查产物并汇总问题<\/dd>/,"malformed stage summaries fall back to the static purpose");
 assert.match(malformed,/<dd class="wsc-stage-detail-purpose">汇总结论并给出最终决定<\/dd>/);
 assert.match(malformed,/<dd class="wsc-stage-detail-result">已完成，详见阶段产物<\/dd>/,"malformed stage summaries fall back to the stage outcome");
 assert.doesNotMatch(malformed,/<h4>阶段汇总<\/h4>|<h4>阶段概览<\/h4>|wsc-stage-overview/,"stage detail no longer renders an aggregate heading row");
 assert.doesNotMatch(malformed,/无效结果/,"malformed stage results are not displayed");
 assert.match(malformed,/<button[^>]*aria-selected="true"[^>]*data-stage-id="review"/,"completed runs default to the first stage");
 const oneSummary={...detail,runStatus:{...detail.runStatus,stage_summaries:{review:[valid('a-978c3779')],decide:[]}}};
 const partial=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:oneSummary as any},onOpenConversation:()=>{}})));
 assert.match(partial,/<span class="wsc-stage-summary-agent">a-978c3779<\/span>/,"a single multi-agent summary still shows its producer");
 assert.match(partial,/<dd class="wsc-stage-detail-result">a-978c3779 完成<\/dd>/,"a single persisted summary is shown as the stage result");
 assert.doesNotMatch(partial,/<h4>阶段汇总<\/h4>|<h4>阶段概览<\/h4>|wsc-stage-overview/,"a single member summary keeps the detail rows without an aggregate heading");
 assert.doesNotMatch(partial,/暂无摘要/,"missing-summary copy is no longer rendered");
 const fallbackSummary=(agent_id:string,outcome:string)=>({version:1,task:'审查改动',outcome,process:'核对',source:'stage',generated_at:'2026-12-29T03:01:00Z',source_ref:`reviews/${agent_id}.md`,node_id:'review',agent_id});
 const fallbackDetail={...detail,runStatus:{...detail.runStatus,
  stage_attempts:{review:[
   {lane_id:'review:a-978c3779',primary_agent:'a-978c3779',actual_agent:'a-978c3779',status:'failed'},
   {lane_id:'review:a-978c3779',primary_agent:'a-978c3779',actual_agent:'a-extra',status:'completed'},
   {lane_id:'review:a-ec0466d8',primary_agent:'a-ec0466d8',actual_agent:'a-ec0466d8',status:'completed'},
  ],decide:[]},
  stage_summaries:{review:[fallbackSummary('a-extra','第一份'),fallbackSummary('a-ec0466d8','第二份')],decide:[]},
 }};
 const fallbackHtml=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:fallbackDetail as any},onOpenConversation:()=>{}})));
 assert.doesNotMatch(fallbackHtml,/暂无摘要/,"fallback actual agents do not inflate the expected lane count");
 const source=readFileSync("apps/studio-web/src/features/workspaces/WorkspaceActivityRecords.tsx","utf8");
 assert.match(source,/state\?\.truncated \? "已截断" : ""/,"artifact drawer headers keep the truncation marker");
 const css=readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css","utf8");
 assert.match(css,/\.run-artifact-nav\{[^}]*overflow-y:auto/,"artifact navigation scrolls independently");
}],
  ["single effective member hides role labels while historical multi-member rounds keep them", ()=>{
 const conversation:any={id:'c',workspaceId:'w',title:'成员退出',state:'active',primaryParticipantId:'a',participants:[
  {id:'a',name:'Alice',enabled:true,sessionEpoch:1,profileId:'p'},
  {id:'b',name:'Bob',enabled:false,sessionEpoch:1,profileId:'p'},
 ],transport:{messages:[]},work:[]};
 const reply:any={id:'m','sequence':2,text:'回答',senderParticipantId:'a',status:'succeeded',createdAt:'2026-12-29T01:00:00Z',addressedParticipantIds:['a'],primaryRevision:0};
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ConversationTimeline,{conversation,messages:[reply],onCommand:async()=>{},onEvidence:()=>{},onRecovery:()=>{},onAttachment:()=>{}})));
 assert.match(html,/<strong title="Alice">Alice<\/strong>/);
 assert.doesNotMatch(html,/timeline-message-role|主 Agent/,"single effective member hides role labels");
 const timelineSource=readFileSync("apps/studio-web/src/features/workspaces/ConversationTimeline.tsx","utf8");
 assert.match(timelineSource,/participants\.filter\(participant => participant\.enabled !== false\)\.length <= 1/);
 assert.match(timelineSource,/singleMember && !compact \? "" : memberRole/);
 const roundSource=readFileSync("apps/studio-web/src/features/workspaces/ConversationReplyRound.tsx","utf8");
 assert.match(roundSource,/singleMember && !multiple \? undefined : memberRole/);
}],
  ["stage summaries merge matching execution records into one card and keep only unmatched attempts", ()=>{
 const record={id:'run-merged-summary',kind:'run' as const,workspaceId:'w',conversationId:null,status:'completed',title:'摘要与尝试合并',workspaceLabel:'agentmesh',workspacePath:'/ws',createdAt:'2026-12-29T02:00:00Z',result:{stdout:'',stderr:'',exitCode:0}};
 const summary=(agent_id:string,outcome:string)=>({version:1,task:'审查改动',outcome,process:'核对 diff',source:'stage',generated_at:'2026-12-29T02:01:00Z',source_ref:`reviews/${agent_id}.md`,node_id:'review',agent_id});
 const detail={
  runStatus:{run_status:'completed',title:'摘要与尝试合并',workflow:'w-9d94d0db',stages:['review','decide'],stage_nodes:[{id:'review',type:'review',occurrence:1},{id:'decide',type:'decide',occurrence:1}],
   stage_status:{review:'completed',decide:'completed'},stage_assignments:{review:['a-978c3779','a-ec0466d8'],decide:['current']},
   stage_attempts:{review:[
    {lane_id:'review:a-978c3779',primary_agent:'a-978c3779',actual_agent:'a-978c3779',attempt:1,status:'completed',started_at:'2026-12-29T02:00:00Z',completed_at:'2026-12-29T02:03:00Z',exit_code:0,usage:{input_total:2700000,output_total:0}},
    {lane_id:'review:a-ec0466d8',primary_agent:'a-ec0466d8',actual_agent:'a-ec0466d8',attempt:1,status:'completed',started_at:'2026-12-29T02:00:00Z',completed_at:'2026-12-29T02:09:09Z',exit_code:0,usage:{input_total:5300000,output_total:20600}},
    {lane_id:'review:a-extra',primary_agent:'a-extra',actual_agent:'a-extra',attempt:2,status:'failed',exit_code:1},
   ],decide:[]},
   stage_summaries:{review:[summary('a-978c3779','发现 2 个问题'),summary('a-ec0466d8','无阻塞问题')],decide:[]},
  },
  artifacts:[],events:[],
 };
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:detail as any},onOpenConversation:()=>{}})));
 assert.match(html,/<span class="wsc-stage-summary-agent">a-978c3779<\/span><div class="run-stage-attempt">[\s\S]*?输入 2\.7M Token\u00a0\u00a0输出 0 Token<\/span><span class="run-stage-attempt-state" data-tone="success">完成<\/span><\/div>/);
 assert.match(html,/<span class="wsc-stage-summary-agent">a-ec0466d8<\/span><div class="run-stage-attempt">[\s\S]*?<span class="run-stage-attempt-time" title="[^"]*">时间 \d\d:\d\d:\d\d – \d\d:\d\d:\d\d<\/span><span class="run-stage-attempt-time">耗时 9分09秒<\/span>[\s\S]*?输入 5\.3M Token[\s\S]*?<\/span><span class="run-stage-attempt-state" data-tone="success">完成<\/span><\/div>/);
 assert.doesNotMatch(html,/等待许可|退出码 0<\/span>/,"permit wait and exit code stay out of member cards");
 assert.doesNotMatch(html,/执行记录/,"unmatched attempts render as the same module cards");
 assert.match(html,/<span class="wsc-stage-summary-agent">a-extra<\/span><div class="run-stage-attempt">/);
 assert.equal((html.match(/class="run-stage-attempt"/g)??[]).length,3);
 assert.doesNotMatch(html,/执行方<\/em>a-978c3779、a-ec0466d8/,"merged summary cards replace the duplicate executor meta line");
 assert.match(readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css","utf8"),/\.wsc-stage-summary-head\{[^}]*flex-wrap:wrap/);
 assert.doesNotMatch(readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css","utf8"),/\.wsc-stage-summary\.is-attempt \.wsc-stage-summary-head\{[^}]*border-bottom:0/);
}],
  ["records list refreshes in the background so CLI-created runs appear without a manual reload", () => {
 const recordsSource = readFileSync("apps/studio-web/src/features/workspaces/WorkspaceActivityRecords.tsx", "utf8");
 const clientSource = readFileSync("apps/studio-web/src/features/workspaces/WorkspaceClient.tsx", "utf8");
 assert.match(recordsSource, /document\.visibilityState !== "hidden"/);
 assert.match(recordsSource, /delay = active\(\) \? Math\.min\(30000, Math\.round\(delay \* 1\.5\)\) : 30000/);
 assert.match(clientSource, /if \(document\.visibilityState === "hidden"\)/);
 assert.match(recordsSource, /\[client, selected\?\.workspaceId, selected\?\.kind, selected\?\.id, selected\?\.createdAt, selected\?\.status, selected\?\.outcome\?\.status\]/);
 assert.match(recordsSource, /const sameRecord = detailKeyRef\.current === key;/);
 assert.match(clientSource, /if \(currentInflight && !\(mode === "show" && currentInflight\.mode === "refresh"\)\) return currentInflight\.promise;/);
 assert.match(clientSource, /recordsInFlight\.current\?\.token === token/);
 assert.match(recordsSource, /refreshError: message/);
 assert.match(readFileSync("apps/studio-web/src/features/workspaces/RecordModeTabs.tsx", "utf8"), /initialTab\?: RecordsTab/);
 assert.match(recordsSource, /resolved\?\.signature === recordListSignature\(record\)/);
 assert.match(clientSource, /recordsPageActiveRef\.current = recordsOpen && !settings && recordsTab === "history"/);
 assert.match(clientSource, /if \(!recordsPageActiveRef\.current\)/);
 assert.ok(clientSource.includes('if (recordsOpen) { if (recordsTab === "history") void refreshRecords(); return; }'));
}],
  ["stage summaries use the latest successful attempt and always show the producer", ()=>{
 const record={id:'run-attempt-summary',kind:'run' as const,workspaceId:'w',conversationId:null,status:'completed',title:'重试摘要',workspaceLabel:'agentmesh',workspacePath:'/ws',createdAt:'2026-12-29T02:00:00Z'};
 const detail={
  runStatus:{run_status:'completed',title:'重试摘要',workflow:'w-9d94d0db',stages:['review'],stage_nodes:[{id:'review',type:'review',occurrence:1}],
   stage_status:{review:'completed'},stage_assignments:{review:['a-retry']},
   stage_attempts:{review:[
    {lane_id:'review:a-retry',primary_agent:'a-retry',actual_agent:'a-retry',attempt:1,status:'failed',started_at:'2026-12-29T02:00:00Z',completed_at:'2026-12-29T02:00:10Z',exit_code:1,usage:{input_total:100,output_total:10}},
    {lane_id:'review:a-retry',primary_agent:'a-retry',actual_agent:'a-retry',attempt:2,status:'completed',started_at:'2026-12-29T02:00:20Z',completed_at:'2026-12-29T02:01:00Z',exit_code:0,usage:{input_total:2700000,output_total:0}},
   ],decide:[]},
   stage_summaries:{review:[{version:1,task:'审查',outcome:'通过',process:'核对',source:'stage',generated_at:'2026-12-29T02:01:00Z',source_ref:'reviews/a-retry.md',node_id:'review',agent_id:'a-retry'}]},
  },
  artifacts:[],events:[],
 };
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:detail as any},onOpenConversation:()=>{}})));
 assert.match(html,/<span class="wsc-stage-summary-agent">a-retry<\/span><div class="run-stage-attempt">[\s\S]*?第 2 次尝试[\s\S]*?输入 2\.7M Token\u00a0\u00a0输出 0 Token<\/span><span class="run-stage-attempt-state" data-tone="success">完成<\/span><\/div>/);
 assert.doesNotMatch(html,/执行记录/,"the earlier failed attempt also renders as a card");
 assert.equal((html.match(/class="run-stage-attempt"/g)??[]).length,2);
 const retryTabs=html.match(/<div class="wsc-stage-member-tabs"[\s\S]*?<\/div><div class="wsc-stage-summary-list">/)?.[0]??"";
 assert.ok(retryTabs.indexOf("a-retry · 第 1 次")<retryTabs.indexOf("a-retry · 第 2 次"),"member tabs sort by execution start time");
 assert.match(retryTabs,/<button[^>]*aria-selected="true"[^>]*title="a-retry · 第 2 次 · 完成"[^>]*><span>a-retry · 第 2 次<\/span>/,"the latest analyzed result stays selected by default");
}],
  ["runtime stage summaries match attempts by lane without showing internal provenance or warnings", ()=>{
 const record={id:'run-runtime-summary',kind:'run' as const,workspaceId:'w',conversationId:null,status:'failed',title:'运行时摘要',workspaceLabel:'agentmesh',workspacePath:'/ws',createdAt:'2026-12-29T02:00:00Z'};
 const summary=(agent_id:string,overrides:Record<string,unknown>)=>({version:1,task:`审查产物（${agent_id}）`,outcome:`${agent_id} 结论`,process:'核对 diff',source:'stage',origin:'producer',status:'completed',lane_id:`review:${agent_id}`,attempt:1,generated_at:'2026-12-29T02:01:00Z',source_ref:`reviews/${agent_id}.md`,node_id:'review',agent_id,...overrides});
 const detail={
  runStatus:{run_status:'failed',title:'运行时摘要',workflow:'w-9d94d0db',stages:['review'],stage_nodes:[{id:'review',type:'review',occurrence:1}],
   stage_status:{review:'failed'},stage_assignments:{review:['a-1','a-2']},
   stage_attempts:{review:[
    {lane_id:'review:a-1',primary_agent:'a-1',actual_agent:'a-1',attempt:1,status:'completed',exit_code:0},
    {lane_id:'review:a-2',primary_agent:'a-2',actual_agent:'a-2',attempt:1,status:'failed',exit_code:7},
   ]},
   stage_summaries:{review:[
    summary('a-1',{outcome:'a-1 无阻塞问题'}),
    summary('a-2',{task:'审查产物（a-2）',outcome:'未产出：退出码 7',process:'失败尝试 1 次',origin:'runtime',status:'failed',source_ref:null}),
   ]},
   stage_results:{review:{version:1,task:'审查产物',outcome:'部分成员失败：成功 1 个，失败 1 个（a-2 退出码 7）',process:'共 2 个成员，成功 1 个，失败 1 个',source:'stage',origin:'runtime',status:'partial',generated_at:'2026-12-29T02:01:01Z',source_ref:null,node_id:'review'}},
   stage_summary_warnings:{review:'a-1: stage artifact has warning'},
   summary:{version:1,task:'运行时摘要',outcome:'运行失败：review 阶段未完成',process:'耗时 1.2s',source:'runtime',origin:'runtime',status:'failed',generated_at:'2026-12-29T02:01:02Z',source_ref:null},
   summary_warning:'missing run summary',
  },
  artifacts:[],events:[],
 };
 const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ActivityRecordDetail,{client:{} as any,record,state:{status:'ready',modern:detail as any},onOpenConversation:()=>{}})));
 assert.match(html,/<dt>任务<\/dt><dd class="wsc-stage-detail-purpose">独立审查产物并汇总问题<\/dd>/);
 assert.match(html,/<dd class="wsc-stage-detail-result">部分成员失败：成功 1 个，失败 1 个（a-2 退出码 7）<\/dd>/);
 assert.doesNotMatch(html,/运行时整理|wsc-stage-summary-origin|wsc-stage-summary-warning|wsc-summary-warning|摘要提示/,"internal provenance badges and summary warnings stay out of the main UI");
 assert.match(html,/<dt>摘要诊断<\/dt><dd title="missing run summary；review: a-1: stage artifact has warning">missing run summary；review: a-1: stage artifact has warning<\/dd>/,"diagnostics are only available in More info");
 assert.match(html,/class="wsc-run-brief is-panel" aria-label="运行概览"/,"run overview still renders with runtime fallback summaries");
 assert.match(html,/<span class="wsc-stage-summary-agent">a-2<\/span><div class="run-stage-attempt">[\s\S]*?失败[\s\S]*?退出码 7/);
 assert.match(html,/<span class="wsc-stage-summary-agent">a-2<\/span><div class="run-stage-attempt">[\s\S]*?<dl class="wsc-stage-summary-rows"><div><dt>任务<\/dt><dd>审查产物（a-2）<\/dd><\/div><div><dt>过程<\/dt><dd>失败尝试 1 次<\/dd><\/div><div><dt>结果<\/dt><dd>未产出：退出码 7<\/dd><\/div><\/dl>/);
 assert.doesNotMatch(html,/class="wsc-stage-summary is-attempt"/,"lane_id and attempt match both member summaries without duplicate attempt cards");
 assert.equal((html.match(/class="wsc-stage-summary"/g)??[]).length,2);
 const runtimeTabs=html.match(/<div class="wsc-stage-member-tabs"[\s\S]*?<\/div><div class="wsc-stage-summary-list">/)?.[0]??"";
 assert.match(runtimeTabs,/data-tone="success" data-status="completed"/,"completed member tab carries a success status");
 assert.match(runtimeTabs,/data-tone="danger" data-status="failed"/,"failed member tab carries a danger status");
 const source=readFileSync("apps/studio-web/src/features/workspaces/WorkspaceActivityRecords.tsx","utf8");
 assert.doesNotMatch(source,/overviewWarning|overviewOriginBadge|运行时整理|摘要提示/,"overview no longer receives warning or provenance props");
 assert.match(source,/function stageResultOf<T>/,"UI stage result fallback stays local to the frontend");
 assert.match(source,/attempt\.lane_id === `\$\{node\.id\}:synthesis` && attempt\.status === "completed"/,"completed synthesis attempts do not duplicate member cards");
 const css=readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css","utf8");
 assert.doesNotMatch(css,/\.wsc-stage-summary-warning|\.wsc-summary-warning|\.wsc-stage-summary-origin/,"removed summary warning and provenance badge styles");
}],
]));
