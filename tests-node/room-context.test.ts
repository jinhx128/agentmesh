import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as runtime from "../packages/runtime/src/index.js";
import { roomTaskIsRunnable } from "../packages/core/src/rooms.js";

test("provider input exposes exact copyable citations and trusted turn semantics", async t => {
  const c = await setup(t), entry = await c.add("可直接引用的原始资料");
  const prepared = c.context.prepare(c.roomId, c.input());
  const claimed = await c.service.claimTask(c.roomId, { taskId: c.input().taskId, memberId: c.members[1].id, expectedRevision: c.read().tasks[0].revision, attemptId: randomUUID(), snapshot: prepared.snapshot });
  const context = c.context.readTurnContext(c.roomId, claimed.receipt.entityId);
  const blocks = context.body.trim().split("\n").map((line: string) => JSON.parse(line));
  const material = blocks.find((b: any) => b.data.body === "可直接引用的原始资料");
  const encoding = context.snapshot.referenceEncoding;
  const materialSource = encoding.sources.find((s: any) => s.source.kind === "context_entry" && s.source.entryId === entry.id);
  assert.deepEqual(materialSource.source, { kind: "context_entry", entryId: entry.id, versionId: entry.versionId });
  assert.deepEqual(material.sourceRefs, [materialSource.ref], "providers cite complete captured sources through snapshot-bound aliases");
  const protocol = blocks.find((b: any) => b.ref === "room-protocol").data;
  assert.equal(protocol.turn.purpose, "execute");
  assert.equal(protocol.turn.taskId, encoding.entities.find((e: any) => e.kind === "task" && e.id === c.input().taskId).ref);
  assert.equal(protocol.turn.reviewTargetId, null);
  assert.match(protocol.workflow.execution, /task.update/);
  assert.match(protocol.workflow.execution, /disposition/);
  assert.match(protocol.workflow.assignment, /reviewerId/);
  assert.match(protocol.workflow.reply, /message.send/);
  assert.match(protocol.workflow.sources, /sourceRefs/);
  assert.ok(protocol.schema.$defs.CapturedSource.enum.includes(materialSource.ref));
});

async function setup(t: any, options: any = {}) {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "room-context-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const store = new runtime.RoomStore(workspace), service = new runtime.RoomService(store);
  const state = await service.createRoom({ title: "方案团队", outputPath: workspace, members: [
    { agentId: "provider", name: "主持", responsibility: "分工汇总", role: "coordinator" },
    { agentId: "provider", name: "分析", responsibility: "比较证据", role: "specialist" },
    { agentId: "provider", name: "复核", responsibility: "检查依据", role: "specialist" },
  ] });
  const roomId = state.room.id, read = () => store.read(roomId);
  const send = (command: any, goal: any = read().goals.find(g => g.id === read().room.currentGoalId) ?? null, actor: any = { kind: "user" }) => service.applyRoomCommand(roomId, { idempotencyKey: randomUUID(), goalId: goal?.id ?? null, goalGeneration: goal?.generation ?? null, command }, actor);
  const createGoal = (title: string) => send({ type: "goal.create", title, request: title + " 原始要求", criteria: ["可追溯"], deliveries: [{ id: "doc", kind: "document", title: "方案", required: true, reviewRequired: false, state: "draft", acceptedVersionId: null }] }, null);
  await createGoal("目标A");
  await send({ type: "task.propose", title: "分析任务", ownerId: state.members[1].id, dependsOn: [], criteria: ["比较不同依据"] });
  const Context = Reflect.get(runtime, "RoomContextService");
  assert.equal(typeof Context, "function", "RoomContextService must be exported");
  const context: any = new Context(store, options);
  const input = () => ({ memberId: state.members[1].id, goalId: read().room.currentGoalId, taskId: read().tasks[0].id, triggerMessageIds: [] });
  const add = async (body: string, extra: any = {}) => {
    const result = await send({ type: "context.add", goalId: read().room.currentGoalId, kind: "material", body, hardConstraint: false, sourceRefs: [], ...extra }, extra.goalId === null ? null : undefined);
    assert.equal(result.receipt.status, "accepted", result.receipt.reason);
    return read().contextEntries.find(e => e.versionId === result.receipt.entityId) ?? read().contextEntries.at(-1)!;
  };
  return { store, service, context, workspace, roomId, read, send, input, add, createGoal, members: state.members };
}

