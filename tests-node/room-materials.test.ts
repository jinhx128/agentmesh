import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import childProcesses, { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, symlinkSync, mkdirSync } from "node:fs";
import filesystem from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as runtime from "../packages/runtime/src/index.js";

async function setup(t:any, options:any={}) {
  const workspace=mkdtempSync(path.join(os.tmpdir(),"room-materials-"));t.after(()=>rmSync(workspace,{recursive:true,force:true}));
  const store=new runtime.RoomStore(workspace),service=new runtime.RoomService(store);
  const state=await service.createRoom({title:"资料研究",outputPath:workspace,members:[{agentId:"provider",name:"研究员",role:"coordinator",responsibility:"比较资料"}]});
  const roomId=state.room.id,memberId=state.members[0].id;
  await service.applyRoomCommand(roomId,{idempotencyKey:randomUUID(),goalId:null,goalGeneration:null,command:{type:"goal.create",title:"研究",request:"基于来源研究",criteria:["来源可追溯"],deliveries:[{id:"report",kind:"research",title:"报告",required:true,reviewRequired:false,state:"draft",acceptedVersionId:null}]}},{kind:"user"});
  const goal=store.read(roomId).goals[0],MaterialService=Reflect.get(runtime,"RoomMaterialService");assert.equal(typeof MaterialService,"function","RoomMaterialService must be exported");
  const materials:any=new MaterialService(store,options);
  const provide=(locators:string[],key:string=randomUUID())=>materials.provide(roomId,{idempotencyKey:key,goalId:goal.id,goalGeneration:goal.generation,locators,memberId,maxUses:4});
  const request=(locator:string,requestId:string=randomUUID())=>service.applyRoomCommand(roomId,{idempotencyKey:randomUUID(),goalId:goal.id,goalGeneration:goal.generation,command:{type:"material.request",requestId,locator,purpose:"核对依据"}},{kind:"user"});
  const read=()=>store.read(roomId);
  return {store,service,materials,roomId,memberId,goal,workspace:store.workspace,provide,request,read};
}
function response(body:string|Uint8Array,statusCode=200,headers:Record<string,string>={"content-type":"text/plain; charset=utf-8"}) {
  return {statusCode,headers,body:(async function*(){yield typeof body==="string"?Buffer.from(body):body;})()};
}
function fakeIO(handler:(url:string)=>any=()=>response("来源正文")) {
  const calls:string[]=[],addresses:string[]=[];
  return {calls,addresses,io:{resolveHost:async()=>[{address:"93.184.216.34",family:4}],get:async(url:URL,address:any)=>{calls.push(url.href);addresses.push(address.address);return handler(url.href);}}};
}

test("material import stores immutable bytes, actual read time and source provenance",async(t)=>{
  const c=await setup(t);writeFileSync(path.join(c.workspace,"source.txt"),"可追溯中文资料");
  await c.provide(["source.txt"]);const before=Date.now(),request=c.read().materialRequests[0];
  await c.materials.process(c.roomId,request.id);
  const state=c.read(),version=state.materialVersions[0];
  assert.equal(state.materialRequests[0].state,"completed");assert.equal(c.store.readBlob(c.roomId,version.bodyRef).toString(),"可追溯中文资料");
  assert.equal(version.contentHash,createHash("sha256").update("可追溯中文资料").digest("hex"));assert.ok(Date.parse(version.readAt)>=before);
  assert.equal(state.contextEntries[0].kind,"material");assert.equal(state.contextEntries[0].sourceRefs[0].kind,"material");
  assert.equal(state.grants[0].used,1);
});

test("local material reads reject traversal and symlink escapes",async(t)=>{
  const c=await setup(t);const outside=mkdtempSync(path.join(os.tmpdir(),"room-external-"));t.after(()=>rmSync(outside,{recursive:true,force:true}));
  writeFileSync(path.join(outside,"secret.txt"),"must not read");symlinkSync(outside,path.join(c.workspace,"linked"));
  await assert.rejects(c.provide([path.join(outside,"secret.txt")]),/范围|路径|workspace/);
  await c.provide(["linked/secret.txt"]);await c.materials.process(c.roomId,c.read().materialRequests[0].id);
  assert.equal(c.read().materialRequests[0].state,"failed");assert.equal(c.read().materialVersions.length,0);
});

test("generated URLs cannot encode room content into new paths or queries without exact grants",async(t)=>{
  const fake=fakeIO(),c=await setup(t,{io:fake.io});await c.provide(["https://example.com/source?q=public"]);
  await c.request("https://example.com/source?q=room-secret","generated");
  const request=c.read().materialRequests.find(r=>r.id==="generated")!;assert.equal(request.state,"failed");
  await c.materials.process(c.roomId,request.id);assert.equal(fake.calls.length,0);assert.equal(c.read().actionRequests.length,0);
  assert.equal(c.read().decisions.length,0);
});

