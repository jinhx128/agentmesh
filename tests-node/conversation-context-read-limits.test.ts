import assert from "node:assert/strict";
import test from "node:test";
import { coordinationFixture } from "./fixtures/coordination.js";
import { conversationContext, readResultRecordIds } from "../packages/runtime/src/conversations/context.js";
import { ConversationContextReader } from "../packages/runtime/src/conversations/context-read.js";
import { freezeConversationTurn } from "../packages/runtime/src/conversations/lifecycle.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { NativeConversationRunner } from "../packages/runtime/src/conversations/native-runner.js";
import { allowFixtureWrites } from "../packages/runtime/src/conversations/native/boundary.js";
import { installFakeNativeCli } from "./fixtures/fake-native-cli.js";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
// Fake CLIs record their calls in fixture directories under the system temporary directory.
allowFixtureWrites(os.tmpdir());

type Fixture = Parameters<Parameters<typeof coordinationFixture>[0]>[0];

/** Builds the real context for member b, then tries to read back every record its index offers. */
async function indexedReads(f: Fixture, history: Array<{ id: string; text: string }>) {
  await f.api.update(f.value.workspaceId, f.value.id, v => {
    history.forEach((item, i) => v.transport!.messages.push({ id: item.id, text: item.text, sequence: i + 1, primaryRevision: 0, addressedParticipantIds: ["b"], status: "succeeded" }));
  }, "fixture");
  const receipt = await f.client.send(f.value.workspaceId, f.value.id, "b question", "bq", ["b"]);
  const stored = f.api.store.read(f.value.workspaceId, f.value.id), turn = freezeConversationTurn(stored, receipt.messageId!, "b");
  const context = conversationContext(stored, "b", 128 * 1024, receipt.messageId!);
  const reader = new ConversationContextReader(), claim = { key: "owned-session", epoch: 1, sessionId: "actual-native" };
  const unreadable: string[] = [];
  for (const entry of context.omittedIndex ?? []) {
    try { reader.read(stored, turn, claim, { messageIds: [entry.id] }, context); } catch (error) { unreadable.push(`${entry.id}:${(error as Error).message}`); }
  }
  return { context, unreadable };
}

test("the history index never lists a record that is larger than one read page", () => coordinationFixture(async f => {
  // Two 50 000-character records fill most of the 128 KiB turn; the third is omitted, and its text alone exceeds a 48 KiB page.
  const { context, unreadable } = await indexedReads(f, ["big1", "big2", "big3"].map(id => ({ id, text: id + "x".repeat(50000) })));
  assert.ok(context.omittedCount > 0, "the scenario must omit a record");
  assert.ok((context.omittedIndex ?? []).some(entry => entry.id === "big1"), "the long record is still offered, because it can be read in parts");
  assert.deepEqual(unreadable, [], "every indexed record must be readable");
}));

test("the history index never lists a record that no longer fits beside what the turn already holds", () => coordinationFixture(async f => {
  // 150 records of 2 KiB: the turn is nearly full, so only about 1 KiB is left and no omitted record can be read back.
  const { context, unreadable } = await indexedReads(f, Array.from({ length: 150 }, (_, i) => ({ id: `h${i}`, text: `HISTORY_${i}_` + "h".repeat(2000) })));
  assert.ok(context.omittedCount > 0, "the scenario must omit records");
  // Nothing omitted could be read back here, so the index must say nothing rather than promise.
  assert.equal((context.omittedIndex ?? []).length, 0);
  assert.deepEqual(unreadable, [], "every indexed record must be readable");
}));

const claim = { key: "owned-session", epoch: 1, sessionId: "actual-native" };
async function readerFor(f: Fixture, texts: Record<string, string>) {
  await f.api.update(f.value.workspaceId, f.value.id, v => {
    Object.entries(texts).forEach(([id, text], i) => v.transport!.messages.push({ id, text, sequence: i + 1, primaryRevision: 0, addressedParticipantIds: ["b"], status: "succeeded" }));
  }, "fixture");
  const receipt = await f.client.send(f.value.workspaceId, f.value.id, "b question", "bq", ["b"]);
  const stored = f.api.store.read(f.value.workspaceId, f.value.id), turn = freezeConversationTurn(stored, receipt.messageId!, "b");
  // The turn holds only the current request, as it does when the long record was demoted to the index.
  const context = { messages: [stored.transport!.messages.at(-1)!], inputMessageIds: [receipt.messageId!], bytes: 300, omittedCount: 1, requestStates: [], omittedStateCount: 0 };
  return { stored, turn, context, reader: new ConversationContextReader() };
}