test("context has deterministic four-layer inputs, source labels, exact bytes and honest unknowns", async t => {
  const c = await setup(t);
  await c.add("群长期原则", { goalId: null, kind: "fact", hardConstraint: true });
  for (const kind of ["fact", "inference", "recommendation"]) await c.add(`${kind} 条目`, { kind });
  await c.send({ type: "message.send", to: c.members[1].id, taskId: c.input().taskId, body: "请核对这个触发问题" });
  const message = c.read().messages.at(-1)!;
  const input = { ...c.input(), triggerMessageIds: [message.id] };
  const a = c.context.preview(c.roomId, input), b = c.context.preview(c.roomId, input);
  assert.equal(a.kind, "preview"); assert.ok(Date.parse(a.generatedAt)); assert.equal(a.body, b.body);
  for (const text of ["群长期原则", "目标A 原始要求", "分析任务", "比较证据", "请核对这个触发问题", "fact", "inference", "recommendation", "禁用工具"]) assert.ok(a.body.includes(text), text);
  assert.equal(a.snapshot.inputBytes, Buffer.byteLength(a.body));
  assert.deepEqual(a.snapshot.tokenUsage, { kind: "unknown", value: null });
  assert.equal(a.snapshot.hostContext, "unknown"); assert.equal(c.read().contextSnapshots.length, 0);
  assert.equal(a.snapshot.bodyRef, createHash("sha256").update(a.body).digest("hex"));
});

test("mandatory constraints and triggers fail explicitly instead of truncating to fit", async t => {
  const c = await setup(t, { maxBytes: 3000 });
  await c.add("不可截断".repeat(1000), { hardConstraint: true });
  assert.throws(() => c.context.preview(c.roomId, c.input()), /输入过大|必需|budget/i);
  assert.equal(c.read().contextSnapshots.length, 0);
});

test("optional content omissions explain budgets and removal without reading other goal bodies", async t => {
  const c = await setup(t);
  const maxBytes = c.context.preview(c.roomId, c.input()).snapshot.inputBytes + 512;
  const limited = new runtime.RoomContextService(c.store, { maxBytes });
  const big = await c.add("可选资料".repeat(5000)), removed = await c.add("不再注入的资料");
  await c.send({ type: "context.remove", entryId: removed.id, expectedRevision: removed.revision });
  const view = limited.preview(c.roomId, c.input());
  assert.ok(view.snapshot.omitted.some((o: any) => o.ref.includes(big.id) && o.reason === "budget"));
  assert.ok(view.snapshot.omitted.some((o: any) => o.ref.includes(removed.id) && o.reason === "removed"));
  assert.ok(!view.body.includes("不再注入的资料")); assert.ok(Buffer.byteLength(view.body) <= maxBytes);
  const permitted = JSON.parse(view.body.split("\n")[0]).data.schema.$defs.CapturedSource.enum ?? [];
  assert.ok(view.snapshot.referenceEncoding);
  assert.deepEqual(permitted, view.snapshot.referenceEncoding.sources.map((s: any) => s.ref));
  assert.ok(!view.snapshot.referenceEncoding.sources.some((s: any) => s.source.entryId === big.id || s.source.entryId === removed.id), "the output schema must not offer sources omitted by budget or removal");
});

test("actual turn context stays frozen while preview shows revised sources", async t => {
  const c = await setup(t), entry = await c.add("资料v1");
  const prepared = c.context.prepare(c.roomId, c.input());
  const claim = await c.service.claimTask(c.roomId, { taskId: c.input().taskId, memberId: c.members[1].id, expectedRevision: c.read().tasks[0].revision, attemptId: randomUUID(), snapshot: prepared.snapshot });
  const before = c.context.readTurnContext(c.roomId, claim.receipt.entityId);
  await c.send({ type: "context.revise", entryId: entry.id, expectedRevision: entry.revision, body: "资料v2", sourceRefs: [] });
  const actual = c.context.readTurnContext(c.roomId, claim.receipt.entityId), preview = c.context.preview(c.roomId, c.input());
  assert.equal(actual.body, before.body); assert.equal(actual.snapshot.bodyRef, before.snapshot.bodyRef);
  assert.ok(actual.body.includes("资料v1")); assert.ok(preview.body.includes("资料v2"));
  assert.ok(Reflect.get(c.read().tasks[0], "stale")); assert.equal(c.read().tasks[0].state, "running");
});

