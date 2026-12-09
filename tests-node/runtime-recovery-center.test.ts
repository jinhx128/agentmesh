import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import path from "node:path";
import test from "node:test";
import { once } from "node:events";
import { InvocationResourcePermits } from "../packages/runtime/src/invocations/resource-permits.js";

function fixture(t:any) {
  const root=realpathSync(mkdtempSync(path.join(tmpdir(),"runtime-recovery-"))), directory=path.join(root,"permits"),workspace=path.join(root,"workspace");
  mkdirSync(directory);mkdirSync(workspace);t.after(()=>rmSync(root,{recursive:true,force:true}));
  return {directory,workspace,permits:new InvocationResourcePermits({directory}) as any};
}
const deadOwner={pid:2147483647,host:hostname(),start:"exited-fixture"};
test("recovery observes without releasing and refuses live owners or unknown starting writers",async t=>{
  const f=fixture(t),p=await f.permits.acquire([f.workspace]);
  assert.equal(typeof f.permits.inspectRecovery,"function");
  let view=await f.permits.inspectRecovery();assert.equal(view.claims[0].canRelease,false);
  const file=path.join(f.directory,"claims",p.id+".json"),claim=JSON.parse(readFileSync(file,"utf8"));
  writeFileSync(file,JSON.stringify({...claim,owner:deadOwner,phase:"starting"}));
  view=await f.permits.inspectRecovery();assert.equal(view.claims[0].status,"unknown");assert.ok(existsSync(file));
  await assert.rejects(f.permits.recoverClaim({id:p.id,expectedHash:view.claims[0].hash,requestId:randomUUID(),evidence:"user says safe"}),/未知|unknown/);
});
test("recovery archives confirmed unspawned records, rechecks fingerprints and replays its own receipt",async t=>{
  const f=fixture(t),p=await f.permits.acquire([f.workspace]);
  assert.equal(typeof f.permits.inspectRecovery,"function");
  const file=path.join(f.directory,"claims",p.id+".json"),claim=JSON.parse(readFileSync(file,"utf8"));
  writeFileSync(file,JSON.stringify({...claim,owner:deadOwner}));
  const view=(await f.permits.inspectRecovery()).claims[0];assert.equal(view.canRelease,true);
  await assert.rejects(f.permits.recoverClaim({id:p.id,expectedHash:"0".repeat(64),requestId:randomUUID(),evidence:"verified"}),/变化|changed/);
  const input={id:p.id,expectedHash:view.hash,requestId:randomUUID(),evidence:"owner exited before prepareSpawn"};
  const result=await f.permits.recoverClaim(input);assert.equal(result.released,true);assert.equal(existsSync(file),false);
  assert.deepEqual(await f.permits.recoverClaim(input),result);
  assert.ok(readFileSync(path.join(f.directory,"recovery",input.requestId+".json"),"utf8").includes(p.id));
  await assert.rejects(f.permits.recoverClaim({...input,evidence:"different"}),/请求|request/);
});
test("a user can stop a bound process group by exact claim fingerprint without releasing it",async t=>{
  const f=fixture(t),{spawn}=await import('node:child_process');
  const p=await f.permits.acquire([f.workspace]);await p.prepareSpawn();
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'}),exited=once(child,'exit');
  t.after(()=>{try{process.kill(-child.pid!,'SIGKILL');}catch{}});await p.bindProcess(child.pid!);
  const view=(await f.permits.inspectRecovery()).claims[0];assert.equal(view.status,"active");assert.equal(view.canStop,true);
  await assert.rejects(f.permits.stopClaim({id:p.id,expectedHash:"0".repeat(64)}),/变化|changed/);
  const result=await f.permits.stopClaim({id:p.id,expectedHash:view.hash});
  assert.equal(result.stopped,true);assert.equal(result.groupGone,true);assert.deepEqual(result.signals,["SIGTERM"]);
  await exited;assert.equal(await p.releaseExited(),true);
});
test("stop refuses unbound permits, stale identities and its own process group",async t=>{
  const f=fixture(t),{spawn}=await import('node:child_process');
  const reserved=await f.permits.acquire([f.workspace]);
  const view=(await f.permits.inspectRecovery()).claims[0];
  await assert.rejects(f.permits.stopClaim({id:reserved.id,expectedHash:view.hash}),/未绑定|bind/);
  await reserved.releaseUnspawned();
  const p=await f.permits.acquire([f.workspace]);await p.prepareSpawn();
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});
  t.after(()=>{try{process.kill(-child.pid!,'SIGKILL');}catch{}});await p.bindProcess(child.pid!);
  const file=path.join(f.directory,"claims",p.id+".json"),claim=JSON.parse(readFileSync(file,"utf8"));
  writeFileSync(file,JSON.stringify({...claim,process:{...claim.process,start:"not-this-process"}}));
  const stale=(await f.permits.inspectRecovery()).claims[0];
  await assert.rejects(f.permits.stopClaim({id:p.id,expectedHash:stale.hash}),/身份|identity/);
  assert.doesNotThrow(()=>process.kill(-child.pid!,0),"identity mismatch must not signal an unrelated live process group");
  process.kill(-child.pid!,"SIGKILL");
  const deadline=Date.now()+3000;while(!(await p.releaseExited())&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));
});
test("stop refuses to signal the runtime's own process group",async t=>{
  const f=fixture(t),p=await f.permits.acquire([f.workspace]);await p.prepareSpawn();await p.bindProcess(process.pid);
  const view=(await f.permits.inspectRecovery()).claims[0];
  await assert.rejects(f.permits.stopClaim({id:p.id,expectedHash:view.hash}),/自身|own/);
  await p.releaseExited().catch(()=>false);
});
test("moved resources are diagnosed, corrupt claims remain visible, and neither can hide a writer",async t=>{
  const f=fixture(t),p=await f.permits.acquire([f.workspace]);assert.equal(typeof f.permits.inspectRecovery,"function");
  renameSync(f.workspace,f.workspace+"-moved");
  let view=await f.permits.inspectRecovery();assert.equal(view.claims[0].resources[0].identityMatches,false);assert.equal(view.claims[0].canRelease,false);
  const invalid=randomUUID();writeFileSync(path.join(f.directory,"claims",invalid+".json"),"{invalid");
  view=await f.permits.inspectRecovery();assert.equal(view.claims.length,2);assert.ok(view.claims.some((c:any)=>c.status==="invalid"));
});

