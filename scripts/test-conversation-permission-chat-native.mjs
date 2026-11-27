// Run explicitly after build:node. Real installed Claude and Codex use only disposable local model responses.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { zstdDecompressSync, gunzipSync } from 'node:zlib';

const continuity = process.argv.includes('--codex-continuity');
if (!process.argv[2] || process.argv[2].startsWith('--')) {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-permission-native-chat-')));
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), directory, ...(continuity ? ['--codex-continuity'] : [])], { stdio: 'inherit', env: {
      PATH: process.env.PATH, HOME: directory, TMPDIR: directory, CODEX_HOME: path.join(directory, 'codex'),
      LANG: 'en_US.UTF-8', DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ANTHROPIC_API_KEY: 'local-fixture', NO_PROXY: 'localhost,127.0.0.1', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
    } });
    const status = await new Promise(resolve => child.once('exit', resolve));
    if (status !== 0) process.exitCode = 1;
  } finally { rmSync(directory, { recursive: true, force: true }); }
} else {
  await exercise(process.argv[2]);
}

async function exercise(directory) {
  const { createConversationApi } = await import('../dist-node/packages/runtime/src/conversations/api.js');
  const { ConversationExecutor } = await import('../dist-node/packages/runtime/src/conversations/executor.js');
  const { NativeConversationRunner } = await import('../dist-node/packages/runtime/src/conversations/native-runner.js');
  const { runRuntimeService } = await import('../dist-node/packages/runtime/src/service/server.js');
  const { ConversationClient } = await import('../dist-node/packages/sdk/src/client.js');
  const project = path.join(directory, 'workspace'); mkdirSync(project); mkdirSync(process.env.CODEX_HOME);
  const marker = 'verified-result-' + randomUUID(); writeFileSync(path.join(project, 'reference.txt'), marker);
  const receipts = { claude: [], codex: [] };
  let inspect, blockedMessageId;
  const privateMarker = randomUUID(), observations = [];
  const model = createServer(async (req, res) => {
    try {
      const chunks = []; for await (const b of req) chunks.push(b);
      let bytes = Buffer.concat(chunks); if (req.headers['content-encoding'] === 'zstd') bytes = zstdDecompressSync(bytes);
      if (req.headers['content-encoding'] === 'gzip') bytes = gunzipSync(bytes);
      const raw = bytes.toString('utf8'); const url = req.url.split('?')[0];
      if (url.endsWith('/count_tokens')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"input_tokens":20}'); return; }
      if (!url.endsWith('/messages') && !url.endsWith('/responses')) { res.writeHead(404); res.end(); return; }
      const claude = url.endsWith('/messages'), family = claude ? 'claude' : 'codex';
      const payload = JSON.parse(raw);
      const proofReceived = claude ? raw.includes(marker) : raw.includes('FILE_SCOPE_DENIED');
      receipts[family].push({ proofReceived });
      if (claude && proofReceived) {
        // Hold C's final reply until B has durably entered waiting. The two independent
        // message requests must still progress without unblocking or retrying B.
        const deadline = Date.now() + 20000;
        while (!inspect?.().executions?.some(e => e.rootMessageId === blockedMessageId && e.state === 'waiting')) {
          if (Date.now() >= deadline) throw Error('B never entered waiting while C was active');
          await delay(100);
        }
      }
      const output = proofReceived ? { text: claude ? 'C verified ' + marker : 'B is waiting for write permission.', disposition: claude ? 'done' : 'wait', actions: [] }
        : { text: claude ? 'C is reading the project.' : 'B requests a project write.', disposition: 'continue', actions: [], fileActions: [{ operation: 'terminal.run', command: '/bin/cat', args: [], stdinPath: 'reference.txt', ...(claude ? {} : { stdoutPath: 'blocked.txt', expectedHash: null }) }] };
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      let text = JSON.stringify(output);
      if (continuity) {
        const priorAssistant = (payload.input ?? []).filter(item => item.role === 'assistant');
        const remembered = JSON.stringify(priorAssistant).includes(privateMarker);
        observations.push({ remembered, denied: raw.includes('FILE_SCOPE_DENIED') });
        const reply = observations.length === 1 ? { text: privateMarker } : raw.includes('check-write') && !raw.includes('FILE_SCOPE_DENIED')
          ? { text: 'requesting write', disposition: 'continue', fileActions: [{ operation: 'terminal.run', command: '/bin/cat', args: [], stdinPath: 'reference.txt', stdoutPath: 'blocked.txt', expectedHash: null }] }
          : { text: 'continued-' + observations.length };
        text = JSON.stringify({ disposition: 'done', actions: [], ...reply });
      }
      if (claude) {
        event('message_start', { message: { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', content: [], model: payload.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
        event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }); event('content_block_stop', { index: 0 });
        event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 18 } }); event('message_stop', {});
      } else {
        const id = 'resp_' + randomUUID(), item = { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
        const response = { id, object: 'response', created_at: Math.floor(Date.now() / 1000), model: payload.model, status: 'in_progress', output: [] };
        event('response.created', { response });
        event('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [] } });
        event('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: text });
        event('response.output_item.done', { output_index: 0, item });
        event('response.completed', { response: { ...response, status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 18, total_tokens: 28 } } });
      }
      res.end();
    } catch (error) { res.writeHead(500); res.end(); console.error('local endpoint', error.message); }
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${model.address().port}`;
  process.env.ANTHROPIC_BASE_URL = origin;
  writeFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), `model_provider = "fixture"\nmodel = "local-gpt"\n[model_providers.fixture]\nname = "local"\nbase_url = "${origin}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n${continuity ? 'experimental_bearer_token = "local-fixture"\n' : 'request_max_retries = 0\nstream_max_retries = 0\n'}`);
  const api = createConversationApi({ root: path.join(directory, 'client-v1'), validateProfile: async p => p });
  const service = await runRuntimeService({ directory: path.join(directory, 'runtime'), handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), workspace = await client.openWorkspace(project);
    if (continuity) {
      const { conversationId } = await client.create({ workspaceId: workspace.id, title: 'Codex continuity', mode: 'single', primaryParticipantIndex: 0,
        participants: [{ profileId: 'b', name: 'B', profile: { toolId: 'codex-cli', model: 'local-gpt', reasoningEffort: 'low' } }] });
      const snapshot = () => api.store.read(workspace.id, conversationId);
      inspect = snapshot;
      await api.update(workspace.id, conversationId, conversation => { delete conversation.permissionMode; }, 'fixture.legacy', {});
      const tick = async () => { await executor.tick(); await executor.idle(); };
      const send = async text => { const result = await client.send(workspace.id, conversationId, text); await tick(); return result.messageId; };
      const command = cmd => client.command(workspace.id, conversationId, cmd, randomUUID(), snapshot().revision);
      const permission = permissionMode => command({ kind: 'permission.set', permissionMode });
      await send('remember your first response');
      const memberDir = path.dirname(snapshot().providerSessionBindings[0].cwdPath);
      const binding = () => JSON.parse(readFileSync(path.join(memberDir, 'binding.json'), 'utf8'));
      const original = binding(); assert.ok(original.initialized); assert.ok(original.codexProof);
      await permission('workspace-write'); await send('recall your response');
      assert.equal(observations.length, 2); assert.equal(observations[1].remembered, true);
      assert.equal(binding().sessionId, original.sessionId);
      // A real settings change also requires one explicit confirmation on the original thread.
      const configFile = path.join(process.env.CODEX_HOME, 'config.toml');
      const oldConfig = readFileSync(configFile, 'utf8');
      writeFileSync(configFile, 'model_verbosity = "low"\n' + oldConfig);
      const messageId = await send('after settings change');
      assert.equal(observations.length, 2);
      const retry = { kind: 'retry', messageId };
      const preview = async () => {
        let token;
        await assert.rejects(command(retry), error => {
          assert.equal(error.code, 'RETRY_CODEX_CONFIRM_ORIGINAL'); token = error.details.confirmation; return true;
        });
        return token;
      };
      const token = await preview(); await permission('read-only');
      await assert.rejects(command({ ...retry, confirmOriginal: token }), /RETRY_BINDING_STALE/);
      const confirmOriginal = await preview(); await command({ ...retry, confirmOriginal }); await tick();
      assert.equal(observations.length, 3); assert.equal(observations.at(-1).remembered, true);
      await assert.rejects(command({ ...retry, confirmOriginal }), /RETRY_REQUIRES_UNSPAWNED/);
      await send('check-write'); await tick();
      assert.ok(observations.at(-1).denied); assert.equal(existsSync(path.join(project, 'blocked.txt')), false);
      assert.equal(binding().sessionId, original.sessionId);
      const rollouts = root => readdirSync(root, { recursive: true }).filter(file => file.endsWith('.jsonl'));
      const legacyDir = path.join(process.env.CODEX_HOME, 'sessions');
      const memberSessions = path.join(directory, 'client-v1.provider-sessions', 'codex', original.key, 'codex-home', 'sessions');
      assert.deepEqual(rollouts(memberSessions), rollouts(legacyDir));
      const transcript = readFileSync(path.join(legacyDir, rollouts(legacyDir)[0]), 'utf8');
      assert.ok(transcript.includes(privateMarker)); assert.ok(transcript.includes('check-write'));
      console.log('Original native ID and transcript, model context, permission-bound consent, replay rejection and read-only enforcement passed');
      return;
    }
    const created = await client.create({ workspaceId: workspace.id, title: 'Native permission test', mode: 'team', primaryParticipantIndex: 0, primaryCoordination: false, participants: [
      { profileId: 'b', name: 'B', profile: { toolId: 'codex-cli', model: 'local-gpt', reasoningEffort: 'low' }, permissionMode: 'read-only' },
      { profileId: 'c', name: 'C', profile: { toolId: 'claude-code-cli', model: 'claude-sonnet-4-6', reasoningEffort: 'none' } },
    ] });
    const { conversationId } = created;
    inspect = () => api.store.read(workspace.id, conversationId);
    const [b,c] = (await client.show(workspace.id, conversationId)).participants;
    const [rb,rc] = await Promise.all([client.send(workspace.id, conversationId, 'B should write its result.', randomUUID(), [b.id]), client.send(workspace.id, conversationId, 'C should read the reference.', randomUUID(), [c.id])]);
    blockedMessageId = rb.messageId;
    await executor.start(); const deadline = Date.now() + 60000;
    for (;;) {
      const current = inspect();
      if (current.executions?.some(e => ['failed','unknown'].includes(e.state)) || current.turns?.some(t => ['failed','unknown'].includes(t.state))) throw Error('Native invocation failed');
      if (current.executions?.find(e => e.rootMessageId === rb.messageId)?.state === 'waiting' && current.executions?.find(e => e.rootMessageId === rc.messageId)?.state === 'completed') break;
      if (Date.now() > deadline) throw Error('Timed out waiting for independent deliveries');
      await delay(220);
    }
    const value = inspect(); assert.equal(existsSync(path.join(project, 'blocked.txt')), false);
    const replies = (await client.messages(workspace.id, conversationId, undefined, 50)).messages;
    assert.ok(replies.some(m => m.senderParticipantId === c.id && m.text.includes('C verified ' + marker)));
    assert.ok(replies.some(m => m.senderParticipantId === b.id && m.text === 'B is waiting for write permission.'));
    assert.ok(receipts.codex.some(r => r.proofReceived)); assert.ok(receipts.claude.some(r => r.proofReceived));
    assert.equal(value.providerSessionBindings.length, 2);
    const receiptRoot = path.join(directory, 'client-v1', 'activity', workspace.id, 'conversation-invocations');
    const invocations = readdirSync(receiptRoot).map(file => JSON.parse(readFileSync(path.join(receiptRoot, file), 'utf8')));
    for (const participant of [b, c]) {
      const calls = invocations.filter(call => call.participantId === participant.id);
      assert.deepEqual(calls.map(call => call.mode).sort(), ['fresh', 'resume']);
      assert.ok(calls.every(call => call.spawned && call.closeConfirmed && call.processGroupGone && call.exitCode === 0));
    }
    console.log(JSON.stringify({ tools: [execFileSync('codex', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(), execFileSync('claude', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()], model: 'local HTTP fixture', verifiedResume: ['B', 'C'], states: value.executions.map(e => e.state), turns: value.turns.map(t => ({ role: t.participantId === b.id ? 'B' : 'C', channel: t.channel, mode: t.permissionMode })), receipts }, null, 2));
  } catch (error) {
    const value = inspect?.(); console.error(JSON.stringify({ receipts, attempts: value?.transport.messages.flatMap(m => m.attempts ?? []).map(a => ({ state: a.state, code: a.code })), states: value?.executions?.map(e => e.state) }));
    const failureDir = value && path.join(directory,'client-v1','activity',value.workspaceId,'conversation-failures');
    if (failureDir && existsSync(failureDir)) for (const entry of readdirSync(failureDir)) { const failure = JSON.parse(readFileSync(path.join(failureDir,entry),'utf8')); console.error(failure.stage, failure.code); }
    throw error;
  } finally { await executor.stop(); await service.close(); model.closeAllConnections(); await new Promise(resolve => model.close(resolve)); }
}
