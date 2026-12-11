import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { coordinationFixture } from "./fixtures/coordination.js";
import { installFakeNativeCli } from "./fixtures/fake-native-cli.js";
import { ConversationExecutor, type ConversationTurnResult, type ConversationTurnRunner } from "../packages/runtime/src/conversations/executor.js";
import { NativeConversationRunner } from "../packages/runtime/src/conversations/native-runner.js";
import { ConversationContextReader } from "../packages/runtime/src/conversations/context-read.js";
import { conversationContext } from "../packages/runtime/src/conversations/context.js";
import { freezeConversationTurn } from "../packages/runtime/src/conversations/lifecycle.js";
import { allowFixtureWrites } from "../packages/runtime/src/conversations/native/boundary.js";
allowFixtureWrites(os.tmpdir());

/**
 * Plan 2026-12-10-team-conversation-token-plan, P2.1: an independent delegated member receives its own request,
 * the inputs of that request and a short list of must-send records. The rest of the visible history is only
 * listed in the earlier-history index, where contextRead can fetch it.
 */
type Fixture = Parameters<Parameters<typeof coordinationFixture>[0]>[0];
interface Seen { participant: string; review: boolean; delegation?: string; text: string; texts: string[]; ids: string[]; index: Array<{ id?: string; sender: string; excerpt: string }>; input?: Parameters<ConversationTurnRunner["run"]>[0] }

const done = (text: string, actions: any[] = [], review?: "pass" | "changes_requested"): ConversationTurnResult =>
  ({ state: "succeeded", text, code: null, unspawned: false, startedAt: null, endedAt: null, workOutput: { text, disposition: "done", actions, ...(review ? { review } : {}) } });
const delegate = (id: string, owner = id, extra: object = {}) => ({ kind: "task.delegate", id, ownerParticipantId: owner, title: id, request: id, dependsOn: [], ...extra });
const send = (f: Fixture, text: string, key: string, to = ["b", "c"]) => f.client.send(f.value.workspaceId, f.value.id, text, key, to, { routingVersion: 1, expectedPrimaryRevision: 0 });
const run = async (executor: ConversationExecutor, ticks = 10) => { for (let i = 0; i < ticks; i++) { await executor.tick(); await executor.idle(); } };
const closing = (text: string) => text.startsWith("根据这条请求");

/** A runner that records what each call was given, and answers through `reply`. */
function recording(calls: Seen[], reply: (call: Seen, input: Parameters<ConversationTurnRunner["run"]>[0]) => ConversationTurnResult): ConversationTurnRunner {
  return { async run(input) {
    const { turn, context } = input;
    const call: Seen = { participant: turn.participantId, review: !!turn.reviewTask, ...(turn.delegationId ? { delegation: turn.delegationId } : {}),
      text: context.messages.find(m => m.id === turn.messageId)?.text ?? "", texts: context.messages.map(m => m.text), ids: context.messages.map(m => m.id),
      index: (context.omittedIndex ?? []).map(entry => ({ id: entry.id, sender: entry.sender, excerpt: entry.excerpt })), input };
    calls.push(call); return reply(call, input);
  } };
}

test("a delegated member gets its request but only the index entry of another member's earlier reply", () => coordinationFixture(async f => {
  const calls: Seen[] = [];
  const executor = new ConversationExecutor(f.api, recording(calls, call => {
    if (call.participant === "a") return closing(call.text) ? done("closing") : done("plan", [delegate("b"), delegate("c")]);
    return done(`${call.participant.toUpperCase()}_REPLY_${calls.filter(c => c.participant === call.participant).length}`);
  }));
  try {
    await send(f, "round one", "r1"); await run(executor);
    await send(f, "round two", "r2"); await run(executor);
    const second = calls.filter(c => c.participant === "b" && !c.review)[1];
    assert.ok(second, "b is asked in the second round");
    assert.ok(second.texts.includes("round two"), "the request root is delivered");
    assert.ok(!second.texts.some(text => text.includes("C_REPLY_1")), "another member's earlier reply is not delivered in full");
    const listed = second.index.find(entry => entry.sender === "c" && entry.excerpt.startsWith("C_REPLY_1"));
    assert.ok(listed?.id, "it is listed in the index, so it can still be read by ID");
    const fetched = new ConversationContextReader().read(second.input!.conversation, second.input!.turn, { key: "owned-session", epoch: 1, sessionId: "actual-native" }, { messageIds: [listed!.id!] }, second.input!.context);
    assert.ok(fetched.messages[0].text.startsWith("C_REPLY_1"), "the excerpt's record is readable through historyRead");
  } finally { await executor.stop(); }
}));