test("claim rejects changed relevant context but unrelated messages do not invalidate preparation", async t => {
  const c = await setup(t), entry = await c.add("资料v1");
  const prepared = c.context.prepare(c.roomId, c.input());
  await c.send({ type: "context.revise", entryId: entry.id, expectedRevision: entry.revision, body: "资料v2", sourceRefs: [] });
  const intent = { taskId: c.input().taskId, memberId: c.members[1].id, expectedRevision: c.read().tasks[0].revision, attemptId: randomUUID(), snapshot: prepared.snapshot };
  await assert.rejects(c.service.claimTask(c.roomId, intent), /上下文|版本/);
  const fresh = c.context.prepare(c.roomId, c.input());
  await c.send({ type: "message.send", to: c.members[2].id, body: "仅发送给复核员" });
  const claimed = await c.service.claimTask(c.roomId, { ...intent, attemptId: randomUUID(), snapshot: fresh.snapshot });
  assert.equal(claimed.receipt.status, "accepted");
});

test("goal A decisions and conclusions enter B only through explicit user promotion", async t => {
  const c = await setup(t), entry = await c.add("A的建议", { kind: "recommendation" });
  await c.send({ type: "decision.record", scope: "work_method", statement: "A的专用决定", sourceRefs: [] });
  const goalA = c.read().goals[0];
  await c.send({ type: "goal.cancel", goalId: goalA.id });
  await c.createGoal("目标B");
  const input = { memberId: c.members[1].id, goalId: c.read().room.currentGoalId, taskId: null, triggerMessageIds: [] };
  const before = c.context.preview(c.roomId, input);
  assert.ok(!before.body.includes("A的建议")); assert.ok(!before.body.includes("A的专用决定"));
  const result = await c.send({ type: "context.promote", entryId: entry.id, expectedRevision: entry.revision }, c.read().goals[0]);
  assert.equal(result.receipt.status, "accepted", result.receipt.reason);
  const promoted = c.read().contextEntries.at(-1)!;
  assert.equal(promoted.goalId, null); assert.equal(promoted.kind, "recommendation");
  assert.deepEqual(promoted.sourceRefs, [{ kind: "context_entry", entryId: entry.id, versionId: entry.versionId }]);
  assert.ok(c.context.preview(c.roomId, input).body.includes("A的建议"));
});

test("requested materials are limited to requesting member and task unless shared by user", async t => {
  const c = await setup(t); writeFileSync(path.join(c.workspace, "input.txt"), "只供当前分析任务");
  await c.send({ type: "grant.create", goalId: c.input().goalId, capability: "material.read", object: "input.txt", memberId: c.members[1].id, maxUses: 1, expiresAt: null });
  const prepared = c.context.prepare(c.roomId, c.input());
  const claim = await c.service.claimTask(c.roomId, { taskId: c.input().taskId, memberId: c.members[1].id, expectedRevision: c.read().tasks[0].revision, attemptId: "material-attempt", snapshot: prepared.snapshot });
  await c.store.transact(c.roomId, { idempotencyKey: randomUUID(), commandHash: "a".repeat(64) }, state => { state.turns[0].state = "running"; return { events: [], receipt: { status: "accepted", entityId: null, entityRevision: null, reason: "test provider started" } }; });
  await c.send({ type: "material.request", requestId: "requested-input", locator: "input.txt", purpose: "分析", taskId: c.input().taskId }, undefined, { kind: "member", memberId: c.members[1].id, turnId: claim.receipt.entityId, attemptId: "material-attempt", epoch: 1 });
  const materials = new runtime.RoomMaterialService(c.store); await materials.process(c.roomId, c.read().materialRequests[0].id);
  assert.ok(c.context.preview(c.roomId, c.input()).body.includes("只供当前分析任务"));
  for (const input of [{ ...c.input(), memberId: c.members[2].id }, { ...c.input(), taskId: null }]) assert.ok(!c.context.preview(c.roomId, input).body.includes("只供当前分析任务"));
});

