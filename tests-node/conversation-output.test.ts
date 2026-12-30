import assert from "node:assert/strict";
import { testExecutionBudget } from "./helpers/execution-budget.js";
import test from "node:test";
import { ConversationWorkOutputWithFilesSchema } from "../packages/core/src/conversation-work-actions.js";
import { readConversationWorkOutput } from "../packages/runtime/src/conversations/output.js";

const output = { text: "模型已经回复", disposition: "done", actions: [] };
const json = JSON.stringify(output);
const footer = "\n\n---\n_used_: skills=无 · tools=无";

test("a delegation-only turn may leave its public update blank without losing either assignment", () => {
  const actions = ["b", "c"].map(id => ({ kind: "task.delegate", id, ownerParticipantId: id, title: "问候", request: "请打个招呼", dependsOn: [] }));
  const dispatch = { text: "", disposition: "continue", actions };
  for (const required of [false, true]) {
    const parsed = readConversationWorkOutput(JSON.stringify(dispatch), required);
    assert.match(parsed.text, /分工/);
    assert.deepEqual(parsed.actions, actions);
    for (const invalid of [{ ...dispatch, actions: [] }, { ...dispatch, disposition: "done" }, { ...dispatch, actions: [{ ...actions[0], ownerParticipantId: "" }] }, { ...dispatch, fileActions: [{ operation: "read", path: "file" }] }]) {
      assert.throws(() => readConversationWorkOutput(JSON.stringify(invalid), required));
    }
  }
});

test("provider delegations may omit an empty dependency list without changing explicit dependencies", () => {
  const actions = [
    { kind: "task.delegate", id: "first", ownerParticipantId: "b", title: "check", request: "check" },
    { kind: "task.delegate", id: "second", ownerParticipantId: "c", title: "verify", request: "verify", dependsOn: ["first"] },
  ];
  for (const required of [false, true]) {
    const expected = { ...output, actions: [{ ...actions[0], dependsOn: [] }, actions[1]] };
    assert.deepEqual(readConversationWorkOutput(JSON.stringify({ ...output, actions }), required), expected);
    assert.deepEqual(readConversationWorkOutput("```json\n" + JSON.stringify({ ...output, actions }) + "\n```" + footer, required), { ...expected, text: output.text + footer });
  }
  assert.equal(ConversationWorkOutputWithFilesSchema.safeParse({ ...output, actions }).success, false, "public action contract must remain strict");
});

test("only omitted delegation dependencies are defaulted; malformed fields and unknown actions remain invalid", () => {
  const delegate = { kind: "task.delegate", id: "first", ownerParticipantId: "b", title: "check", request: "check" };
  for (const action of [
    ...[null, "", {}, [1]].map(dependsOn => ({ ...delegate, dependsOn })),
    { ...delegate, extra: true }, { ...delegate, ownerParticipantId: "" },
    { kind: "task.rework", taskId: "first", request: "again", dependsOn: [] },
    { kind: "shell", command: "touch file" },
  ]) assert.throws(() => readConversationWorkOutput(JSON.stringify({ ...output, actions: [action] }), true));
});

test("structured replies retain the terminal visibility footer as public text", () => {
  assert.deepEqual(readConversationWorkOutput(json + footer, false), { ...output, text: output.text + footer });
  assert.deepEqual(readConversationWorkOutput(json + footer, true), { ...output, text: output.text + footer });
});

test("a complete JSON fence accepts the same visibility footer", () => {
  assert.deepEqual(readConversationWorkOutput("```json\n" + json + "\n```" + footer, false), { ...output, text: output.text + footer });
});

test("the terminal visibility footer also accepts OpenCode's observed form without a divider", () => {
  const bare = "\n\n_used_: skills=无 · tools=无";
  for (const required of [false, true]) {
    assert.deepEqual(readConversationWorkOutput(json + bare, required), { ...output, text: output.text + bare });
    assert.deepEqual(readConversationWorkOutput("```json\n" + json + "\n```" + bare, required), { ...output, text: output.text + bare });
  }
  assert.throws(() => readConversationWorkOutput(JSON.stringify({ ...output, actions: [{ kind: "shell" }] }) + bare, false));
});

