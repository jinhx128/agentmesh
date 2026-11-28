import assert from "node:assert/strict";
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
  assert.throws(() => readConversationWorkOutput(json + bare + "\nextra", false));
  assert.throws(() => readConversationWorkOutput(json + "\n\n_used_: skills=无", false));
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

test("arbitrary trailing prose, extra envelopes and incomplete footers stay invalid", () => {
  for (const suffix of ["\nexplanation", "\n" + json, footer + "\nextra", "\n\n---\n_used_: skills=无", "\n\n---\nother metadata"]) {
    assert.throws(() => readConversationWorkOutput(json + suffix, false));
  }
  assert.throws(() => readConversationWorkOutput(json + "\nexplanation" + footer, false));
});

test("visibility metadata cannot bypass strict envelope or action validation", () => {
  for (const invalid of [{ ...output, extra: true }, { ...output, actions: [{ kind: "shell", command: "touch file" }] },
    { ...output, fileActions: [{ operation: "write", path: "file", content: "data" }] }, { ...output, disposition: "invalid" }]) {
    assert.throws(() => readConversationWorkOutput(JSON.stringify(invalid) + footer, false));
  }
});

test("validated file and delegation actions are unchanged by public visibility metadata", () => {
  const fileActions = [{ operation: "read", path: "note.txt" }];
  assert.deepEqual(readConversationWorkOutput(JSON.stringify({ ...output, fileActions }) + footer, false).fileActions, fileActions);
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
