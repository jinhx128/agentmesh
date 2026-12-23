import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readFileContent, MAX_DOCUMENT_INPUT } from '../packages/runtime/src/file-content/content.js';
import { conversationMaterials } from '../packages/runtime/src/conversations/materials.js';
import { createConversationAttachmentApi } from '../packages/runtime/src/conversations/attachment-api.js';
import { createConversationApi } from '../packages/runtime/src/conversations/api.js';
import { runRuntimeService } from '../packages/runtime/src/service/server.js';
import { ConversationClient } from '../packages/sdk/src/client.js';

const generic = 'application/octet-stream';
function content(name: string, bytes: Buffer, limit = 65536, mime = generic) { return readFileContent(name, mime, bytes, bytes.length, limit); }
const fixture = (name: string) => readFileSync(path.join('tests-node/fixtures/documents', name));

test('text decoding preserves common encodings, unknown UTF-8 extensions and budgets without splitting characters', async () => {
    const utf16 = Buffer.from('\ufeff中文🙂\n', 'utf16le');
    for (const bytes of [utf16, Buffer.from(utf16).swap16()]) {
        assert.equal((await content('记录.text', bytes)).text, '中文🙂\n');
        assert.deepEqual(await content('记录.text', bytes, 8), { mimeType: 'text/plain', text: '中文', truncated: true, binary: false });
    }
    const gbk = Buffer.from('d6d0cec4', 'hex');
    for (const name of ['notes.txt', '表格.CSV', 'table.tsv', 'data.json', 'data.jsonl', 'config.yaml', 'pom.xml', 'config.toml', 'app.log', 'index.ts', 'README.md', '.env.local']) {
        assert.equal((await content(name, gbk)).text, '中文', name);
    }
    assert.equal((await content('no-extension', gbk, 65536, 'text/plain; charset=gbk')).text, '中文');
    assert.equal((await content('data.unknown', Buffer.from('消息🙂'), 6)).text, '消息');
    assert.equal((await content('empty.txt', Buffer.alloc(0))).text, '');
    assert.equal((await content('private.zip', Buffer.from('a printable archive header'))).text, null);
    assert.equal((await content('fake.txt', Buffer.from('PK\x03\x04pretend'))).text, null);
});

test('documents with no readable body return an explanation and never raw bytes', async () => {
    for (const name of ['broken.pdf', 'broken.docx']) {
        const result = await content(name, Buffer.from('%Not a document'));
        assert.equal(result.text, null); assert.ok(result.reason);
    }
    const excessive = await readFileContent('huge.docx', generic, Buffer.alloc(8), MAX_DOCUMENT_INPUT + 1, 65536);
    assert.equal(excessive.text, null); assert.match(excessive.reason!, /上限/);
    const excerpt = await content('paragraphs.docx', fixture('paragraphs.docx'), 8);
    assert.equal(excerpt.text, '附件'); assert.equal(excerpt.truncated, true);
});

