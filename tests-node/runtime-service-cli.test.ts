import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
const cwd=process.cwd();
function cli(args:string[],directory:string,workspace=cwd):Promise<{code:number|null;out:string;err:string}>{
  return new Promise((resolve,reject)=>{
    const home=path.join(path.dirname(directory),'home');mkdirSync(home,{recursive:true});
    const p=spawn(process.execPath,[path.join(cwd,'dist-node/packages/cli/src/cli.js'),...args],{cwd:workspace,env:{...process.env,HOME:home,AGENTMESH_RUNTIME_DIRECTORY:directory},stdio:['ignore','pipe','pipe']});
    let out='',err='';p.stdout.on('data',c=>out+=c);p.stderr.on('data',c=>err+=c);p.on('error',reject);p.on('close',code=>resolve({code,out,err}));
  });
}
test('CLI starts and discovers a shared App Server runtime without opening GUI',async()=>{
 const root=realpathSync(mkdtempSync(path.join(os.tmpdir(),'runtime-service-cli-'))),directory=path.join(root,'runtime');
 try{
 const missing=await cli(['service','status','--json'],directory);assert.equal(missing.code,0,missing.err);assert.equal(JSON.parse(missing.out).state,'absent');
 const first=await cli(['service','start','--json'],directory);assert.equal(first.code,0,first.err);const a=JSON.parse(first.out);
 assert.equal(a.state,'running');assert.equal(Object.hasOwn(a,'token'),false);
 const second=await cli(['service','start','--json'],directory);assert.equal(second.code,0,second.err);assert.equal(JSON.parse(second.out).instanceId,a.instanceId);
 const stopped=await cli(['service','stop','--json'],directory);assert.equal(stopped.code,0,stopped.err);assert.equal(JSON.parse(stopped.out).stopped,true);
 }finally{await cli(['service','stop','--json'],directory);rmSync(root,{recursive:true,force:true});}
});
function providerConfig(root:string, mode:string, marker='') {
  mkdirSync(path.join(root,'workspace'),{recursive:true});
  const config=path.join(root,'provider.toml');
  writeFileSync(config,`schema_version = 1\n[agents.probe]\nadapter = "command"\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([path.join(cwd,'dist-node/tests-node/fixtures/runtime-provider-probe.js'),mode,marker])}\ncapabilities = ["execute"]\n`,{mode:0o600});
  return config;
}
test('real CLI provider execution is owned by the existing runtime process',async()=>{
 const root=realpathSync(mkdtempSync(path.join(os.tmpdir(),'runtime-cli-provider-'))),directory=path.join(root,'runtime');
 try{
   const config=providerConfig(root,'identity');
   const result=await cli(['--config',config,'call','--agent','probe','--prompt','identity','--no-record','--json'],directory,path.join(root,'workspace'));
   assert.equal(result.code,0,result.err);const evidence=JSON.parse(JSON.parse(result.out).output);
   const status=JSON.parse((await cli(['service','status','--json'],directory,root)).out);
   assert.equal(evidence.runtimePid,status.pid);assert.notEqual(evidence.workerPid,status.pid);
   assert.equal(evidence.workerBypassVisible,false);assert.equal(evidence.privateAuthorityVisible,false);
 }finally{await cli(['service','stop','--json'],directory);rmSync(root,{recursive:true,force:true});}
});
test('stopping the runtime cancels a real provider in its own process group',async()=>{
 const root=realpathSync(mkdtempSync(path.join(os.tmpdir(),'runtime-cli-provider-stop-'))),directory=path.join(root,'runtime'),marker=path.join(root,'provider.pid');
 let pending:Promise<{code:number|null;out:string;err:string}>|undefined;
 try{
   const config=providerConfig(root,'wait',marker);
   pending=cli(['--config',config,'call','--agent','probe','--prompt','wait','--no-record','--json'],directory,path.join(root,'workspace'));
   const deadline=Date.now()+15000;while(!existsSync(marker)&&Date.now()<deadline)await delay(20);
   assert.equal(existsSync(marker),true,'provider must have started');
   const stopped=await cli(['service','stop','--json'],directory,root);assert.equal(stopped.code,0,stopped.err);
   const cancelled=await pending;assert.equal(cancelled.code,130,cancelled.err);
   assert.equal(JSON.parse(cancelled.out).status,"cancelled");
   assert.equal(JSON.parse(cancelled.out).code,"SERVICE_STOPPED");
   assert.equal(existsSync(`${marker}.stopped`),true);
   const pid=Number(readFileSync(marker,'utf8'));assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
 }finally{await cli(['service','stop','--json'],directory);if(pending)await pending;rmSync(root,{recursive:true,force:true});}
});
test('CLI rejects unsupported service flags without starting anything',async()=>{
 const root=realpathSync(mkdtempSync(path.join(os.tmpdir(),'runtime-service-cli-')));try{assert.equal((await cli(['service','start','--force'],path.join(root,'service'))).code,2);}finally{rmSync(root,{recursive:true,force:true});}
});
test('mutating flow commands are dispatched through the runtime owner',async()=>{
 const root=realpathSync(mkdtempSync(path.join(os.tmpdir(),'runtime-service-cli-flow-'))),directory=path.join(root,'runtime');
 try{
   const before=await cli(['service','start','--json'],directory);assert.equal(before.code,0,before.err);const initial=JSON.parse(before.out);
   const result=await cli(['run','dispatch','missing-run','--node','all'],directory);assert.equal(result.code,1);
   assert.match(result.err,/missing-run|run|packet|not found/i);
   const after=await cli(['service','status','--json'],directory);assert.equal(after.code,0,after.err);assert.equal(JSON.parse(after.out).instanceId,initial.instanceId);
 }finally{await cli(['service','stop','--json'],directory);rmSync(root,{recursive:true,force:true});}
});
