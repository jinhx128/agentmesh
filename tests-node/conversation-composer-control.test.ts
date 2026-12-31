import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import type { ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../apps/studio-web/src/api/client.js";
import { ConversationComposer } from "../apps/studio-web/src/features/workspaces/ConversationComposer.js";

const idle: ConversationView = { id: "c", workspaceId: "w", title: "Team", state: "active", revision: 1,
  primaryParticipantId: "a", primaryRevision: 0, participants: [],
  transport: { messages: [], events: [], queue: { frozen: false, reason: "none", ownerInstanceId: "runtime" } } };
const active: ConversationView = { ...idle, primaryChange: { allowed: false, reasons: [{ code: "MEMBER_RUNNING" }] } };
function actions(conversation: ConversationView, text = "", extra: Partial<React.ComponentProps<typeof ConversationComposer>> = {}) {
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationComposer, {
    client: {} as StudioApiClient, conversation, text, busy: false, options: { participantIds: [], attachmentIds: [] },
    onText() {}, onOptions() {}, async onSubmit() {}, async onControl() {}, ...extra,
  })));
  return Array.from(html.slice(html.indexOf('composer-send-actions')).matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g),
    ([, attributes, content]) => ({ label: /aria-label="([^"]+)"/.exec(attributes)?.[1] ?? content.replace(/<[^>]+>/g, ""), disabled: /\bdisabled(?:\s|=|$)/.test(attributes) }));
}
const enabled = (label: string) => ({ label, disabled: false });
const disabled = (label: string) => ({ label, disabled: true });

test("the primary button follows actual activity, and queued input can still be sent to another member", () => {
  assert.deepEqual(actions(idle), [disabled("发送")]);
  assert.deepEqual(actions(idle, "草稿"), [enabled("发送")]);
  assert.deepEqual(actions(active), [enabled("暂停当前会话的全部成员")]);
  const queued: ConversationView = { ...idle, transport: { ...idle.transport!, messages: [{ id: "next", sequence: 1, text: "任务", addressedParticipantIds: ["b"], primaryRevision: 0, status: "queued" }] } };
  assert.deepEqual(actions(queued, "给另一位成员"), [enabled("发送消息")]);
  queued.transport!.messages[0].status = "succeeded";
  assert.deepEqual(actions(queued), [disabled("发送")]);
});

test("empty drafts cannot be sent and Enter submits a valid draft", () => {
  assert.deepEqual(actions(idle, "   "), [disabled("发送")]);
  assert.deepEqual(actions(active, "   "), [enabled("暂停当前会话的全部成员")]);
  const source = readFileSync("apps/studio-web/src/features/workspaces/ConversationComposer.tsx", "utf8");
  assert.match(source, /const send = async \(\) => \{\s*if \(!canSend\) return;/);
  assert.match(source, /event\.key === "Enter" && \(event\.metaKey \|\| event\.ctrlKey \|\| !event\.shiftKey\)/);
  assert.match(source, /if \(canSend\)\s*void send\(\);/);
  assert.match(source, /if \(composing \|\| event\.nativeEvent\.isComposing \|\| event\.nativeEvent\.keyCode === 229\)\s*return;/);
});

test("the composer sends a draft while paused and keeps the empty send button disabled", () => {
  const paused: ConversationView = { ...active, state: "paused", transport: { ...idle.transport!, queue: { ...idle.transport!.queue, frozen: true, reason: "user" } } };
  assert.deepEqual(actions(paused), [disabled("发送")]);
  assert.deepEqual(actions(paused, "", { reconnecting: true }), [disabled("发送")]);
  assert.deepEqual(actions(paused, "新消息"), [enabled("发送")]);
  assert.deepEqual(actions(paused, "新消息", { reconnecting: true }), [disabled("发送")]);
  const budgetWaiting: ConversationView = { ...idle,
    executions: [{ id: "x", ownerParticipantId: "a", rootMessageId: "root", state: "waiting", waitingReason: "budget", delegations: [], budget: { maxCalls: 2, calls: 2, maxDurationMs: 1000, elapsedMs: 1000 } } as any],
    transport: { ...idle.transport!, messages: [
      { id: "root", sequence: 1, text: "任务", addressedParticipantIds: ["a"], primaryRevision: 0, status: "running" },
      { id: "dispatch", sequence: 2, executionId: "x", text: "分工", addressedParticipantIds: ["b"], primaryRevision: 0, status: "queued" },
    ] } };
  assert.deepEqual(actions(budgetWaiting), [disabled("发送")]);
  const pending = { kind: "pause", requestId: "r", requestedAt: "t", state: "stopping" } as const;
  assert.deepEqual(actions({ ...active, pendingControl: pending }, "草稿"), [disabled("正在停止")]);
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationComposer, { client: {} as StudioApiClient, conversation: { ...active, pendingControl: pending }, text: "草稿", busy: false, options: { participantIds: [], attachmentIds: [] }, onText() {}, onOptions() {}, async onSubmit() {}, async onControl() {} }))), /停止中/);
  assert.deepEqual(actions({ ...paused, pendingControl: { ...pending, state: "waiting_reconcile" } }), [disabled("待核对")]);
  const unconfirmed: ConversationView = { ...idle, transport: { ...idle.transport!, messages: [{ id: "bad", sequence: 1, text: "任务", addressedParticipantIds: ["a"], primaryRevision: 0,
    status: "failed", attempts: [{ id: "t", epoch: 1, state: "failed", code: "RESULT_UNCONFIRMED", unspawned: false, startedAt: null, endedAt: null }] }] } };
  assert.deepEqual(actions(unconfirmed), [disabled("待核对")], "a settled unconfirmed result still blocks pause/delete controls");
  const projected: ConversationView = { ...idle, executionRecovery: { unconfirmedExecutionIds: ["e"], unconfirmedRootMessageIds: ["bad"], partialFailures: {}, unknownBlocked: true } };
  assert.deepEqual(actions(projected), [disabled("待核对")]);
  assert.deepEqual(actions({ ...idle, transport: { ...idle.transport!, queue: { ...paused.transport!.queue, reason: "service_restart" } } }), [disabled("正在继续会话")]);
});