test("the visibility footer accepts CRLF while leaving JSON string content untouched", () => {
  const crlf = footer.replaceAll("\n", "\r\n");
  assert.equal(readConversationWorkOutput(json + crlf, false).text, output.text + crlf);
  assert.equal(readConversationWorkOutput(JSON.stringify({ ...output, text: output.text + footer }), false).text, output.text + footer);
});

test("plain and strict JSON replies keep their existing behavior", () => {
  assert.deepEqual(readConversationWorkOutput(json, false), output);
  assert.deepEqual(readConversationWorkOutput("plain" + footer, false), { text: "plain" + footer, disposition: "done", actions: [] });
  assert.throws(() => readConversationWorkOutput("plain" + footer, true));
});

test("prose or metadata around one envelope keeps only the envelope; two envelopes stay ambiguous", () => {
  for (const suffix of ["\nexplanation", footer + "\nextra", "\n\n---\n_used_: skills=无", "\n\n---\nother metadata"]) {
    for (const required of [false, true]) assert.deepEqual(readConversationWorkOutput(json + suffix, required), output, suffix);
  }
  // A complete visibility footer stays public text after the envelope's own text.
  assert.deepEqual(readConversationWorkOutput(json + "\nexplanation" + footer, false), { ...output, text: output.text + footer });
  for (const required of [false, true]) assert.throws(() => readConversationWorkOutput(json + "\n" + json, required), /several envelopes/);
});

test("common provider formats are read as the reply they meant", () => {
  const formats = [
    json + "\n---\n_used_: skills=无 · tools=无",
    json + "\n\n---\n\n_used_: skills=无 · tools=无",
    json + "\n_used_: skills=无 · tools=无",
    "```json " + json + " ```",
    "好的，回复如下：\n```json\n" + json + "\n```",
    "好的：\n" + json,
    json + "\n以上。",
    '{"text":"模型已经回复","disposition":"done","actions":[],}',
    '{"text":"模型已经回复","disposition":"done"}',
    '{"text":"模型已经回复","actions":[]}',
  ];
  for (const raw of formats) for (const required of [false, true]) {
    if (required && raw.startsWith('{"text":"模型已经回复","actions"')) continue;
    assert.equal(readConversationWorkOutput(raw, required).text.split("\n")[0], output.text, raw);
  }
  // A raw line break inside the text string keeps the line break.
  assert.equal(readConversationWorkOutput('{"text":"第一行\n第二行","disposition":"done","actions":[]}', true).text, "第一行\n第二行");
  // An ordinary turn that is not an envelope at all is its plain-text answer, even if it starts with "{".
  for (const raw of ['{"text":"回复被截断', "{ 先说结论：选甲 }", "示例：\"actions\": [{...}] 表示分工"]) {
    assert.deepEqual(readConversationWorkOutput(raw, false), { text: raw, disposition: "done", actions: [] }, raw);
    assert.throws(() => readConversationWorkOutput(raw, true), raw);
  }
});

test("an envelope that needed extraction or a broken envelope never runs work", async () => {
  const { ResponseRepairRefusedError } = await import("../packages/runtime/src/conversations/output.js");
  const delegate = { kind: "task.delegate", id: "d", ownerParticipantId: "p", title: "t", request: "r", dependsOn: [] };
  const dispatch = JSON.stringify({ text: "安排", disposition: "continue", actions: [delegate] });
  for (const raw of ["好的：\n" + dispatch, dispatch + "\n以上", dispatch.slice(0, -3), JSON.stringify({ text: "读", disposition: "continue", actions: [], contextRead: { latest: true } }).slice(0, -2)]) {
    for (const required of [false, true]) assert.throws(() => readConversationWorkOutput(raw, required), (error: unknown) => required || error instanceof ResponseRepairRefusedError, raw);
  }
});

test("visibility metadata cannot bypass strict envelope or action validation", () => {
  for (const invalid of [{ ...output, extra: true }, { ...output, actions: [{ kind: "shell", command: "touch file" }] },
    { ...output, fileActions: [{ operation: "write", path: "file", content: "data" }] }, { ...output, disposition: "invalid" }]) {
    assert.throws(() => readConversationWorkOutput(JSON.stringify(invalid) + footer, false));
  }
});

