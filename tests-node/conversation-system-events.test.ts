import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { freezeConversationTurn, settleConversationControl } from "../packages/runtime/src/conversations/lifecycle.js";
import { conversationContext as buildContext } from "../packages/runtime/src/conversations/context.js";

async function fixture(run: (f: { api: ReturnType<typeof createConversationApi>; client: ConversationClient; w: string; c: string; activity: (query?: string) => Promise<Response>; timeline: (before?: number, limit?: number) => Promise<any> }) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-system-events-")));
  const workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "authority"), validateProfile: async p => p, validateHistoryIsolation: async () => true });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), w = (await client.openWorkspace(workspace)).id;
    const c = (await client.create({ workspaceId: w, title: "系统消息", mode: "team", primaryParticipantIndex: 0,
      participants: ["A", "B"].map(name => ({ profileId: "direct", name, profile: { toolId: "claude-code-cli", model: "old-model", reasoningEffort: "high" } })) })).conversationId;
    const readView = (route: string) => {
      const e = service.endpoint;
      return fetch(`${e.url}/api/v1/conversations/${c}/${route}`, { headers: {
        authorization: `Bearer ${e.token}`, "x-agentmesh-instance-id": e.instanceId, "x-agentmesh-epoch": String(e.epoch), "x-agentmesh-protocol-version": "1", "x-agentmesh-data-version": "1",
      } });
    };
    const activity = (query = "") => readView(`activity?workspaceId=${w}${query}`);
    const timeline = async (before?: number, limit = 20) => {
      const response = await readView(`timeline?workspaceId=${w}&limit=${limit}${before ? `&before=${before}` : ""}`);
      assert.equal(response.status, 200); return response.json();
    };
    await run({ api, client, w, c, timeline, activity });
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
}

test("creation, invite, removal and primary changes retain authoritative snapshots without adding chat messages", () => fixture(async ({ api, client, w, c }) => {
  const start = await client.show(w, c), [a, b] = start.participants;
  const created: any = (await client.events(w, c)).events[0];
  assert.ok(created.createdAt && !Number.isNaN(Date.parse(created.createdAt)));
  assert.match(created.notice.title, /创建.*会话/);
  assert.match(created.notice.details.join(" "), /A.*B/);
  assert.equal(created.notice.actor, "sdk");
  await client.command(w, c, { kind: "primary.set", targetParticipantId: b.id }, "primary", start.revision);
  let value = await client.show(w, c);
  await client.command(w, c, { kind: "invite", participant: { name: "C", profileId: "direct", profile: a.profile }, grant: { boundarySequence: 0, selectedMessageIds: [] } }, "invite", value.revision);
  value = await client.show(w, c);
  const added = value.participants.find(p => p.name === "C")!;
  await client.command(w, c, { kind: "member.remove", participantId: added.id }, "remove", value.revision);
  const events: any[] = (await client.events(w, c)).events;
  assert.match(events.find(e => e.kind === "conversation.primary.set").notice.details.join(" "), /A.*B/);
  assert.match(events.find(e => e.kind === "conversation.invite").notice.title, /C/);
  assert.match(events.find(e => e.kind === "conversation.invite").notice.details.join(" "), /不提供旧记录/);
  assert.match(events.find(e => e.kind === "conversation.member.remove").notice.title, /C/);
  assert.equal(api.store.read(w, c).transport!.messages.length, 0);
  const disk = api.store.read(w, c);
  assert.deepEqual(disk.transport!.events, events);
}));

test("active pause records its request first and its completion only after durable settlement", () => fixture(async ({ api, client, w, c }) => {
  const sent = await client.send(w, c, "running"), initial = await client.show(w, c);
  const turn = await api.update(w, c, value => freezeConversationTurn(value, sent.messageId!, initial.primaryParticipantId), "turn.prepared");
  let value = await client.show(w, c);
  const receipt = await client.command(w, c, { kind: "pause" }, "pause-running", value.revision);
  assert.equal(receipt.controlState, "stopping");
  let notices: any[] = (await client.events(w, c)).events.filter((e: any) => e.notice);
  assert.match(notices.at(-1).notice.title, /正在停止会话/);
  assert.equal(notices.some(e => e.notice.title === "会话已暂停"), false);
  await api.update(w, c, v => {
    v.turns!.find(t => t.id === turn.id)!.state = "cancelled";
    const m = v.transport!.messages[0]; m.status = "cancelled"; m.deliveries![0].state = "cancelled"; m.attempts![0].state = "cancelled";
    assert.equal(settleConversationControl(v), true);
  }, "turn.settled");
  notices = (await client.events(w, c)).events.filter((e: any) => e.notice);
  assert.equal(notices.filter(e => e.notice.title === "会话已暂停").length, 1);
  value = await client.show(w, c); assert.equal(value.state, "paused");
}));

