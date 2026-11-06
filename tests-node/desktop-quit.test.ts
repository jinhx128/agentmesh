import assert from 'node:assert/strict';
import test from 'node:test';
import { createStudioApiClient } from '../apps/studio-web/src/api/client.js';
import { finishDesktopQuit, inspectDesktopWork } from '../apps/studio-web/src/api/desktop-session.js';
const impact={instanceId:'instance-a',epoch:1,activeCalls:2,unknownCalls:1,workspaces:[{path:'/workspace',activeCalls:2,unknownCalls:1}]};
test('background exit preserves work without sending a stop request',async()=>{
 let calls=0,exits=0;
 const client=createStudioApiClient({fetch:async()=>{calls++;throw new Error('unexpected stop');}});
 await finishDesktopQuit('background',client,undefined,async()=>{exits++;});assert.equal(calls,0);assert.equal(exits,1);
});
test('stop exit uses inspected identity and only exits after exact acknowledgement',async()=>{
 let exits=0;const requests:Array<unknown>=[];
 const client=createStudioApiClient({fetch:async(url,options)=>{
  assert.equal(url,'/api/desktop/runtime/stop');requests.push(JSON.parse(String(options?.body)));
  return new Response(JSON.stringify({stopped:true,instanceId:impact.instanceId,epoch:impact.epoch}),{headers:{'content-type':'application/json'}});
 }});
 await finishDesktopQuit('stop',client,impact,async()=>{exits++;});assert.equal(exits,1);assert.deepEqual(requests,[{instanceId:'instance-a',epoch:1}]);
});
test('unknown or replaced service cannot be reported as stopped or close the app',async()=>{
 let exits=0;const client=createStudioApiClient({fetch:async()=>new Response(JSON.stringify({stopped:true,instanceId:'instance-b',epoch:2}),{headers:{'content-type':'application/json'}})});
 await assert.rejects(finishDesktopQuit('stop',client,undefined,async()=>{exits++;}),/先查看/);
 await assert.rejects(finishDesktopQuit('stop',client,impact,async()=>{exits++;}),/尚未确认停止/);assert.equal(exits,0);
});
test('invalid impact does not claim there are zero active or unknown calls',async()=>{
 const client=createStudioApiClient({fetch:async()=>new Response(JSON.stringify({instanceId:'a',epoch:1,workspaces:[]}),{headers:{'content-type':'application/json'}})});
 await assert.rejects(inspectDesktopWork(client),/无法确认/);
});
