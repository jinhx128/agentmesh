import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { StudioApiError, type StudioApiClient } from "../apps/studio-web/src/api/client.js";
import { conversationControlSettled, errorAfterRuntimeRecovery, isRuntimeConnectionError, prefetchConversation, refreshConversationConnection, submitConversationControl } from "../apps/studio-web/src/features/workspaces/connection.js";
import { ConversationQueueNotice } from "../apps/studio-web/src/features/workspaces/ConversationQueueNotice.js";

function fixture() {
  const conversation: any = { id: "c", workspaceId: "w", revision: 1, state: "active", participants: [], transport: { queue: { frozen: true, reason: "service_restart" }, messages: [], events: [] } };
  const requests: any[] = [];
  let fail = true;
  const client = {
    getJson: async (route: string) => route.includes("/timeline?") ? { entries: [], messages: [], hasMore: false, nextBefore: 1 } : structuredClone(conversation),
    postJson: async (_route: string, body: any) => {
      requests.push(body);
      if (fail) { fail = false; throw new StudioApiError({ kind: "network", message: "无法连接本地 AgentMesh 服务", url: "" }); }
      assert.equal(body.expectedRevision, conversation.revision);
      conversation.transport.queue.frozen = false;
      conversation.transport.queue.reason = "none";
      conversation.revision++;
      return { conversationId: "c", revision: conversation.revision };
    },
  } as unknown as StudioApiClient;
  return { conversation, requests, client };
}

test("selected conversation retries a failed resume on its next successful poll with the same request identity", async () => {
  const f = fixture();
  await assert.rejects(refreshConversationConnection(f.client, "w", "c", () => true), /无法连接/);
  const snapshot = await refreshConversationConnection(f.client, "w", "c", () => true);
  assert.equal(snapshot?.conversation.transport?.queue.frozen, false);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[0].requestId, f.requests[1].requestId);
  assert.deepEqual(f.requests[0].command, { kind: "resume", target: { kind: "queue" } }, "auto recovery unfreezes only the queue");
  await refreshConversationConnection(f.client, "w", "c", () => true);
  assert.equal(f.requests.length, 2, "successful recovery should not issue another resume");
});

test("a stale selection never resumes a conversation loaded after navigation", async () => {
  const f = fixture();
  assert.equal(await refreshConversationConnection(f.client, "w", "c", () => false), undefined);
  assert.equal(f.requests.length, 0);
});

test("selected polling preserves explicit pause, pending controls and unknown result freezes", async () => {
  for (const scenario of ["pause", "pending", "unknown", "classification-unknown"]) {
    const f = fixture();
    if (scenario === "pause") { f.conversation.state = "paused"; f.conversation.transport.queue.reason = "user"; }
    if (scenario === "pending") f.conversation.pendingControl = { kind: "pause" };
    if (scenario === "unknown") f.conversation.transport.messages = [{ status: "unknown" }];
    if (scenario === "classification-unknown") f.conversation.transport.messages = [{ classificationAttempts: [{ state: "unknown" }] }];
    const result = await refreshConversationConnection(f.client, "w", "c", () => true);
    assert.equal(result?.conversation.transport?.queue.frozen, true);
    assert.equal(f.requests.length, 0, scenario);
  }
});

test("recovery revision conflicts re-read on the next poll rather than permanently suppressing resume", async () => {
  const f = fixture(); let first = true;
  const original = f.client.postJson;
  f.client.postJson = async (...args) => {
    if (first) { first = false; f.conversation.revision++; throw new StudioApiError({ kind: "http", message: "REVISION_CONFLICT", status: 409, url: "" }); }
    return original(...args);
  };
  assert.equal((await refreshConversationConnection(f.client, "w", "c", () => true))?.conversation.revision, 1);
  await assert.rejects(refreshConversationConnection(f.client, "w", "c", () => true), /无法连接/);
  const result = await refreshConversationConnection(f.client, "w", "c", () => true);
  assert.equal(result?.conversation.transport?.queue.frozen, false);
  assert.equal(f.requests[0].expectedRevision, 2);
});