test("conflicting sources remain labeled and cannot silently replace hard constraints", async t => {
  const c = await setup(t), constraint = await c.add("用户约束：只考虑本地部署", { kind: "fact", hardConstraint: true });
  const ref = { kind: "context_entry", entryId: constraint.id, versionId: constraint.versionId };
  const alternative = await c.add("另一来源建议云部署", { kind: "recommendation", conflictsWith: [ref] });
  const preview = c.context.preview(c.roomId, c.input());
  assert.ok(preview.body.includes("用户约束：只考虑本地部署")); assert.ok(preview.body.includes("另一来源建议云部署"));
  assert.ok(preview.body.includes("未解决冲突")); assert.ok(preview.body.includes(alternative.versionId)); assert.ok(preview.body.includes(constraint.versionId));
});

test("redaction happens before snapshot persistence and preserves labels and omission evidence", async t => {
  const secret = "custom-private-value-12345", c = await setup(t, { secretValues: [secret], redactPatterns: ["CONFIDENTIAL:[A-Z]+"] });
  await c.add(`api_key=abcdef123456 password="private123" Bearer abc.secret.token ${secret} CONFIDENTIAL:VALUE`, { kind: "fact" });
  const prepared = c.context.prepare(c.roomId, c.input()), body = c.store.readBlob(c.roomId, prepared.snapshot.bodyRef).toString("utf8");
  for (const value of ["abcdef123456", "private123", "abc.secret.token", secret, "CONFIDENTIAL:VALUE"]) assert.ok(!body.includes(value), value);
  assert.ok(body.includes("[REDACTED]")); assert.ok(body.includes("fact"));
  assert.ok(prepared.snapshot.omitted.some((o: any) => o.reason === "secret_redacted"));
  assert.ok(prepared.redactions.every((r: any) => prepared.body.slice(r.start, r.end) === "[REDACTED]"));
});

test("self-reported and transitively unverified sources never become runtime verified provenance", async t => {
  const c = await setup(t);
  const entry = await c.add("成员自报事实", { kind: "fact", sourceRefs: [{ kind: "self_reported", locator: "https://example.com/report", reportedBy: c.members[1].id }] });
  assert.equal(c.context.preview(c.roomId, c.input()).snapshot.provenanceComplete, false);
  await c.send({ type: "context.promote", entryId: entry.id, expectedRevision: entry.revision });
  const promoted = c.read().contextEntries.at(-1)!;
  assert.equal(promoted.verification, "unverified");
  await c.send({ type: "goal.cancel", goalId: c.input().goalId }); await c.createGoal("目标B");
  const view = c.context.preview(c.roomId, { memberId: c.members[1].id, goalId: c.read().room.currentGoalId, taskId: null, triggerMessageIds: [] });
  assert.equal(view.snapshot.provenanceComplete, false); assert.ok(view.body.includes("unverified"));
});

test("source revision marks dependent versions stale without rewriting bodies or reopening terminal goals", async t => {
  const c = await setup(t), entry = await c.add("共享输入v1", { goalId: null });
  const bodyRef = c.store.putBlob(c.roomId, "历史成果");
  await c.store.transact(c.roomId, { idempotencyKey: randomUUID(), commandHash: "b".repeat(64) }, state => {
    state.artifactVersions.push({ id: "version", artifactId: "doc", goalId: c.input().goalId!, taskId: c.input().taskId, authorId: "user", turnId: null, contextSnapshotId: null, baseVersion: null, branch: false, title: "历史成果", format: "md", bodyRef, contentHash: bodyRef, sourceRefs: [{ kind: "context_entry", entryId: entry.id, versionId: entry.versionId }], stale: false });
    return { events: [], receipt: { status: "accepted", entityId: null, entityRevision: null, reason: "test version" } };
  });
  await c.send({ type: "goal.cancel", goalId: c.input().goalId });
  const result = await c.send({ type: "context.revise", entryId: entry.id, expectedRevision: entry.revision, body: "共享输入v2", sourceRefs: [] }, null);
  assert.equal(result.receipt.status, "accepted"); assert.equal(c.read().artifactVersions[0].stale, true);
  assert.equal(c.read().tasks[0].state, "cancelled"); assert.equal(c.read().goals[0].state, "cancelled");
  assert.equal(c.store.readBlob(c.roomId, bodyRef).toString(), "历史成果");
});

