import assert from "node:assert/strict";
import test from "node:test";
import type { MessageExecution } from "@agentmesh/sdk";
import type { TimelineMessage } from "../apps/studio-web/src/features/workspaces/reply-rounds.js";
import { roundActivity } from "../apps/studio-web/src/features/workspaces/round-activity.js";

const at = (sec: number) => `2026-11-27T09:10:${String(sec).padStart(2, "0")}.000Z`;
function message(sequence: number, overrides: Partial<TimelineMessage> = {}): TimelineMessage {
  return { id: `m${sequence}`, sequence, text: "", status: "succeeded", addressedParticipantIds: ["alpha"], primaryRevision: 1, ...overrides };
}
const exec: MessageExecution = { id: "e", rootMessageId: "m1", ownerParticipantId: "alpha", revision: 4, state: "active",
  budget: { calls: 2, maxCalls: 8, elapsedMs: 100, maxDurationMs: 30000, members: [{ participantId: "alpha", limit: 8, charged: 2, reserved: 0 }] },
  resultMessageId: null, closingMessageId: null, delegations: [{ id: "d", parentId: null, ownerParticipantId: "beta", reviewerParticipantId: null, request: "核对接口", dependsOn: [], depth: 1, revision: 1, state: "failed", inputMessageIds: [], dispatchMessageId: "m2", resultMessageId: null }] };

test("round history orders receipts by actual time, identifies the assignment and keeps simultaneous requests separate", () => {
  const root = message(1, { createdAt: at(1), deliveries: [{ participantId: "alpha", turnId: "a", state: "succeeded", outputMessageId: "m3" }],
    attempts: [{ id: "a", epoch: 1, state: "succeeded", code: null, unspawned: false, startedAt: at(2), endedAt: at(5) }] });
  const dispatch = message(2, { createdAt: at(3), text: "runtime prompt", internal: true, executionId: "e", delegationId: "d", addressedParticipantIds: ["beta"], deliveries: [{ participantId: "beta", turnId: "b", state: "failed", outputMessageId: null }],
    attempts: [{ id: "b", epoch: 1, state: "failed", code: "timeout", unspawned: false, startedAt: at(4), endedAt: at(7) }] });
  const reply = message(3, { senderParticipantId: "alpha", executionId: "e", createdAt: at(5) });
  const unrelated = message(4, { senderParticipantId: "gamma", executionId: "other", createdAt: at(6) });
  const rows = roundActivity("m1", [exec], new Map([unrelated, dispatch, reply, root].map(m => [m.id, m])));
  assert.deepEqual(rows.map(r => [r.at, r.participantId, r.action]), [[at(1), undefined, "消息已发送"], [at(2), "alpha", "开始处理"], [at(3), "beta", "分工已排队"], [at(4), "beta", "开始处理"], [at(5), "alpha", "已提交回复"], [at(7), "beta", "调用超时，未提交回复"]]);
  assert.equal(rows.find(r => r.action === "分工已排队")?.assignment, "核对接口");
  assert.ok(!JSON.stringify(rows).includes("runtime prompt"));
});

test("partial older pages use the visible reply and untimed delegation status without inventing timestamps", () => {
  const reply = message(3, { senderParticipantId: "alpha", executionId: "e", createdAt: at(5) });
  assert.deepEqual(roundActivity("m1", [exec], new Map([[reply.id, reply]])).map(e => [e.at, e.participantId, e.action]), [[at(5), "alpha", "已提交回复"], [undefined, "beta", "分工未完成"]]);
});

test("retry preserves the previous attempt without attributing it to an unverified recipient", () => {
  const root = message(1, { createdAt: at(1), addressedParticipantIds: ["alpha", "beta"], deliveries: [], attempts: [{ id: "old", epoch: 1, state: "failed", code: "PROVIDER_PREPARE_FAILED", unspawned: true, startedAt: null, endedAt: at(2) }] });
  assert.deepEqual(roundActivity(root.id, [], new Map([[root.id, root]])).at(-1), { id: "old:end", at: at(2), participantId: undefined, action: "处理失败" });
});