test("recovery HTTP requires user authentication and rejects arbitrary registry paths",async t=>{
  const f=fixture(t),{createStudioServer}=await import('../packages/app-server/src/server.js');
  const server=createStudioServer({cwd:f.workspace,authToken:'secret',rooms:{autoStart:false,registryPath:path.join(f.directory,'workspaces.json')}});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const url=`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/api/recovery/permits`;
  assert.equal((await fetch(url)).status,401);
  const response=await fetch(url,{headers:{authorization:'Bearer secret'}});assert.equal(response.status,200);assert.ok(Array.isArray((await response.json() as any).claims));
  const invalid=await fetch(url+'/release',{method:'POST',headers:{authorization:'Bearer secret','content-type':'application/json'},body:JSON.stringify({directory:f.directory,id:randomUUID(),expectedHash:'a'.repeat(64),requestId:randomUUID(),evidence:'test'})});
  assert.equal(invalid.status,400);
  const stopInvalid=await fetch(url+'/stop',{method:'POST',headers:{authorization:'Bearer secret','content-type':'application/json'},body:JSON.stringify({directory:f.directory,id:randomUUID()})});
  assert.equal(stopInvalid.status,400);
  const stopUnknown=await fetch(url+'/stop',{method:'POST',headers:{authorization:'Bearer secret','content-type':'application/json'},body:JSON.stringify({id:randomUUID(),expectedHash:'a'.repeat(64)})});
  assert.equal(stopUnknown.status,409);
});