test("restart freezes are timestamped once and retained across subsequent owners", () => fixture(async ({ api, w, c }) => {
  await api.start({ instanceId: "replacement-owner" });
  const first = api.store.read(w, c), freezes = first.transport!.events.filter(e => e.kind === "queue.frozen");
  assert.equal(freezes.length, 1); assert.equal(freezes[0].notice?.category, "interruption");
  assert.ok(freezes[0].createdAt);
  await api.start({ instanceId: "third-owner" });
  assert.deepEqual(api.store.read(w, c).transport!.events.filter(e => e.kind === "queue.frozen"), freezes);
}));

test("removing a non-primary member records a legacy redirect without rewriting prior notices", () => fixture(async ({ api, client, w, c }) => {
  const initial = await client.show(w, c), [a, b] = initial.participants;
  await client.command(w, c, { kind: "primary.set", targetParticipantId: b.id }, "switch-before", initial.revision);
  // Legacy unversioned queued messages retain their explicit redirect contract.
  const sent = await client.send(w, c, "for A", "send", [a.id]);
  await api.update(w, c, v => { delete v.transport!.messages[0].routing; }, "fixture.legacy");
  const value = await client.show(w, c);
  await client.command(w, c, { kind: "member.remove", participantId: a.id, pendingMessages: { kind: "redirect", participantId: b.id } }, "redirect", value.revision);
  const events = (await client.events(w, c)).events;
  assert.match(events.at(-1)!.notice!.details.join(" "), /改投给 B/);
  assert.deepEqual(api.store.read(w, c).transport!.messages.find(m => m.id === sent.messageId)?.effectiveParticipantIds, [b.id]);
  const stored = api.store.read(w, c); stored.participants[1].name = "renamed"; stored.revision++; await api.store.save(stored, stored.revision - 1);
  assert.deepEqual((await client.events(w, c)).events, events, "snapshot must not use current member names");
}));

test("history and attachment permissions report selected scope rather than claiming delivery", () => fixture(async ({ client, w, c }) => {
  const sent = await client.send(w, c, "old"), initial = await client.show(w, c), a = initial.participants[0];
  await client.command(w, c, { kind: "invite", participant: { name: "C", profileId: "direct", profile: a.profile }, grant: { boundarySequence: 1, selectedMessageIds: [] } }, "invite-empty", initial.revision);
  let value = await client.show(w, c); const added = value.participants.at(-1)!, previous = value.historyGrants!.at(-1)!;
  await client.command(w, c, { kind: "history.grant", participantId: added.id, expectedEpoch: 1, expectedScopeRevision: previous.scopeRevision,
    grant: { boundarySequence: 1, selectedMessageIds: [sent.messageId!] } }, "history", value.revision);
  const event = (await client.events(w, c)).events.at(-1)!;
  assert.match(event.notice!.details.join(" "), /新增选择 1 条.*不表示已送达/);
  value = await client.show(w, c);
  await client.command(w, c, { kind: "attachment.add", attachment: { id: "file", name: "report.txt", mimeType: "text/plain", size: 1, contentHash: "a".repeat(64), source: { kind: "upload", attachmentId: "file", contentHash: "a".repeat(64) }, permissions: [{ participantId: a.id, access: "read" }] } }, "add-file", value.revision);
  value = await client.show(w, c);
  await client.command(w, c, { kind: "attachment.permissions", attachmentId: "file", expectedPermissionRevision: 0, permissions: [{ participantId: added.id, access: "edit" }] }, "grant-file", value.revision);
  const permissions = (await client.events(w, c)).events.at(-1)!.notice!;
  assert.match(permissions.title, /report.txt/); assert.match(permissions.details.join(" "), /变更前：A：只读.*变更后：C：可编辑/);
  assert.equal((await client.messages(w, c)).messages.length, 1);
  value = await client.show(w, c);
  await client.command(w, c, { kind: "files.configure", expectedScopeRevision: 0, grants: [{ participantId: a.id, path: "", kind: "directory", access: "read" }] }, "scope-before", value.revision);
  value = await client.show(w, c);
  await client.command(w, c, { kind: "files.configure", expectedScopeRevision: 1, grants: [{ participantId: added.id, path: "", kind: "directory", access: "edit" }] }, "scope-after", value.revision);
  const files = (await client.events(w, c)).events.at(-1)!.notice!;
  assert.match(files.details.join(" "), /变更前：.*A · 工作空间根目录 · 只读.*变更后：.*C · 工作空间根目录 · 可编辑/);
}));

