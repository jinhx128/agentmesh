import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { StudioApiError, type StudioApiClient } from "../apps/studio-web/src/api/client.js";
import { errorAfterRuntimeRecovery, isRuntimeConnectionError, prefetchConversation, refreshConversationConnection, submitConversationControl } from "../apps/studio-web/src/features/workspaces/connection.js";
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
  assert.doesNotMatch(render(false), /role="status"|会话已暂停|当前页没有可恢复消息入口/, "durable pause is shown by the timeline event, not a duplicate top banner");
  const fallback = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationQueueNotice, { conversation: f.conversation, reconnecting: false,
    showContinue: true, onContinue: async () => {} })));
  assert.match(fallback, />继续<\/button>/); assert.match(fallback, /当前页没有可恢复消息入口/);
  assert.doesNotMatch(fallback, /会话已暂停/);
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