test("validated delegation actions are unchanged by public visibility metadata", () => {
  const actions = [{ kind: "task.delegate", id: "d", ownerParticipantId: "p", title: "check", request: "check", dependsOn: [] }];
  assert.deepEqual(readConversationWorkOutput(JSON.stringify({ ...output, actions }) + footer, false).actions, actions);
});

test("appending a footer cannot exceed the public text size limit", () => {
  assert.throws(() => readConversationWorkOutput(JSON.stringify({ ...output, text: "a".repeat(65536) }) + footer, false));
});

test("ordinary members can send only text or request the advertised read-only history operation", () => {
  assert.deepEqual(readConversationWorkOutput('{"text":"answer"}', false), { text: "answer", disposition: "done", actions: [] });
  const read = { contextRead: { latest: true }, actions: [], disposition: "continue" };
  assert.deepEqual(readConversationWorkOutput(JSON.stringify(read), false).contextRead, read.contextRead);
  for (const invalid of [{ text: "answer", fileActions: [] }, { ...read, contextRead: { unrestricted: true } }, { ...read, disposition: "done" }]) {
    assert.throws(() => readConversationWorkOutput(JSON.stringify(invalid), false));
  }
  assert.throws(() => readConversationWorkOutput('{"text":"answer"}', true));
});

test("final coordinator recap and detailed Markdown remain one public reply; other turns do not accept the closing envelope", () => {
  const recap = "主成员安排 B 比较成本、C 核对工期。B 建议甲，C 未交回结果。主成员因预算限制选甲。";
  const detail = "| 方案 | 成本 |\n| --- | --- |\n| 甲 | 20 |";
  const output = { coordinationSummary: recap, text: detail, disposition: "done", actions: [] };
  const result = readConversationWorkOutput(JSON.stringify(output), false, true);
  assert.equal(result.text, `### 协作小结\n\n${recap}\n\n### 详细结论\n\n${detail}`);
  assert.throws(() => readConversationWorkOutput(JSON.stringify(output), false));
  assert.equal(readConversationWorkOutput(detail, false, true).text, detail);
  assert.equal(readConversationWorkOutput(JSON.stringify({ ...output, disposition: "wait" }), false, true).text, detail);
});

test("observed provider typos in a text-only reply are repaired without changing its text", async () => {
  const answer = "以下是经验判断，未核验当前版本：\n\n1. 澜——适合“节奏型”对局，劣势：怕控制。\n\"引号\"、全角逗号，和冒号：都留在正文里";
  const claude = `{"text":${JSON.stringify(answer)}," disposition":"done","actions":[]}`;
  const opencode = `{"text":${JSON.stringify(answer)}，"disposition"："done"，"actions":[]}`;
  for (const raw of [claude, opencode, opencode.replace("{", "{　"), "```json\n" + opencode + "\n```"]) for (const required of [false, true]) {
    assert.deepEqual(readConversationWorkOutput(raw, required), { text: answer, disposition: "done", actions: [] }, raw.slice(-40));
  }
  // An explicit wait or continue is kept as written.
  assert.equal(readConversationWorkOutput(`{"text":"等你确认"，" disposition":"wait","actions":[]}`, true).disposition, "wait");
});

test("a repaired reply never carries actions, history reads or a review verdict", async () => {
  const { ResponseRepairRefusedError } = await import("../packages/runtime/src/conversations/output.js");
  const { responseDiagnostic } = await import("../packages/runtime/src/conversations/response-diagnostic.js");
  const delegate = { kind: "task.delegate", id: "d", ownerParticipantId: "p", title: "t", request: "r", dependsOn: [] };
  for (const extra of [`"actions":[${JSON.stringify(delegate)}]`, `"actions":[],"contextRead":{"latest":true}`, `"actions":[],"review":"pass"`]) {
    for (const raw of [`{"text":"x"，"disposition":"continue",${extra}}`, `{"text":"x"," disposition":"continue",${extra}}`]) {
      assert.throws(() => readConversationWorkOutput(raw, true), (error: unknown) => error instanceof ResponseRepairRefusedError && responseDiagnostic(error) === "repairRefused", raw);
    }
  }
  // The same fields in a correct envelope are unaffected.
  assert.deepEqual(readConversationWorkOutput(JSON.stringify({ text: "x", disposition: "continue", actions: [delegate] }), true).actions, [delegate]);
});

