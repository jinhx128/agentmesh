import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import * as core from "../packages/core/src/index.js";
import { z } from "zod";

// Use the existing public surface so the first run fails on a missing contract,
// rather than a missing module preventing the test runner from starting.
function schema(name: string): z.ZodType {
  const value = Reflect.get(core, name);
  assert.ok(value instanceof z.ZodType, `${name} must be exported by core`);
  return value;
}
function fixture(): any {
  return JSON.parse(readFileSync(path.join(process.cwd(), "tests-node/fixtures/rooms/general-team.json"), "utf8"));
}
function parseState(value: unknown): any { return schema("RoomStateSchema").parse(value); }
function operation(name: string): (...args: any[]) => any {
  const value = Reflect.get(core, name);
  assert.equal(typeof value, "function", `${name} must be exported by core`);
  return value;
}
function envelope(actions: unknown[] = []): any {
  return { schemaVersion: 1, message: "已整理比较依据", actions, nextStep: null, waitingOn: [], disposition: "done" };
}
function acceptTasks(state: any): void {
  for (const task of state.tasks) {
    task.state = "done";
    task.acceptance = {acceptedBy:"user", criteria:[...task.criteria], evidence:[{kind:"message",id:"message-1"}],sequence:7};
  }
}

test("room contracts retain distinct members using one provider in a non-Git workspace", () => {
  const state = parseState(fixture().state);
  assert.equal(state.members.length, 3);
  assert.equal(state.members[1].agentId, state.members[2].agentId);
  assert.notEqual(state.members[1].id, state.members[2].id);
  assert.equal(state.room.workspacePath, "/managed/research");
  assert.equal(state.room.currentGoalId, "goal-1");
});

test("recorded overview answers ownership, blockers, decisions and document branches", () => {
  const recorded = fixture();
  const overview = schema("RoomOverviewSchema").parse(recorded.overview) as any;
  const state = parseState(recorded.state);
  assert.equal(overview.revision, state.room.revision);
  assert.deepEqual(overview.members.map((m: any) => [m.id, m.taskIds]), [
    ["host", ["synthesis"]], ["researcher", ["compare"]], ["critic", ["verify"]],
  ]);
  assert.equal(overview.attention.decisions, 1);
  assert.equal(overview.attention.blockedTasks, 2);
  assert.equal(state.artifactVersions.filter((v: any) => v.artifactId === "proposal").length, 2);
  assert.equal(state.artifactVersions[1].branch, true);
  assert.equal(state.contextSnapshots[0].omitted[0].reason, "updated_after_start");
});

test("duplicate member slots and cross-room task ownership are rejected", () => {
  const state = fixture().state;
  state.members[2].id = "researcher";
  assert.equal(schema("RoomStateSchema").safeParse(state).success, false);
  const other = fixture().state;
  other.tasks[0].ownerId = "someone-in-another-room";
  assert.equal(schema("RoomStateSchema").safeParse(other).success, false);
});

test("task dependencies must exist, stay within a goal and remain acyclic", () => {
  for (const dependsOn of [["missing"], ["compare"]]) {
    const state = fixture().state;
    state.tasks[0].dependsOn = dependsOn;
    assert.equal(schema("RoomStateSchema").safeParse(state).success, false);
  }
  const state = fixture().state;
  state.tasks[0].dependsOn = ["verify"];
  state.tasks[1].dependsOn = ["compare"];
  assert.equal(schema("RoomStateSchema").safeParse(state).success, false);
  const foreign = fixture().state;
  foreign.goals.push({ ...foreign.goals[0], id: "goal-2", state: "queued" });
  foreign.tasks[1].goalId = "goal-2";
  foreign.tasks[0].dependsOn = ["verify"];
  assert.equal(schema("RoomStateSchema").safeParse(foreign).success, false);
});

test("only one current goal is permitted and archived rooms cannot have live work", () => {
  const state = fixture().state;
  state.goals.push({ ...state.goals[0], id: "goal-2" });
  assert.equal(schema("RoomStateSchema").safeParse(state).success, false);
  const archived = fixture().state;
  archived.room.state = "archived";
  assert.equal(schema("RoomStateSchema").safeParse(archived).success, false);
});

