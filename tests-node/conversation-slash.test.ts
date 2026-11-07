import assert from "node:assert/strict";
import test from "node:test";
import { insertConversationSlash, parseConversationComposer } from "../apps/studio-web/src/features/workspaces/composer.js";
const view: any = { id: "c", workspaceId: "w", primaryParticipantId: "a", primaryRevision: 2, revision: 4, participants: [{ id: "a", name: "A", enabled: true }, { id: "b", name: "B", enabled: true }], work: [{ goal: { id: "g", title: "report", state: "active", revision: 3 }, authority: { coordinatorParticipantId: "a", authorityRevision: 1 }, tasks: [{ id: "t", state: "done", revision: 1, ownerId: "b" }] }] };
test("slash selection only edits the draft and explicit send maps to the shared command contract", () => { assert.equal(insertConversationSlash("暂停"), "/暂停 "); assert.equal(insertConversationSlash("进度", "/"), "/进度 "); assert.equal(insertConversationSlash("交办", "/tmp/project"), "/交办 /tmp/project"); assert.equal(insertConversationSlash("交办", "preserve this draft"), "/交办 preserve this draft"); const parsed = parseConversationComposer("/暂停", view); assert.equal(parsed.type, "command"); if (parsed.type === "command")
    assert.deepEqual(parsed.command, { kind: "work.control", workItemId: "g", action: "pause", expectedWorkRevision: 3, expectedAuthorityRevision: 1 }); const path = parseConversationComposer("/tmp/project --option", view); if (path.type === "command" && path.command.kind === "intent.submit")
    assert.equal(path.command.text, "/tmp/project --option"); });
test("mentions are explicit recipients and selecting them never changes the conversation primary", () => { const parsed = parseConversationComposer("/交办 @B write a report", view); assert.equal(parsed.type, "command"); if (parsed.type === "command") {
    assert.equal(parsed.command.kind, "work.create");
    assert.deepEqual((parsed.command as any).participantIds, ["b"]);
} assert.equal(view.primaryParticipantId, "a"); const primary = parseConversationComposer("/主 @B", view); if (primary.type === "command")
    assert.deepEqual(primary.command, { kind: "primary.set", targetParticipantId: "b", expectedPrimaryRevision: 2 }); });
test("progress reads local facts, code blocks cannot execute slash, and cancellation needs an impact confirmation", () => { assert.equal(parseConversationComposer("/进度", view).type, "progress"); const quote = parseConversationComposer("```\n/取消\n```", view); if (quote.type === "command")
    assert.equal(quote.command.kind, "intent.submit"); const cancel = parseConversationComposer("/取消", view); if (cancel.type === "command")
    assert.ok(cancel.confirm); assert.throws(() => parseConversationComposer("/采纳", view), /不能采纳/); });