test("direct replies inject only their explicit trigger and room knowledge", async t => {
  const c = await setup(t); await c.add("目标内私有信息");
  await c.send({ type: "message.send", to: c.members[1].id, body: "无目标的直接问题" }, null);
  const message = c.read().messages.at(-1)!;
  const view = c.context.preview(c.roomId, { memberId: c.members[1].id, goalId: null, taskId: null, triggerMessageIds: [message.id] });
  assert.ok(view.body.includes("无目标的直接问题")); assert.ok(!view.body.includes("目标内私有信息"));
  assert.ok(!view.body.includes("目标A"));
  assert.throws(() => c.context.preview(c.roomId, { ...c.input(), triggerMessageIds: [message.id] }), /触发|目标/);
});

test("new mandatory constraints and superseded decisions invalidate an already prepared input",async t=>{
  const c=await setup(t), prepared=c.context.prepare(c.roomId,c.input());
  await c.add("新硬约束",{goalId:null,hardConstraint:true});
  const claim=(snapshot:any)=>c.service.claimTask(c.roomId,{taskId:c.input().taskId,memberId:c.members[1].id,expectedRevision:c.read().tasks[0].revision,attemptId:randomUUID(),snapshot});
  await assert.rejects(claim(prepared.snapshot),/上下文/);
  await c.send({type:"decision.record",scope:"work_method",statement:"旧决定",sourceRefs:[]});
  const old=c.read().recordedDecisions[0], previous=c.context.prepare(c.roomId,c.input());
  await c.send({type:"decision.record",scope:"work_method",statement:"新决定",sourceRefs:[],supersedes:old.id});
  await assert.rejects(claim(previous.snapshot),/上下文/);
  const current=c.context.preview(c.roomId,c.input());assert.ok(current.body.includes("新决定"));assert.ok(!current.body.includes("旧决定"));
});

test("shared material includes its captured locator and timestamp and survives explicit promotion",async t=>{
  const c=await setup(t);writeFileSync(path.join(c.workspace,"public.txt"),"共享大正文");
  const materials=new runtime.RoomMaterialService(c.store);
  await materials.provide(c.roomId,{idempotencyKey:randomUUID(),goalId:c.input().goalId!,goalGeneration:1,memberId:c.members[1].id,maxUses:1,locators:["public.txt"]});
  await materials.process(c.roomId,c.read().materialRequests[0].id);
  const version=c.read().materialVersions[0],view=c.context.preview(c.roomId,c.input());
  assert.ok(view.body.includes("共享大正文"));assert.ok(view.body.includes(version.readAt));assert.ok(view.body.includes(version.locator));
  const entry=c.read().contextEntries[0];await c.send({type:"context.promote",entryId:entry.id,expectedRevision:0});
  await c.send({type:"goal.cancel",goalId:c.input().goalId});await c.createGoal("B");
  const next=c.context.preview(c.roomId,{memberId:c.members[2].id,goalId:c.read().room.currentGoalId,taskId:null,triggerMessageIds:[]});
  assert.ok(next.body.includes("共享大正文"));
});

test("a changed redaction policy requires a fresh preparation",async t=>{
  const c=await setup(t), prepared=c.context.prepare(c.roomId,c.input());
  const Service:any=runtime.RoomService, changed=new Service(c.store,{redactPatterns:["extra-sensitive"]});
  await assert.rejects(changed.claimTask(c.roomId,{taskId:c.input().taskId,memberId:c.members[1].id,expectedRevision:c.read().tasks[0].revision,attemptId:randomUUID(),snapshot:prepared.snapshot}),/上下文|策略/);
});