test("running tasks require an active owner turn and one member cannot run twice", () => {
  const state = fixture().state;
  state.tasks[0].state = "running";
  assert.equal(schema("RoomStateSchema").safeParse(state).success, false);
  state.turns.push({ id: "turn-live", memberId: "researcher", goalId: "goal-1", taskId: "compare", purpose: "execute", attemptId: "attempt-live", epoch: 1, state: "running", contextSnapshotId: "snapshot-1" });
  assert.equal(schema("RoomStateSchema").safeParse(state).success, true);
  state.turns.push({ ...state.turns[0], id: "turn-live-2", attemptId: "attempt-live-2" });
  assert.equal(schema("RoomStateSchema").safeParse(state).success, false);
});

test("room enums, role fields and unsupported schema versions are strict", () => {
  for (const mutate of [
    (s: any) => { s.tasks[0].state = "finished-ish"; },
    (s: any) => { s.schemaVersion = 2; },
    (s: any) => { s.members[0].admin = true; },
  ]) {
    const state = fixture().state;
    mutate(state);
    assert.equal(schema("RoomStateSchema").safeParse(state).success, false);
  }
});

test("idle chat has no goal/task and cannot execute collaboration actions", () => {
  const parse = operation("parseRoomTurnResult");
  assert.equal(parse(JSON.stringify(envelope()), { goalId: null }).message, "已整理比较依据");
  assert.throws(() => parse(JSON.stringify(envelope([{ id: "a1", action: { type: "message.send", to: "critic", body: "继续" } }])), { goalId: null }), /goal|目标/);
  assert.throws(() => parse(JSON.stringify({ ...envelope(), disposition: "continue" }), { goalId: null }), /goal|目标/);
});

test("strict final-answer envelope never executes logs, forged identity or duplicate actions", () => {
  const parse = operation("parseRoomTurnResult");
  const action = { id: "a1", action: { type: "message.send", to: "critic", body: "请核对" } };
  assert.throws(() => parse(`progress\n${JSON.stringify(envelope([action]))}`, { goalId: "goal-1" }));
  assert.throws(() => parse(JSON.stringify({ ...envelope(), actorId: "host" }), { goalId: "goal-1" }));
  assert.throws(() => parse(JSON.stringify(envelope([action, action])), { goalId: "goal-1" }), /duplicate|重复/);
  assert.equal(parse(JSON.stringify(envelope([action])), { goalId: "goal-1" }).actions.length, 1);
});

test("protocol bounds output and action count without silently trimming", () => {
  const parse = operation("parseRoomTurnResult");
  assert.throws(() => parse(JSON.stringify({ ...envelope(), message: "文".repeat(100_000) }), { goalId: "goal-1" }), /limit|大|bytes/);
  const actions = Array.from({ length: 17 }, (_, i) => ({ id: `a${i}`, action: { type: "message.send", to: "critic", body: "请核对" } }));
  assert.throws(() => parse(JSON.stringify(envelope(actions)), { goalId: "goal-1" }));
});

test("entity-level expectedRevision is required only by modifying commands", () => {
  assert.equal(schema("RoomActionSchema").safeParse({ type: "message.send", to: "critic", body: "hello" }).success, true);
  assert.equal(schema("RoomActionSchema").safeParse({ type: "task.update", taskId: "compare", state: "done", reason: "完成" }).success, false);
  assert.equal(schema("RoomActionSchema").safeParse({ type: "task.update", taskId: "compare", expectedRevision: 2, state: "in_review", reason: "提交复核" }).success, true);
});

test("empty queues and successful calls do not complete a goal without accepted evidence", () => {
  const state = parseState(fixture().state);
  const evaluate = operation("roomGoalCompletionIssues");
  assert.ok(evaluate(state, "goal-1").length > 0);
  acceptTasks(state);
  assert.ok(evaluate(state, "goal-1").length > 0);
  assert.ok(evaluate(state, "missing-goal").length > 0);
});

