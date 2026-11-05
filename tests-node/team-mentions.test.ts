import assert from "node:assert/strict";
import test from "node:test";
import * as mentions from "../apps/studio-web/src/features/rooms/team-mentions.js";
import { readRoomDraft, saveRoomDraft, prepareRoomSubmission, acknowledgeRoomSubmission } from "../apps/studio-web/src/features/rooms/model.js";
const fn = (name: string): ((...args: any[]) => any) => { const value = Reflect.get(mentions, name); assert.equal(typeof value, "function", name); return value; };
const members = [
  { id: "m1", name: "研究员", responsibility: "比较资料", enabled: true },
  { id: "m2", name: "研究员", responsibility: "检查源码", enabled: true },
  { id: "m3", name: "Reviewer", responsibility: "独立复核", enabled: true },
  { id: "disabled", name: "旧成员", responsibility: "研究", enabled: false },
];
test("mention query follows the caret, excludes email and selected text, and supports Chinese punctuation", () => {
  assert.deepEqual(fn("teamMentionQuery")("请看，@研", 5), { start: 3, end: 5, query: "研" });
  assert.deepEqual(fn("teamMentionQuery")("@研 后面的正文", 2), { start: 0, end: 2, query: "研" });
  assert.equal(fn("teamMentionQuery")("mail@example.com", 16), null);
  assert.equal(fn("teamMentionQuery")("@研究 员", 5), null);
  assert.equal(fn("teamMentionQuery")("@研", 0, 2), null);
});
test("only enabled members appear and duplicate names retain distinct IDs", () => {
  assert.deepEqual(fn("teamMentionCandidates")(members, "研").map((m: any) => m.id), ["m1", "m2"]);
  assert.deepEqual(fn("teamMentionCandidates")(members, "REVIEW").map((m: any) => m.id), ["m3"]);
  assert.deepEqual(fn("teamMentionCandidates")(members, "源码").map((m: any) => m.id), ["m2"]);
  assert.equal(fn("teamMentionCandidates")(members, "旧成员").length, 0);
});
test("selection inserts at the caret without dropping suffix and routes by member identity", () => {
  const selected = fn("insertTeamMention")("请 @研 看这段", { start: 2, end: 4 }, members[1]);
  assert.equal(selected.body, "请 @研究员 看这段");
  assert.equal(selected.mention.memberId, "m2");
  assert.equal(selected.body.slice(selected.mention.start, selected.mention.end), "@研究员");
  assert.equal(selected.caret, 7);
});
test("editing or deleting mention clears its routing while ordinary edits track its position", () => {
  const selected = fn("insertTeamMention")("@", { start: 0, end: 1 }, members[0]);
  const moved = fn("trackTeamMention")(selected.body, "请 " + selected.body, selected.mention);
  assert.equal(moved.start, 2);
  assert.equal(fn("trackTeamMention")(selected.body, "你好", selected.mention), null);
  assert.equal(fn("trackTeamMention")(selected.body, selected.body.replace("研究员", "复核员"), selected.mention), null);
  assert.equal(fn("trackTeamMention")(selected.body, selected.body + "你好", selected.mention).memberId, "m1");
});
test("selecting another responder replaces the earlier mention instead of implying a broadcast", () => {
  const first = fn("insertTeamMention")("@ 请处理", { start: 0, end: 1 }, members[0]);
  const body = first.body + " @Rev";
  const second = fn("insertTeamMention")(body, { start: body.length - 4, end: body.length }, members[2], first.mention);
  assert.ok(!second.body.includes("@研究员"));
  assert.match(second.body, /请处理/);
  assert.match(second.body, /@Reviewer/);
  assert.equal(second.mention.memberId, "m3");
});

test("draft reload preserves selected member identity and a delayed acknowledgement preserves new mentions", () => {
  const values = new Map<string, string>(), storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const first = fn("insertTeamMention")("@", { start: 0, end: 1 }, members[1]);
  saveRoomDraft(storage, "r", first.body, first.mention);
  assert.equal(readRoomDraft(storage, "r").mention?.memberId, "m2");
  const request = prepareRoomSubmission(storage, "r", { goalId: null, goalGeneration: null, command: { type: "message.send", to: "m2", body: first.body } });
  const second = fn("insertTeamMention")("@", { start: 0, end: 1 }, members[2]);
  saveRoomDraft(storage, "r", second.body, second.mention);
  acknowledgeRoomSubmission(storage, "r", request);
  assert.equal(readRoomDraft(storage, "r").mention?.memberId, "m3");
  assert.equal(readRoomDraft(storage, "other").mention, undefined);
  saveRoomDraft(storage, "r", "unrelated text", first.mention);
  assert.equal(readRoomDraft(storage, "r").mention, undefined);
});