test("queue edits and cancellations are deduplicated by receipt and never become provider input", () => fixture(async ({ api, client, w, c }) => {
  const sent = await client.send(w, c, "original"), original = await client.show(w, c);
  const command = { kind: "message.edit" as const, messageId: sent.messageId!, text: "changed" };
  await client.command(w, c, command, "edit-once", original.revision);
  await client.command(w, c, command, "edit-once", original.revision);
  const edited = await client.show(w, c);
  await assert.rejects(client.command(w, c, { kind: "member.remove", participantId: original.primaryParticipantId }, "refused", edited.revision), /PRIMARY_CHANGE_BUSY/);
  const events: any[] = (await client.events(w, c)).events;
  assert.equal(events.filter(e => e.notice && e.kind === "conversation.message.edit").length, 1);
  assert.equal(events.some(e => e.requestId === "refused"), false);
  const context = buildContext(api.store.read(w, c), original.primaryParticipantId);
  assert.deepEqual(context.messages.map(m => m.text), ["changed"]);
  await client.command(w, c, { kind: "message.cancel", messageId: sent.messageId! }, "cancel", edited.revision);
  const cancelled: any = (await client.events(w, c)).events.at(-1);
  assert.match(cancelled.notice.title, /取消.*1/);
  assert.equal(api.store.read(w, c).transport!.messages.length, 1);
  const latest = await client.timeline(w, c, undefined, 1);
  assert.equal(latest.messages.length, 0);
  assert.equal(latest.updates?.[0].status, "cancelled", "old loaded messages can refresh without re-reading the entire history");
}));

test("configuration is announced only when applied at the next safe turn, preserving old and new model values", () => fixture(async ({ api, client, w, c }) => {
  const sent = await client.send(w, c, "first"), original = await client.show(w, c), a = original.participants[0];
  await client.command(w, c, { kind: "member.config", participantId: a.id, profile: { ...a.profile!, model: "next-model", reasoningEffort: "low" } }, "config", original.revision);
  assert.equal((await client.events(w, c)).events.some((e: any) => e.notice?.category === "configuration"), false);
  await api.update(w, c, value => freezeConversationTurn(value, sent.messageId!, a.id), "turn.prepared", { participantId: a.id, messageId: sent.messageId });
  const applied: any = (await client.events(w, c)).events.find((e: any) => e.notice?.category === "configuration");
  assert.ok(applied); assert.match(applied.notice.details.join(" "), /old-model.*next-model/);
  assert.match(applied.notice.details.join(" "), /high.*low/);
  assert.equal(applied.messageSequence, 1);
  await api.update(w, c, () => {}, "turn.heartbeat");
  assert.equal((await client.events(w, c)).events.filter((e: any) => e.notice?.category === "configuration").length, 1);
}));