test("acceptance requires review of the exact version and criteria, not an old draft", () => {
  const state = fixture().state;
  state.decisions[0].state = "resolved";
  state.decisions[0].resolvedBy = "user";
  state.decisions[0].resolution = "接受列明的局限";
  acceptTasks(state);
  state.goals[0].deliveries[0].state = "accepted";
  state.goals[0].deliveries[0].acceptedVersionId = "version-2";
  const issues = operation("roomGoalCompletionIssues");
  assert.ok(issues(parseState(state), "goal-1").some((s: string) => /review/.test(s)));
  state.reviews[0].artifactVersionId = "version-2";
  assert.ok(issues(parseState(state), "goal-1").some((s: string) => /stale/.test(s)));
  state.artifactVersions[1].stale = false;
  assert.deepEqual(issues(parseState(state), "goal-1"), []);
  state.goals[0].criteriaVersion = 2;
  assert.ok(issues(parseState(state), "goal-1").some((s: string) => /review/.test(s)));
});

test("paused tasks and dependencies prevent runnable work even when a reply arrives", () => {
  const state = parseState(fixture().state);
  const runnable = operation("roomTaskIsRunnable");
  state.tasks[0].state = "ready";
  state.tasks[0].waitingOn = [];
  assert.equal(runnable(state, "compare"), true);
  state.tasks[0].suspended = true;
  assert.equal(runnable(state, "compare"), false);
  state.tasks[0].suspended = false;
  state.tasks[0].dependsOn = ["verify"];
  assert.equal(runnable(state, "compare"), false);
});

test("task transition guards reject terminal rewrites and unsupported jumps", () => {
  const allowed = operation("isRoomTaskTransitionAllowed");
  assert.equal(allowed("ready", "running"), true);
  assert.equal(allowed("running", "in_review"), true);
  assert.equal(allowed("cancelled", "running"), false);
  assert.equal(allowed("todo", "done"), false);
  assert.equal(allowed("done", "running"), false);
});

test("user commands cover pause, budgets, handoff, context promotion and adoption", () => {
  const commands = [
    { type: "task.pause", taskId: "compare" },
    { type: "task.resume", taskId: "compare" },
    { type: "budget.update", goalId: "goal-1", expectedRevision: 0, maxCalls: 60, activeDurationMs: 2_700_000, maxConcurrency: 4 },
    { type: "member.disable", memberId: "critic", reassignTo: "host" },
    { type: "coordinator.handoff", memberId: "researcher" },
    { type: "context.promote", entryId: "source-1", expectedRevision: 0 },
    { type: "artifact.accept", goalId: "goal-1", deliveryId: "delivery-1", versionId: "version-2", expectedRevision: 0 },
  ];
  for (const command of commands) assert.equal(schema("RoomUserCommandSchema").safeParse(command).success, true, command.type);
});

test("unknown source versions, cross-goal provenance and forged authors fail closed", () => {
  for (const mutate of [
    (s: any) => { s.artifactVersions[0].sourceRefs[0].versionId = "missing-version"; },
    (s: any) => { s.artifactVersions[0].turnId = "missing-turn"; },
    (s: any) => { s.messages[0].contextSnapshotId = "missing-snapshot"; },
    (s: any) => { s.contextEntries[1].supersedes = "missing-version"; },
    (s: any) => { s.decisions[0].resolvedBy = "unknown-member"; },
    (s: any) => { s.room.viewSequence = 100; },
  ]) {
    const state = fixture().state;
    mutate(state);
    assert.equal(schema("RoomStateSchema").safeParse(state).success, false);
  }
});

test("terminal goals cannot retain deliverable wakeups or claim completion without evidence", () => {
  const state = fixture().state;
  state.room.currentGoalId = null;
  state.goals[0].state = "completed";
  assert.equal(schema("RoomStateSchema").safeParse(state).success, false);
  state.goals[0].state = "cancelled";
  state.outbox.push({id:"work-1",eventId:"event-1",goalId:"goal-1",goalGeneration:1,memberId:"host",taskId:null,objectId:"goal-1",objectVersion:null,cause:"goal.activated",state:"queued"});
  assert.equal(schema("RoomStateSchema").safeParse(state).success, false);
});