test("connection recognition does not classify business or authorization failures as reconnectable", () => {
  for (const value of ["Runtime connection unavailable; reconnect before retrying an execution.", "正在重新连接本地服务", new StudioApiError({ kind: "network", message: "offline", url: "" })]) assert.equal(isRuntimeConnectionError(value), true);
  for (const value of [undefined, "FILE_SCOPE_DENIED", "REVISION_CONFLICT", "UNSUPPORTED_PROFILE", new StudioApiError({ kind: "http", message: "SERVICE_DRAINING", status: 503, url: "" })]) assert.equal(isRuntimeConnectionError(value), false);
});

test("successful reads clear offline notices but retain unconfirmed operations and business failures", () => {
  assert.equal(errorAfterRuntimeRecovery("正在重新连接本地服务"), undefined);
  assert.equal(errorAfterRuntimeRecovery("REVISION_CONFLICT"), "REVISION_CONFLICT");
  const message = errorAfterRuntimeRecovery("正在重新连接本地服务。刚才的操作未收到确认，请连接恢复后核对状态。");
  assert.match(message!, /操作未收到确认/);
  assert.equal(isRuntimeConnectionError(message), false, "a recovered connection must not hide the unconfirmed result");
});

test("queue notices show one reconnect state and report pause and reconciliation without duplicating composer controls", () => {
  const f = fixture();
  const render = (reconnecting: boolean) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationQueueNotice, { conversation: f.conversation, reconnecting })));
  assert.doesNotMatch(render(true), /正在恢复|继续会话|会话已暂停/);
  assert.doesNotMatch(render(false), /正在恢复会话|继续会话|role="status"/, "automatic recovery belongs in the header only");
  f.conversation.transport.queue.reason = "user";
  assert.doesNotMatch(render(false), /role="status"|会话已暂停|可从这里继续/, "durable pause is shown by the timeline event, not a duplicate top banner");
  const fallback = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationQueueNotice, { conversation: f.conversation, reconnecting: false,
    showContinue: true, onContinue: async () => {} })));
  assert.match(fallback, />继续<\/button>/); assert.match(fallback, /会话已暂停，可继续当前中断的请求。/);
  const named = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationQueueNotice, { conversation: f.conversation, reconnecting: false,
    showContinue: true, continueTarget: { sequence: 12, preview: "旧请求" }, onContinue: async () => {} })));
  assert.match(named, /第 12 条请求已暂停：旧请求，可继续该请求。/);
  const queue = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationQueueNotice, { conversation: f.conversation, reconnecting: false,
    showQueue: true, queueCount: 2, onResumeQueue: async () => {} })));
  assert.match(queue, /会话已暂停，还有 2 条排队消息。/); assert.match(queue, /恢复队列（2）/); assert.doesNotMatch(queue, />继续<\/button>/);
  f.conversation.transport.messages = [{ status: "unknown" }];
  assert.match(render(false), /有执行结果待核对/); assert.doesNotMatch(render(false), /继续会话/);
});

test("background preload reads a restart-frozen conversation without resuming it", async () => {
  const f = fixture();
  const snapshot = await prefetchConversation(f.client, "w", "c");
  assert.equal(snapshot.conversation.transport?.queue.frozen, true);
  assert.equal(f.requests.length, 0, "only opening a conversation may resume its queue");
});