test("batch provision retries missing materials with exact authorization and preserves request identity",async(t)=>{
  const fake=fakeIO(),c=await setup(t,{io:fake.io});await c.request("https://example.com/a","request-a");await c.request("https://example.com/b","request-b");
  await c.provide(["https://example.com/a","https://example.com/b"],"batch");await c.provide(["https://example.com/a","https://example.com/b"],"batch");
  assert.equal(c.read().materialRequests.length,2);assert.equal(c.read().grants.length,2);
  await Promise.all(c.read().materialRequests.map(r=>c.materials.process(c.roomId,r.id)));
  assert.equal(c.read().materialVersions.length,2);assert.deepEqual(fake.addresses,["93.184.216.34","93.184.216.34"]);
});

test("each redirect requires a fresh exact grant and public DNS addresses",async(t)=>{
  const fake=fakeIO(url=>url.endsWith("/a")?response("",302,{location:"http://127.0.0.1/private"}):response("secret"));
  const c=await setup(t,{io:fake.io});await c.provide(["https://example.com/a"]);await c.materials.process(c.roomId,c.read().materialRequests[0].id);
  assert.equal(fake.calls.length,1);assert.equal(c.read().materialVersions.length,0);
  const privateFake=fakeIO(()=>response("",302,{location:"https://private.example/secret"}));privateFake.io.resolveHost=async()=>[{address:"127.0.0.1",family:4}];
  const blocked=await setup(t,{io:privateFake.io});await blocked.provide(["https://private.example/secret"]);await blocked.materials.process(blocked.roomId,blocked.read().materialRequests[0].id);
  assert.equal(privateFake.calls.length,0);assert.equal(blocked.read().materialRequests[0].state,"failed");
});

test("material readers enforce total timeout, byte limit and valid text encoding",async(t)=>{
  for(const options of [{io:{...fakeIO().io,get:async()=>new Promise(()=>{})},timeoutMs:25},{io:fakeIO(()=>response("12345")).io,maxBytes:4},{io:fakeIO(()=>response(new Uint8Array([0xff]))).io}]){
    const c=await setup(t,options);await c.provide(["https://example.com/source"]);await c.materials.process(c.roomId,c.read().materialRequests[0].id);
    assert.equal(c.read().materialRequests[0].state,"failed");assert.equal(c.read().materialVersions.length,0);
  }
});

test("one material request is read once under concurrent processing and repeated commands",async(t)=>{
  const fake=fakeIO(),c=await setup(t,{io:fake.io});await c.provide(["https://example.com/source"]);const id=c.read().materialRequests[0].id;
  await Promise.all([c.materials.process(c.roomId,id),c.materials.process(c.roomId,id)]);await c.materials.process(c.roomId,id);
  assert.equal(fake.calls.length,1);assert.equal(c.read().materialVersions.length,1);assert.equal(c.read().grants[0].used,1);
});

test("late material after goal cancellation only records evidence and never wakes work",async(t)=>{
  let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>release=r),start=new Promise<void>(r=>started=r);
  const fake=fakeIO(async()=>{started();await gate;return response("late source");}),c=await setup(t,{io:fake.io});
  await c.provide(["https://example.com/source"]);const pending=c.materials.process(c.roomId,c.read().materialRequests[0].id);await start;
  await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:c.goal.id,goalGeneration:c.goal.generation,command:{type:"goal.cancel",goalId:c.goal.id}},{kind:"user"});release();await pending;
  assert.equal(c.read().materialVersions.length,1);assert.equal(c.read().materialRequests[0].state,"cancelled");assert.equal(c.read().contextEntries.length,0);
  assert.equal(c.store.readEvents(c.roomId,0).events.some(e=>e.type==="material.completed"),false);
});

test("private and special address forms are rejected before transport",async()=>{
  const allowed=Reflect.get(runtime,"isPublicRoomAddress");assert.equal(typeof allowed,"function");
  for(const address of ["127.0.0.1","10.0.0.1","169.254.169.254","100.64.0.1","192.168.1.1","::1","::ffff:127.0.0.1","fc00::1","fe80::1","2002:7f00:1::","2001:db8::1"]) assert.equal(allowed(address),false,address);
  assert.equal(allowed("93.184.216.34"),true);assert.equal(allowed("2606:4700:4700::1111"),true);
});