test("all first-release member actions are typed and identities cannot be injected", () => {
  const actions = [
    { type: "task.propose", title: "研究", dependsOn: [], criteria: ["有来源"] },
    { type: "task.assign", taskId: "compare", expectedRevision: 0, ownerId: "researcher", reviewerId: "critic" },
    { type: "task.dependencies.update", taskId: "synthesis", expectedRevision: 0, dependsOn: ["compare"] },
    { type: "context.propose", kind: "fact", body: "待核实主张", sourceRefs: [] },
    { type: "material.request", requestId: "material-1", locator: "https://example.com/source", purpose: "核实原文" },
    { type: "artifact.submit", taskId: "compare", title: "方案", format: "md", body: "# 方案\n正文", sourceRefs: [] },
    { type: "review.submit", taskId: "compare", target: { kind: "artifact", artifactVersionId: "version-1" }, criteriaVersion: 1, verdict: "revise", findings: ["补充来源"], sourceRefs: [] },
    { type: "decision.record", scope: "work_method", statement: "先比较再复核", sourceRefs: [] },
    { type: "decision.request", question: "接受局限吗", options: ["是", "否"], blockedTaskIds: ["compare"] },
    { type: "goal.propose_completion", deliveryVersionIds: ["version-1"] },
  ];
  for (const action of actions) {
    assert.equal(schema("RoomActionSchema").safeParse(action).success, true, action.type);
    assert.equal(schema("RoomActionSchema").safeParse({...action, actorId: "host"}).success, false, action.type);
  }
  assert.equal(schema("RoomActionSchema").safeParse({type:"shell.execute",command:"true"}).success, false);
});

test("member IDs cannot impersonate the local user", () => {
  const state = fixture().state;
  state.members.push({...state.members[1], id:"user"});
  assert.equal(schema("RoomStateSchema").safeParse(state).success, false);
});

test("a later revise verdict supersedes an earlier pass for completion", () => {
  const state = fixture().state;
  state.decisions[0] = {...state.decisions[0], state:"resolved", resolvedBy:"user", resolution:"接受局限"};
  acceptTasks(state);
  state.artifactVersions[0].stale = false;
  state.goals[0].deliveries[0] = {...state.goals[0].deliveries[0], state:"accepted", acceptedVersionId:"version-1"};
  assert.deepEqual(operation("roomGoalCompletionIssues")(parseState(state), "goal-1"), []);
  state.reviews.push({...state.reviews[0], id:"review-2", verdict:"revise", findings:["新发现证据错误"]});
  assert.ok(operation("roomGoalCompletionIssues")(parseState(state), "goal-1").some((s: string) => /review/.test(s)));
});

test("user request scope is explicit so a queued message cannot drift into a new goal", () => {
  const command = {type:"message.send",to:"host",body:"补充意见"};
  assert.equal(schema("RoomCommandRequestSchema").safeParse({idempotencyKey:"request-1",command}).success, false);
  assert.equal(schema("RoomCommandRequestSchema").safeParse({idempotencyKey:"request-1",goalId:"goal-1",goalGeneration:1,command}).success, true);
  assert.equal(schema("RoomCommandRequestSchema").safeParse({idempotencyKey:"request-2",goalId:null,goalGeneration:null,command}).success, true);
  assert.equal(schema("RoomCommandRequestSchema").safeParse({idempotencyKey:"request-3",goalId:null,goalGeneration:1,command}).success, false);
});

test("changing reviewers preserves past reviews but requires fresh assignment evidence for completion", () => {
  const state=fixture().state;
  state.tasks[0].reviewerId="host";
  assert.equal(schema("RoomStateSchema").safeParse(state).success,true);
  state.reviews[0].assignmentRevision=-1;
  assert.equal(schema("RoomStateSchema").safeParse(state).success,false);
});