test("repairs refuse to merge fields and keep every other schema rule", () => {
  for (const raw of [
    `{"text":"a"," text":"b","disposition":"done","actions":[]}`,
    `{"text":"a"，"disposition":"done"，"disposition":"wait","actions":[]}`,
    `{"text":"a"，"disposition":"finished","actions":[]}`,
    `{"text":"a"，"disposition":"done","actions":[]，"extra":true}`,
    `{"text":""，"disposition":"done","actions":[]}`,
    `{"text":"a"，"disposition":"done","actions":[]`,
  ]) assert.throws(() => readConversationWorkOutput(raw, true), raw);
});

test("a delegated contributor may answer in plain Markdown; coordinators and reviewers keep the envelope", async () => {
  const { conversationPrompt } = await import("../packages/runtime/src/conversations/prompt.js");
  const execution = { id: "x", rootMessageId: "root", ownerParticipantId: "lead", revision: 1, state: "running", budget: testExecutionBudget(1, 8, 0, 300000),
    delegations: [{ id: "d", ownerParticipantId: "child", state: "running", dependsOn: [] }] };
  const value: any = { participants: [{ id: "lead", name: "L", enabled: true }, { id: "child", name: "C", enabled: true }], executions: [execution],
    transport: { messages: [{ id: "root", text: "q", addressedParticipantIds: ["lead", "child"], routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "lead" } }] } };
  const prompt = (turn: any) => {
    const messageId = turn.messageId ?? "dispatch";
    const context: any = { messages: [{ id: messageId, text: "q" }], inputMessageIds: [messageId], bytes: 1, omittedCount: 0 };
    return conversationPrompt(value, { participantId: "child", channel: "control", epoch: 1, messageId, executionId: "x", ...turn }, context);
  };
  assert.match(prompt({ delegationId: "d" }), /Reply with your result as plain Markdown, without JSON/);
  assert.doesNotMatch(prompt({ delegationId: "d", reviewTask: true }), /plain Markdown, without JSON/);
  assert.match(prompt({ participantId: "lead", messageId: "root" }), /Reply JSON \{"text":"your public reply"/);
  // Plain text from a contributor settles exactly like the text-only envelope.
  assert.deepEqual(readConversationWorkOutput("结论：选澜。", false), readConversationWorkOutput(JSON.stringify({ text: "结论：选澜。", disposition: "done", actions: [] }), false));
});

test("an exact DSML closing-tag tail after a complete envelope is ignored without repairing the envelope", async () => {
  const { ResponseRepairRefusedError } = await import("../packages/runtime/src/conversations/output.js");
  const delegate = { kind: "task.delegate", id: "d", ownerParticipantId: "p", title: "t", request: "r", dependsOn: [] };
  const dispatch = JSON.stringify({ text: "安排", disposition: "continue", actions: [delegate] });
  const tail = "</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>";
  for (const raw of [dispatch + tail, dispatch + "\n" + tail + "\n", dispatch + tail.replaceAll("｜", "|")]) {
    for (const required of [false, true]) {
      const parsed = readConversationWorkOutput(raw, required);
      assert.deepEqual(parsed.actions, [delegate], raw);
      assert.equal(parsed.text, "安排", raw);
    }
  }
  // Protocol-looking text inside the envelope text stays untouched.
  const inline = JSON.stringify({ text: "原文" + tail, disposition: "done", actions: [] });
  assert.equal(readConversationWorkOutput(inline, true).text, "原文" + tail);
  // Incomplete, out-of-order, unknown or extra trailing markup is not stripped.
  for (const raw of [
    dispatch.slice(0, -1) + tail,
    dispatch + "</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ calls>",
    dispatch + "\n" + tail.split("\n").reverse().join("\n"),
    dispatch + "\n</｜｜DSML｜｜ unknown>",
    dispatch + tail.replace("calls>", "calls> x"),
  ]) {
    for (const required of [false, true]) assert.throws(() => readConversationWorkOutput(raw, required), raw);
  }
  // Trailing noise cannot whitelist an envelope whose bytes needed content repair.
  const repaired = `{"text":"安排"，"disposition":"continue","actions":[${JSON.stringify(delegate)}]}`;
  for (const required of [false, true]) assert.throws(() => readConversationWorkOutput(repaired + tail, required), (error: unknown) => error instanceof ResponseRepairRefusedError);
  // Prose after an envelope still never runs actions.
  for (const required of [false, true]) assert.throws(() => readConversationWorkOutput(dispatch + "\n以上", required));
});