test("a requeue is listed in the request's log in time order, without the chat-level message number", () => {
  const root = { id: "root", sequence: 1, text: "hi", addressedParticipantIds: ["a"], status: "running", createdAt: "2026-11-29T00:34:00.000Z", deliveries: [] } as unknown as TimelineMessage;
  const entries = roundActivity("root", [], new Map([["root", root]]), [{ id: "9", at: "2026-11-29T02:01:33.000Z", title: "第 1 条消息已重新排队" }]);
  assert.deepEqual(entries.map(entry => entry.action), ["消息已发送", "消息已重新排队"]);
  assert.equal(entries[1].at, "2026-11-29T02:01:33.000Z");
});

test("after the final answer, every coordinator progress update moves from the replies into 详细记录", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { MantineProvider } = await import("@mantine/core");
  const { ConversationReplyRound } = await import("../apps/studio-web/src/features/workspaces/ConversationReplyRound.js");
  const { roundActivity } = await import("../apps/studio-web/src/features/workspaces/round-activity.js");
  const at = (s: number) => new Date(Date.UTC(2026, 10, 30, 3, 0, s)).toISOString();
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "g", state: "completed", resultMessageId: "final", closingMessageId: "close", delegations: [] };
  const root: any = { id: "root", sequence: 1, createdAt: at(0), addressedParticipantIds: ["g"], deliveries: [{ participantId: "g", turnId: "t1", state: "succeeded", outputMessageId: "opening" }], attempts: [{ id: "t1", state: "succeeded", startedAt: at(1), endedAt: at(5) }] };
  const read: any = { id: "read", sequence: 3, internal: true, executionId: "x", createdAt: at(6), addressedParticipantIds: ["g"], deliveries: [{ participantId: "g", turnId: "t2", state: "succeeded", outputMessageId: "replan" }], attempts: [{ id: "t2", state: "succeeded", startedAt: at(6), endedAt: at(9) }] };
  const close: any = { id: "close", sequence: 6, executionId: "x", createdAt: at(20), addressedParticipantIds: ["g"], deliveries: [{ participantId: "g", turnId: "t3", state: "succeeded", outputMessageId: "final" }], attempts: [{ id: "t3", state: "succeeded", startedAt: at(20), endedAt: at(30) }] };
  const reply = (id: string, text: string, s: number) => ({ id, sequence: s, senderParticipantId: "g", executionId: "x", createdAt: at(s), text });
  const replies: any[] = [reply("opening", "我先核对原问题。", 5), reply("replan", "已核对：只请 DeepSeek 重试。", 9), reply("final", "最终结论", 30)];
  const lookup = new Map<string, any>([["root", root], ["read", read], ["close", close], ...replies.map(m => [m.id, m] as [string, any])]);
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationReplyRound, {
    round: { id: "root", root, replies, executions: [execution], final: { execution, messageId: "final" } } as any, member: () => "gpt",
    renderMessage: (m: any) => React.createElement("p", { key: m.id }, m.text), messages: lookup, folded: true, roles: {}, statuses: null, superseded: false })));
  assert.match(html, /<p>最终结论<\/p>/);
  assert.doesNotMatch(html, /我先核对原问题|只请 DeepSeek 重试/);
  const entries = roundActivity("root", [execution], lookup);
  assert.equal(entries.find(e => e.id === "t1:end")?.assignment, "我先核对原问题。");
  assert.equal(entries.find(e => e.id === "t2:end")?.assignment, "已核对：只请 DeepSeek 重试。");
  assert.equal(entries.find(e => e.id === "t3:end")?.assignment, undefined, "the final answer stays in the replies");
  // Before the final answer exists, progress stays where it is.
  assert.equal(roundActivity("root", [{ ...execution, resultMessageId: null, state: "running" }], lookup).find(e => e.id === "t2:end")?.assignment, undefined);
});