test("send, continue and pause share the same small circular primary style", async()=>{
  const render=(conversation:ConversationView,text="")=>renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ConversationComposer,{client:{} as StudioApiClient,conversation,text,busy:false,options:{participantIds:[],attachmentIds:[]},onText(){},onOptions(){},async onSubmit(){},async onControl(){}})));
  const primary=(conversation:ConversationView,text="")=>/class="[^"]*message-action-primary[^"]*"[^>]*data-variant="filled"/.test(render(conversation,text))&&/--ai-size:calc\(1\.75rem[^>]*--ai-radius:var\(--mantine-radius-xl\)/.test(render(conversation,text));
  const paused:ConversationView={...active,state:"paused",transport:{...idle.transport!,queue:{...idle.transport!.queue,frozen:true,reason:"user"}}};
  const pending={kind:"pause",requestId:"r",requestedAt:"t",state:"stopping"} as const;
  assert.ok(primary(idle,"发送"),"send uses the circular style");assert.ok(primary(active),"pause uses the same style");assert.ok(primary(paused,"草稿"),"draft send uses the same style");assert.ok(primary({...active,pendingControl:pending}),"stopping keeps the same style");assert.ok(primary({...idle,transport:{...idle.transport!,queue:{...idle.transport!.queue,frozen:true,reason:"service_restart"}}}),"auto-resume keeps the same size and style");
  const css=(await import("node:fs")).readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css","utf8");
  assert.match(css,/\.message-action-primary\s*\{\s*border-radius:\s*50%\s*!important;\s*background:\s*#1c1c1c;\s*color:\s*#fff;/);assert.match(css,/\.message-action-primary:disabled[^}]*background:\s*var\(--studio-n-3\)/);
});

test("editing the last message during execution keeps the dedicated resubmit action", () => {
  assert.deepEqual(actions(active, "修改后的内容", { messageOnly: true, submitLabel: "修改并重新发送" }), [enabled("修改并重新发送")]);
});

test("send actions use the upward-arrow logo",async()=>{
  const React=(await import("react")).default;const {renderToStaticMarkup}=await import("react-dom/server");const {SendMessageIcon}=await import("../apps/studio-web/src/features/workspaces/WorkspaceIcons.js");
  const html=renderToStaticMarkup(React.createElement(SendMessageIcon,{size:18}));
  assert.match(html,/M10 15\.5V4\.5M5\.5 9 10 4\.5 14\.5 9/);assert.doesNotMatch(html,/m3 3 14 7/);
});
