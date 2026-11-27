import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import type { RoomMaterialIO } from '../packages/runtime/src/rooms/materials.js';
import { readUserWebReference } from '../packages/runtime/src/conversations/web-reference.js';
import { freezeConversationTurn } from '../packages/runtime/src/conversations/lifecycle.js';
import { coordinationFixture } from './fixtures/coordination.js';

for (const permissionMode of ['workspace-write', 'full-access'] as const) test(permissionMode + ' searches user-supplied public text without sending the search term or following unapproved redirects', () => coordinationFixture(async ({ api, client, value }) => {
  const url = 'https://docs.example.com/reference';
  const requests: string[] = []; let redirect = false;
  const io: RoomMaterialIO = {
    resolveHost: async () => [{ family: 4, address: '1.1.1.1' }],
    get: async target => {
      requests.push(target.href);
      return { statusCode: redirect ? 302 : 200, headers: redirect ? { location: 'https://other.example.org/' } : { 'content-type': 'text/plain' }, body: (async function* () { yield Buffer.from('package settings'); })() };
    },
  };
    const read = () => api.store.read(value.workspaceId, value.id);
    await client.command(value.workspaceId, value.id, {kind:'permission.set', permissionMode, confirmedFullAccess:true}, randomUUID(), read().revision);
    const sent = await client.send(value.workspaceId, value.id, '请查看 ' + url, randomUUID(), ['b']);
    const turn = await api.update(value.workspaceId, value.id, v => freezeConversationTurn(v, sent.messageId!, 'b'), 'turn.prepared');
    const action = { operation: 'web.read' as const, url, find: 'settings' };
    redirect = false;
    assert.equal((await readUserWebReference(read(), turn, action, undefined, io)).found, true);
    await assert.rejects(readUserWebReference(read(), turn, {...action,url:url+'?extra=x'}, undefined, io),/APPROVAL_REQUIRED/);
    redirect = true;
    await assert.rejects(readUserWebReference(read(), turn, action, undefined, io), /APPROVAL_REQUIRED/);
  assert.deepEqual(requests, [url,url]);
}, { primaryCoordination: false }));