test("duplicate keys are rejected in strict and nested envelopes", () => {
  const delegate = { kind: "task.delegate", id: "d", ownerParticipantId: "p", title: "t", request: "r", dependsOn: [] };
  const conflict = { text: "a", disposition: "continue", actions: [delegate] };
  const top = JSON.stringify(conflict).replace('"text":"a"', '"text":"a","text":"b"');
  const nested = JSON.stringify(conflict).replace('"ownerParticipantId":"p"', '"ownerParticipantId":"p","ownerParticipantId":"q"');
  const escaped = JSON.stringify(conflict).replace('"disposition":"continue"', '"\\u0064isposition":"continue","disposition":"continue"');
  for (const raw of [top, nested, escaped]) {
    assert.throws(() => readConversationWorkOutput(raw, true), raw);
    assert.throws(() => readConversationWorkOutput(raw, false), raw);
  }
});

test("truncated envelopes with work fields are refused and keep a bounded display draft", async () => {
  const { ResponseRepairRefusedError } = await import("../packages/runtime/src/conversations/output.js");
  const { responseDiagnostic } = await import("../packages/runtime/src/conversations/response-diagnostic.js");
  const truncated = `{"text":"已有结论，先安排核对。","disposition":"continue","actions":[{"kind":"task.delegate","id":"d","ownerParticipantId":"b","title":"核对样本","request":"核对"}，{"kind":"task.delegate","id":"e","ownerParticipantId":"c","title":"补充数据","request":"补充`;
  for (const required of [false, true]) {
    assert.throws(() => readConversationWorkOutput(truncated, required), (error: unknown) => {
      assert.ok(error instanceof ResponseRepairRefusedError);
      assert.equal(responseDiagnostic(error), "repairRefused");
      assert.deepEqual(error.summary, { text: "已有结论，先安排核对。", actions: [{ title: "核对样本", ownerParticipantId: "b" }, { title: "补充数据", ownerParticipantId: "c" }], contextRead: false, review: false });
      return true;
    });
  }
  assert.throws(() => readConversationWorkOutput(`{"text":"需要历史","disposition":"continue","contextRead":{"latest":true},"actions":[`, false),
    (error: unknown) => error instanceof ResponseRepairRefusedError && error.summary?.text === "需要历史" && error.summary.contextRead === true && error.summary.actions.length === 0);
  // Prose that merely quotes an action fragment stays an ordinary plain-text reply.
  assert.deepEqual(readConversationWorkOutput('示例："actions":[ 只作演示', false), { text: '示例："actions":[ 只作演示', disposition: "done", actions: [] });
});