test("another member's private read cannot invalidate the only material visible to this member",async t=>{
  const c=await setup(t),bodyRef=c.store.putBlob(c.roomId,"member A input"),otherRef=c.store.putBlob(c.roomId,"member B input");
  await c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"f".repeat(64)},(state:any)=>{
    for(const [id,member,ref] of [["a",c.members[1].id,bodyRef],["b",c.members[2].id,otherRef]]) {
      state.materialRequests.push({id,goalId:c.input().goalId,goalGeneration:1,memberId:member,taskId:null,revision:1,shareWithGoal:false,locator:"https://example.com/same",purpose:"read",grantId:null,state:"completed",resultVersionId:`v-${id}`,error:null});
      state.materialVersions.push({id:`v-${id}`,requestId:id,goalId:c.input().goalId,locator:"https://example.com/same",readAt:new Date().toISOString(),contentHash:ref,bodyRef:ref,bytes:14});
    }
    return{events:[],receipt:{status:"accepted",entityId:null,entityRevision:null,reason:"two independently read sources"}};
  });
  const view=c.context.preview(c.roomId,c.input());assert.ok(view.body.includes("member A input"));assert.ok(!view.body.includes("member B input"));
});

test("acceptance follows current evidence while preserving stale historical snapshots",async t=>{
  const c=await setup(t),entry=await c.add("资料v1");
  const p=c.context.prepare(c.roomId,c.input()),claimed=await c.service.claimTask(c.roomId,{taskId:c.input().taskId,memberId:c.members[1].id,expectedRevision:c.read().tasks[0].revision,attemptId:randomUUID(),snapshot:p.snapshot});
  await c.send({type:"context.revise",entryId:entry.id,expectedRevision:0,body:"资料v2",sourceRefs:[]});
  await c.send({type:"task.pause",taskId:c.input().taskId});
  await c.service.confirmTurnStopped(c.roomId,{turnId:claimed.receipt.entityId!,epoch:1,outcome:"clean",evidence:"test provider exited"});
  await c.send({type:"task.resume",taskId:c.input().taskId});
  await c.send({type:"decision.record",scope:"work_method",statement:"用户按新资料确认协调结果",sourceRefs:[]});
  const decision=c.read().recordedDecisions[0];
  const accepted=await c.send({type:"task.accept",taskId:c.input().taskId,expectedRevision:c.read().tasks[0].revision,evidence:[{kind:"decision",id:decision.id}]});
  assert.equal(accepted.receipt.status,"accepted");assert.equal(c.read().tasks[0].stale,false);
  await c.send({type:"decision.record",scope:"work_method",statement:"该协调结论已变更",sourceRefs:[],supersedes:decision.id});
  assert.equal(c.read().tasks[0].state,"done");assert.equal(c.read().tasks[0].stale,true);
});

test("task acceptance cannot cite a superseded decision",async t=>{
  const c=await setup(t);await c.send({type:"decision.record",scope:"work_method",statement:"旧协调结论",sourceRefs:[]});
  const decision=c.read().recordedDecisions[0];await c.send({type:"decision.record",scope:"work_method",statement:"新协调结论",sourceRefs:[],supersedes:decision.id});
  const result=await c.send({type:"task.accept",taskId:c.input().taskId,expectedRevision:c.read().tasks[0].revision,evidence:[{kind:"decision",id:decision.id}]});
  assert.equal(result.receipt.status,"rejected");
});

test("PEM padding never preserves private-key payload in a redacted snapshot",async t=>{
  const c=await setup(t),payload="c3ludGhldGljLXByaXZhdGUta2V5LW1hdGVyaWFsLXBheWxvYWQ=";
  await c.add(`-----BEGIN PRIVATE KEY-----\n${payload}\n-----END PRIVATE KEY-----`);
  const prepared=c.context.prepare(c.roomId,c.input()),body=c.store.readBlob(c.roomId,prepared.snapshot.bodyRef).toString();
  assert.ok(!body.includes(payload));assert.ok(!body.includes("BEGIN PRIVATE KEY"));assert.ok(body.includes("[REDACTED]"));
});

test("source drift flags but does not revoke a user's authoritative decision",async t=>{
  const c=await setup(t),entry=await c.add("依据v1");
  await c.send({type:"decision.record",scope:"user_scope",statement:"必须离线本地部署",sourceRefs:[{kind:"context_entry",entryId:entry.id,versionId:entry.versionId}]});
  await c.send({type:"context.revise",entryId:entry.id,expectedRevision:0,body:"依据v2",sourceRefs:[]});
  const view=c.context.preview(c.roomId,c.input());assert.ok(view.body.includes("必须离线本地部署"));assert.ok(view.body.includes("依据已变更"));
});