test("a record longer than one page is read back in parts that rebuild the original", () => coordinationFixture(async f => {
  const original = "开头" + "长".repeat(30000) + "结尾";
  const { stored, turn, context, reader } = await readerFor(f, { long: original });
  let page: any = reader.read(stored, turn, claim, { messageIds: ["long"] }, context), text = "", parts = 0;
  for (;;) {
    assert.equal(page.messages.length, 1); assert.equal(page.messages[0].id, "long"); assert.ok(page.bytes <= 48 * 1024);
    assert.equal(page.bytes, page.messages.reduce((sum: number, message: unknown) => sum + Buffer.byteLength(JSON.stringify(message)) + 1, 0), "the count is of the object actually returned");
    assert.equal(page.messages[0].part.from, text.length, "each part starts where the previous one ended");
    text += page.messages[0].text; parts++;
    if (!page.hasMore) break;
    page = reader.read(stored, turn, claim, { cursor: page.cursor }, context);
  }
  assert.ok(parts > 1, "the record must not fit one page"); assert.equal(text, original);
}));

test("a part cursor stays bound to the record's visibility", () => coordinationFixture(async f => {
  const { stored, turn, context, reader } = await readerFor(f, { long: "长".repeat(40000) });
  const first: any = reader.read(stored, turn, claim, { messageIds: ["long"] }, context);
  assert.ok(first.cursor);
  const revoked = structuredClone(stored); revoked.participants.find(p => p.id === "b")!.joinedSequence = 100;
  assert.throws(() => reader.read(revoked, turn, claim, { cursor: first.cursor }, context), /HISTORY_SCOPE_DENIED/);
  assert.throws(() => reader.read(stored, turn, { ...claim, epoch: 2 }, { cursor: first.cursor }, context), /CONTEXT_CURSOR_INVALID/);
  // A position past the end of the record is refused instead of returning an empty part.
  const shorter = structuredClone(stored); shorter.transport!.messages.find(m => m.id === "long")!.text = "short";
  assert.throws(() => reader.read(shorter, turn, claim, { cursor: first.cursor }, context), /CONTEXT_CURSOR_INVALID/);
}));

test("a latest read continues with the record before a long one once its parts are done", () => coordinationFixture(async f => {
  const { stored, turn, context, reader } = await readerFor(f, { older: "OLDER_RECORD", long: "长".repeat(40000) });
  let page: any = reader.read(stored, turn, claim, { latest: true }, context); const seen: string[] = [];
  for (let i = 0; i < 10; i++) { seen.push(...page.messages.map((m: any) => m.id)); if (!page.hasMore) break; page = reader.read(stored, turn, claim, { cursor: page.cursor }, context); }
  assert.ok(seen.includes("long")); assert.ok(seen.includes("older"), "the record before the long one must still be reachable");
}));

test("several requested IDs still fail as a whole when they do not fit one page", () => coordinationFixture(async f => {
  const { stored, turn, context, reader } = await readerFor(f, { one: "长".repeat(10000), two: "长".repeat(10000) });
  assert.throws(() => reader.read(stored, turn, claim, { messageIds: ["one", "two"] }, context), /CONTEXT_READ_LIMIT/);
}));

/** a delegates one step to b with c as reviewer; c first reads history, then gives the verdict. */
const REVIEW_REPLY = `(()=>{
  const me=(input.split('your participant ID: ')[1]||'').split(/[^A-Za-z0-9-]/)[0];
  const done=(text,extra)=>JSON.stringify({text,disposition:'done',actions:[],...extra});
  if(current.startsWith('Runtime file results'))return done('review evidence',{review:'pass'});
  if(me==='a'&&current==='review flow')return done('plan',{actions:[{kind:'task.delegate',id:'step',ownerParticipantId:'b',reviewerParticipantId:'c',title:'step',request:'contribute',dependsOn:[]}]});
  if(me==='c'&&current.startsWith('复核'))return JSON.stringify({text:'need history',disposition:'continue',actions:[],contextRead:{latest:true}});
  return done('ok');
})()`;

