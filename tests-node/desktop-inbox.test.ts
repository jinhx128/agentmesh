import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DesktopInbox } from "../packages/app-server/src/desktop-inbox.js";
import { readRuntimeInbox, runRuntimeService } from "../packages/runtime/src/service/index.js";

const row = (workspaceId: string, sequence: number) => ({ workspaceId, conversationId: "chat", sequence });

test("Dock ignores existing history, retains unread from other workspaces across relaunch, and drops deleted chats", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "dock-read-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events: boolean[] = [], file = path.join(dir, "read.json");
  const open = () => new DesktopInbox(file, state => events.push(state));
  let inbox = open(); inbox.observe([row("a", 5)]); inbox.observe([row("a", 7), row("b", 2)]);
  inbox.read(row("a", 7)); inbox = open(); inbox.observe([row("a", 7), row("b", 3)]);
  inbox.read(row("b", 2)); inbox.read(row("b", 1)); inbox.observe([row("a", 7)]);
  assert.deepEqual(events, [false, true, true, false]);
  inbox.read(row("a", 10)); inbox.observe([row("a", 10)]); inbox.observe([row("a", 11)]);
  assert.deepEqual(events.slice(-2), [false, true]);
});

test("authenticated Dock observation can continue through idle shutdown without starting or retaining the runtime", async t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "dock-idle-"))), directory = path.join(root, "runtime");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(await readRuntimeInbox({ directory }), undefined);
  const runtime = await runRuntimeService({ directory, idleTimeoutMs: 150, inboxHeads: () => [row("w", 8)] });
  t.after(() => runtime.close());
  assert.deepEqual(await readRuntimeInbox({ directory }), [row("w", 8)]);
  const timer = setInterval(() => void readRuntimeInbox({ directory }).catch(() => {}), 25);
  try { await Promise.race([runtime.closed, delay(2000, undefined, { ref: false }).then(() => { throw Error("Dock polling retained idle runtime"); })]); }
  finally { clearInterval(timer); }
  assert.equal(await readRuntimeInbox({ directory }), undefined);
});

test("runtime publishes only incoming chat messages, including a member reply and an SDK message", async () => {
  const { coordinationFixture } = await import("./fixtures/coordination.js");
  await coordinationFixture(async ({ api, client, value }) => {
    const receipt = await client.send(value.workspaceId, value.id, "external", "external-message");
    assert.equal(api.inboxHeads()[0].sequence, 1);
    await api.update(value.workspaceId, value.id, chat => {
      chat.transport!.messages.push({ id: "desktop", sequence: 2, text: "own", addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued" });
      chat.transport!.messages.push({ id: "internal", sequence: 3, internal: true, text: "step", addressedParticipantIds: ["a"], primaryRevision: 0, status: "queued" });
    }, "test.bookkeeping");
    assert.equal(api.inboxHeads()[0].sequence, 1);
    await api.update(value.workspaceId, value.id, chat => {
      chat.transport!.messages.push({ id: "out", senderParticipantId: "a", inputMessageIds: [receipt.messageId!], sequence: 4, text: "reply", addressedParticipantIds: ["a"], primaryRevision: 0, status: "succeeded" });
    }, "test.reply");
    assert.equal(api.inboxHeads()[0].sequence, 4);
  });
});
