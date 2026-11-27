// Run after build:node on macOS. Requires the installed Claude and OpenCode CLIs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, zstdDecompressSync } from 'node:zlib';

const profiles = {
  claude: { toolId: 'claude-code-cli', model: 'claude-sonnet-4-6', reasoningEffort: 'none' },
  opencode: { toolId: 'opencode-cli', model: 'fixture/synthetic', reasoningEffort: 'none' },
};
const stages = ['initial', 'follow-up', 'again'];

function streamReply(response, family, model, text) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const id = randomUUID();
  if (family === 'claude') {
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { type: 'message', id, role: 'assistant', model, content: [], usage: { input_tokens: 10, output_tokens: 0 } } });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } });
    event('message_stop', {});
  } else {
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: text }, null], [{}, 'stop']]) {
      const chunk = { id, model, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] };
      response.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    response.write('data: [DONE]\n\n');
  }
  response.end();
}

function coordinatedReply(family, latest, assistant, assignment, seed) {
  if (family === 'opencode') {
    assert.ok(latest.includes('You are a child contributor.'));
    assert.ok(assistant.includes(seed), 'delegated member must see its own original assistant reply');
    assignment.calls.push('contribute');
    return { text: `recalled ${seed}`, disposition: 'done', actions: [] };
  }
  if (latest.includes('When delivering the final answer')) {
    assert.ok(latest.includes(`recalled ${seed}`), 'coordinator must receive the submitted child result');
    assignment.calls.push('summarize');
    return { text: `member confirmed ${seed}`, coordinationSummary: 'Claude assigned recall to OpenCode and checked its reply.', disposition: 'done', actions: [] };
  }
  assignment.calls.push('assign');
  return { text: 'OpenCode will recall its first reply.', disposition: 'continue', actions: [{ kind: 'task.delegate', id: 'recall',
    ownerParticipantId: assignment.memberId, title: 'Recall prior reply', request: 'Recall your first native assistant reply.', dependsOn: [] }] };
}

function loopbackModel() {
  const requests = { claude: [], opencode: [] };
  // The native assistant generates these markers. The assertion examines only assistant-role
  // history, so injecting visible room messages into a fresh user prompt cannot pass.
  const markers = Object.fromEntries(Object.keys(profiles).map(family => [family, stages.map(() => randomUUID())]));
  const errors = [], assignment = { memberId: null, calls: [] };
  const server = createServer(async (request, response) => {
    try {
      const route = request.url.split('?')[0];
      if (route.endsWith('/count_tokens')) return response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"input_tokens":10}');
      const family = { '/v1/messages': 'claude', '/v1/chat/completions': 'opencode' }[route];
      if (!family) return response.writeHead(404).end();
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      let data = Buffer.concat(chunks);
      if (request.headers['content-encoding'] === 'gzip') data = gunzipSync(data);
      if (request.headers['content-encoding'] === 'zstd') data = zstdDecompressSync(data);
      const { messages, model } = JSON.parse(data);
      const latest = JSON.stringify(messages.findLast(message => message.role === 'user')?.content);
      const assistant = JSON.stringify(messages.filter(message => message.role === 'assistant'));
      if (latest?.includes('This is a coordinated request.')) {
        const reply = coordinatedReply(family, latest, assistant, assignment, markers.opencode[0]);
        return streamReply(response, family, model, JSON.stringify(reply));
      }
      const stage = stages.findLastIndex(value => latest?.includes(`fixture ${family} ${value}`));
      assert.ok(stage >= 0, `${family} received an unexpected model request`);
      const remembered = markers[family].slice(0, stage).every(marker => assistant.includes(marker));
      requests[family].push({ stage, remembered });
      const text = remembered ? markers[family][stage] : 'missing native history';
      streamReply(response, family, model, JSON.stringify({ text, disposition: 'done', actions: [] }));
    } catch (error) { errors.push(error); response.writeHead(400).end(); }
  });
  return { server, requests, markers, errors, assignment };
}