test("a member that depends on another delegation still receives that result", () => coordinationFixture(async f => {
  const calls: Seen[] = [];
  const executor = new ConversationExecutor(f.api, recording(calls, call => {
    if (call.participant === "a") return closing(call.text) ? done("closing") : done("plan", [delegate("first", "b"), delegate("second", "c", { dependsOn: ["first"] })]);
    return done(call.participant === "b" ? "B_FIRST_RESULT" : "C_SECOND_RESULT");
  }));
  try {
    await send(f, "dependent round", "dep"); await run(executor);
    const second = calls.find(c => c.participant === "c" && !c.review)!;
    assert.ok(second.texts.includes("B_FIRST_RESULT"), "the result it depends on is delivered in full");
  } finally { await executor.stop(); }
}));

test("an owner sent back for rework sees the reviewer's comment, and a reviewer still sees the whole history", () => coordinationFixture(async f => {
  await f.api.update(f.value.workspaceId, f.value.id, v => {
    v.transport!.messages.push({ id: "old", text: "OLD_NOTE", sequence: 1, primaryRevision: 0, addressedParticipantIds: ["a"], status: "succeeded" });
  }, "fixture");
  const calls: Seen[] = []; let reviews = 0;
  const executor = new ConversationExecutor(f.api, recording(calls, call => {
    if (call.participant === "a") return closing(call.text) ? done("closing") : call.text.startsWith("复核请求修改") ? done("rework", [{ kind: "task.rework", taskId: "step", request: "address review" }])
      : done("plan", [delegate("step", "b", { reviewerParticipantId: "c" })]);
    if (call.review) return done("REVIEW_COMMENT", [], ++reviews === 1 ? "changes_requested" : "pass");
    return done("STEP_RESULT");
  }));
  try {
    await send(f, "review flow", "review"); await run(executor, 14);
    const owners = calls.filter(c => c.participant === "b" && !c.review), reviewers = calls.filter(c => c.review);
    assert.equal(owners.length, 2, "b does the step and then the rework");
    assert.ok(!owners[0].texts.includes("OLD_NOTE") && owners[0].index.some(entry => entry.excerpt === "OLD_NOTE"), "an unrelated old record is only an index entry for the owner");
    assert.ok(owners[1].texts.includes("REVIEW_COMMENT"), "the rework call carries the review it is answering");
    assert.ok(reviewers[0].texts.includes("OLD_NOTE"), "a review keeps the whole visible history");
  } finally { await executor.stop(); }
}));

test("a user's clarification given while the coordinator waited reaches the members assigned afterwards", () => coordinationFixture(async f => {
  const calls: Seen[] = []; let asked = false;
  const executor = new ConversationExecutor(f.api, recording(calls, call => {
    if (call.participant !== "a") return done(`${call.participant}_ok`);
    if (closing(call.text)) return done("closing");
    if (!asked) { asked = true; return { ...done("which colour?"), workOutput: { text: "which colour?", disposition: "wait" as const, actions: [] } }; }
    return done("plan", [delegate("b"), delegate("c")]);
  }));
  try {
    await send(f, "pick a colour", "ask"); await run(executor, 3);
    const execution = f.api.store.read(f.value.workspaceId, f.value.id).executions![0];
    await f.client.command(f.value.workspaceId, f.value.id, { kind: "execution.control", executionId: execution.id, action: "resume", expectedExecutionRevision: execution.revision, text: "use violet" } as const, "answer", f.api.store.read(f.value.workspaceId, f.value.id).revision);
    await run(executor, 8);
    for (const member of ["b", "c"]) assert.ok(calls.find(c => c.participant === member)!.texts.includes("use violet"), `${member} receives the clarification in full`);
  } finally { await executor.stop(); }
}));