test("a repaired envelope with a title or coordination recap is refused with its draft", async () => {
  const { ResponseRepairRefusedError } = await import("../packages/runtime/src/conversations/output.js");
  const delegate = { kind: "task.delegate", id: "d", ownerParticipantId: "p", title: "t", request: "r", dependsOn: [] };
  const repaired = `{"text":"草稿正文","disposition":"done"，"actions":[${JSON.stringify(delegate)}],"coordinationSummary":"小结","contextRead":{"latest":true},"review":"pass","title":"标题"}`;
  assert.throws(() => readConversationWorkOutput(repaired, true), (error: unknown) =>
    error instanceof ResponseRepairRefusedError && error.summary?.text === "草稿正文" && error.summary.actions[0]?.title === "t"
    && error.summary.actions[0]?.ownerParticipantId === "p" && error.summary.contextRead && error.summary.review);
  assert.throws(() => readConversationWorkOutput(`{"text":"草稿"，"disposition":"done","actions":[],"title":"标题"}`, true),
    (error: unknown) => error instanceof ResponseRepairRefusedError && error.summary?.text === "草稿" && error.summary.actions.length === 0);
  assert.throws(() => readConversationWorkOutput(`{"text":"草稿"，"disposition":"done","actions":[],"coordinationSummary":"小结"}`, true, true),
    (error: unknown) => error instanceof ResponseRepairRefusedError && error.summary?.text === "草稿");
  assert.equal(readConversationWorkOutput(JSON.stringify({ text: "正文", disposition: "done", actions: [], coordinationSummary: "小结" }), false, true).text, "### 协作小结\n\n小结\n\n### 详细结论\n\n正文");
});

test("task.rework accepts an inert writes:false only for the matching explicitly read-only failed step", () => {
  const rework = { kind: "task.rework", taskId: "d", ownerParticipantId: "b", expectedTaskRevision: 1, request: "redo", writes: false };
  const raw = JSON.stringify({ text: "rework", disposition: "continue", actions: [rework] });
  const context = { allowReadOnlyReworkWrites: (taskId: string, revision: unknown) => taskId === "d" && revision === 1 };
  for (const required of [false, true]) assert.throws(() => readConversationWorkOutput(raw, required));
  const parsed = readConversationWorkOutput(raw, true, false, context);
  assert.deepEqual(parsed.actions, [{ kind: "task.rework", taskId: "d", ownerParticipantId: "b", expectedTaskRevision: 1, request: "redo" }]);
  assert.equal(ConversationWorkOutputWithFilesSchema.safeParse({ text: "x", disposition: "continue", actions: [rework] }).success, false);
  for (const bad of [{ ...rework, writes: true }, { ...rework, writes: "false" }, { ...rework, writes: null }, { ...rework, dependsOn: [] }, { ...rework, extra: 1 }]) {
    assert.throws(() => readConversationWorkOutput(JSON.stringify({ text: "x", disposition: "continue", actions: [bad] }), true, false, context), JSON.stringify(bad));
  }
  for (const badContext of [undefined, { allowReadOnlyReworkWrites: () => false }]) {
    assert.throws(() => readConversationWorkOutput(raw, true, false, badContext));
  }
  for (const action of [{ ...rework, expectedTaskRevision: 2 }, { ...rework, taskId: "other" }]) {
    assert.throws(() => readConversationWorkOutput(JSON.stringify({ text: "x", disposition: "continue", actions: [action] }), true, false, context));
  }
  const delegate = { kind: "task.delegate", id: "n", ownerParticipantId: "b", title: "t", request: "r", dependsOn: [], writes: false };
  assert.deepEqual(readConversationWorkOutput(JSON.stringify({ text: "x", disposition: "continue", actions: [delegate] }), true, false, context).actions, [delegate]);
});

test("a schema-invalid envelope keeps its bounded draft and reports extra action fields", async () => {
  const { WorkOutputSchemaError } = await import("../packages/runtime/src/conversations/output.js");
  const { responseDiagnostic } = await import("../packages/runtime/src/conversations/response-diagnostic.js");
  const raw = JSON.stringify({ text: "处置草稿", disposition: "continue", actions: [{ kind: "task.rework", taskId: "d", ownerParticipantId: "b", request: "redo", expectedTaskRevision: 1, writes: false }] });
  assert.throws(() => readConversationWorkOutput(raw, true), (error: unknown) => {
    assert.ok(error instanceof WorkOutputSchemaError);
    assert.equal(responseDiagnostic(error), "actionsExtra");
    assert.deepEqual(error.summary, { text: "处置草稿", actions: [{ title: "返工 d", ownerParticipantId: "b" }], contextRead: false, review: false });
    return true;
  });
});
