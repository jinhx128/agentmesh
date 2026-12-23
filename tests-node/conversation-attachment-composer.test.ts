import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { ConversationComposer } from "../apps/studio-web/src/features/workspaces/ConversationComposer.js";
import { draftFileError, shouldRemoveAttachmentRecord, uploadDraftAttachments } from "../apps/studio-web/src/features/workspaces/AttachmentComposer.js";
import { initialConversationCommand } from "../apps/studio-web/src/features/workspaces/composer.js";
import { createStudioApiClient } from "../apps/studio-web/src/api/client.js";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { createConversationAttachmentApi } from "../packages/runtime/src/conversations/attachment-api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";

test("composer exposes a direct image and file attachment button instead of a hidden attachment section", () => {
  const value: any = { id: "c", workspaceId: "w", state: "active", primaryParticipantId: "a", participants: [{ id: "a", name: "A", enabled: true }], attachments: [] };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationComposer, {
    client: {} as any, conversation: value, text: "", options: { participantIds: [], attachmentIds: [] },
    onOptions: () => {}, onText: () => {}, onSubmit: async () => {}, busy: false,
  })));
  assert.match(html, /aria-label="添加图片或文件"/);
  assert.doesNotMatch(html, /<details class="composer-attachments"/);
});

for (const names of [["A"], ["A", "B", "C"]]) test(`first text message addresses all ${names.length} members and keeps the selected primary`, async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-first-message-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "authority"), validateProfile: async p => p });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const sdk = new ConversationClient(service.endpoint), ws = await sdk.openWorkspace(workspace);
    const id = (await sdk.create({ workspaceId: ws.id, title: "draft", mode: names.length === 1 ? "single" : "team", primaryParticipantIndex: names.length - 1, participants: names.map(name => ({ profileId: "p", name })) })).conversationId;
    const conversation = await sdk.show(ws.id, id), command = initialConversationCommand(conversation, "开始协作");
    assert.equal(conversation.primaryCoordination, true);
    const receipt = await sdk.command(ws.id, id, command, "first-text");
    assert.deepEqual(await sdk.command(ws.id, id, command, "first-text"), receipt);
    const messages = (await sdk.show(ws.id, id)).transport!.messages;
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0].addressedParticipantIds, conversation.participants.map(member => member.id));
    assert.deepEqual(messages[0].effectiveParticipantIds, [conversation.primaryParticipantId]);
    assert.equal(messages[0].routing?.mode, names.length === 1 ? "direct" : "coordinated");
    if (names.length > 1) {
      assert.equal(messages[0].routing?.mode, "coordinated");
      if (messages[0].routing?.mode === "coordinated") assert.equal(messages[0].routing.coordinatorParticipantId, conversation.primaryParticipantId);
    }
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("first-message file uploads preserve bytes, authorize all enabled members and resume with stable IDs", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-draft-uploads-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "authority"), validateProfile: async p => p }), attachments = createConversationAttachmentApi(api);
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: async (req, res, context) => await attachments.handle(req, res) || await api.handle(req, res, context), onStart: api.start, onStop: api.stop });
  try {
    const sdk = new ConversationClient(service.endpoint), ws = await sdk.openWorkspace(workspace), id = (await sdk.create({ workspaceId: ws.id, title: "draft", mode: "team", primaryParticipantIndex: 1, participants: ["A", "B"].map(name => ({ profileId: "p", name })) })).conversationId;
    const conversation = await sdk.show(ws.id, id);
    const client = createStudioApiClient({ baseUrl: service.endpoint.url, token: service.endpoint.token, fetch: (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set("x-agentmesh-instance-id", service.endpoint.instanceId); headers.set("x-agentmesh-epoch", String(service.endpoint.epoch));
      headers.set("x-agentmesh-protocol-version", "1"); headers.set("x-agentmesh-data-version", String(service.endpoint.dataVersion));
      return fetch(url, { ...init, headers });
    } });
    const file = new File(["完整的中文文件内容"], "notes.txt", { type: "text/plain" });
    const ids = await uploadDraftAttachments(client, conversation, [file], "same-request");
    assert.deepEqual(await uploadDraftAttachments(client, conversation, [file], "same-request"), ids);
    const after = await sdk.show(ws.id, id); assert.equal(after.attachments?.length, 1);
    for (const member of conversation.participants) assert.equal(Buffer.from(await sdk.downloadAttachment(ws.id, id, ids[0], member.id)).toString(), "完整的中文文件内容");
    assert.deepEqual(after.attachments![0].permissions, conversation.participants.map(member => ({ participantId: member.id, epoch: member.sessionEpoch, access: "read", revision: 0 })));
    assert.equal(after.transport?.messages.length, 0, "uploads must complete before the initial message can reference them");
    const command = initialConversationCommand(conversation, "请一起查看文件", ids);
    const receipt = await sdk.command(ws.id, id, command, "first-file");
    assert.deepEqual(await sdk.command(ws.id, id, command, "first-file"), receipt);
    const messages = (await sdk.show(ws.id, id)).transport!.messages;
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0].addressedParticipantIds, conversation.participants.map(member => member.id));
    assert.deepEqual(messages[0].effectiveParticipantIds, [conversation.primaryParticipantId]);
    assert.equal(messages[0].routing?.mode, "coordinated");
    assert.deepEqual(messages[0].attachmentIds, ids);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("draft attachment limits reject oversized images and excess files before any upload", () => {
  const image = (size: number) => ({ name: "image.png", type: "", size });
  const mib = 1024 * 1024;
  assert.equal(draftFileError([image(6 * mib)]), undefined);
  assert.equal(draftFileError([image(32 * mib), image(32 * mib)]), undefined);
  assert.match(draftFileError([image(32 * mib + 1)])!, /32 MiB/);
  assert.match(draftFileError([image(32 * mib), image(32 * mib), image(1)])!, /64 MiB/);
  assert.match(draftFileError(Array(9).fill(image(1)))!, /8 张/);
  assert.match(draftFileError(Array.from({ length: 17 }, () => ({ name: "x.txt", type: "text/plain", size: 1 })))!, /16/);
  assert.equal(draftFileError([{ name: "x.txt", type: "text/plain", size: 1 }]), undefined);
});

test("removing a workspace reference from the draft never deletes its conversation audit record", () => {
  assert.equal(shouldRemoveAttachmentRecord({ source: { kind: "workspace" } as any }), false);
  assert.equal(shouldRemoveAttachmentRecord({ source: { kind: "derived" } as any }), false);
  assert.equal(shouldRemoveAttachmentRecord({ source: { kind: "upload" } as any }), true);
});