test("done tasks require recorded criteria and evidence including non-artifact outcomes", () => {
  const state=fixture().state;
  state.tasks[0].state="done";
  assert.equal(schema("RoomStateSchema").safeParse(state).success,false);
  state.tasks[0].acceptance={acceptedBy:"user",criteria:[...state.tasks[0].criteria],evidence:[{kind:"message",id:"message-1"}],sequence:7};
  assert.equal(schema("RoomStateSchema").safeParse(state).success,true);
  state.tasks[0].acceptance.evidence[0].id="missing-message";
  assert.equal(schema("RoomStateSchema").safeParse(state).success,false);
});

test("user artifact uploads have user evidence without a fake member snapshot", () => {
  const state=fixture().state;
  state.artifactVersions[0].authorId="user";
  state.artifactVersions[0].contextSnapshotId=null;
  assert.equal(schema("RoomStateSchema").safeParse(state).success,true);
  state.artifactVersions[0].authorId="researcher";
  assert.equal(schema("RoomStateSchema").safeParse(state).success,false);
});

test("closed goals reject pending messages/materials and artifact bases cannot cycle", () => {
  const state=fixture().state;
  state.room.currentGoalId=null;state.goals[0].state="cancelled";
  state.messages[0].deliveryState="queued";
  assert.equal(schema("RoomStateSchema").safeParse(state).success,false);
  state.messages[0].deliveryState="cancelled";
  state.materialRequests.push({id:"material-1",goalId:"goal-1",goalGeneration:1,memberId:"researcher",taskId:"compare",locator:"/provided.txt",purpose:"阅读资料",grantId:null,state:"pending",resultVersionId:null,error:null});
  assert.equal(schema("RoomStateSchema").safeParse(state).success,false);
  const cycle=fixture().state;
  cycle.artifactVersions[0].baseVersion="version-2";
  assert.equal(schema("RoomStateSchema").safeParse(cycle).success,false);
});

test("completion evidence remains readable when source freshness changes later", () => {
  const state=fixture().state;acceptTasks(state);
  state.decisions[0]={...state.decisions[0],state:"resolved",resolvedBy:"user",resolution:"接受"};
  state.goals[0].deliveries[0]={...state.goals[0].deliveries[0],state:"accepted",acceptedVersionId:"version-1"};
  state.artifactVersions[0].stale=false;
  state.messages[0].deliveryState="responded";
  assert.deepEqual(operation("roomGoalCompletionIssues")(parseState(state),"goal-1"),[]);
  state.goals[0].state="completed";state.room.currentGoalId=null;
  state.goals[0].completion={acceptedBy:"user",criteriaVersion:1,deliveryVersionIds:["version-1"],reviewIds:["review-1"],taskIds:state.tasks.map((t:any)=>t.id),decisionIds:["decision-1"],sequence:7};
  assert.equal(schema("RoomStateSchema").safeParse(state).success,true);
  state.artifactVersions[0].stale=true;
  assert.equal(schema("RoomStateSchema").safeParse(state).success,true);
  for(const mutate of [
    (s:any)=>{s.reviews=[];},
    (s:any)=>{s.goals[0].deliveries[0].state="draft";},
    (s:any)=>{s.tasks[0].state="ready";},
    (s:any)=>{s.turns.push({id:"turn-left",memberId:"researcher",goalId:"goal-1",taskId:"compare",purpose:"execute",attemptId:"attempt-left",epoch:0,state:"queued",contextSnapshotId:"snapshot-1"});},
    (s:any)=>{s.turns.push({id:"turn-unknown",memberId:"researcher",goalId:"goal-1",taskId:"compare",purpose:"execute",attemptId:"attempt-unknown",epoch:0,state:"interrupted",contextSnapshotId:"snapshot-1"});},
  ]){const invalid=structuredClone(state);mutate(invalid);assert.equal(schema("RoomStateSchema").safeParse(invalid).success,false);}
});