test("a reviewer may read history before it gives the verdict", () => coordinationFixture(async f => {
  const bin = path.join(f.root, "bin"), previousPath = process.env.PATH; mkdirSync(bin);
  installFakeNativeCli(bin, "claude-code-cli", f.root, { perSession: true, reply: REVIEW_REPLY });
  process.env.PATH = bin + path.delimiter + previousPath;
  const executor = new ConversationExecutor(f.api, new NativeConversationRunner(f.api));
  try {
    await f.client.send(f.value.workspaceId, f.value.id, "review flow", "review");
    for (let i = 0; i < 12; i++) { await executor.tick(); await executor.idle(); }
    const stored = f.api.store.read(f.value.workspaceId, f.value.id), execution = stored.executions![0], edge = execution.delegations[0];
    const calls = readFileSync(path.join(f.root, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(calls.filter(call => /Current user request:\n复核/.test(call.input)).length, 1, "the reviewer is asked once");
    assert.equal(calls.filter(call => /Current user request:\nRuntime file results/.test(call.input)).length, 1, "the history result goes back to the reviewer");
    assert.equal(edge.state, "done"); assert.equal(edge.revision >= 1, true); assert.ok(edge.reviewMessageId, "the verdict is recorded");
    assert.equal(execution.state, "completed");
    // plan, b, c's review, c's read continuation, closing: every native call is one budget call, the read continuation included.
    assert.equal(execution.budget.calls, calls.length, "each native call, the read continuation too, is charged to the request");
    assert.ok(execution.budget.calls <= execution.budget.maxCalls);
  } finally { await executor.stop(); process.env.PATH = previousPath; }
}));

test("a record full of line breaks, whose JSON is twice its text, is still readable when the index offers it", () => coordinationFixture(async f => {
  // Each "\n" is 2 bytes in JSON, so the 8 KiB minimum part must be measured in JSON, not in raw text.
  // The 40 small records leave about 38 KiB free, which the 60 000-character record (120 KiB of JSON) does not fit.
  const { context, unreadable } = await indexedReads(f, [{ id: "wide", text: "wide" + "\n".repeat(60000) }, ...Array.from({ length: 40 }, (_, i) => ({ id: `h${i}`, text: `H${i}_` + "h".repeat(2000) }))]);
  assert.ok((context.omittedIndex ?? []).some(entry => entry.id === "wide"), "the record is omitted and the index offers it");
  assert.deepEqual(unreadable, []);
}));

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rZkAAAAASUVORK5CYII=", "base64");

/** A record from before the current request that carries one attachment b may read. */
async function withAttachment(f: Fixture, file: { name: string; mimeType: string; bytes: Buffer }, padding: { count: number; chars: number } = { count: 0, chars: 0 }) {
  const uploaded = await f.client.uploadAttachment(f.value.workspaceId, f.value.id, file, ["a", "b"].map(participantId => ({ participantId, access: "read" as const })));
  await f.api.update(f.value.workspaceId, f.value.id, v => {
    for (let i = 0; i < padding.count; i++) v.transport!.messages.push({ id: `pad${i}`, text: "p".repeat(padding.chars), sequence: i + 1, primaryRevision: 0, addressedParticipantIds: ["b"], status: "succeeded" });
    v.transport!.messages.push({ id: "with-file", text: "see the attached file", sequence: padding.count + 1, primaryRevision: 0, addressedParticipantIds: ["b"], status: "succeeded", attachmentIds: [uploaded.attachment.id] });
  }, "fixture");
  const receipt = await f.client.send(f.value.workspaceId, f.value.id, "b question", "bq", ["b"]);
  const stored = f.api.store.read(f.value.workspaceId, f.value.id), turn = freezeConversationTurn(stored, receipt.messageId!, "b");
  const context = { messages: [stored.transport!.messages.at(-1)!], inputMessageIds: [receipt.messageId!], bytes: 300, omittedCount: 1, requestStates: [], omittedStateCount: 0 };
  return { stored, turn, context, reader: new ConversationContextReader(), attachmentId: uploaded.attachment.id };
}

test("reading a record returns its text attachment, so demoting the record to the index does not hide the file", () => coordinationFixture(async f => {
  const { stored, turn, context, reader, attachmentId } = await withAttachment(f, { name: "notes.txt", mimeType: "text/plain", bytes: Buffer.from("ATTACHMENT_BODY_4711") });
  const page: any = await reader.readWithMaterials(f.api.store, stored, turn, claim, { messageIds: ["with-file"] }, context);
  assert.equal(page.messages[0].id, "with-file");
  const material = page.materials.find((item: any) => item.id === attachmentId);
  assert.equal(material?.status, "TEXT_PROVIDED"); assert.match(material.text, /ATTACHMENT_BODY_4711/);
}));

test("reading a record with an image attachment says the image is not returned instead of dropping it silently", () => coordinationFixture(async f => {
  const { stored, turn, context, reader, attachmentId } = await withAttachment(f, { name: "pic.png", mimeType: "image/png", bytes: PNG });
  const page: any = await reader.readWithMaterials(f.api.store, stored, turn, claim, { messageIds: ["with-file"] }, context);
  const material = page.materials.find((item: any) => item.id === attachmentId);
  assert.equal(material?.status, "IMAGE_NOT_RETURNED_BY_READ"); assert.equal(material.image, undefined); assert.equal(material.text, undefined);
}));

test("an attachment the member may not read is not returned or named", () => coordinationFixture(async f => {
  const { stored, turn, context, reader, attachmentId } = await withAttachment(f, { name: "notes.txt", mimeType: "text/plain", bytes: Buffer.from("ATTACHMENT_BODY_4711") });
  // The record stays visible only if every attachment is readable, so revoking the grant must hide the record, not leak the file.
  const revoked = structuredClone(stored); revoked.attachments!.find(a => a.id === attachmentId)!.permissions = [];
  await assert.rejects(reader.readWithMaterials(f.api.store, revoked, turn, claim, { messageIds: ["with-file"] }, context), /HISTORY_SCOPE_DENIED/);
}));

test("the history index marks a record that carries an attachment", () => coordinationFixture(async f => {
  const uploaded = await f.client.uploadAttachment(f.value.workspaceId, f.value.id, { name: "notes.txt", mimeType: "text/plain", bytes: Buffer.from("x") }, ["a", "b"].map(participantId => ({ participantId, access: "read" as const })));
  // f0 carries the file, f1 does not; both are too big for the 40 KiB budget and so are omitted, while ten small records stay.
  await f.api.update(f.value.workspaceId, f.value.id, v => {
    const add = (id: string, text: string, extra: object = {}) => v.transport!.messages.push({ id, text, sequence: v.transport!.messages.length + 1, primaryRevision: 0, addressedParticipantIds: ["b"], status: "succeeded", ...extra });
    add("f0", "F0_" + "f".repeat(50000), { attachmentIds: [uploaded.attachment.id] }); add("f1", "F1_" + "f".repeat(50000));
    for (let i = 0; i < 10; i++) add(`g${i}`, `G${i}`);
  }, "fixture");
  const receipt = await f.client.send(f.value.workspaceId, f.value.id, "again", "again", ["b"]);
  const omitted = conversationContext(f.api.store.read(f.value.workspaceId, f.value.id), "b", 40 * 1024, receipt.messageId!).omittedIndex ?? [];
  assert.deepEqual(omitted.map(item => item.id).sort(), ["f0", "f1"]);
  assert.equal(omitted.find(item => item.id === "f0")!.attachments, 1);
  assert.equal(omitted.find(item => item.id === "f1")!.attachments, undefined);
}));

test("a read page that is nearly full still returns a whole JSON result once an attachment is added", () => coordinationFixture(async f => {
  // Four 11 500 character records and the record with a 48 000 character file: the runtime cuts a tool result at 50 000 characters.
  const ids = ["pad0", "pad1", "pad2", "pad3", "with-file"];
  const { stored, turn, context, reader } = await withAttachment(f, { name: "notes.txt", mimeType: "text/plain", bytes: Buffer.from("ATTACHMENT_BODY_".repeat(3000)) }, { count: 4, chars: 11500 });
  const page: any = await reader.readWithMaterials(f.api.store, stored, turn, claim, { messageIds: ids }, context);
  const { inputMessageIds: _sources, bytes: _bytes, ...result } = page;
  assert.deepEqual(page.messages.map((m: any) => m.id), ids);
  assert.ok(JSON.stringify([result]).length <= 50000, "the whole result, attachments included, stays inside the cut-off");
  const material = page.materials?.[0];
  assert.ok(material && ["TEXT_PROVIDED", "TEXT_BUDGET_EXHAUSTED"].includes(material.status), "the file is either given (cut to the room left) or reported as not fitting");
  if (material.status === "TEXT_PROVIDED") assert.ok(material.truncated === true || material.text.length < 48000);
}));

test("when the records leave little room, the file is cut to what fits and marked truncated", () => coordinationFixture(async f => {
  const { stored, turn, context, reader } = await withAttachment(f, { name: "notes.txt", mimeType: "text/plain", bytes: Buffer.from("x".repeat(20000)) }, { count: 3, chars: 15500 });
  // 3 x 15 500 characters fit one 48 KiB page and leave about 3 000 characters of the 50 000 for the file.
  const page: any = await reader.readWithMaterials(f.api.store, stored, turn, claim, { messageIds: ["pad0", "pad1", "pad2", "with-file"] }, context);
  assert.equal(page.messages.length, 4);
  const { inputMessageIds: _sources, bytes: _bytes, ...result } = page;
  assert.ok(JSON.stringify([result]).length <= 50000, "the whole result stays inside the cut-off");
  const material = page.materials[0];
  assert.equal(material.status, "TEXT_PROVIDED"); assert.equal(material.truncated, true); assert.ok(material.text.length > 0 && material.text.length < 20000);
}));

test("a damaged attachment file does not stop the record text from being read", () => coordinationFixture(async f => {
  const { stored, turn, context, reader, attachmentId } = await withAttachment(f, { name: "notes.txt", mimeType: "text/plain", bytes: Buffer.from("ATTACHMENT_BODY_4711") });
  const blob = path.join((f.api.store as any).root, "activity", "attachments", stored.workspaceId, stored.id, attachmentId, "blob");
  assert.ok(existsSync(blob), "the attachment blob is where the test expects it");
  appendFileSync(blob, "tampered");
  const page: any = await reader.readWithMaterials(f.api.store, stored, turn, claim, { messageIds: ["with-file"] }, context);
  assert.equal(page.messages[0].text, "see the attached file", "the record text is still returned");
  const material = page.materials.find((item: any) => item.id === attachmentId);
  assert.equal(material?.status, "ATTACHMENT_UNAVAILABLE"); assert.equal(material.reason, "ATTACHMENT_CONTENT_CHANGED"); assert.equal(material.text, undefined);
}));

test("an image attachment is named without being decoded or resized for a result that drops it", () => coordinationFixture(async f => {
  // A PNG signature followed by zeros is not a decodable picture: preparing a preview for it would fail, and reading must not try.
  const bytes = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(3 * 1024 * 1024)]);
  const { stored, turn, context, reader, attachmentId } = await withAttachment(f, { name: "big.png", mimeType: "image/png", bytes });
  const page: any = await reader.readWithMaterials(f.api.store, stored, turn, claim, { messageIds: ["with-file"] }, context);
  const material = page.materials.find((item: any) => item.id === attachmentId);
  assert.equal(material?.status, "IMAGE_NOT_RETURNED_BY_READ"); assert.equal(material.image, undefined);
}));