test("a paused material request can run after resume without a poisoned claim receipt",async(t)=>{
  const fake=fakeIO(),c=await setup(t,{io:fake.io});await c.provide(["https://example.com/source"]);const id=c.read().materialRequests[0].id;
  const control=(type:"goal.pause"|"goal.resume")=>c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:c.goal.id,goalGeneration:c.goal.generation,command:{type,goalId:c.goal.id}},{kind:"user"});
  await control("goal.pause");await c.materials.process(c.roomId,id);assert.equal(fake.calls.length,0);
  await control("goal.resume");await c.materials.process(c.roomId,id);assert.equal(fake.calls.length,1);assert.equal(c.read().materialRequests[0].state,"completed");
});

test("revocation during DNS resolution prevents the subsequent HTTP request",async(t)=>{
  let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>release=r),start=new Promise<void>(r=>started=r);
  const fake=fakeIO();fake.io.resolveHost=async()=>{started();await gate;return [{address:"93.184.216.34",family:4}];};
  const c=await setup(t,{io:fake.io});await c.provide(["https://example.com/source"]);
  const pending=c.materials.process(c.roomId,c.read().materialRequests[0].id);await start;
  await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:c.goal.id,goalGeneration:c.goal.generation,command:{type:"grant.revoke",grantId:c.read().grants[0].id}},{kind:"user"});
  release();await pending;assert.equal(fake.calls.length,0);assert.equal(c.read().materialRequests[0].state,"failed");
});

test("maximum-length material IDs remain executable",async(t)=>{
  const fake=fakeIO(),c=await setup(t,{io:fake.io}),id="a".repeat(160);await c.request("https://example.com/source",id);
  await c.provide(["https://example.com/source"]);await c.materials.process(c.roomId,id);
  assert.equal(c.read().materialRequests[0].state,"completed");
});

test("missing sources show attention until provision succeeds",async(t)=>{
  const fake=fakeIO(),c=await setup(t,{io:fake.io});await c.request("https://example.com/source","missing");
  assert.equal(c.service.readRoomOverview(c.roomId).attention.failures,1);
  await c.provide(["https://example.com/source"]);await c.materials.process(c.roomId,"missing");
  assert.equal(c.service.readRoomOverview(c.roomId).attention.failures,0);
});

test("authorized redirects consume separate grants and record the final source URL",async(t)=>{
  const fake=fakeIO(url=>url.endsWith("/a")?response("",302,{location:"/b"}):response("actual final bytes")),c=await setup(t,{io:fake.io});
  await c.provide(["https://example.com/a"]);
  await c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:c.goal.id,goalGeneration:c.goal.generation,command:{type:"grant.create",goalId:c.goal.id,capability:"material.read",object:"https://example.com/b",memberId:c.memberId,maxUses:1,expiresAt:null}},{kind:"user"});
  await c.materials.process(c.roomId,c.read().materialRequests[0].id);
  assert.equal(c.read().materialVersions[0].locator,"https://example.com/b");assert.deepEqual(c.read().grants.map(g=>g.used),[1,1]);
});

test("empty text including BOM-only content becomes a visible failure instead of a stuck reader",async(t)=>{
  for(const [body,status] of [["",200],["",204],["\ufeff",200]] as const){
    const fake=fakeIO(()=>response(body,status)),c=await setup(t,{io:fake.io});await c.provide(["https://example.com/empty"]);
    await c.materials.process(c.roomId,c.read().materialRequests[0].id);
    assert.equal(c.read().materialRequests[0].state,"failed");assert.equal(c.read().contextEntries.length,0);
  }
  const c=await setup(t);writeFileSync(path.join(c.workspace,"empty.txt"),"");await c.provide(["empty.txt"]);
  await c.materials.process(c.roomId,c.read().materialRequests[0].id);assert.equal(c.read().materialRequests[0].state,"failed");
});

test("late task material is retained only as evidence after its task is cancelled",async(t)=>{
  let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>release=r),start=new Promise<void>(r=>started=r);
  const fake=fakeIO(async()=>{started();await gate;return response("late task source");}),c=await setup(t,{io:fake.io});
  const send=(command:any)=>c.service.applyRoomCommand(c.roomId,{idempotencyKey:randomUUID(),goalId:c.goal.id,goalGeneration:c.goal.generation,command},{kind:"user"});
  const task=await send({type:"task.propose",title:"核对资料",ownerId:c.memberId,dependsOn:[],criteria:["引文"]}),taskId=task.receipt.entityId!;
  await send({type:"material.request",requestId:"task-source",locator:"https://example.com/source",purpose:"核对",taskId});
  await c.provide(["https://example.com/source"]);const pending=c.materials.process(c.roomId,"task-source");await start;
  await send({type:"task.update",taskId,expectedRevision:c.read().tasks[0].revision,state:"cancelled",reason:"不再需要"});release();await pending;
  assert.equal(c.read().materialVersions.length,1);assert.equal(c.read().materialRequests[0].state,"cancelled");assert.equal(c.read().contextEntries.length,0);
  assert.equal(c.store.readEvents(c.roomId,0).events.some(e=>e.type==="material.completed"),false);
});