test("obsolete member conclusions are omitted from new context after a source revision",async t=>{
  const c=await setup(t),entry=await c.add("依据v1"),p=c.context.prepare(c.roomId,c.input());
  const claim=await c.service.claimTask(c.roomId,{taskId:c.input().taskId,memberId:c.members[1].id,expectedRevision:c.read().tasks[0].revision,attemptId:"old-attempt",snapshot:p.snapshot});
  await c.store.transact(c.roomId,{idempotencyKey:randomUUID(),commandHash:"a".repeat(64)},state=>{state.turns[0].state="running";return{events:[],receipt:{status:"accepted",entityId:null,entityRevision:null,reason:"test provider started"}};});
  await c.send({type:"message.send",to:c.members[0].id,taskId:c.input().taskId,body:"按旧依据作出的结论"},undefined,{kind:"member",memberId:c.members[1].id,turnId:claim.receipt.entityId,attemptId:"old-attempt",epoch:1});
  const message=c.read().messages.at(-1)!;
  await c.send({type:"context.revise",entryId:entry.id,expectedRevision:0,body:"依据v2",sourceRefs:[]});
  const view=c.context.preview(c.roomId,c.input());assert.ok(!view.body.includes("按旧依据作出的结论"));assert.ok(view.snapshot.omitted.some((o:any)=>o.ref===`message:${message.id}`&&o.reason==="source_changed"));
});

test("a direct reply includes the explicitly referenced question and answer",async t=>{
  const c=await setup(t);
  await c.send({type:"message.send",to:c.members[1].id,body:"方案A用本地文件，方案B用数据库"},null);
  const parent=c.read().messages.at(-1)!;
  await c.send({type:"message.send",to:c.members[1].id,body:"比较上面两个方案",inReplyTo:parent.id},null);
  const trigger=c.read().messages.at(-1)!;
  const view=c.context.preview(c.roomId,{memberId:c.members[1].id,goalId:null,taskId:null,triggerMessageIds:[trigger.id]});
  assert.ok(view.body.includes("方案A用本地文件"));assert.ok(view.body.includes("比较上面两个方案"));
});