test("the first part of a long record that fills the page still leaves a whole JSON result when it has an attachment", () => coordinationFixture(async f => {
  const { stored, turn, context, reader } = await withAttachment(f, { name: "notes.txt", mimeType: "text/plain", bytes: Buffer.from("ATTACHMENT_BODY_".repeat(500)) });
  stored.transport!.messages.find(m => m.id === "with-file")!.text = "x".repeat(70000);
  const page: any = await reader.readWithMaterials(f.api.store, stored, turn, claim, { messageIds: ["with-file"] }, context);
  const { inputMessageIds: _sources, bytes: _bytes, ...result } = page;
  assert.equal(page.hasMore, true, "the record needs more than one part");
  assert.ok(JSON.stringify([result]).length <= 50000, "the whole result stays inside the cut-off");
}));

test("a latest read resumes at the record it stopped on, not at an offset into a changing list", () => coordinationFixture(async f => {
  await f.api.update(f.value.workspaceId, f.value.id, v => {
    v.transport!.messages.push({ id: "m0", text: "OLDER_CONTENT", sequence: 1, primaryRevision: 0, addressedParticipantIds: ["b"], status: "succeeded" },
      { id: "m1", text: "MIDDLE_" + "m".repeat(60000), sequence: 2, primaryRevision: 0, addressedParticipantIds: ["b"], status: "succeeded" });
  }, "fixture");
  const receipt = await f.client.send(f.value.workspaceId, f.value.id, "bq", "bq", ["b"]);
  const stored = f.api.store.read(f.value.workspaceId, f.value.id), turn = freezeConversationTurn(stored, receipt.messageId!, "b");
  const reader = new ConversationContextReader(), claim = { key: "owned-session", epoch: 1, sessionId: "actual-native" };
  const context = { messages: [stored.transport!.messages.at(-1)!], inputMessageIds: [receipt.messageId!], bytes: 300, omittedCount: 0, requestStates: [], omittedStateCount: 0 };
  const first = reader.read(stored, turn, claim, { latest: true }, context);
  assert.equal(first.messages[0].id, "m1"); assert.ok(first.messages[0].part); assert.ok(first.cursor);
  // The next page sees a further-filtered view (the continuation already holds the record it was reading):
  // it must still finish that record and go on with the older one, not end early.
  const second = reader.read(stored, turn, claim, { cursor: first.cursor! }, context, new Set(["m1"]));
  assert.equal(second.messages[0].id, "m1"); assert.ok(second.messages[0].part?.from && second.cursor, "the tail of the long record follows");
  const third = reader.read(stored, turn, claim, { cursor: second.cursor! }, context, new Set(["m1"]));
  assert.ok(third.messages.some(m => m.id === "m0"), "the older record is not skipped because the filtered view shifted");
}));