test("a coordinated retry gives a member the original question and the earlier results in full", () => coordinationFixture(async f => {
  const calls: Seen[] = []; let failed = false;
  const retrying = (text: string) => text.startsWith("请本轮协调成员重试") || text.startsWith("请主 Agent 协调重试");
  const executor = new ConversationExecutor(f.api, recording(calls, (call, input) => {
    if (call.participant === "a") return closing(call.text) ? done("closing") : retrying(call.text) ? done("retry plan", [delegate("c-again", "c")]) : input.turn.delegationId ? done("") : done("plan", [delegate("b"), delegate("c")]);
    if (call.participant === "c" && !failed) { failed = true; return { ...done(""), state: "failed" as const, code: "timeout" }; }
    return done(`${call.participant}_RESULT`);
  }));
  try {
    await send(f, "original question", "orig"); await run(executor, 6);
    const prior = f.api.store.read(f.value.workspaceId, f.value.id).executions![0];
    assert.equal(prior.state, "failed", "the first round must fail so that it can be retried");
    await f.client.command(f.value.workspaceId, f.value.id, { kind: "execution.retryCoordinated", executionId: prior.id }, "retry", f.api.store.read(f.value.workspaceId, f.value.id).revision);
    await run(executor, 8);
    const retried = calls.filter(c => c.participant === "c");
    assert.equal(retried.length, 2, "c is asked once in the failed round and once again in the retry");
    const again = retried[1];
    assert.equal(again.delegation, "c-again", "the second call is the re-delegation of the retry");
    assert.ok(again.texts.includes("original question"), "the retried member gets the original question");
    assert.ok(again.texts.includes("b_RESULT"), "the earlier result is delivered in full");
  } finally { await executor.stop(); }
}));

test("a record with an attachment is still delivered in full to a delegated member, a plain older record is only listed", () => coordinationFixture(async f => {
  const uploaded = await f.client.uploadAttachment(f.value.workspaceId, f.value.id, { name: "note.txt", mimeType: "text/plain", bytes: Buffer.from("FILE") }, ["a", "b", "c"].map(participantId => ({ participantId, access: "read" as const })));
  await f.api.update(f.value.workspaceId, f.value.id, v => {
    v.transport!.messages.push({ id: "with-file", text: "FILE_RECORD", sequence: 1, primaryRevision: 0, addressedParticipantIds: ["a"], status: "succeeded", attachmentIds: [uploaded.attachment.id] },
      { id: "plain-old", text: "PLAIN_OLD", sequence: 2, primaryRevision: 0, addressedParticipantIds: ["a"], status: "succeeded", senderParticipantId: "a", inputMessageIds: ["with-file"] });
  }, "fixture");
  const calls: Seen[] = [];
  const executor = new ConversationExecutor(f.api, recording(calls, call => call.participant === "a" ? (closing(call.text) ? done("closing") : done("plan", [delegate("b")])) : done("b_ok")));
  try {
    await f.client.send(f.value.workspaceId, f.value.id, "use what we have", "files", ["b", "c"], { routingVersion: 1, expectedPrimaryRevision: 0 }); await run(executor);
    const member = calls.find(c => c.participant === "b")!;
    assert.ok(member.texts.includes("FILE_RECORD"), "the record with a file is delivered, since a picture cannot be read back");
    assert.ok(!member.texts.includes("PLAIN_OLD") && member.index.some(entry => entry.excerpt === "PLAIN_OLD"), "a plain older record is only listed for reading by ID");
  } finally { await executor.stop(); }
}));

test("a record the user quotes with the request is delivered in full: the quote is part of the request", () => coordinationFixture(async f => {
  await f.api.update(f.value.workspaceId, f.value.id, v => {
    v.transport!.messages.push({ id: "base", text: "BASE", sequence: 1, primaryRevision: 0, addressedParticipantIds: ["a"], status: "succeeded" },
      { id: "quoted", text: "QUOTED_REPLY", sequence: 2, primaryRevision: 0, addressedParticipantIds: ["a"], status: "succeeded", senderParticipantId: "a", inputMessageIds: ["base"] },
      { id: "plain-old", text: "PLAIN_OLD", sequence: 3, primaryRevision: 0, addressedParticipantIds: ["a"], status: "succeeded", senderParticipantId: "a", inputMessageIds: ["base"] });
  }, "fixture");
  const calls: Seen[] = [];
  const executor = new ConversationExecutor(f.api, recording(calls, call => call.participant === "a" ? (closing(call.text) ? done("closing") : done("plan", [delegate("b")])) : done("b_ok")));
  try {
    await f.client.send(f.value.workspaceId, f.value.id, "use this one", "quote", ["b", "c"], { routingVersion: 1, expectedPrimaryRevision: 0, inputMessageIds: ["quoted"] }); await run(executor);
    const member = calls.find(c => c.participant === "b")!;
    assert.ok(member.texts.includes("QUOTED_REPLY"), "the quoted record reaches the member in full");
    assert.ok(!member.texts.includes("PLAIN_OLD") && member.index.some(entry => entry.excerpt === "PLAIN_OLD"), "an unquoted record is only listed");
  } finally { await executor.stop(); }
}));