test("dependency acceptance captures private source versions without injecting private bodies", async t => {
  const c = await setup(t), upstream = c.input().taskId!, goalId = c.input().goalId!;
  const bodyRef = c.store.putBlob(c.roomId, "private upstream input v1");
  const seed = (apply: (state: any) => void) => c.store.transact(c.roomId, { idempotencyKey: randomUUID(), commandHash: "d".repeat(64) }, state => {
    apply(state); return { events: [], receipt: { status: "accepted", entityId: null, entityRevision: null, reason: "dependency fixture" } };
  });
  await seed(state => {
    state.materialRequests.push({ id: "private", goalId, goalGeneration: 1, memberId: c.members[1].id, taskId: upstream, revision: 1, shareWithGoal: false, locator: "private.txt", purpose: "analysis", grantId: null, state: "completed", resultVersionId: "private-v1", error: null });
    state.materialVersions.push({ id: "private-v1", requestId: "private", goalId, locator: "private.txt", readAt: new Date().toISOString(), contentHash: bodyRef, bodyRef, bytes: Buffer.byteLength("private upstream input v1") });
  });
  const prepared = c.context.prepare(c.roomId, c.input());
  const claimed = await c.service.claimTask(c.roomId, { taskId: upstream, memberId: c.members[1].id, expectedRevision: c.read().tasks[0].revision, attemptId: randomUUID(), snapshot: prepared.snapshot });
  await c.send({ type: "task.pause", taskId: upstream });
  await c.service.confirmTurnStopped(c.roomId, { turnId: claimed.receipt.entityId!, epoch: 1, outcome: "clean", evidence: "fixture provider exited" });
  const resultRef = c.store.putBlob(c.roomId, "upstream conclusion");
  await seed(state => state.artifactVersions.push({ id: "up-v1", artifactId: "up-doc", goalId, taskId: upstream, authorId: c.members[1].id, turnId: claimed.receipt.entityId, contextSnapshotId: prepared.snapshot.id, baseVersion: null, branch: false, title: "Upstream", format: "md", bodyRef: resultRef, contentHash: resultRef, sourceRefs: [], stale: false }));
  const accepted = await c.send({ type: "task.accept", taskId: upstream, expectedRevision: c.read().tasks[0].revision, evidence: [{ kind: "artifact", id: "up-v1" }] });
  assert.equal(accepted.receipt.status, "accepted", accepted.receipt.reason);
  const proposal = await c.send({ type: "task.propose", title: "Downstream", ownerId: c.members[2].id, dependsOn: [upstream], criteria: ["review conclusion"] });
  const taskId = proposal.receipt.entityId!, input = { memberId: c.members[2].id, goalId, taskId, triggerMessageIds: [] };
  const next = c.context.prepare(c.roomId, input);
  assert.ok(!next.body.includes("private upstream input v1"));
  const copyable = next.body.trim().split("\n").flatMap((line: string) => JSON.parse(line).sourceRefs ?? []).map((ref: string) => next.snapshot.referenceEncoding.sources.find((s: any) => s.ref === ref)!.source);
  assert.ok(copyable.some((ref: any) => ref.kind === "artifact" && ref.artifactVersionId === "up-v1"));
  assert.ok(!copyable.some((ref: any) => ref.kind === "material" && ref.versionId === "private-v1"), "unread upstream provenance must not be advertised as a directly citable source");
  const schema = JSON.parse(next.body.split("\n")[0]).data.schema;
  assert.ok(!next.snapshot.referenceEncoding.sources.some((s: any) => schema.$defs.CapturedSource.enum.includes(s.ref) && s.source.kind === "material" && s.source.versionId === "private-v1"));
  const downstream = await c.service.claimTask(c.roomId, { taskId, memberId: input.memberId, expectedRevision: c.read().tasks.find(t => t.id === taskId)!.revision, attemptId: randomUUID(), snapshot: next.snapshot });
  await seed(state => state.artifactVersions.push({ id: "down-v1", artifactId: "down-doc", goalId, taskId, authorId: input.memberId, turnId: downstream.receipt.entityId, contextSnapshotId: next.snapshot.id, baseVersion: null, branch: false, title: "Downstream", format: "md", bodyRef: resultRef, contentHash: resultRef, sourceRefs: [], stale: false }));
  const v2 = c.store.putBlob(c.roomId, "private upstream input v2");
  await seed(state => {
    state.materialRequests[0].resultVersionId = "private-v2";
    state.materialVersions.push({ ...state.materialVersions[0], id: "private-v2", bodyRef: v2, contentHash: v2 });
  });
  await c.add("refresh source impacts");
  assert.equal(c.read().artifactVersions.find(v => v.id === "up-v1")!.stale, true);
  assert.equal(c.read().artifactVersions.find(v => v.id === "down-v1")!.stale, true);
  assert.equal(c.read().tasks.find(t => t.id === taskId)!.stale, true);
  assert.ok(next.snapshot.sourceRefs.some((r: any) => r.kind === "material" && r.versionId === "private-v1"));
  assert.throws(() => c.context.prepare(c.roomId, input), /依赖.*(依据|过期|变更)/);
  await c.send({ type: "task.pause", taskId });
  await c.service.confirmTurnStopped(c.roomId, { turnId: downstream.receipt.entityId!, epoch: 1, outcome: "clean", evidence: "fixture provider exited" });
  await c.send({ type: "task.resume", taskId });
  assert.equal(c.read().tasks.find(t => t.id === taskId)!.state, "waiting_dependency");
  assert.equal(roomTaskIsRunnable(c.read(), taskId), false);
  const waived = await c.send({ type: "task.waive", taskId: upstream, expectedRevision: c.read().tasks[0].revision, reason: "用户明确放弃此依赖" });
  assert.equal(waived.receipt.status, "accepted", waived.receipt.reason);
  const afterWaiver = c.context.prepare(c.roomId, input);
  assert.ok(!afterWaiver.snapshot.sourceRefs.some((r: any) => r.kind === "material" && r.versionId === "private-v1"));
});