test("a state event that cites a read result still reaches another member, without the copy's body", () => coordinationFixture(async f => {
  await f.api.update(f.value.workspaceId, f.value.id, v => {
    v.transport!.messages.push({ id: "m0", text: "ORIGINAL", sequence: 1, primaryRevision: 0, addressedParticipantIds: ["a", "b"], status: "succeeded" },
      { id: "copy", sequence: 2, primaryRevision: 0, addressedParticipantIds: ["a"], status: "succeeded", internal: true,
        text: "Runtime file results (data): []\nContinue this request; verify changes before finishing." });
    v.transport!.events.push({ sequence: 1, kind: "execution", requestId: null, payload: { executionStates: [{ executionId: "x", rootMessageId: "m0", executionRevision: 1,
      state: "completed", sourceMessageIds: ["m0", "copy"], members: [] }] } });
  }, "fixture");
  const receipt = await f.client.send(f.value.workspaceId, f.value.id, "ask b", "ask", ["b"]);
  const stored = f.api.store.read(f.value.workspaceId, f.value.id);
  const context = conversationContext(stored, "b", 128 * 1024, receipt.messageId!);
  assert.equal(context.requestStates[0]?.state, "completed", "the state is kept although its source is another member's read result");
  assert.ok(!context.messages.some(m => m.id === "copy"), "the copy's body stays out of b's prompt");
}));