test("archived rooms have no queued direct turns and live deliveries match their goal generation", () => {
  const state=fixture().state;
  state.messages[0].goalGeneration=99;
  assert.equal(schema("RoomStateSchema").safeParse(state).success,false);
  const archived=fixture().state;
  archived.room.state="archived";archived.room.currentGoalId=null;archived.goals[0].state="cancelled";archived.messages[0].deliveryState="cancelled";
  archived.contextSnapshots.push({...archived.contextSnapshots[0],id:"snapshot-idle",memberId:"host",goalId:null,taskId:null,goalRevision:null,taskRevision:null,sourceRefs:[]});
  archived.turns.push({id:"turn-idle",memberId:"host",goalId:null,taskId:null,purpose:"direct_reply",attemptId:"attempt-idle",epoch:0,state:"queued",contextSnapshotId:"snapshot-idle"});
  assert.equal(schema("RoomStateSchema").safeParse(archived).success,false);
});

test("versioned read contracts cover member, event page, frozen context and artifact details", () => {
  const {state,overview}=fixture();
  assert.equal(schema("RoomOverviewSchema").safeParse({...overview,schemaVersion:2}).success,false);
  assert.equal(schema("RoomEventPageSchema").safeParse({schemaVersion:1,roomId:state.room.id,revision:7,cursor:7,hasMore:false,events:[]}).success,true);
  assert.equal(schema("RoomMemberDetailSchema").safeParse({schemaVersion:1,roomId:state.room.id,revision:7,member:state.members[1],tasks:[state.tasks[0]],turns:[],pendingMessageIds:[]}).success,true);
  assert.equal(schema("RoomTurnContextViewSchema").safeParse({schemaVersion:1,roomId:state.room.id,revision:7,turnId:"turn-1",snapshot:state.contextSnapshots[0],body:"实际发送文本",redactions:[]}).success,true);
  assert.equal(schema("RoomArtifactVersionViewSchema").safeParse({schemaVersion:1,roomId:state.room.id,revision:7,version:state.artifactVersions[0],body:"正文",reviews:state.reviews,acceptedByDeliveryIds:[]}).success,true);
});

test("call accounting cannot exceed reservation limit but wall clock can record an overrun", () => {
  const state=fixture().state;state.goals[0].budget.chargedCalls=41;
  assert.equal(schema("RoomStateSchema").safeParse(state).success,false);
  state.goals[0].budget.chargedCalls=40;state.goals[0].budget.activeElapsedMs=3000000;
  assert.equal(schema("RoomStateSchema").safeParse(state).success,true);
});

test("pending control requests preserve ownership while absent coordinators require a paused goal", () => {
  const state=fixture().state;
  state.controlRequests=[{id:"control-1",revision:0,requestedBy:"user",reason:"交接",goalId:"goal-1",goalGeneration:1,operation:{type:"member.disable",memberId:"researcher",reassignTo:"critic"},affectedTaskIds:["compare"],waitingTurns:[],state:"waiting_assignment"}];
  assert.equal(schema("RoomStateSchema").safeParse(state).success,true);
  state.room.coordinatorId=null;state.members[0].role="specialist";state.members[0].enabled=false;state.goals[0].state="paused";
  assert.equal(schema("RoomStateSchema").safeParse(state).success,true);
  state.goals[0].state="active";
  assert.equal(schema("RoomStateSchema").safeParse(state).success,false);
});

test("authorization requests can be awaited before any grant exists and cannot cross goals", () => {
  const state=fixture().state;
  state.actionRequests=[{id:"authorization-1",revision:0,goalId:"goal-1",goalGeneration:1,requesterId:"researcher",taskId:"compare",capability:"task.manage",object:"compare",actionRef:"action-1",reason:"需要授权",state:"pending",grantId:null,resolvedBy:null,resolution:null}];
  state.tasks[0].waitingOn=[{kind:"action_request",id:"authorization-1"}];
  assert.equal(schema("RoomStateSchema").safeParse(state).success,true);
  state.actionRequests[0].goalId="foreign-goal";
  assert.equal(schema("RoomStateSchema").safeParse(state).success,false);
});