test("a member's own session is not given the scope's omissions again: what it already holds is not resent", () => coordinationFixture(async f => {
  const bin = path.join(f.root, "bin"), previousPath = process.env.PATH; mkdirSync(bin);
  installFakeNativeCli(bin, "claude-code-cli", f.root, { perSession: true, reply: `(()=>{const me=(input.split('your participant ID: ')[1]||'').split(/[^A-Za-z0-9-]/)[0];const done=t=>JSON.stringify({text:t,disposition:'done',actions:[]});
    if(me==='a'&&current.startsWith('round'))return done('plan').replace('"actions":[]','"actions":[{"kind":"task.delegate","id":"s'+current.slice(6)+'","ownerParticipantId":"b","title":"b","request":"b step '+current.slice(6)+'","dependsOn":[]}]');
    if(current.startsWith('根据这条请求'))return JSON.stringify({coordinationSummary:'s',text:'closing',disposition:'done',actions:[]});
    return done('REPLY_'+me+'_'+'Y'.repeat(2000));})()` });
  process.env.PATH = bin + path.delimiter + previousPath;
  const executor = new ConversationExecutor(f.api, new NativeConversationRunner(f.api));
  try {
    for (const round of ["1", "2"]) { await send(f, `round ${round}`, `r${round}`, ["b"]); await run(executor, 8); }
    const calls = readFileSync(path.join(f.root, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const b = calls.filter(call => call.id !== undefined && /your participant ID:? b\b/.test(call.input));
    assert.ok(b.length >= 2, "b is called in both rounds");
    const secondInput: string = b[1].input;
    assert.equal((secondInput.match(/REPLY_a_/g) ?? []).length, 0, "the coordinator's reply is not in b's second prompt body");
  } finally { await executor.stop(); process.env.PATH = previousPath; }
}));

test("a record first offered only as an excerpt is delivered in full once the request names it", () => coordinationFixture(async f => {
  const marker = "MARKER_DEEP_" + "z".repeat(20);
  const bin = path.join(f.root, "bin"), previousPath = process.env.PATH; mkdirSync(bin);
  installFakeNativeCli(bin, "claude-code-cli", f.root, { perSession: true, reply: "JSON.stringify({text:'ok',disposition:'done',actions:[]})" });
  process.env.PATH = bin + path.delimiter + previousPath;
  await f.api.update(f.value.workspaceId, f.value.id, v => {
    const text = (name: string) => name + "x".repeat(100) + (name === "HISTORY_h1_" ? marker : "x".repeat(marker.length)) + "x".repeat(60000);
    ["h1", "h2", "h3"].forEach((id, i) => v.transport!.messages.push({ id, text: text(`HISTORY_${id}_`), sequence: i + 1, primaryRevision: 0, addressedParticipantIds: ["a", "b"], status: "succeeded" }));
  }, "fixture");
  const executor = new ConversationExecutor(f.api, new NativeConversationRunner(f.api));
  try {
    await f.client.send(f.value.workspaceId, f.value.id, "first", "first", ["b"], { routingVersion: 1, expectedPrimaryRevision: 0 }); await run(executor, 4);
    await f.client.send(f.value.workspaceId, f.value.id, "second", "second", ["b"], { routingVersion: 1, expectedPrimaryRevision: 0, inputMessageIds: ["h1"] }); await run(executor, 4);
    const calls = readFileSync(path.join(f.root, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line))
      .filter(call => /your participant ID:? b\b/.test(call.input));
    assert.equal(calls.length, 2, "b is called twice in its own session");
    assert.ok(!calls[0].input.includes(marker), "the first call only lists the long record, it is not sent");
    assert.ok(calls[0].input.includes("HISTORY_h1_"), "the first call's index offers the record by its start");
    assert.ok(calls[1].input.includes(marker), "the record the request names is sent in full the first time it is quoted");
  } finally { await executor.stop(); process.env.PATH = previousPath; }
}));

function limitFixture(f: Fixture, count: number) {
  return f.api.update(f.value.workspaceId, f.value.id, v => {
    for (let i = 0; i < count; i++) v.transport!.messages.push({ id: `m${i}`, text: `m${i}`, sequence: i + 1, primaryRevision: 0, addressedParticipantIds: ["a"], status: "succeeded" });
  }, "fixture");
}

/** An earlier finished turn of b's own session whose sources already hold `ids`. */
function earlierTurn(f: Fixture, ids: string[]) {
  return f.api.update(f.value.workspaceId, f.value.id, v => {
    (v.turns ??= []).push({ id: "earlier", messageId: "m0", participantId: "b", workItemId: null, channel: "control", epoch: 1, configRevision: 0,
      profileHash: "a".repeat(64), profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" }, state: "succeeded", inputMessageIds: ids });
  }, "fixture");
}

/** An earlier full turn of b's own session: this turn's sources (the request included unless left out) plus older records. */
async function seedSources(f: Fixture, receipt: { messageId?: string }, request: boolean) {
  const stored = f.api.store.read(f.value.workspaceId, f.value.id);
  const own = conversationContext(stored, "b", 128 * 1024, receipt.messageId!).inputMessageIds.filter(id => request || id !== receipt.messageId);
  const pad = Array.from({ length: 1000 }, (_, i) => `m${i}`).filter(id => !own.includes(id) && id !== receipt.messageId).slice(0, 1000 - own.length);
  assert.equal(own.length + pad.length, 1000, "the fixture has enough records to pad");
  await earlierTurn(f, [...own, ...pad]);
}

test("a final union of exactly the 1000-record cap raises no limit error, and one more is refused", () => coordinationFixture(async f => {
  await limitFixture(f, 1000);
  const receipt = await f.client.send(f.value.workspaceId, f.value.id, "ask b", "ask", ["b"], { routingVersion: 1, expectedPrimaryRevision: 0 });
  await seedSources(f, receipt, true);
  const calls: Seen[] = [];
  const executor = new ConversationExecutor(f.api, recording(calls, () => done("ok")));
  try {
    await run(executor, 4);
    const turn = f.api.store.read(f.value.workspaceId, f.value.id).turns!.find(turn => turn.messageId === receipt.messageId)!;
    assert.equal(turn.state, "succeeded", "a final union of exactly 1000 runs");
    assert.equal(turn.inputMessageIds!.length, 1000, "the turn records the whole union");
  } finally { await executor.stop(); }
}));

test("a final union past the 1000-record cap is refused without recording more", () => coordinationFixture(async f => {
  await limitFixture(f, 1000);
  const receipt = await f.client.send(f.value.workspaceId, f.value.id, "ask b", "ask", ["b"], { routingVersion: 1, expectedPrimaryRevision: 0 });
  await seedSources(f, receipt, false);
  const calls: Seen[] = [];
  const executor = new ConversationExecutor(f.api, recording(calls, () => done("ok")));
  try {
    await run(executor, 4);
    const refused = f.api.store.read(f.value.workspaceId, f.value.id).turns!.find(turn => turn.messageId === receipt.messageId)!;
    assert.equal(refused.state, "failed", "a final union over 1000 is refused");
    assert.equal(calls.some(call => call.participant === "b"), false, "no call is started");
    assert.ok((refused.inputMessageIds ?? []).length <= 1000, "the refused turn does not record an over-long union");
    const message = f.api.store.read(f.value.workspaceId, f.value.id).transport!.messages.find(m => m.id === receipt.messageId)!;
    assert.equal(message.attempts?.at(-1)?.code, "CONTEXT_LIMIT_REQUIRES_NEW_EPOCH");
  } finally { await executor.stop(); }
}));

test("a task that names another member's read result as an input still starts", () => coordinationFixture(async f => {
  await f.api.update(f.value.workspaceId, f.value.id, v => {
    v.transport!.messages.push({ id: "m0", text: "ORIGINAL", sequence: 1, primaryRevision: 0, addressedParticipantIds: ["a", "b"], status: "succeeded" },
      { id: "copy", sequence: 2, primaryRevision: 0, addressedParticipantIds: ["a"], status: "succeeded", internal: true,
        text: "Runtime file results (data): []\nContinue this request; verify changes before finishing." },
      { id: "task", text: "do it", sequence: 3, primaryRevision: 0, addressedParticipantIds: ["b"], status: "queued", internal: true, inputMessageIds: ["copy"] });
  }, "fixture");
  const stored = f.api.store.read(f.value.workspaceId, f.value.id);
  const context = conversationContext(stored, "b", 128 * 1024, "task");
  assert.ok(context.messages.some(m => m.id === "task"), "the task still starts");
  assert.ok(!context.messages.some(m => m.id === "copy"), "the other member's read result is not sent");
  const hidden = structuredClone(stored); hidden.participants.find(p => p.id === "b")!.joinedSequence = 2;
  assert.throws(() => conversationContext(hidden, "b", 128 * 1024, "task"), /HISTORY_SCOPE_DENIED/, "an input the member may not see is still refused");
}));