test("opening shows the first read's history before the automatic resume finishes", async () => {
  const f = fixture(); const order: string[] = [];
  const original = f.client.postJson;
  // The fixture fails its first resume once; retry so this test measures ordering, not failure handling.
  f.client.postJson = (async (route: string, body: unknown) => { order.push("resume"); return original(route, body).catch(() => original(route, body)); }) as typeof original;
  const result = await refreshConversationConnection(f.client, "w", "c", () => true, undefined, () => order.push("view"), first => { order.push("history"); assert.equal(first.conversation.transport?.queue.frozen, true); });
  assert.deepEqual(order.slice(0, 2).sort(), ["history", "view"].sort());
  assert.ok(order.indexOf("history") < order.indexOf("resume"));
  assert.equal(result?.conversation.transport?.queue.frozen, false);
});

test("pause refreshes a stale revision and succeeds without showing a conflict", async()=>{
  let revision=1; const sent:any[]=[];
  const client={getJson:async()=>{revision=2;return {id:"c",workspaceId:"w",revision,state:"active"};},postJson:async(_route:string,body:any)=>{sent.push(body);if(sent.length===1)throw new StudioApiError({kind:"http",status:409,message:"REVISION_CONFLICT",url:"/commands"});return {conversationId:"c",revision:revision+1,sequence:1};}} as unknown as StudioApiClient;
  const receipt=await submitConversationControl(client,"/commands","/conversation",{schemaVersion:1,clientId:"desktop",requestId:"pause-once",workspaceId:"w",conversationId:"c",expectedRevision:1,command:{kind:"pause"}},view=>view.state==="paused");
  assert.equal(receipt?.revision,3);assert.deepEqual(sent.map(body=>body.expectedRevision),[1,2]);assert.equal(sent[0].requestId,sent[1].requestId);
});

test("pause treats an already pending stop as success after a conflict",async()=>{
  let sent=0;
  const client={getJson:async()=>({id:"c",workspaceId:"w",revision:3,state:"active",pendingControl:{kind:"pause"}}),postJson:async()=>{sent++;throw new StudioApiError({kind:"http",status:409,message:"REVISION_CONFLICT",url:"/commands"});}} as unknown as StudioApiClient;
  const receipt=await submitConversationControl(client,"/commands","/conversation",{schemaVersion:1,clientId:"desktop",requestId:"pause-pending",workspaceId:"w",conversationId:"c",expectedRevision:1,command:{kind:"pause"}},view=>view.state==="paused"||view.pendingControl?.kind==="pause");
  assert.equal(receipt,undefined);assert.equal(sent,1);
});

test("a stale resume never replays onto a changed default target", async () => {
  let sent = 0;
  const client = { getJson: async () => ({ id: "c", workspaceId: "w", revision: 3, state: "paused", messageRevisionStatus: { continueMessageId: "new-root", resumeTargets: [{ rootMessageId: "new-root", isDefault: true }] } }),
    postJson: async () => { sent++; throw new StudioApiError({ kind: "http", status: 409, message: "REVISION_CONFLICT", url: "/commands" }); } } as unknown as StudioApiClient;
  await assert.rejects(submitConversationControl(client, "/commands", "/conversation", { schemaVersion: 1, clientId: "desktop", requestId: "resume-once", workspaceId: "w", conversationId: "c", expectedRevision: 1, command: { kind: "resume" } }, view => view.state === "active" && !view.pendingControl), /REVISION_CONFLICT/);
  assert.equal(sent, 1, "a moved resume target is refreshed for the user instead of retried silently");
});

