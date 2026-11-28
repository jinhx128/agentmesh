import assert from 'node:assert/strict';
import test from 'node:test';
import { openCodeProviderRejection } from '../packages/runtime/src/conversations/opencode2.js';
import { deliveryFailureReason } from '../packages/core/src/delivery-failures.js';
import { deliveryExplanation } from '../apps/studio-web/src/features/workspaces/model.js';

const id = 'ses_modeltest123';
const start = {type: 'step_start', sessionID: id, part: {type:'step-start', sessionID:id}};
const terminal = (status: number, body: string) => ({type:'error', sessionID:id, error:{type:'provider.auth',status,response:{body}}});
const quota = terminal(403, 'Tokenhub提示：您本周期的配额已用完，请等待下个周期使用');
const stream = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n');

test('OpenCode classifies a structured supplier quota rejection without leaking provider data or losing its native session', () => {
  const error = openCodeProviderRejection(stream(start, quota), id);
  assert.deepEqual(error, {code:'PROVIDER_QUOTA_EXHAUSTED', sessionId:id});
  assert.match(deliveryFailureReason(error!.code), /模型服务.*配额/);
  assert.match(deliveryExplanation('failed', error!.code), /模型服务.*配额/);
  const denied = openCodeProviderRejection(stream(start, terminal(403,'not permitted: PRIVATE-DIAGNOSTIC')), id);
  assert.deepEqual(denied, {code:'PROVIDER_ACCESS_DENIED', sessionId:id});
});

test('OpenCode rejection evidence must identify a single tool-free native call and an actual provider error', () => {
  assert.equal(openCodeProviderRejection(stream(start, quota),'ses_other'), undefined);
  for(const rows of [[{...start,part:{...start.part,sessionID:'other'}},quota], [start,{...quota,sessionID:'other'}], [quota], [start,{type:'tool_use'},quota], [start,{type:'text',text:JSON.stringify(quota)}], [start,{...quota,error:{message:'403 quota',status:403}}]]) {
    assert.equal(openCodeProviderRejection(stream(...rows)), undefined);
  }
  assert.equal(openCodeProviderRejection('not-json'), undefined);
});
