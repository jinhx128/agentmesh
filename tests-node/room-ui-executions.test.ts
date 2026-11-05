import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import React from "react";
import { MantineProvider } from "@mantine/core";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoomApi } from "../apps/studio-web/src/api/rooms.js";
import { createStudioApiClient, StudioApiError } from "../apps/studio-web/src/api/client.js";
import { ExecutionPanel, ExecutionEvidenceView, WorkflowDispatchPanel, SoftwareCheckPanel, parseRoomCheckRegistration, roomCheckGrant, roomMatchingChecks, roomExecutionGrant, roomWorkflowGrant, roomCanDispatchWorkflow, roomExecutionTargets, roomTaskExecutionsUnsettled, submitRoomExecution, submitRoomExecutionConfig } from "../apps/studio-web/src/features/rooms/ExecutionPanel.js";
import { TaskDetail } from "../apps/studio-web/src/features/rooms/RoomDetails.js";

function fixture() {
  const fixture = JSON.parse(readFileSync("tests-node/fixtures/rooms/general-team.json", "utf8")), state = fixture.state;
  const data = { ...state, controlRequests: state.controlRequests ?? [], workspace: { id: "workspace" }, roomId: state.room.id, overview: fixture.overview, artifacts: state.artifactVersions, executions: [] };
  return { data, task: data.tasks[2], controller: { busy: false, history: { messages: state.messages } } };
}
function render(component: React.ReactElement) { return renderToStaticMarkup(React.createElement(MantineProvider, {}, component)); }
function storage() {
  const values = new Map<string, string>();
  return { values, getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
}
test("execution API preserves room scope, opaque IDs and idempotency keys", async () => {
  const requests: Array<{ url: string; body: unknown }> = [];
  const api = createRoomApi(createStudioApiClient({ fetch: async (url, init) => { requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined }); return new Response("{}", { status: 200 }); } }), "room", "workspace");
  const input = { taskId: "task", kind: "call" as const, referenceId: "call-id", idempotencyKey: "same-key" };
  await api.linkExecution(input); await api.linkExecution(input);
  assert.deepEqual(requests[0], requests[1]); assert.deepEqual(requests[0].body, input);
  await api.executions(); await api.refreshExecution("id/a"); await api.stopExecution("id/a");
  await api.reconcileExecution("id/a", { evidence: "writer exited", idempotencyKey: "reconcile-key" });
  await api.startExecution({ taskId: "task", target: "/isolated", settingsPath: "/settings.json", prompt: "task", timeoutMs: 600000, idempotencyKey: "launch-key" });
  assert.ok(requests.every(request => request.url.endsWith("?workspace_id=workspace")));
  assert.match(requests[3].url, /executions\/id%2Fa\/refresh/); assert.match(requests[4].url, /executions\/id%2Fa\/stop/);
  assert.deepEqual(requests[5].body, { evidence: "writer exited", idempotencyKey: "reconcile-key" });
  const probe = { memberId: "member", settingsPath: "/settings.json", idempotencyKey: "probe-key" };
  await api.probeExecutionCapability(probe); await api.executionCapability("probe/id"); await api.cancelExecutionCapability("probe/id");
  assert.match(requests[7].url, /executions\/capability\?workspace_id=workspace/); assert.deepEqual(requests[7].body, probe);
  assert.match(requests[8].url, /capability\/probe%2Fid\?workspace_id=workspace/);
  assert.match(requests[9].url, /capability\/probe%2Fid\/cancel\?workspace_id=workspace/); assert.deepEqual(requests[9].body, {});
  const registration = { id: "syntax", command: "/usr/bin/node", args: ["--check", "main.js"], timeoutMs: 60000 };
  await api.executionChecks(); await api.registerExecutionCheck(registration);
  await api.runExecutionCheck("original/id", { registeredCheckId: "syntax", idempotencyKey: "check-key" });
  await api.executionReport("original/id", { checkExecutionId: "check-ref", idempotencyKey: "report-key" });
  assert.match(requests[10].url, /executions\/checks\?workspace_id=workspace/); assert.deepEqual(requests[11].body, registration);
  assert.match(requests[12].url, /executions\/original%2Fid\/check\?workspace_id=workspace/);
  assert.deepEqual(requests[12].body, { registeredCheckId: "syntax", idempotencyKey: "check-key" });
  assert.match(requests[13].url, /executions\/original%2Fid\/report\?workspace_id=workspace/);
  assert.deepEqual(requests[13].body, { checkExecutionId: "check-ref", idempotencyKey: "report-key" });
  const config = { target: "/isolated", settingsPath: "/settings.json", registeredCheckId: "syntax", expectedRevision: 4, idempotencyKey: "config-key" };
  await api.configureTaskExecution("task/id", config);
  assert.match(requests[14].url, /tasks\/task%2Fid\/execution-config\?workspace_id=workspace/); assert.deepEqual(requests[14].body, config);
  await api.executionEvidence("execution/id");
  assert.match(requests[15].url, /executions\/execution%2Fid\/evidence\?workspace_id=workspace/); assert.equal(requests[15].body, undefined);
  await api.dispatchExecution("workflow/id", { idempotencyKey: "dispatch-key", timeoutMs: 600000 });
  assert.match(requests[16].url, /executions\/workflow%2Fid\/dispatch\?workspace_id=workspace/); assert.deepEqual(requests[16].body, { idempotencyKey: "dispatch-key", timeoutMs: 600000 });
});
test("workflow dispatch has its own exact reference grant and requires eligible task ownership and goal", () => {
  const { data, task } = fixture(); data.softwareEnabled = true; data.turns = [];
  const execution = { id: "execution", taskId: task.id, memberId: task.ownerId, goalId: task.goalId, kind: "workflow", referenceId: "run-ref", state: "running" } as any;
  const now = Date.parse("2026-11-05T00:00:00Z");
  assert.deepEqual(roomWorkflowGrant(task, execution, now), { type: "grant.create", goalId: task.goalId, capability: "workflow.dispatch", object: "run-ref", memberId: task.ownerId, maxUses: 1, expiresAt: "2026-11-05T00:10:00.000Z" });
  assert.throws(() => roomWorkflowGrant(task, { ...execution, kind: "call" }), /Workflow\/Run/);
  assert.equal(roomCanDispatchWorkflow(data, task, execution), true);
  assert.equal(roomCanDispatchWorkflow(data, task, { ...execution, state: "awaiting_current" }), true);
  for (const state of ["interrupted", "succeeded", "failed", "cancelled", "reserved"]) assert.equal(roomCanDispatchWorkflow(data, task, { ...execution, state }), false);
  assert.equal(roomCanDispatchWorkflow(data, task, { ...execution, memberId: "other" }), false);
  assert.equal(roomCanDispatchWorkflow(data, task, { ...execution, dispatchId: "old-service" }), false);
  assert.equal(roomCanDispatchWorkflow({ ...data, softwareEnabled: false }, task, execution), false);
  assert.equal(roomCanDispatchWorkflow({ ...data, executionDispatches: [execution.id] }, task, execution), false);
  assert.equal(roomCanDispatchWorkflow(data, { ...task, state: "running" }, execution), false);
  const paused = structuredClone(data); paused.goals.find((goal: any) => goal.id === task.goalId).state = "paused";
  assert.equal(roomCanDispatchWorkflow(paused, task, execution), false);
  data.grants = [{ ...roomExecutionGrant(task, "run-ref"), state: "active", used: 0 }];
  assert.deepEqual(roomExecutionTargets(data, task, Date.now(), "workflow.dispatch"), []);
  data.grants = [{ ...roomWorkflowGrant(task, execution), memberId: null, state: "active", used: 0 }, { ...roomWorkflowGrant(task, execution), maxUses: 2, state: "active", used: 0 }];
  assert.deepEqual(roomExecutionTargets(data, task, Date.now(), "workflow.dispatch"), []);
});
test("workflow native dispatch is explicit, separate from Read/Edit and only owned jobs expose stop", () => {
  const { data, task, controller } = fixture(); data.softwareEnabled = true; data.turns = []; data.workspace.path = "/room-workspace";
  const execution = { id: "execution", taskId: task.id, memberId: task.ownerId, goalId: task.goalId, kind: "run", referenceId: "run-ref", state: "running" } as any;
  const props = { data, task, execution, controller, disabled: false, run: async () => {}, scope: "scope" } as any;
  const show = () => render(React.createElement(WorkflowDispatchPanel, props));
  let html = show(); assert.match(html, /可能写文件或执行命令/); assert.match(html, /不使用受限 Read\/Edit/); assert.match(html, /room-workspace/);
  assert.match(html, /授权本次原生 Workflow 调度/); assert.match(html, /启动已有 Workflow 原生调度/); assert.doesNotMatch(html, /停止 Workflow 调度并等待退出/);
  let button = (html.match(/<button\b[^>]*>.*?<\/button>/g) ?? []).find(value => value.includes("启动已有 Workflow 原生调度"));
  assert.ok(button); assert.match(button, /disabled/);
  data.grants = [{ ...roomWorkflowGrant(task, execution), state: "active", used: 0 }];
  html = show(); button = (html.match(/<button\b[^>]*>.*?<\/button>/g) ?? []).find(value => value.includes("启动已有 Workflow 原生调度"));
  assert.ok(button); assert.doesNotMatch(button, /disabled/);
  data.executionDispatches = [execution.id]; html = show(); assert.match(html, /停止 Workflow 调度并等待退出/); assert.doesNotMatch(html, /启动已有 Workflow 原生调度/);
  props.execution = { ...execution, kind: "call" }; assert.doesNotMatch(show(), /Workflow/);
});
test("workflow dispatch respects initial suspension and pending control scopes during current-stage resume", () => {
  const { data, task, controller } = fixture(); data.softwareEnabled = true; data.turns = []; data.controlRequests = [];
  const initial = { id: "execution", taskId: task.id, memberId: task.ownerId, goalId: task.goalId, kind: "run", referenceId: "run-ref", state: "running" } as any;
  task.suspended = true;
  assert.equal(roomCanDispatchWorkflow(data, task, initial), false);
  const resumed = { ...initial, state: "awaiting_current", dispatchId: "owned-suspension" };
  assert.equal(roomCanDispatchWorkflow(data, task, resumed), true);
  for (const operation of [{ type: "task.pause", taskId: task.id }, { type: "goal.pause", goalId: task.goalId }, { type: "member.disable", memberId: task.ownerId }, { type: "room.archive" }, { type: "task.assign", taskId: task.id }]) {
    data.controlRequests = [{ state: "waiting_stop", operation }];
    assert.equal(roomCanDispatchWorkflow(data, task, resumed), false);
  }
  data.controlRequests = [{ state: "waiting_stop", operation: { type: "task.pause", taskId: "other-task" } }];
  assert.equal(roomCanDispatchWorkflow(data, task, resumed), true);
  data.controlRequests = [{ state: "applied", operation: { type: "task.pause", taskId: task.id } }];
  assert.equal(roomCanDispatchWorkflow(data, task, resumed), true);
  data.controlRequests[0].state = "waiting_stop";
  data.grants = [{ ...roomWorkflowGrant(task, resumed), state: "active", used: 0 }];
  const html = render(React.createElement(WorkflowDispatchPanel, { data, task, execution: resumed, controller, disabled: false, run: async () => {}, scope: "scope" } as any));
  const buttons = (html.match(/<button\b[^>]*>.*?<\/button>/g) ?? []).filter(button => /授权本次原生 Workflow 调度|启动已有 Workflow 原生调度/.test(button));
  assert.equal(buttons.length, 2); assert.ok(buttons.every(button => /disabled/.test(button)));
});
test("unknown workflow dispatch acknowledgements retain a single request identity", async () => {
  const store = storage(), keys: string[] = [], input = { timeoutMs: 600000 };
  await assert.rejects(submitRoomExecution(store, "scope", "dispatch:e", input, async key => { keys.push(key); throw new Error("lost reply"); }));
  await submitRoomExecution(store, "scope", "dispatch:e", input, async key => { keys.push(key); });
  assert.equal(keys[0], keys[1]); assert.equal(store.values.size, 0);
});
test("execution evidence renders call text, run artifacts and managed lifecycle with escaped previews", () => {
  const execution = { id: "e", state: "succeeded", resultRef: "hash" } as any;
  const show = (kind: string, evidence: unknown) => render(React.createElement(ExecutionEvidenceView, { value: { kind, execution, evidence } } as any));
  const call = show("call", { call: { status: "success", exit_code: 0, model: "actual-model" }, prompt: { content: "prompt text", present: true }, output: { content: "<script>output</script>", truncated: true }, stderr: { content: "stderr text" } });
  assert.match(call, /调用输入/); assert.match(call, /prompt text/); assert.match(call, /调用输出/); assert.match(call, /标准错误输出/);
  assert.match(call, /内容已截断/); assert.match(call, /&lt;script&gt;output/); assert.doesNotMatch(call, /<script>output/); assert.match(call, /actual-model/);
  const run = show("run", { summary: { run_status: "completed", current_stage: "review", stage_status: { build: "completed" } }, artifacts: [{ name: "result", path: "output/result.txt", content: "artifact preview" }] });
  assert.match(run, /运行状态/); assert.match(run, /运行成果/); assert.match(run, /output\/result.txt/); assert.match(run, /artifact preview/);
  const managed = show("check", { status: "passed", exitCode: 0, processGroupGone: true, lifecycle: { closeConfirmed: true } });
  assert.match(managed, /记录结果：passed/); assert.match(managed, /进程退出确认：true/); assert.match(managed, /结果 hash：hash/);
  assert.match(managed, /查看原始结构化证据/); assert.match(show("restricted", null), /尚无保存的执行结果/);
});
test("unknown member execution configuration retries preserve both request identity and expected task revision", async () => {
  const store = storage(), inputs: any[] = [], config = { target: "/target", settingsPath: "/settings", registeredCheckId: "syntax" };
  await assert.rejects(submitRoomExecutionConfig(store, "scope", config, 4, async input => { inputs.push(input); throw new Error("lost reply"); }), /lost reply/);
  await assert.rejects(submitRoomExecutionConfig(store, "scope", { ...config, target: "/changed" }, 5, async () => {}), /保持原输入/);
  await submitRoomExecutionConfig(store, "scope", config, 5, async input => { inputs.push(input); });
  assert.deepEqual(inputs[0], inputs[1]); assert.equal(inputs[1].expectedRevision, 4); assert.equal(store.values.size, 0);
});
test("member execution config is visible, explicit, and unavailable during a running task", () => {
  const { data, task, controller } = fixture(); data.softwareEnabled = true;
  task.nativeExecution = { target: "/configured-target", settingsPath: "/configured-settings", registeredCheckId: "syntax" };
  const renderPanel = () => render(React.createElement(ExecutionPanel, { data, task, controller } as any));
  let html = renderPanel();
  assert.match(html, /成员执行配置：目录/); assert.match(html, /configured-target/); assert.match(html, /固定检查 syntax/);
  assert.match(html, /保存为成员执行配置/); assert.match(html, /保存不会授权或执行/); assert.match(html, /最后仍由用户验收/);
  let button = (html.match(/<button\b[^>]*>.*?<\/button>/g) ?? []).find(value => value.includes("保存为成员执行配置"));
  assert.ok(button); assert.doesNotMatch(button, /disabled/);
  task.state = "running"; html = renderPanel();
  button = (html.match(/<button\b[^>]*>.*?<\/button>/g) ?? []).find(value => value.includes("保存为成员执行配置"));
  assert.ok(button); assert.match(button, /disabled/);
  task.executionRequest = { id: "request-id" };
  assert.match(renderPanel(), /成员已请求目录执行：request-id/);
});
test("unknown execution submissions retain identity, reject changed launches and never persist prompt contents", async () => {
  const store = storage(), keys: string[] = [], input = { taskId: "task", prompt: "private prompt" };
  await assert.rejects(submitRoomExecution(store, "scope", "start", input, async key => { keys.push(key); throw new Error("connection lost"); }), /connection lost/);
  assert.equal(store.values.size, 1); assert.doesNotMatch([...store.values.values()][0], /private prompt/);
  let sent = false;
  await assert.rejects(submitRoomExecution(store, "scope", "start", { ...input, prompt: "changed" }, async () => { sent = true; }), /保持原输入重试/);
  assert.equal(sent, false);
  await submitRoomExecution(store, "scope", "start", input, async key => { keys.push(key); });
  assert.equal(keys[0], keys[1]); assert.equal(store.values.size, 0);
  await assert.rejects(submitRoomExecution(store, "scope", "link", {}, async () => { throw new StudioApiError({ kind: "http", message: "invalid", url: "", status: 400 }); }));
  assert.equal(store.values.size, 0);
});
test("only active exact directory grants for the task owner and goal expose launch targets", () => {
  const { data, task } = fixture();
  const valid = { capability: "workspace.write", goalId: task.goalId, memberId: task.ownerId, object: "/exact/target", state: "active", used: 0, maxUses: 1, expiresAt: null };
  data.grants = [valid, { ...valid, object: "/revoked", state: "revoked" }, { ...valid, object: "/spent", used: 1 }, { ...valid, object: "/wrong-goal", goalId: "other" }, { ...valid, object: "/wrong-member", memberId: "other" }, { ...valid, object: "/expired", expiresAt: "2020-01-01T00:00:00Z" }, { ...valid, object: "/read", capability: "material.read" }];
  assert.deepEqual(roomExecutionTargets(data, task), ["/exact/target"]);
});
test("manual execution grants bind exact target, task owner, one use and ten-minute expiry", () => {
  const { task } = fixture(), now = Date.parse("2026-11-04T00:00:00Z");
  assert.deepEqual(roomExecutionGrant(task, " /isolated/work ", now), { type: "grant.create", goalId: task.goalId, capability: "workspace.write", object: "/isolated/work", memberId: task.ownerId, maxUses: 1, expiresAt: "2026-11-04T00:10:00.000Z" });
  assert.throws(() => roomExecutionGrant({ ...task, ownerId: null }, "/isolated/work"), /负责人/);
  assert.throws(() => roomExecutionGrant(task, " "), /精确目录/);
});
test("editable tasks expose verification and manual authorization without an existing grant", () => {
  const { data, task, controller } = fixture(); data.grants = [];
  const html = render(React.createElement(ExecutionPanel, { data, task, controller } as any));
  assert.match(html, /启动受限目录执行/); assert.match(html, /普通目录的绝对路径/);
  assert.match(html, /验证受限文件工具/); assert.match(html, /授权本次目录写入/); assert.match(html, /软件交付验收尚未开放/);
  assert.match(html, /点击授权不会启动执行/); assert.match(html, /Read\/Edit/);
  const start = (html.match(/<button\b[^>]*>.*?<\/button>/g) ?? []).find(value => value.includes("启动目录执行"));
  assert.ok(start); assert.match(start, /disabled/);
});
test("execution UI separates success from acceptance, escapes references and limits lifecycle controls", () => {
  const { data, task, controller } = fixture();
  data.executions = [{ id: "e", taskId: task.id, memberId: task.ownerId, kind: "restricted", referenceId: "<script>unsafe</script>", state: "succeeded", beforeCheckpointId: "a".repeat(64), afterCheckpointId: "b".repeat(64), resultRef: "c".repeat(64) }];
  const html = render(React.createElement(ExecutionPanel, { data, task, controller } as any));
  assert.match(html, /查看执行证据/);
  assert.match(html, /执行成功不等于任务已验收/); assert.match(html, /aaaaaaaaaaaa/); assert.doesNotMatch(html, /a{64}/);
  assert.match(html, /&lt;script&gt;/); assert.doesNotMatch(html, /<script>unsafe/); assert.doesNotMatch(html, /停止执行并等待退出|记录核对并结束未知执行/);
  data.executions[0].state = "interrupted";
  const interrupted = render(React.createElement(ExecutionPanel, { data, task, controller } as any));
  assert.match(interrupted, /执行核对说明/); assert.match(interrupted, /记录核对并结束未知执行/);
  data.executions[0].kind = "run"; data.executions[0].state = "awaiting_current";
  const linked = render(React.createElement(ExecutionPanel, { data, task, controller } as any));
  assert.match(linked, /刷新执行状态/); assert.match(linked, /等待宿主处理 current/); assert.doesNotMatch(linked, /记录核对并结束未知执行/);
});
test("restarted restricted executions and stale linked executions expose explicit reconciliation", () => {
  const { data, task, controller } = fixture();
  for (const kind of ["restricted", "check", "workflow", "run", "call"]) {
    const states = ["restricted", "check"].includes(kind) ? ["reserved", "running", "interrupted"] : ["interrupted"];
    for (const state of states) {
      data.executions = [{ id: "e", taskId: task.id, memberId: task.ownerId, kind, referenceId: "ref", state }];
      const html = render(React.createElement(ExecutionPanel, { data, task, controller } as any));
      assert.match(html, /执行核对说明/); assert.match(html, /记录核对并结束未知执行/);
      assert.match(html, /仅在原宿主无法停止或已退出时使用人工核对/);
      assert.match(html, /先确认原进程已退出/); assert.match(html, /服务端会拒绝仍有活动写入进程的核对/);
      const button = (html.match(/<button\b[^>]*>.*?<\/button>/g) ?? []).find(value => value.includes("记录核对并结束未知执行"));
      assert.ok(button); assert.match(button, /disabled/);
      if (kind === "check") assert.doesNotMatch(html, /刷新执行状态/);
    }
  }
});
test("host checks require explicit absolute command registration and exact one-use check grants", () => {
  const { task, data } = fixture(), now = Date.parse("2026-11-05T00:00:00Z");
  assert.deepEqual(parseRoomCheckRegistration(" syntax ", "/usr/bin/node", '["--check","main.js"]'), { id: "syntax", command: "/usr/bin/node", args: ["--check", "main.js"], timeoutMs: 60000 });
  assert.throws(() => parseRoomCheckRegistration("../id", "/usr/bin/node", "[]"), /标识/);
  assert.throws(() => parseRoomCheckRegistration("syntax", "node", "[]"), /绝对路径/);
  assert.throws(() => parseRoomCheckRegistration("syntax", "/usr/bin/node", "--check main.js"), /JSON/);
  assert.throws(() => parseRoomCheckRegistration("syntax", "/usr/bin/node", '["--check",12]'), /字符串数组/);
  const grant = roomCheckGrant(task, "syntax", now);
  assert.deepEqual(grant, { type: "grant.create", goalId: task.goalId, capability: "check.execute", object: "syntax", memberId: task.ownerId, maxUses: 1, expiresAt: "2026-11-05T00:10:00.000Z" });
  data.grants = [{ ...grant, state: "active", used: 0 }, { ...grant, object: "/directory", capability: "workspace.write", state: "active", used: 0 }];
  assert.deepEqual(roomExecutionTargets(data, task, now, "check.execute"), ["syntax"]);
});
test("software reports bind only successful checks for the exact task owner target and checkpoint", () => {
  const original = { id: "original", kind: "restricted", state: "succeeded", taskId: "task", memberId: "owner", targetPath: "/target", afterCheckpointId: "a".repeat(64) } as any;
  const check = { id: "check", kind: "check", state: "succeeded", taskId: "task", memberId: "owner", targetPath: "/target", beforeCheckpointId: original.afterCheckpointId, afterCheckpointId: "b".repeat(64), resultRef: "c".repeat(64) } as any;
  assert.deepEqual(roomMatchingChecks(original, [check]), [check]);
  for (const mismatch of [{ state: "failed" }, { kind: "run" }, { taskId: "other" }, { memberId: "other" }, { targetPath: "/other" }, { beforeCheckpointId: "other" }, { afterCheckpointId: null }, { resultRef: null }]) {
    assert.deepEqual(roomMatchingChecks(original, [{ ...check, ...mismatch }]), []);
  }
  assert.deepEqual(roomMatchingChecks({ ...original, state: "running" }, [check]), []);
});
test("software check UI requires independent review and never presents check success as acceptance", () => {
  const { data, task, controller } = fixture();
  const original = { id: "original", kind: "restricted", state: "succeeded", taskId: task.id, memberId: task.ownerId, targetPath: "/target", afterCheckpointId: "a".repeat(64) };
  data.executions = [original, { ...original, id: "check", kind: "check", beforeCheckpointId: original.afterCheckpointId, afterCheckpointId: "b".repeat(64), resultRef: "c".repeat(64) }];
  task.reviewerId = null;
  const props = { data, task, controller, disabled: false, editable: true, scope: "scope", run: async () => {} } as any;
  const html = render(React.createElement(SoftwareCheckPanel, props));
  assert.match(html, /注册主机检查命令/); assert.match(html, /不由受限模型调用/); assert.match(html, /注册不会运行命令/);
  assert.match(html, /授权本次检查执行/); assert.match(html, /独立复核者/); assert.match(html, /生成文件报告并提交独立复核/);
  const reportButton = (html.match(/<button\b[^>]*>.*?<\/button>/g) ?? []).find(value => value.includes("生成文件报告并提交独立复核"));
  assert.ok(reportButton); assert.match(reportButton, /disabled/);
  data.artifacts.push({ id: "report-version", executionBinding: { executionId: original.id, checkResultRef: "c".repeat(64) } });
  const published = render(React.createElement(SoftwareCheckPanel, props));
  assert.match(published, /文件报告已生成/); assert.match(published, /这不代表交付已采纳/); assert.doesNotMatch(published, /生成文件报告并提交独立复核/);
});
test("software goal choices follow the server feature flag and force independent review", () => {
  const source = readFileSync("apps/studio-web/src/features/rooms/RoomDialogs.tsx", "utf8");
  assert.match(source, /disabled: !data\.softwareEnabled/);
  assert.match(source, /value === "software" \? \{ reviewRequired: true \}/);
  assert.match(source, /disabled=\{delivery\.kind === "software"\}/);
  assert.match(source, /reviewRequired: d\.kind === "software" \|\| d\.reviewRequired/);
});
test("unresolved executions for the same task or owner block task acceptance and waiver", () => {
  const { data, task, controller } = fixture();
  for (const state of ["reserved", "running", "awaiting_current", "interrupted"]) {
    data.executions = [{ id: "e", taskId: "another-task", memberId: task.ownerId, kind: "run", referenceId: "r", state }];
    assert.equal(roomTaskExecutionsUnsettled(data, task), true);
    const html = render(React.createElement(TaskDetail, { data, controller, taskId: task.id, focus: { kind: "task", id: task.id }, onOpen: () => {} } as any));
    assert.match(html, /先等待回合及任务执行结束/);
    const buttons = html.match(/<button\b[^>]*>.*?<\/button>/g) ?? [];
    const acceptanceButtons = buttons.filter(button => /按所选证据验收任务|记录原因并豁免任务/.test(button));
    assert.equal(acceptanceButtons.length, 2); assert.ok(acceptanceButtons.every(button => /disabled/.test(button)));
  }
  data.executions[0].state = "succeeded";
  assert.equal(roomTaskExecutionsUnsettled(data, task), false);
  delete data.executions;
  assert.equal(roomTaskExecutionsUnsettled(data, task), false);
});