test("an explicit historical resume conflict stays an error while the target remains paused", async () => {
  const command = { kind: "resume" as const, target: { kind: "roots" as const, rootMessageIds: ["old"] } };
  let targetPaused = true, targetRemoved = false, posts = 0;
  const client = { getJson: async () => ({ id: "c", workspaceId: "w", revision: 3, state: "active", primaryParticipantId: "a", primaryRevision: 0, participants: [],
      transport: { queue: { frozen: false, reason: "none" }, messages: [], events: [] }, messageRevisionStatus: { continueMessageId: "latest", resumeTargets: [
        ...(targetRemoved ? [] : [{ rootMessageId: "old", sequence: 1, preview: "old", executionIds: targetPaused ? ["old-x"] : [], workItemIds: [], isDefault: false }]),
        { rootMessageId: "latest", sequence: 2, preview: "latest", executionIds: ["new-x"], workItemIds: [], isDefault: true }], resumeQueue: { count: 0, messageIds: [] } } }),
    postJson: async () => { posts++; throw new StudioApiError({ kind: "http", status: 409, message: "REVISION_CONFLICT", url: "/commands" }); } } as unknown as StudioApiClient;
  await assert.rejects(submitConversationControl(client, "/commands", "/conversation", { schemaVersion: 1, clientId: "desktop", requestId: "old-root-resume", workspaceId: "w", conversationId: "c", expectedRevision: 1, command },
    view => conversationControlSettled(view, command)), /REVISION_CONFLICT/);
  assert.equal(posts, 1, "a conflicting historical resume is never replayed onto another target");
  targetPaused = false;
  assert.equal(await submitConversationControl(client, "/commands", "/conversation", { schemaVersion: 1, clientId: "desktop", requestId: "old-root-done", workspaceId: "w", conversationId: "c", expectedRevision: 1, command },
    view => conversationControlSettled(view, command)), undefined);
  targetRemoved = true;
  await assert.rejects(submitConversationControl(client, "/commands", "/conversation", { schemaVersion: 1, clientId: "desktop", requestId: "old-root-gone", workspaceId: "w", conversationId: "c", expectedRevision: 1, command },
    view => conversationControlSettled(view, command)), /REVISION_CONFLICT/, "a vanished explicit target is not silently treated as resumed");
});

test("a default resume conflict is not settled when the prior default became a still-paused historical target", () => {
  const before: any = { id: "c", workspaceId: "w", revision: 1, state: "paused",
    messageRevisionStatus: { continueMessageId: "old", resumeTargets: [{ rootMessageId: "old", sequence: 1, preview: "old", executionIds: ["old-x"], workItemIds: [], isDefault: true }], resumeQueue: { count: 0, messageIds: [] } } };
  const after: any = { id: "c", workspaceId: "w", revision: 2, state: "active", transport: { queue: { frozen: false, reason: "none" }, messages: [], events: [] },
    messageRevisionStatus: { continueMessageId: null, resumeTargets: [{ rootMessageId: "old", sequence: 1, preview: "old", executionIds: ["old-x"], workItemIds: [], isDefault: false }], resumeQueue: { count: 0, messageIds: [] } } };
  assert.equal(conversationControlSettled(after, { kind: "resume" }, before), false);
  const resumed = { ...after, messageRevisionStatus: { ...after.messageRevisionStatus, resumeTargets: [] } };
  assert.equal(conversationControlSettled(resumed, { kind: "resume" }, before), true);
});

test("continue visibility follows the timeline round even when the root message left the page", async () => {
  const { timelineContinueVisible } = await import("../apps/studio-web/src/features/workspaces/connection.js");
  const reply: any = { id: "reply", sequence: 2, text: "answer", status: "succeeded", senderParticipantId: "a", executionId: "x", addressedParticipantIds: ["a"], primaryRevision: 0 };
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "paused", revision: 1, delegations: [] };
  const conversation: any = { id: "c", workspaceId: "w", state: "paused", participants: [], transport: { queue: { frozen: true, reason: "user" }, messages: [reply] }, executions: [execution] };
  const page: any = { entries: [{ type: "message", message: reply, position: 2 }], messages: [reply], hasMore: true, nextBefore: 2 };
  assert.equal(timelineContinueVisible(page, conversation, "root", true), true);
  assert.equal(timelineContinueVisible(page, conversation, "other-root", true), false);
});