test("invalid material locators return a durable command rejection",async(t)=>{
  const c=await setup(t);const result=await c.request("https://[","bad-url");
  assert.equal(result.receipt.status,"rejected");assert.equal(c.read().materialRequests.length,0);
  assert.equal(c.store.readEvents(c.roomId,0).events.at(-1)?.type,"command.rejected");
});

test("swapping an ancestor between path checks cannot import bytes from outside the workspace",async(t)=>{
  const c=await setup(t),outside=mkdtempSync(path.join(os.tmpdir(),"room-race-outside-"));t.after(()=>rmSync(outside,{recursive:true,force:true}));
  const docs=path.join(c.workspace,"docs"),saved=path.join(c.workspace,"saved-docs");mkdirSync(docs);writeFileSync(path.join(docs,"source.txt"),"inside");writeFileSync(path.join(outside,"source.txt"),"outside-workspace secret");
  await c.provide(["docs/source.txt"]);
  const original=filesystem.lstat;let visits=0;
  const mocked=t.mock.method(filesystem,"lstat",async(name:any,...args:any[])=>{
    if(String(name)!==docs) return (original as any)(name,...args);
    visits++;
    if(visits===2){await filesystem.unlink(docs);await filesystem.rename(saved,docs);}
    const stat=await (original as any)(name,...args);
    if(visits<=2){await filesystem.rename(docs,saved);await filesystem.symlink(outside,docs);}
    return stat;
  });syncBuiltinESMExports();
  try { await c.materials.process(c.roomId,c.read().materialRequests[0].id); }
  finally {mocked.mock.restore();syncBuiltinESMExports();}
  for(const version of c.read().materialVersions) assert.equal(c.store.readBlob(c.roomId,version.bodyRef).toString(),"inside");
});

test("the local reader detects a directory replacement between descriptor open and cwd entry",async(t)=>{
  const c=await setup(t),outside=mkdtempSync(path.join(os.tmpdir(),"room-child-outside-"));t.after(()=>rmSync(outside,{recursive:true,force:true}));
  const docs=path.join(c.workspace,"docs");mkdirSync(docs);writeFileSync(path.join(docs,"source.txt"),"inside");writeFileSync(path.join(outside,"source.txt"),"outside");
  const hook=path.join(c.workspace,"directory-race.cjs");
  writeFileSync(hook,`const fs=require("node:fs");const original=fs.openSync;fs.openSync=function(name,...args){const fd=original.call(fs,name,...args);if(name==="docs"){fs.renameSync("docs","saved-docs");fs.symlinkSync(${JSON.stringify(outside)},"docs");}return fd;};`);
  const original=childProcesses.spawn,mocked=t.mock.method(childProcesses,"spawn",(command:any,args:any[],options:any)=>original(command,["--require",hook,...args],options));syncBuiltinESMExports();
  try {await c.provide(["docs/source.txt"]);await c.materials.process(c.roomId,c.read().materialRequests[0].id);}
  finally {mocked.mock.restore();syncBuiltinESMExports();}
  assert.equal(c.read().materialRequests[0].state,"failed");assert.equal(c.read().materialVersions.length,0);
});

test("a local FIFO fails without waiting for a writer",async(t)=>{
  const c=await setup(t,{timeoutMs:5000});execFileSync("mkfifo",[path.join(c.workspace,"pipe")]);await c.provide(["pipe"]);
  await c.materials.process(c.roomId,c.read().materialRequests[0].id);
  assert.equal(c.read().materialRequests[0].state,"failed");assert.match(c.read().materialRequests[0].error!,/普通文件/);
});

test("a file growing during the read cannot exceed the material byte limit",async(t)=>{
  const c=await setup(t,{maxBytes:4}),file=path.join(c.workspace,"source.txt");writeFileSync(file,"1234");
  const hook=path.join(c.workspace,"growth.cjs");
  writeFileSync(hook,`const fs=require("node:fs");const original=fs.readSync;let grew=false;fs.readSync=function(...args){if(!grew){grew=true;fs.writeFileSync(${JSON.stringify(file)},"12345678");}return original.apply(fs,args);};`);
  const original=childProcesses.spawn,mocked=t.mock.method(childProcesses,"spawn",(command:any,args:any[],options:any)=>original(command,["--require",hook,...args],options));syncBuiltinESMExports();
  try {await c.provide(["source.txt"]);await c.materials.process(c.roomId,c.read().materialRequests[0].id);}
  finally {mocked.mock.restore();syncBuiltinESMExports();}
  assert.equal(c.read().materialRequests[0].state,"failed");assert.match(c.read().materialRequests[0].error!,/大小上限/);assert.equal(c.read().materialVersions.length,0);
});
