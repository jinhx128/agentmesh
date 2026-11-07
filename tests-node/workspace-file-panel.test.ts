import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
test("file HTTP browsing and versioned references reject stale roots, stale bytes and ungranted members", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-file-panel-'))), workspace = path.join(root, 'workspace');
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, 'notes.txt'), 'original');
    const api = createConversationApi({ root: path.join(root, 'client-v1') }), service = await runRuntimeService({ directory: path.join(root, 'runtime'), handler: api.handle, onStart: api.start, onStop: api.stop });
    try {
        const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace), c = (await client.create({ workspaceId: ws.id, title: 'files', mode: 'team', primaryParticipantIndex: 0, participants: ['A', 'B'].map(name => ({ profileId: 'p', name, responsibility: 'work' })) })).conversationId;
        let value = api.store.read(ws.id, c);
        const route = `/api/v1/conversations/${c}/files?workspaceId=${ws.id}`;
        const headers = { authorization: `Bearer ${service.endpoint.token}`, "x-agentmesh-protocol-version": "1", "x-agentmesh-data-version": "1", "x-agentmesh-instance-id": service.endpoint.instanceId, "x-agentmesh-epoch": String(service.endpoint.epoch) };
        const read = async (suffix: string) => { const response = await fetch(service.endpoint.url + route + suffix, { headers }); return { status: response.status, body: await response.json() as any }; };
        const file = await read('&operation=preview&path=notes.txt');
        assert.equal(file.status, 200, JSON.stringify(file.body));
        assert.equal(file.body.text, 'original');
        await client.command(ws.id, c, { kind: 'files.configure', expectedScopeRevision: 0, grants: [{ participantId: value.participants[0].id, path: 'notes.txt', kind: 'file', access: 'read' }] } as any, 'grant', value.revision);
        value = api.store.read(ws.id, c);
        assert.equal((await read(`&operation=preview&path=notes.txt&participantId=${value.participants[1].id}`)).status, 403);
        const response = await fetch(service.endpoint.url + route, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ operation: 'reference', requestId: 'ref', expectedRevision: value.revision, rootId: `source:${ws.id}`, path: 'notes.txt', expectedVersion: file.body.version, permissions: [{ participantId: value.participants[0].id, access: 'read' }] }) });
        assert.equal(response.status, 200, JSON.stringify(await response.json()));
        value = api.store.read(ws.id, c);
        writeFileSync(path.join(workspace, 'notes.txt'), 'changed');
        await assert.rejects(client.command(ws.id, c, { kind: 'send', text: 'read this', attachmentIds: [value.attachments![0].id] }, 'stale-ref'), /FILE_REFERENCE_STALE/);
    }
    finally {
        await service.close();
        rmSync(root, { recursive: true, force: true });
    }
});
