import assert from 'node:assert/strict';
import test from 'node:test';
import { createStudioApiClient } from '../apps/studio-web/src/api/client.js';
import { stopInspectedDesktopRuntime, inspectDesktopWork } from '../apps/studio-web/src/api/desktop-session.js';
const impact={instanceId:'instance-a',epoch:1,activeCalls:2,unknownCalls:1,workspaces:[{path:'/workspace',activeCalls:2,unknownCalls:1}]};
test('stop exit uses inspected identity and requires exact acknowledgement',async()=>{
 const requests:Array<unknown>=[];
 const client=createStudioApiClient({fetch:async(url,options)=>{
  assert.equal(url,'/api/desktop/runtime/stop');requests.push(JSON.parse(String(options?.body)));
  return new Response(JSON.stringify({stopped:true,instanceId:impact.instanceId,epoch:impact.epoch}),{headers:{'content-type':'application/json'}});
 }});
 await stopInspectedDesktopRuntime(client,impact);assert.deepEqual(requests,[{instanceId:'instance-a',epoch:1}]);
});
test('unknown or replaced service cannot be reported as stopped or close the app',async()=>{
 const client=createStudioApiClient({fetch:async()=>new Response(JSON.stringify({stopped:true,instanceId:'instance-b',epoch:2}),{headers:{'content-type':'application/json'}})});
 await assert.rejects(stopInspectedDesktopRuntime(client,undefined),/先查看/);
 await assert.rejects(stopInspectedDesktopRuntime(client,impact),/尚未确认停止/);
});
test('invalid impact does not claim there are zero active or unknown calls',async()=>{
 const client=createStudioApiClient({fetch:async()=>new Response(JSON.stringify({instanceId:'a',epoch:1,workspaces:[]}),{headers:{'content-type':'application/json'}})});
 await assert.rejects(inspectDesktopWork(client),/无法确认/);
});