test('Excel preview renders worksheet names, dates, values and formulas without exposing binary bytes', async () => {
    const result = await content('sales-preview.xlsx', fixture('sales-preview.xlsx'), 65536);
    assert.equal(result.mimeType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal(result.binary, true);
    assert.match(result.text!, /## 销售数据/);
    assert.match(result.text!, /订单编号\t日期\t产品/);
    assert.match(result.text!, /ORD-001\t2026-12-23\t智能手表\t2\t899\t=D2\*E2/);
    assert.match(result.text!, /## 汇总[\s\S]*华东\t=COUNTIF\(销售数据!A2:A2,"ORD-001"\)/);
    const broken = await content('broken.xlsx', Buffer.from('not a workbook'));
    assert.equal(broken.text, null);
    assert.match(broken.reason!, /表格/);
});

test('SDK upload, desktop preview and member delivery agree on actual Word and PDF files, including access checks', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-document-'))), workspace = path.join(root, 'files');
    mkdirSync(workspace);
    const api = createConversationApi({ root: path.join(root, 'client-v1') });
    const uploads = createConversationAttachmentApi(api);
    const service = await runRuntimeService({ directory: path.join(root, 'runtime'), handler: async (req, res, ctx) => await uploads.handle(req, res) || await api.handle(req, res, ctx), onStart: api.start, onStop: api.stop });
    try {
        const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace);
        const { conversationId: c } = await client.create({ workspaceId: ws.id, title: 'docs', mode: 'team', primaryParticipantIndex: 0, participants: ['A', 'B'].map(name => ({ profileId: 'p', name })) });
        const [allowed, other] = api.store.read(ws.id, c).participants;
        const headers = { authorization: `Bearer ${service.endpoint.token}`, 'x-agentmesh-protocol-version': '1', 'x-agentmesh-data-version': String(service.endpoint.dataVersion), 'x-agentmesh-instance-id': service.endpoint.instanceId, 'x-agentmesh-epoch': String(service.endpoint.epoch) };
        const preview = (params: URLSearchParams) => fetch(`${service.endpoint.url}/api/v1/conversations/${c}/files?workspaceId=${ws.id}&${params}`, { headers });
        for (const name of ['paragraphs.docx', 'two-pages.pdf']) {
            const bytes = fixture(name);
            writeFileSync(path.join(workspace, name), bytes);
            const { attachment } = await client.uploadAttachment(ws.id, c, { name, bytes, mimeType: generic }, [{ participantId: allowed.id, access: 'read' }]);
            const context = { messages: [{ attachmentIds: [attachment.id] }] } as Parameters<typeof conversationMaterials>[3];
            const value = api.store.read(ws.id, c);
            const [material] = await conversationMaterials(api.store, value, allowed.id, context);
            assert.equal(material.status, 'DOCUMENT_TEXT_PROVIDED');
            assert.match(material.text!, /Alpha/); assert.match(material.text!, /Second paragraph|Beta/);
            for (const params of [new URLSearchParams({ operation: 'preview', path: name }), new URLSearchParams({ operation: 'attachment', attachmentId: attachment.id, participantId: allowed.id })]) {
                const response = await preview(params);
                assert.equal(response.status, 200); assert.equal((await response.json()).text, material.text);
            }
            assert.equal((await preview(new URLSearchParams({ operation: 'attachment', attachmentId: attachment.id, participantId: other.id }))).status, 403);
            assert.deepEqual(await conversationMaterials(api.store, value, other.id, context), []);
            assert.deepEqual(await client.downloadAttachment(ws.id, c, attachment.id, allowed.id), bytes);
        }
    } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test('attachment content serves images inline with an image MIME while other files stay downloads', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-image-content-'))), workspace = path.join(root, 'workspace');
    mkdirSync(workspace);
    const api = createConversationApi({ root: path.join(root, 'client-v1') }), uploads = createConversationAttachmentApi(api);
    const service = await runRuntimeService({ directory: path.join(root, 'runtime'), handler: async (req, res, ctx) => await uploads.handle(req, res) || await api.handle(req, res, ctx), onStart: api.start, onStop: api.stop });
    try {
        const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace);
        const { conversationId: c } = await client.create({ workspaceId: ws.id, title: 'images', mode: 'single', primaryParticipantIndex: 0, participants: [{ profileId: 'p', name: 'A' }] });
        const [member] = api.store.read(ws.id, c).participants;
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rZkAAAAASUVORK5CYII=', 'base64');
        const image = await client.uploadAttachment(ws.id, c, { name: 'shot.png', bytes: png, mimeType: 'image/png', requestId: 'image' }, [{ participantId: member.id, access: 'read' }]);
        const text = await client.uploadAttachment(ws.id, c, { name: 'notes.txt', bytes: Buffer.from('notes'), mimeType: 'text/plain', requestId: 'text' }, [{ participantId: member.id, access: 'read' }]);
        const headers = { authorization: `Bearer ${service.endpoint.token}`, 'x-agentmesh-protocol-version': '1', 'x-agentmesh-data-version': String(service.endpoint.dataVersion), 'x-agentmesh-instance-id': service.endpoint.instanceId, 'x-agentmesh-epoch': String(service.endpoint.epoch) };
        const imageResponse = await fetch(`${service.endpoint.url}/api/v1/conversations/${c}/attachments/${image.attachment.id}/content?workspaceId=${ws.id}`, { headers });
        assert.equal(imageResponse.status, 200);
        assert.equal(imageResponse.headers.get('content-type'), 'image/png');
        assert.match(imageResponse.headers.get('content-disposition') ?? '', /^inline;/);
        assert.equal(imageResponse.headers.get('x-content-type-options'), 'nosniff');
        assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), png);
        const textResponse = await fetch(`${service.endpoint.url}/api/v1/conversations/${c}/attachments/${text.attachment.id}/content?workspaceId=${ws.id}`, { headers });
        assert.equal(textResponse.headers.get('content-type'), 'application/octet-stream');
        assert.match(textResponse.headers.get('content-disposition') ?? '', /^attachment;/);
    } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});