async function verifyFirstManagedDelegation({ client, workspace, conversationId, snapshot, executor, members, readBinding, original, model, api }) {
  const [coordinator, contributor] = members;
  model.assignment.memberId = contributor.id;
  const { messageId } = await client.send(workspace, conversationId, 'Delegate recall to OpenCode.', randomUUID(), members.map(m => m.id), {
    routingVersion: 2, expectedPrimaryRevision: snapshot().primaryRevision, expectedPrimaryCoordination: false,
  });
  for (let i = 0; i < 4; i++) {
    await executor.tick(); await executor.idle();
    if (snapshot().executions.find(e => e.rootMessageId === messageId)?.state === 'completed') break;
  }
  const value = snapshot(), execution = value.executions.find(e => e.rootMessageId === messageId);
  const root = value.transport.messages.find(message => message.id === messageId);
  assert.equal(root.routing.mode, 'coordinated'); assert.equal(root.routing.coordinatorParticipantId, coordinator.id);
  assert.equal(execution.state, 'completed'); assert.equal(execution.delegations.length, 1);
  const [edge] = execution.delegations;
  assert.equal(edge.ownerParticipantId, contributor.id); assert.equal(edge.state, 'done');
  const dispatch = value.transport.messages.find(message => message.id === edge.dispatchMessageId);
  assert.equal(dispatch.attempts.length, 1); assert.equal(dispatch.attempts[0].state, 'succeeded');
  const turns = value.turns.filter(turn => turn.executionId === execution.id && turn.participantId === contributor.id);
  assert.equal(turns.length, 1); assert.equal(turns[0].permissionMode, 'workspace-write');
  const receipt = JSON.parse(readFileSync(path.join(await api.store.activityRoot(workspace), 'conversation-invocations', `${turns[0].id}.json`), 'utf8'));
  assert.equal(receipt.mode, 'resume'); assert.ok(receipt.spawned && receipt.closeConfirmed && receipt.processGroupGone && receipt.exitCode === 0);
  const current = readBinding(contributor), prior = original.get(contributor.id);
  assert.equal(current.sessionId, prior.sessionId); assert.equal(current.epoch, prior.epoch);
  assert.equal(value.transport.messages.find(message => message.id === edge.resultMessageId).text, `recalled ${model.markers.opencode[0]}`);
  const final = value.transport.messages.find(message => message.id === execution.resultMessageId);
  assert.equal(final.senderParticipantId, coordinator.id);
  assert.equal(final.text, `### 协作小结\n\nClaude assigned recall to OpenCode and checked its reply.\n\n### 详细结论\n\nmember confirmed ${model.markers.opencode[0]}`);
  assert.deepEqual(model.assignment.calls, ['assign', 'contribute', 'summarize']);
}