test("a queue resume conflict is not settled while paused Work with a queued origin remains paused", () => {
  const work = { goal: { id: "w", title: "W", state: "paused", revision: 1 }, authority: { originMessageId: "origin", coordinatorParticipantId: "a", authorityRevision: 0 },
    tasks: [], conversationSuspendedState: "active" };
  const before: any = { id: "c", workspaceId: "w", revision: 1, state: "paused", work: [work],
    messageRevisionStatus: { continueMessageId: "old", resumeTargets: [{ rootMessageId: "old", sequence: 1, preview: "old", executionIds: ["old-x"], workItemIds: [], isDefault: true }], resumeQueue: { count: 1, messageIds: ["origin"] } } };
  const after: any = { id: "c", workspaceId: "w", revision: 2, state: "active", work: [work,], transport: { queue: { frozen: false, reason: "none" }, messages: [], events: [] },
    messageRevisionStatus: { continueMessageId: null, resumeTargets: [{ rootMessageId: "origin", sequence: 2, preview: "origin", executionIds: [], workItemIds: ["w"], isDefault: false }], resumeQueue: { count: 0, messageIds: [] } } };
  const command = { kind: "resume" as const, target: { kind: "queue" as const } };
  assert.equal(conversationControlSettled(after, command, before), false);
  const resumed: any = { ...after, work: [{ ...work, goal: { ...work.goal, state: "active" }, conversationSuspendedState: undefined }],
    messageRevisionStatus: { ...after.messageRevisionStatus, resumeTargets: [] } };
  assert.equal(conversationControlSettled(resumed, command, before), true);
});

test("continue visibility does not hide a Work-only or coordinated-retry continue behind the wrong round", async () => {
  const { timelineContinueVisible } = await import("../apps/studio-web/src/features/workspaces/connection.js");
  const root: any = { id: "root", sequence: 1, text: "work", status: "succeeded", senderParticipantId: undefined, addressedParticipantIds: ["a"], primaryRevision: 0 };
  const reply: any = { id: "reply", sequence: 2, text: "answer", status: "succeeded", senderParticipantId: "a", executionId: "x", addressedParticipantIds: ["a"], primaryRevision: 0 };
  const workExecution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "a", state: "paused", revision: 1, delegations: [] };
  const workConversation: any = { id: "c", workspaceId: "w", state: "paused", participants: [], transport: { queue: { frozen: true, reason: "user" }, messages: [root, reply] }, executions: [workExecution],
    messageRevisionStatus: { resumeTargets: [{ rootMessageId: "root", sequence: 1, preview: "work", executionIds: [], workItemIds: ["w"], isDefault: true }] } };
  const replyPage: any = { entries: [{ type: "message", message: reply, position: 2 }], messages: [reply], hasMore: true, nextBefore: 2 };
  assert.equal(timelineContinueVisible(replyPage, workConversation, "root", true), false, "Work continue exists only on the off-page root");

  const original: any = { id: "original", sequence: 1, text: "old", status: "failed", addressedParticipantIds: ["b"], primaryRevision: 0 };
  const retry: any = { id: "retry", sequence: 2, text: "retry", status: "succeeded", addressedParticipantIds: ["b"], retryOfExecutionId: "x", primaryRevision: 0 };
  const retryExecution: any = { id: "x", rootMessageId: "retry", ownerParticipantId: "b", state: "paused", revision: 1, delegations: [] };
  const retryConversation: any = { id: "c", workspaceId: "w", state: "paused", participants: [], transport: { queue: { frozen: true, reason: "user" }, messages: [original, retry] }, executions: [retryExecution],
    messageRevisionStatus: { resumeTargets: [{ rootMessageId: "original", sequence: 1, preview: "old", executionIds: ["x"], workItemIds: [], isDefault: true }] } };
  const retryPage: any = { entries: [{ type: "message", message: retry, position: 2 }], messages: [retry], hasMore: true, nextBefore: 2 };
  assert.equal(timelineContinueVisible(retryPage, retryConversation, "original", true), true, "the execution-level continue is already visible on the retry root");
});