test("recovery cannot release a live process group even after owner exit or PID reuse",async t=>{
  const f=fixture(t),{spawn}=await import('node:child_process');
  const p=await f.permits.acquire([f.workspace]);await p.prepareSpawn();
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'}),exited=once(child,'exit');
  t.after(()=>{try{process.kill(-child.pid!,'SIGKILL');}catch{}});await p.bindProcess(child.pid!);
  const file=path.join(f.directory,'claims',p.id+'.json'),claim=JSON.parse(readFileSync(file,'utf8'));
  writeFileSync(file,JSON.stringify({...claim,owner:{pid:process.pid,host:hostname(),start:'not-this-process'}}));
  let view=(await f.permits.inspectRecovery()).claims[0];assert.equal(view.canRelease,false);
  await assert.rejects(f.permits.recoverClaim({id:p.id,expectedHash:view.hash,requestId:randomUUID(),evidence:'owner identity changed'}),/活动|占用/);
  process.kill(-child.pid!,'SIGKILL');await exited;
  view=(await f.permits.inspectRecovery()).claims[0];assert.equal(view.canRelease,true);
  await f.permits.recoverClaim({id:p.id,expectedHash:view.hash,requestId:randomUUID(),evidence:'group confirmed gone'});
});
test("a crash after recovery journal publication replays without discarding evidence",async t=>{
  const f=fixture(t),p=await f.permits.acquire([f.workspace]);const file=path.join(f.directory,'claims',p.id+'.json');
  const claim=JSON.parse(readFileSync(file,'utf8'));writeFileSync(file,JSON.stringify({...claim,owner:deadOwner}));
  const view=(await f.permits.inspectRecovery()).claims[0],input={id:p.id,expectedHash:view.hash,requestId:randomUUID(),evidence:'confirmed not spawned'};
  const fs=(await import('node:fs')).default,{syncBuiltinESMExports}=await import('node:module'),unlink=fs.unlinkSync;
  fs.unlinkSync=((name:any)=>{if(String(name)===file)throw Error('simulated unlink failure');return unlink(name);}) as typeof fs.unlinkSync;syncBuiltinESMExports();
  try{await assert.rejects(f.permits.recoverClaim(input),/simulated/);}finally{fs.unlinkSync=unlink;syncBuiltinESMExports();}
  assert.ok(existsSync(file));assert.ok(existsSync(path.join(f.directory,'recovery',input.requestId+'.json')));
  assert.equal((await f.permits.recoverClaim(input)).released,true);assert.equal(existsSync(file),false);
});

test("HTTP keeps recovery outcome unknown when durable release succeeds but response-side finalization fails",async t=>{
  const f=fixture(t),{createStudioServer}=await import('../packages/app-server/src/server.js');
  const server=createStudioServer({cwd:f.workspace,authToken:'secret',rooms:{autoStart:false,registryPath:path.join(f.directory,'workspaces.json')}});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const original=InvocationResourcePermits.prototype.recoverClaim;
  InvocationResourcePermits.prototype.recoverClaim=async()=>{throw Error('simulated fsync failure after journal');};
  try{
    const response=await fetch(`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/api/recovery/permits/release`,{method:'POST',headers:{authorization:'Bearer secret','content-type':'application/json'},body:JSON.stringify({id:randomUUID(),expectedHash:'a'.repeat(64),requestId:randomUUID(),evidence:'confirmed'})});
    assert.equal(response.status,503);
  }finally{InvocationResourcePermits.prototype.recoverClaim=original;}
});

test("a viewed claim already retired by acquisition is a definite conflict rather than an unknown recovery",async t=>{
  const f=fixture(t),p=await f.permits.acquire([f.workspace]),file=path.join(f.directory,'claims',p.id+'.json');
  writeFileSync(file,JSON.stringify({...JSON.parse(readFileSync(file,'utf8')),owner:deadOwner}));
  const view=(await f.permits.inspectRecovery()).claims[0];
  const next=await f.permits.acquire([f.workspace]);await next.releaseUnspawned();
  await assert.rejects(f.permits.recoverClaim({id:p.id,expectedHash:view.hash,requestId:randomUUID(),evidence:'reviewed'}),error=>error instanceof Error&&error.constructor.name==='PermitRecoveryConflict');
});
