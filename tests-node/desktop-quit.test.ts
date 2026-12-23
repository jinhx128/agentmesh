import assert from 'node:assert/strict';
import test from 'node:test';
import { createStudioApiClient } from '../apps/studio-web/src/api/client.js';
import { stopInspectedDesktopRuntime, inspectDesktopWork, watchDesktopWork } from '../apps/studio-web/src/api/desktop-session.js';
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
test('quit status keeps retrying while the local service restarts, then stops once read',async()=>{
 let calls=0;const retries:number[]=[];
 const client=createStudioApiClient({fetch:async()=>{calls++;if(calls<3)throw new TypeError('Failed to fetch');return new Response(JSON.stringify(impact),{headers:{'content-type':'application/json'}});}});
 const read=await new Promise<typeof impact>(resolve=>{watchDesktopWork(client,resolve,()=>retries.push(calls),5);});
 assert.deepEqual(read,impact);assert.deepEqual(retries,[1,2]);
 await new Promise(resolve=>setTimeout(resolve,30));assert.equal(calls,3,'a successful read must not keep polling');
});
test('closing the quit dialog cancels a pending status retry',async()=>{
 let calls=0;
 const client=createStudioApiClient({fetch:async()=>{calls++;throw new TypeError('Failed to fetch');}});
 let cancel!:()=>void;await new Promise<void>(resolve=>{cancel=watchDesktopWork(client,()=>assert.fail('no impact'),()=>resolve(),5);});
 cancel();const seen=calls;await new Promise(resolve=>setTimeout(resolve,40));assert.equal(calls,seen);
});

test('a single busy conversation uses its own title as the quit dialog heading',async()=>{
 const { conversationQuitPrompt }=await import('../apps/studio-web/src/features/desktop/ConversationQuitDialog.js');
 const single=conversationQuitPrompt([{workspaceId:'w',id:'c',title:'给我生成一个 excel'}]) as any;
 assert.equal(single.title,'退出“给我生成一个 excel”？');
 assert.equal(single.showList,false);
 assert.match(single.description,/这个会话/);
 const many=conversationQuitPrompt([{workspaceId:'w',id:'a',title:'A'},{workspaceId:'w',id:'b',title:'B'}]) as any;
 assert.equal(many.title,'退出并暂停 2 个进行中的会话？');
 assert.equal(many.showList,true);
});