test("when the summary did not finish, the coordinator's column lists what each member handed back and why one did not", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { MantineProvider } = await import("@mantine/core");
  const { ConversationReplyRound } = await import("../apps/studio-web/src/features/workspaces/ConversationReplyRound.js");
  const { unfinishedResults } = await import("../apps/studio-web/src/features/workspaces/reply-rounds.js");
  const at = (s: number) => new Date(Date.UTC(2026, 11, 3, 3, 0, s)).toISOString();
  const execution: any = { id: "x", rootMessageId: "root", ownerParticipantId: "g", state: "failed", resultMessageId: null, closingMessageId: "close", delegations: [
    { id: "a", ownerParticipantId: "c", state: "done", resultMessageId: "rc", dispatchMessageId: "dc" },
    { id: "b", ownerParticipantId: "z", state: "failed", resultMessageId: null, dispatchMessageId: "dz" }] };
  const root: any = { id: "root", sequence: 1, createdAt: at(0), addressedParticipantIds: ["g", "c", "z"], routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "g" },
    deliveries: [{ participantId: "g", turnId: "t0", state: "succeeded", outputMessageId: "opening" }], attempts: [{ id: "t0", state: "succeeded" }] };
  const dz: any = { id: "dz", sequence: 3, executionId: "x", addressedParticipantIds: ["z"], deliveries: [{ participantId: "z", turnId: "tz", state: "failed", outputMessageId: null }],
    attempts: [{ id: "tz", state: "failed", code: "timeout", cliError: "CANCELLED", startedAt: at(0), endedAt: at(113) }] };
  const replies: any[] = [{ id: "opening", sequence: 2, senderParticipantId: "g", createdAt: at(1), text: "我先分一下工。" },
    { id: "rc", sequence: 4, senderParticipantId: "c", executionId: "x", status: "succeeded", createdAt: at(14), text: "**结论：第一梯队。** 细节如下。" }];
  const lookup = new Map<string, any>([["root", root], ["dz", dz], ...replies.map(m => [m.id, m] as [string, any])]);
  const round: any = { id: "root", root, replies, executions: [execution] };
  assert.deepEqual(unfinishedResults(round, lookup), [{ participantId: "c", done: true, excerpt: "结论：第一梯队。 细节如下。" }, { participantId: "z", done: false }]);
  assert.equal(unfinishedResults({ ...round, executions: [{ ...execution, state: "active" }] }, lookup), undefined, "nothing while the round still runs");
  const names: Record<string, string> = { g: "gpt", c: "claude", z: "glm" };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationReplyRound, {
    round, member: (id: string) => names[id], renderMessage: (m: any, _compact: boolean, _duration?: number, slots?: any) => React.createElement("div", { key: m.id, className: "reply" },
      slots?.beforeContent, React.createElement("p", null, m.text), slots?.insideContent, slots?.afterContent), messages: lookup, folded: true, roles: { roundLead: "g" }, statuses: null, superseded: false })));
  assert.match(html, /class="reply"><p>我先分一下工。<\/p><div class="round-results" role="note">/);
  assert.match(html, /汇总没有完成，下面是各成员已经交回的结果/);
  assert.match(html, />claude<\/button><span>「结论：第一梯队。 细节如下。」<\/span>/);
  assert.match(html, />glm<\/button><span>用了 1 分 53 秒，这一步分到的时间用完了，还没交回结果。/);
  assert.doesNotMatch(html, /CANCELLED/, "AgentMesh's own stop is not shown as the tool's error");
});

test("the round's log sits below the member header, and the question card stays in the conversation", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { MantineProvider } = await import("@mantine/core");
  const { ConversationReplyRound } = await import("../apps/studio-web/src/features/workspaces/ConversationReplyRound.js");
  const { ConversationTimeline } = await import("../apps/studio-web/src/features/workspaces/ConversationTimeline.js");
  const { ConversationComposer } = await import("../apps/studio-web/src/features/workspaces/ConversationComposer.js");
  const reply: any = { id: "r", sequence: 2, senderParticipantId: "g", text: "答案", createdAt: new Date().toISOString() };
  const root: any = { id: "root", sequence: 1, addressedParticipantIds: ["g"], deliveries: [{ participantId: "g", turnId: "t", state: "succeeded", outputMessageId: "r" }] };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationReplyRound, {
    round: { id: "root", root, replies: [reply], executions: [] } as any, member: () => "gpt", messages: new Map([["root", root], ["r", reply]]),
    renderMessage: (m: any, _compact: boolean, _duration?: number, slots?: any) => React.createElement("div", { key: m.id },
      slots?.beforeContent, React.createElement("p", { className: "reply" }, m.text), slots?.afterContent), folded: true, roles: {}, superseded: false,
    statuses: React.createElement("div", { className: "status-line" }), activity: React.createElement("div", { className: "round-activity" }, "LOG") })));
  assert.ok(html.indexOf("LOG") < html.indexOf("答案") && html.indexOf("status-line") < html.indexOf("答案"), "log and terminal status sit above the reply content");

  const question: any = { id: "q", turnId: "t", participantId: "g", messageId: "root", state: "pending", createdAt: new Date().toISOString(),
    questions: [{ id: "a", header: "", question: "要联网吗？", options: [{ label: "要" }, { label: "不要" }], multiple: false, other: false, secret: false }] };
  const conversation: any = { id: "c", workspaceId: "w", title: "t", state: "active", revision: 1, permissionMode: "read-only",
    participants: [{ id: "g", name: "gpt", enabled: true, profile: { toolId: "codex-cli", model: "m", reasoningEffort: "none" } }], primaryParticipantId: "g",
    questions: [question], approvals: [], executions: [], transport: { queue: { frozen: false }, messages: [], events: [] } };
  const timeline = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, {
    conversation, reconnecting: false, messages: [], onCommand: async () => {}, onEvidence: () => {}, receipts: new Map() } as any)));
  assert.match(timeline, /class="conversation-timeline"[^]*class="approval-panel is-question"[^]*要联网吗？/);
  const composer = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationComposer, {
    client: {} as any, conversation, text: "", onText: () => {}, options: { attachmentIds: [] }, onOptions: () => {}, onSubmit: async () => {}, onPermissionCommand: async () => {} } as any)));
  assert.doesNotMatch(composer, /approval-panel/);
});