test("a full page stops before the last record instead of skipping it, and its anchor survives cancellation", () => coordinationFixture(async f => {
  await f.api.update(f.value.workspaceId, f.value.id, v => {
    for (let i = 0; i < 51; i++) v.transport!.messages.push({ id: `m${i}`, text: `R${i}`, sequence: i + 1, primaryRevision: 0, addressedParticipantIds: ["b"], status: "succeeded" });
  }, "fixture");
  const receipt = await f.client.send(f.value.workspaceId, f.value.id, "bq", "bq", ["b"]);
  const stored = f.api.store.read(f.value.workspaceId, f.value.id), turn = freezeConversationTurn(stored, receipt.messageId!, "b");
  const reader = new ConversationContextReader(), claim = { key: "owned-session", epoch: 1, sessionId: "actual-native" };
  const context = { messages: [stored.transport!.messages.at(-1)!], inputMessageIds: [receipt.messageId!], bytes: 300, omittedCount: 0, requestStates: [], omittedStateCount: 0 };
  const first = reader.read(stored, turn, claim, { latest: true }, context);
  assert.equal(first.messages.length, 50); assert.ok(!first.messages.some(m => m.id === "m0"), "the page is full before the oldest record");
  assert.equal(first.hasMore, true, "the unread oldest record still counts as more");
  // The anchor is cancelled between pages; the frozen sequence still names where to go on.
  stored.transport!.messages.find(m => m.id === "m1")!.status = "cancelled";
  const second = reader.read(stored, turn, claim, { cursor: first.cursor! }, context);
  assert.ok(second.messages.some(m => m.id === "m0"), "the oldest record is returned, not skipped");
  const known = reader.read(stored, turn, claim, { cursor: first.cursor! }, context, new Set(["m0"]));
  assert.equal(known.messages.length, 0); assert.equal(known.hasMore, false, "a record already held is not offered as more");
}));