async function exercise(root) {
  assert.equal(realpathSync(os.homedir()), root, 'run the native check in its disposable home');
  const { createConversationApi } = await import('../dist-node/packages/runtime/src/conversations/api.js');
  const { ConversationExecutor } = await import('../dist-node/packages/runtime/src/conversations/executor.js');
  const { NativeConversationRunner } = await import('../dist-node/packages/runtime/src/conversations/native-runner.js');
  const { runRuntimeService } = await import('../dist-node/packages/runtime/src/service/server.js');
  const { ConversationClient } = await import('../dist-node/packages/sdk/src/client.js');
  const model = loopbackModel();
  await new Promise(resolve => model.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${model.server.address().port}`;
  process.env.ANTHROPIC_BASE_URL = origin;
  process.env.OPENCODE_CONFIG = path.join(root, 'opencode.json');
  writeFileSync(process.env.OPENCODE_CONFIG, JSON.stringify({ enabled_providers: ['fixture'], provider: { fixture: {
    name: 'Loopback', npm: '@ai-sdk/openai-compatible', options: { baseURL: `${origin}/v1`, apiKey: 'synthetic' }, models: { synthetic: { name: 'Synthetic' } },
  } } }));
  const api = createConversationApi({ root: path.join(root, 'client-v1'), validateProfile: async profile => profile });
  const service = await runRuntimeService({ directory: path.join(root, 'runtime'), handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), project = path.join(root, 'workspace');
    mkdirSync(project);
    const { id: workspace } = await client.openWorkspace(project);
    const { conversationId } = await client.create({ workspaceId: workspace, title: 'Native member continuity', mode: 'team', primaryParticipantIndex: 0,
      primaryCoordination: false, participants: Object.entries(profiles).map(([name, profile]) => ({ profileId: name, name, profile })) });
    // Only the persisted legacy shape is seeded. All actual sends and the permission switch use the public SDK.
    await api.update(workspace, conversationId, conversation => { delete conversation.permissionMode; }, 'fixture.legacy');
    const snapshot = () => api.store.read(workspace, conversationId);
    const members = snapshot().participants, original = new Map();
    const readBinding = member => {
      const binding = snapshot().providerSessionBindings.find(value => value.participantId === member.id && value.channel === 'control');
      return JSON.parse(readFileSync(path.join(path.dirname(binding.cwdPath), 'binding.json'), 'utf8'));
    };
    for (const [index, stage] of stages.entries()) {
      if (index === 1) {
        await client.command(workspace, conversationId, { kind: 'permission.set', permissionMode: 'workspace-write' }, randomUUID(), snapshot().revision);
        await verifyFirstManagedDelegation({ client, workspace, conversationId, snapshot, executor, members, readBinding, original, model, api });
      }
      for (const member of members) {
        const { messageId } = await client.send(workspace, conversationId, `fixture ${member.name} ${stage}`, randomUUID(), [member.id]);
        await executor.tick(); await executor.idle();
        const value = snapshot(), sent = value.transport.messages.find(message => message.id === messageId);
        const attempts = sent.attempts ?? [];
        assert.equal(attempts.length, 1, `${member.name} ${stage} must have exactly one attempt`);
        assert.equal(attempts[0].code, null, `${member.name} ${stage} failed: ${attempts[0].code}`);
        const turn = value.turns.find(turn => turn.id === attempts[0].id);
        assert.equal(turn.state, 'succeeded');
        assert.equal(turn.permissionMode, index === 0 ? undefined : 'workspace-write');
        const receiptFile = path.join(await api.store.activityRoot(workspace), 'conversation-invocations', `${turn.id}.json`);
        const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'));
        assert.equal(receipt.mode, index === 0 ? 'fresh' : 'resume');
        assert.ok(receipt.spawned && receipt.closeConfirmed && receipt.processGroupGone && receipt.exitCode === 0);
        const delivery = sent.deliveries.find(delivery => delivery.turnId === turn.id && delivery.participantId === member.id);
        const reply = value.transport.messages.find(message => message.id === delivery?.outputMessageId);
        assert.equal(reply?.senderParticipantId, member.id);
        assert.equal(reply.text, model.markers[member.name][index]);
        const binding = readBinding(member);
        assert.equal(binding.state, 'ready'); assert.equal(binding.initialized, true);
        if (index === 0) original.set(member.id, binding);
        assert.equal(binding.sessionId, original.get(member.id).sessionId);
        assert.equal(binding.epoch, original.get(member.id).epoch);
      }
    }
    assert.deepEqual(model.errors, []);
    for (const member of members) assert.deepEqual(model.requests[member.name], stages.map((_, stage) => ({ stage, remembered: true })));
    console.log('Claude and OpenCode each completed three UI-backend sends with one attempt each. The first workspace-write request also ran a real Claude assignment, a single same-ID OpenCode contribution recalling its initial assistant reply, and a Claude summary. Both subsequent direct replies retained the original native history.');
  } catch (error) { console.error('Loopback requests:', model.requests, model.assignment.calls, model.errors); throw error; }
  finally { await executor.stop(); await service.close(); model.server.closeAllConnections(); await new Promise(resolve => model.server.close(resolve)); }
}

if (process.argv[2] === '--isolated') await exercise(process.argv[3]);
else {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-auto-resume-')));
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--isolated', root], { cwd: root, stdio: 'inherit', env: {
      HOME: root, TMPDIR: root, PATH: process.env.PATH, LANG: 'en_US.UTF-8', ANTHROPIC_API_KEY: 'synthetic',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
      HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost',
    } });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
    if (code !== 0) process.exitCode = 1;
  } finally { rmSync(root, { recursive: true, force: true }); }
}