test("a running request's log is open by default and closes by itself once the request ends", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { MantineProvider } = await import("@mantine/core");
  const { ConversationTimeline } = await import("../apps/studio-web/src/features/workspaces/ConversationTimeline.js");
  const at = new Date().toISOString();
  const conversation = (status: string): any => ({ id: "c", workspaceId: "w", title: "t", state: "active", revision: 1, permissionMode: "read-only",
    participants: [{ id: "g", name: "gpt", enabled: true }], primaryParticipantId: "g", executions: [],
    transport: { queue: { frozen: false }, events: [], messages: [{ id: "m", sequence: 1, createdAt: at, text: "q", status, addressedParticipantIds: ["g"],
      deliveries: [{ participantId: "g", turnId: "t", state: status === "running" ? "running" : "succeeded" }], attempts: [{ id: "t", state: status === "running" ? "running" : "succeeded", startedAt: at }] }] } });
  const render = (status: string) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, {
    conversation: conversation(status), messages: conversation(status).transport.messages, reconnecting: false, onCommand: async () => {}, onEvidence: () => {}, receipts: new Map() } as any)));
  assert.match(render("running"), /round-activity-toggle" aria-expanded="true"[^]*<ol class="round-activity-list"/);
  assert.match(render("succeeded"), /round-activity-toggle" aria-expanded="false"/);
  assert.doesNotMatch(render("succeeded"), /<ol class="round-activity-list"/);
});

test("a paused coordinator's opening progress stays visible and its time stays in the reply meta row",async()=>{
  const React=(await import("react")).default;const {renderToStaticMarkup}=await import("react-dom/server");const {MantineProvider}=await import("@mantine/core");
  const {ConversationReplyRound}=await import("../apps/studio-web/src/features/workspaces/ConversationReplyRound.js");
  const root:any={id:"root",sequence:1,status:"cancelled",addressedParticipantIds:["a","b"],routing:{mode:"coordinated",coordinatorParticipantId:"a"},deliveries:[{participantId:"a",turnId:"t",outputMessageId:null}]};
  const execution:any={id:"x",rootMessageId:"root",ownerParticipantId:"a",state:"paused",delegations:[{id:"d",ownerParticipantId:"b",state:"running"}]};
  const opening:any={id:"opening",sequence:2,text:"我先分工，再汇总。",senderParticipantId:"a",executionId:"x"};
  const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ConversationReplyRound,{round:{id:"root",root,executions:[execution],replies:[opening]} as any,member:id=>id==="a"?"A":"B",renderMessage:(m:any,_compact:boolean,duration?:number,slots?:any)=>React.createElement("div",{key:m.id},slots?.beforeContent,React.createElement("p",null,m.text,duration===undefined?"":` timed ${duration}`),slots?.afterContent),messages:new Map([["root",root],["opening",opening]]),folded:true,roles:{roundLead:"a"},statuses:React.createElement("div",null,"A · 已暂停"),superseded:false,duration:125000})));
  assert.match(html,/我先分工，再汇总。 timed 125000/);
  assert.match(html,/A · 已暂停/);
  assert.doesNotMatch(html,/reply-member-name[^]*?round-duration/,"paused round does not repeat time in the member header");
});

