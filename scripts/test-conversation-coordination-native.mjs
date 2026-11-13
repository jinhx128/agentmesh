// Explicit real-provider P10 gate. Excluded from routine tests; isolated authority/workspace only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createConversationApi } from '../dist-node/packages/runtime/src/conversations/api.js';
import { ConversationExecutor } from '../dist-node/packages/runtime/src/conversations/executor.js';
import { NativeConversationRunner } from '../dist-node/packages/runtime/src/conversations/native-runner.js';
import { runRuntimeService } from '../dist-node/packages/runtime/src/service/server.js';
import { ConversationClient } from '../dist-node/packages/sdk/src/client.js';

const output = process.argv[2];
const replyOnly = process.argv.includes('--reply-only');
if (!output || !path.isAbsolute(output)) throw new Error('Pass an absolute evidence JSON path. This gate invokes real Codex models.');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'am-p10-native-')));
fs.mkdirSync(path.join(root, 'workspace'));
const evidence = { root, startedAt: new Date().toISOString(), tool: 'codex-cli', model: 'gpt-6.1-sol', mode: replyOnly ? 'long-history-reply' : 'full', stages: [], passed: {} };
const save = () => fs.writeFileSync(output, JSON.stringify(evidence, null, 2), { mode: 0o600 });
const stage = (name, facts = {}) => { evidence.stages.push({ name, at: new Date().toISOString(), ...facts }); save(); console.log(JSON.stringify({ stage: name, ...facts })); };
save();
const api = createConversationApi({ root: path.join(root, 'authority'), validateProfile: async p => p });
const service = await runRuntimeService({ directory: path.join(root, 'runtime'), handler: api.handle, onStart: api.start, onStop: api.stop });
const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
const client = new ConversationClient(service.endpoint);
let w, c;
const value = () => api.store.read(w, c);
const wait = async (predicate, name, timeout = 180000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const v = value(); if (predicate(v)) return v; if (v.turns?.some(t => t.state === 'unknown')) throw new Error(`${name}: WAITING_RECONCILE`); await new Promise(resolve => setTimeout(resolve, 200)); }
  throw new Error(`${name}: GATE_TIMEOUT`);
};
const settle = (id, name) => wait(v => v.executions?.some(e => e.rootMessageId === id && ['completed', 'failed', 'cancelled'].includes(e.state) && !e.pendingControl), name);
const bindings = () => {
  const dir = path.join(root, 'authority/activity', w, 'conversation-sessions');
  return fs.readdirSync(dir).flatMap(name => { const file = path.join(dir, name, 'binding.json'); return fs.existsSync(file) ? [JSON.parse(fs.readFileSync(file))] : []; });
};
try {
  w = (await client.openWorkspace(path.join(root, 'workspace'))).id;
  c = (await client.create({ workspaceId: w, title: 'P10真实协调验收', mode: 'team', primaryParticipantIndex: 0,
    participants: ['Alpha', 'Beta', 'Gamma'].map(name => ({ profileId: 'direct', name, profile: { toolId: 'codex-cli', model: 'gpt-6.1-sol', reasoningEffort: 'low' } })) })).conversationId;
  await api.update(w, c, v => { for (const p of v.participants) p.historyIsolation = 'codex-v1'; }, 'fixture.isolation');
  const [a, b, g] = value().participants.map(p => p.id), seed = `INCREMENTAL_${randomUUID().replaceAll('-', '')}`;
  if (replyOnly) await api.update(w, c, v => {
    v.transport.messages = Array.from({ length: 110 }, (_, i) => ({ id: randomUUID(), sequence: i + 1, text: `隔离验收历史样本 ${i + 1}，无需回应。`, addressedParticipantIds: [a], primaryRevision: 0, status: 'succeeded' }));
  }, 'fixture.history');
  await executor.start();
  let sent, v, before;
  if (!replyOnly) {
  sent = await client.send(w, c, `临时验收，不调用文件工具。记住暗号 ${seed}，只回复“已记住”。`, 'direct-beta', [b]);
  v = await settle(sent.messageId, 'single-beta');
  assert.equal(v.executions.at(-1).state, 'completed'); assert.deepEqual(v.turns.map(t => t.participantId), [b]);
  evidence.passed.singleMentionDoesNotWakePrimary = true; stage('single-beta');
  sent = await client.send(w, c, '请读取本轮提供的公开记录，只回复之前发给 Beta 的验收暗号。不要调用工具。', 'primary-unread', [a]);
  v = await settle(sent.messageId, 'primary-unread');
  assert.equal(v.executions.at(-1).state, 'completed'); assert.ok(v.transport.messages.filter(m => m.senderParticipantId === a).at(-1).text.includes(seed));
  before = bindings(); evidence.passed.primaryReceivesUnread = true; stage('primary-unread');
  } else v = value();
  sent = await client.send(w, c, '验收等待补充路径：本轮只输出 JSON {"text":"请选择紫色或蓝色","disposition":"wait","actions":[]}。不要提前回答或委派。', 'waiting-primary', [b, g], { routingVersion: 1, expectedPrimaryRevision: v.primaryRevision });
  v = await wait(v => v.executions?.some(e => e.rootMessageId === sent.messageId && ['waiting', 'completed', 'failed', 'cancelled'].includes(e.state)), 'waiting-primary');
  const waiting = v.executions.find(e => e.rootMessageId === sent.messageId);
  assert.equal(waiting.state, 'waiting'); assert.equal(waiting.waitingReason, 'user');
  const waitingBindings = bindings();
  await client.command(w, c, { kind: 'execution.control', executionId: waiting.id, expectedExecutionRevision: waiting.revision, action: 'resume', text: '选择紫色。请用一条短句确认，不委派。' }, 'reply-primary', v.revision);
  v = await settle(sent.messageId, 'replied-primary'); assert.equal(v.executions.find(e => e.id === waiting.id).state, 'completed');
  assert.ok(v.transport.messages.filter(m => m.senderParticipantId === a).at(-1).text.includes('紫色'));
  assert.ok(waitingBindings.every(old => bindings().some(next => next.key === old.key && next.sessionId === old.sessionId && next.epoch === old.epoch)));
  evidence.passed.waitingRootReceivesReply = true; stage('replied-primary');
  if (replyOnly) evidence.passed.longHistoryReplyReusesNative = true;
  if (!replyOnly) {
  sent = await client.send(w, c, `这是明确的团队协作验收。你是 Alpha，必须通过两个独立 task.delegate 动作派单：ID beta-check 给 ${b}，ID gamma-check 给 ${g}，无依赖、无复核者。Beta 写一条登录测试建议，Gamma 写一条错误提示测试建议；每个子成员只写短结果，不再委派、不调用文件工具。你先输出“已安排”及这两个动作，等两者结果都返回后再用一两句汇总真实结果。不要独自完成两个分工。`, 'coordinated', [b, g], { routingVersion: 1, expectedPrimaryRevision: v.primaryRevision });
  await assert.rejects(client.command(w, c, { kind: 'primary.set', targetParticipantId: b, expectedPrimaryRevision: v.primaryRevision }, 'busy-switch', (await client.show(w, c)).revision), /PRIMARY_CHANGE_BUSY/);
  v = await settle(sent.messageId, 'coordinated');
  const execution = v.executions.find(e => e.rootMessageId === sent.messageId);
  assert.equal(execution.state, 'completed'); assert.equal(execution.delegations.length, 2); assert.ok(execution.delegations.every(d => d.state === 'done'));
  assert.equal(v.executions.filter(e => e.rootMessageId === sent.messageId).length, 1);
  const invocationDir = path.join(root, 'authority/activity', w, 'conversation-invocations');
  const facts = v.turns.filter(t => t.executionId === execution.id && t.delegationId).map(t => JSON.parse(fs.readFileSync(path.join(invocationDir, `${t.id}.json`))));
  assert.equal(facts.length, 2); assert.ok(facts.every(f => f.processGroupGone && f.closeConfirmed));
  assert.ok(Math.max(...facts.map(f => Date.parse(f.startedAt))) < Math.min(...facts.map(f => Date.parse(f.settledAt))), 'real child invocations must overlap');
  const after = bindings();
  assert.ok(before.every(old => after.some(next => next.key === old.key && next.sessionId === old.sessionId && next.epoch === old.epoch)));
  evidence.passed.coordinatedParallelAndSummary = true; evidence.passed.nativeBindingsReused = true;
  stage('coordinated', { calls: execution.budget.calls, children: facts.length, nativeBindingsReused: true, realChildrenOverlap: true });
  sent = await client.send(w, c, '临时取消验收：不调用工具，连续列出三万条不同的中文测试短句，不要省略。', 'cancel-beta', [b]);
  await wait(v => v.turns?.some(t => t.messageId === sent.messageId), 'cancel-start');
  const claims = path.join(root, 'authority/activity/control-permits/claims');
  await wait(() => fs.existsSync(claims) && fs.readdirSync(claims).some(name => name.endsWith('.json') && JSON.parse(fs.readFileSync(path.join(claims, name))).phase === 'running'), 'real-process-start', 30000);
  await new Promise(resolve => setTimeout(resolve, 1600));
  v = value(); const running = v.executions.find(e => e.rootMessageId === sent.messageId);
  await client.command(w, c, { kind: 'execution.control', executionId: running.id, expectedExecutionRevision: running.revision, action: 'cancel' }, 'cancel-control', v.revision);
  v = await settle(sent.messageId, 'cancelled');
  const cancelled = v.transport.messages.find(m => m.id === sent.messageId);
  assert.equal(cancelled.attempts.at(-1).code, 'CANCELLED_SESSION_REUSABLE');
  evidence.passed.realCancellation = true; stage('cancelled');
  const stable = bindings();
  sent = await client.send(w, c, '只回复之前收到的验收暗号，不调用工具。', 'resume-beta', [b]);
  v = await settle(sent.messageId, 'resume-beta'); assert.equal(v.executions.at(-1).state, 'completed');
  assert.ok(v.transport.messages.filter(m => m.senderParticipantId === b).at(-1).text.includes(seed));
  assert.ok(stable.every(old => bindings().some(next => next.key === old.key && next.sessionId === old.sessionId && next.epoch === old.epoch)));
  evidence.passed.cancelledNativeReused = true;
  await client.command(w, c, { kind: 'primary.set', targetParticipantId: b, expectedPrimaryRevision: v.primaryRevision }, 'idle-switch', v.revision);
  assert.equal(value().primaryParticipantId, b); evidence.passed.idlePrimarySwitch = true;
  stage('idle-switch');
  }
  evidence.verdict = 'ready';
} catch (error) { evidence.failure = String(error); evidence.verdict = 'not_ready'; process.exitCode = 1; }
finally {
  try { await executor.stop(); } catch (error) { evidence.stopFailure = String(error); evidence.verdict = 'not_ready'; process.exitCode = 1; }
  await service.close();
  evidence.unresolved = api.store.listClientWorkspaces().flatMap(ws => api.store.list(ws.id)).some(v => v.turns?.some(t => ['starting', 'running', 'unknown'].includes(t.state)));
  evidence.endedAt = new Date().toISOString();
  if (!evidence.unresolved && evidence.verdict === 'ready') { fs.rmSync(root, { recursive: true, force: true }); evidence.cleaned = true; }
  save(); console.log(JSON.stringify(evidence));
}
