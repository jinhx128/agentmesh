import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { ConversationComposer } from "../apps/studio-web/src/features/workspaces/ConversationComposer.js";
import { draftFileError, uploadDraftAttachments } from "../apps/studio-web/src/features/workspaces/AttachmentComposer.js";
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

test("first-message file uploads preserve bytes, authorize only the primary member and resume with stable IDs", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-draft-uploads-"))), workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const api = createConversationApi({ root: path.join(root, "authority"), validateProfile: async p => p }), attachments = createConversationAttachmentApi(api);
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: async (req, res, context) => await attachments.handle(req, res) || await api.handle(req, res, context), onStart: api.start, onStop: api.stop });
  try {
    const sdk = new ConversationClient(service.endpoint), ws = await sdk.openWorkspace(workspace), id = (await sdk.create({ workspaceId: ws.id, title: "draft", mode: "team", primaryParticipantIndex: 1, participants: ["A", "B"].map(name => ({ profileId: "p", name })) })).conversationId;
    const conversation = await sdk.show(ws.id, id);
    const client = createStudioApiClient({ baseUrl: service.endpoint.url, token: service.endpoint.token, fetch: (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set("x-agentmesh-instance-id", service.endpoint.instanceId); headers.set("x-agentmesh-epoch", String(service.endpoint.epoch));
      headers.set("x-agentmesh-protocol-version", "1"); headers.set("x-agentmesh-data-version", "1");
      return fetch(url, { ...init, headers });
    } });
    const file = new File(["完整的中文文件内容"], "notes.txt", { type: "text/plain" });
    const ids = await uploadDraftAttachments(client, conversation, [file], "same-request");
    assert.deepEqual(await uploadDraftAttachments(client, conversation, [file], "same-request"), ids);
    const after = await sdk.show(ws.id, id); assert.equal(after.attachments?.length, 1);
    assert.equal(Buffer.from(await sdk.downloadAttachment(ws.id, id, ids[0], conversation.primaryParticipantId)).toString(), "完整的中文文件内容");
    await assert.rejects(sdk.downloadAttachment(ws.id, id, ids[0], conversation.participants[0].id), /SCOPE_DENIED/);
    assert.equal(after.transport?.messages.length, 0, "uploads must complete before the initial message can reference them");
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("draft attachment limits reject oversized images and excess files before any upload", () => {
  assert.match(draftFileError([{ name: "image.png", type: "", size: 6 * 1024 * 1024 }])!, /5 MiB/);
  assert.match(draftFileError(Array.from({ length: 17 }, () => ({ name: "x.txt", type: "text/plain", size: 1 })))!, /16/);
  assert.match(draftFileError(Array.from({ length: 5 }, () => ({ name: "x.jpg", type: "image/jpeg", size: 4 * 1024 * 1024 })))!, /16 MiB/);
  assert.equal(draftFileError([{ name: "x.txt", type: "text/plain", size: 1 }]), undefined);
});