test("a paused round places its paused status below the visible content",async()=>{
  const React=(await import("react")).default;const {renderToStaticMarkup}=await import("react-dom/server");const {MantineProvider}=await import("@mantine/core");
  const {ConversationTimeline}=await import("../apps/studio-web/src/features/workspaces/ConversationTimeline.js");
  const at=(s:number)=>new Date(Date.UTC(2026,11,31,2,0,s)).toISOString();
  const root:any={id:"root",sequence:1,text:"再分析下",status:"cancelled",addressedParticipantIds:["a"],primaryRevision:0,createdAt:at(0),deliveries:[{participantId:"a",turnId:"t",state:"running"}]};
  const reply:any={id:"opening",sequence:2,text:"结论先行：内容",senderParticipantId:"a",executionId:"x",status:"succeeded",createdAt:at(10),addressedParticipantIds:["a"]};
  const execution:any={id:"x",rootMessageId:"root",ownerParticipantId:"a",revision:1,state:"paused",delegations:[],budget:{calls:1,maxCalls:8,elapsedMs:10000,maxDurationMs:30000,members:[]}};
  const conversation:any={id:"c",workspaceId:"w",state:"paused",revision:2,primaryParticipantId:"a",participants:[{id:"a",name:"A",enabled:true}],executions:[execution],transport:{queue:{frozen:true,reason:"user"},messages:[root,reply],events:[]}};
  const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(ConversationTimeline,{conversation,messages:[root,reply],onCommand:async()=>{},onEvidence(){},onRecovery(){},onAttachment(){}})));
  const duration=html.indexOf("round-duration"),footer=html.indexOf("timeline-message-meta"),content=html.indexOf("结论先行"),paused=html.indexOf("会话已暂停");
  assert.ok(duration>=0&&footer>=0&&footer<duration&&content<paused,"time sits in the reply meta row and the paused status stays below content");
  assert.match(html,/execution-resume-action[\s\S]*?>继续<\/span>/,"expanded paused rounds keep the continue action");
});

test("a running call shows its start time and started tools before the attempt finishes", () => {
  const liveAttempt = (extra: Record<string, unknown> = {}) => ({ id: "a", epoch: 1, state: "starting", code: null, unspawned: true, startedAt: null, endedAt: null, claimedAt: at(2), ...extra } as any);
  const root = message(1, { createdAt: at(1), deliveries: [{ participantId: "alpha", turnId: "a", state: "starting", outputMessageId: null }], attempts: [liveAttempt()] });
  const liveTools = [{ kind: "web" as const, title: "搜索A", startedAt: at(3) }, { kind: "read" as const, title: "文档B", startedAt: at(4) }];
  const running = roundActivity("m1", [], new Map([[root.id, root]]), [], [{ id: "a", toolStarts: liveTools }]).filter(e => e.id === "a:start");
  assert.deepEqual(running.map(r => [r.at, r.participantId, r.action, r.timing, r.tools]), [[at(2), "alpha", "开始处理", "排队 1秒", [{ kind: "web", title: "搜索A" }, { kind: "read", title: "文档B" }]]]);
  const prepared = roundActivity("m1", [], new Map([[root.id, root]]), [], [{ id: "a", waitingFor: "另一个成员" }]).filter(e => e.id === "a:start");
  assert.deepEqual(prepared.map(r => [r.at, r.participantId, r.action]), [[undefined, "alpha", "准备处理"]]);
  // Once the attempt settles, its final tool list replaces the live preview.
  const finished = message(1, { createdAt: at(1), deliveries: [{ participantId: "alpha", turnId: "a", state: "succeeded", outputMessageId: null }],
    attempts: [liveAttempt({ state: "succeeded", unspawned: false, startedAt: at(2), endedAt: at(5), tools: [{ kind: "web", title: "搜索A", status: "succeeded" }] })] });
  const done = roundActivity("m1", [], new Map([[finished.id, finished]]), [], [{ id: "a", toolStarts: liveTools }]);
  assert.equal(done.find(e => e.id === "a:start")?.tools, undefined);
  assert.equal(done.find(e => e.id === "a:start")?.action, "开始处理");
  assert.deepEqual(done.find(e => e.id === "a:end")?.tools, [{ kind: "web", title: "搜索A", status: "succeeded" }]);
});