test("an ID read that pages through a long record does not continue into other records", () => coordinationFixture(async f => {
  await f.api.update(f.value.workspaceId, f.value.id, v => {
    v.transport!.messages.push({ id: "m0", text: "OTHER_RECORD", sequence: 1, primaryRevision: 0, addressedParticipantIds: ["b"], status: "succeeded" },
      { id: "m1", text: "LONG_" + "l".repeat(60000), sequence: 2, primaryRevision: 0, addressedParticipantIds: ["b"], status: "succeeded" });
  }, "fixture");
  const receipt = await f.client.send(f.value.workspaceId, f.value.id, "bq", "bq", ["b"]);
  const stored = f.api.store.read(f.value.workspaceId, f.value.id), turn = freezeConversationTurn(stored, receipt.messageId!, "b");
  const reader = new ConversationContextReader(), claim = { key: "owned-session", epoch: 1, sessionId: "actual-native" };
  const context = { messages: [stored.transport!.messages.at(-1)!], inputMessageIds: [receipt.messageId!], bytes: 300, omittedCount: 0, requestStates: [], omittedStateCount: 0 };
  const first = reader.read(stored, turn, claim, { messageIds: ["m1"] }, context);
  assert.ok(first.messages[0].part && first.cursor);
  const second = reader.read(stored, turn, claim, { cursor: first.cursor! }, context);
  assert.equal(second.messages[0].id, "m1"); assert.ok(second.messages[0].part?.from);
  assert.equal(second.hasMore, false, "an ID read ends with the record it asked for");
  assert.ok(!second.messages.some(m => m.id === "m0"), "no unrequested record follows");
}));

test("a cursor keeps working when the work path continues under a new message ID", () => coordinationFixture(async f => {
  await f.api.update(f.value.workspaceId, f.value.id, v => {
    for (let i = 0; i < 60; i++) v.transport!.messages.push({ id: `h${i}`, text: `H${i}_` + "h".repeat(2000), sequence: i + 1, primaryRevision: 0, addressedParticipantIds: ["b"], status: "succeeded" });
    v.transport!.messages.push({ id: "w1", text: "first work turn", sequence: 61, primaryRevision: 0, addressedParticipantIds: ["b"], status: "running" },
      { id: "w2", text: "second work turn", sequence: 62, primaryRevision: 0, addressedParticipantIds: ["b"], status: "running" });
    (v.turns ??= []).push(
      { id: "t1", messageId: "w1", participantId: "b", workItemId: "work", channel: "control", epoch: 1, configRevision: 0, profileHash: "a".repeat(64),
        profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" }, state: "starting", contextBoundarySequence: 62 },
      { id: "t2", messageId: "w2", participantId: "b", workItemId: "work", channel: "control", epoch: 1, configRevision: 0, profileHash: "a".repeat(64),
        profile: { toolId: "claude-code-cli", model: "test", reasoningEffort: "none" }, state: "starting", contextBoundarySequence: 62 });
  }, "fixture");
  const stored = f.api.store.read(f.value.workspaceId, f.value.id);
  const reader = new ConversationContextReader(), claim = { key: "owned-session", epoch: 1, sessionId: "actual-native" };
  const context = (id: string) => ({ messages: [stored.transport!.messages.find(m => m.id === id)!], inputMessageIds: [id], bytes: 300, omittedCount: 0, requestStates: [], omittedStateCount: 0 });
  const turn = (id: string) => ({ ...stored.turns!.find(t => t.id === id)! });
  const first = reader.read(stored, turn("t1"), claim, { latest: true }, context("w1"));
  assert.ok(first.cursor, "the first work turn gets a cursor");
  const second = reader.read(stored, turn("t2"), claim, { cursor: first.cursor! }, context("w2"));
  assert.ok(second.messages.length > 0, "the next work turn continues the same read after the tool result");
}));

test("a read result lists only the records it carried in full", () => {
  const body = JSON.stringify([{ messages: [{ id: "full", sender: "user", text: "x" }, { id: "part", sender: "user", text: "y", part: { from: 0, to: 1, total: 2 } }] }]);
  assert.deepEqual(readResultRecordIds("Runtime file results (data): " + body + "\nContinue this request; verify changes before finishing."), ["full"]);
  assert.deepEqual(readResultRecordIds("Runtime file results (data): not json\nContinue this request; verify changes before finishing."), []);
  assert.deepEqual(readResultRecordIds("ordinary message"), []);
});