test("timeline pages interleave notices and messages with stable positions, bounded event-only pages and old records labelled without fabricated times", () => fixture(async ({ api, client, w, c, timeline }) => {
  await client.send(w, c, "one");
  await api.update(w, c, v => { v.transport!.messages[0].status = "succeeded"; }, "fixture.completed");
  let value = await client.show(w, c);
  await client.command(w, c, { kind: "primary.set", targetParticipantId: value.participants[1].id }, "switch", value.revision);
  await client.send(w, c, "two");
  const latest = await timeline(undefined, 2), earlier = await timeline(latest.nextBefore, 2);
  assert.equal(latest.entries.length, 2); assert.equal(earlier.entries.length, 2);
  const all = [...earlier.entries, ...latest.entries];
  assert.deepEqual(all.map(e => e.type), ["system", "message", "system", "message"]);
  assert.deepEqual(all.map(e => e.position), [1, 2, 3, 4]);
  assert.equal(earlier.hasMore, false);
  assert.deepEqual((await timeline()).entries, all);
  value = await client.show(w, c);
  await api.update(w, c, v => { v.transport!.messages.at(-1)!.status = "succeeded"; }, "fixture.completed");
  value = await client.show(w, c);
  for (let i = 0; i < 6; i++) {
    await client.command(w, c, { kind: "primary.set", targetParticipantId: value.participants[i % 2].id }, `switch-${i}`, value.revision);
    value = await client.show(w, c);
  }
  assert.equal((await timeline(undefined, 2)).entries.length, 2);
  const stored = api.store.read(w, c), rev = stored.revision;
  for (const event of stored.transport!.events as any[]) { delete event.notice; delete event.createdAt; delete event.messageSequence; }
  stored.revision++; await api.store.save(stored, rev);
  const legacy = (await timeline()).entries.filter((e: any) => e.type === "system");
  assert.ok(legacy.length > 0); assert.ok(legacy.every((e: any) => e.legacy && !e.event.createdAt));
}));

test("pause, resume and unexpected freezes record transitions once with truthful stop states", () => fixture(async ({ api, client, w, c }) => {
  let value = await client.show(w, c);
  await client.command(w, c, { kind: "pause" }, "pause", value.revision);
  value = await client.show(w, c);
  await client.command(w, c, { kind: "resume" }, "resume", value.revision);
  await api.update(w, c, v => { v.transport!.queue.frozen = true; v.transport!.queue.reason = "user"; }, "turn.settled", { state: "unknown" });
  await api.update(w, c, () => {}, "turn.heartbeat");
  const notices: any[] = (await client.events(w, c)).events.filter((e: any) => e.notice);
  assert.ok(notices.some(e => /会话已暂停/.test(e.notice.title)));
  assert.ok(notices.some(e => /会话已恢复/.test(e.notice.title)));
  assert.equal(notices.filter(e => e.notice.category === "interruption").length, 1);
}));

test("recent activity reads the newest 30 session changes across noisy history and keeps the client audit out of member queries", () => fixture(async ({ api, w, c, activity }) => {
  const stored = api.store.read(w, c), events = stored.transport!.events;
  const add = (kind: string, extra: Partial<typeof events[number]> = {}) => {
    const sequence = events.length + 1;
    events.push({ sequence, kind, requestId: null, payload: {}, ...extra });
    return sequence;
  };
  const notice = (title: string, category: NonNullable<typeof events[number]["notice"]>["category"]) => ({ title, details: [], category, actor: "desktop" as const });
  const expected = Array.from({ length: 31 }, () => add("conversation.invite")); // Legacy entries with no timestamp.
  expected.push(add("conversation.coordination.set", { notice: notice("开启了主 Agent 全程协调", "configuration") }));
  expected.push(add("conversation.resume", { requestId: "manual", notice: notice("会话已恢复", "control") }));
  for (let i = 0; i < 120; i++) {
    add("turn.heartbeat");
    add("queue.frozen", { payload: { reason: "service_restart" } });
    add("conversation.resume", { requestId: `auto-resume:${c}:${i}`, notice: notice("会话已恢复", "control") });
    add("conversation.message.edit", { notice: notice("修改消息", "queue") });
  }
  const revision = stored.revision++; await api.store.save(stored, revision);
  const response = await activity(); assert.equal(response.status, 200);
  const { items } = await response.json() as { items: Array<{ sequence: number; title: string; details: string[]; createdAt?: string }> };
  assert.deepEqual(items.map(item => item.sequence), expected.reverse().slice(0, 30));
  assert.deepEqual(items.slice(0, 3).map(item => item.title), ["会话已恢复", "开启了主 Agent 全程协调", "添加了成员"]);
  assert.deepEqual(Object.keys(items[2]).sort(), ["details", "sequence", "title"]);
  assert.match(items[2].details.join(""), /旧版/);
  assert.equal((await activity("&participantId=member")).status, 400);
}));
