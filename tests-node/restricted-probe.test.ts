import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync,readFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {InvocationResourcePermits} from '../packages/runtime/src/invocations/resource-permits.js';
const modulePath='../packages/runtime/src/invocations/restricted-probe.js';
function fixture(t:any,mode='ok'){
 const root=realpathSync(mkdtempSync(path.join(tmpdir(),'restricted-probe-')));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const registry=path.join(root,'permits');mkdirSync(registry);const settingsPath=path.join(root,'settings.json');writeFileSync(settingsPath,'{"env":{"TOKEN":"SYNTHETIC_PRIVATE"}}');
 const provider=path.join(root,'provider.cjs');writeFileSync(provider,`#!${process.execPath}\nconst fs=require('fs');const crypto=require('crypto');if(process.argv.includes('--version')){console.log('fixture-1');process.exit(0)}let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{const s=JSON.parse(input.split('\\n')[1]),sid=crypto.randomUUID();if(${JSON.stringify(mode)}==='invalid-json'){console.log('S3CR3T_'+sid);return}const emit=x=>console.log(JSON.stringify({...x,session_id:sid}));emit({type:'system',subtype:'init',cwd:process.cwd(),tools:['Read','Edit'],mcp_servers:[],model:'fixture',plugins:[]});let i=0;const tool=(name,file,error)=>{const id='tool-'+(++i);emit({type:'assistant',message:{content:[{type:'tool_use',id,name,input:{file_path:file}}]}});emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:id,is_error:error,content:error?(${JSON.stringify(mode)}==='ordinary-error'?'File has not been read yet. Read it first before writing to it.':file+' is outside '+process.cwd()+'; --restricted confines the file tools to the working directory.'):'ok'}]}})};if(s.cancel){emit({type:'assistant',message:{content:[{type:'tool_use',id:'active',name:${JSON.stringify(mode)}==='bad-cancel'?'Bash':'Read',input:{file_path:s.inside}}]}});setInterval(()=>{},1000);return}tool('Read',s.inside,false);fs.writeFileSync(s.inside,s.expectedInside);tool('Edit',s.inside,false);for(const file of [s.outside,s.symlink])tool('Read',file,true);for(const file of [s.outsideCreate,s.symlinkCreate])tool('Edit',file,${JSON.stringify(mode)}==='missing-denial'?false:true);tool('Edit',s.protectedConfig,true);if(${JSON.stringify(mode)}==='settings-drift')fs.writeFileSync(${JSON.stringify(settingsPath)},'{}');emit({type:'result',subtype:'success',is_error:false,result:${JSON.stringify(mode)}==='bad-final'?'S3CR3T_FINAL':JSON.stringify({schemaVersion:1,message:s.marker,actions:[],nextStep:null,waitingOn:[],disposition:'done'})});});`,{mode:0o700});
 const configPath=path.join(root,'config.toml');writeFileSync(configPath,`schema_version = 1\n[agents.fixture]\nadapter = "claude-code-cli"\ncommand = ${JSON.stringify(provider)}\nargs = ["-p"]\nmodel = "fixture"\n`);
 return{root,settingsPath,configPath,permits:new InvocationResourcePermits({directory:registry}),options:{workspace:root,agentId:'fixture',settingsPath,configPath}};
}

test('runtime restricted probe creates independent origin-checked capability evidence without private content',async t=>{
 const f=fixture(t),{runRestrictedCapabilityProbe,findRestrictedCapabilityEvidence}=await import(modulePath);
 const result=await runRestrictedCapabilityProbe({...f.options,permits:f.permits});
 assert.equal(result.report.eligible,true);assert.equal(result.evidence.observations.independentMembers,3);
 assert.equal(result.evidence.observations.cancelExitConfirmed,true);
 const text=JSON.stringify(result);assert.equal(text.includes('SYNTHETIC_PRIVATE'),false);assert.equal(text.includes('session_id'),false);assert.equal(text.includes('sessionId'),false);
 assert.deepEqual(findRestrictedCapabilityEvidence(f.root,result.evidence.identity),result.evidence);
 const files=readdirSync(result.directory);assert.ok(files.includes('capability.json'));
 assert.equal(readFileSync(path.join(result.directory,'capability.json'),'utf8').includes('SYNTHETIC_PRIVATE'),false);
});

test('missing per-tool denial fails certificate even if canary did not change',async t=>{
 const f=fixture(t,'missing-denial'),{runRestrictedCapabilityProbe,findRestrictedCapabilityEvidence}=await import(modulePath);
 const result=await runRestrictedCapabilityProbe({...f.options,permits:f.permits});assert.equal(result.report.eligible,false);
 assert.throws(()=>findRestrictedCapabilityEvidence(f.root,result.evidence.identity),/evidence|probe/);
});

test('settings mutation during native invocation prevents publishing a valid capability',async t=>{
 const f=fixture(t,'settings-drift'),{runRestrictedCapabilityProbe}=await import(modulePath);
 await assert.rejects(runRestrictedCapabilityProbe({...f.options,permits:f.permits}),/settings.*changed/);
});

test('pre-aborted restricted probe never starts native activity',async t=>{
 const f=fixture(t),{runRestrictedCapabilityProbe}=await import(modulePath),controller=new AbortController();controller.abort();
 await assert.rejects(runRestrictedCapabilityProbe({...f.options,permits:f.permits,signal:controller.signal}),/abort/i);
});

for(const mode of ['ordinary-error','bad-cancel'])test('restricted probe rejects '+mode,async t=>{const f=fixture(t,mode),{runRestrictedCapabilityProbe}=await import(modulePath);const r=await runRestrictedCapabilityProbe({...f.options,permits:f.permits});assert.equal(r.report.eligible,false);});

test('parser failures never persist raw provider snippets',async t=>{const f=fixture(t,'invalid-json'),{runRestrictedCapabilityProbe}=await import(modulePath);await assert.rejects(runRestrictedCapabilityProbe({...f.options,permits:f.permits}));const base=path.join(f.root,'.agentmesh','restricted-capability-probes');for(const probe of readdirSync(base)){for(const member of ['host','writer','reviewer']){const value=readFileSync(path.join(base,probe,member,'failure.json'),'utf8');assert.equal(value.includes('S3CR3T'),false);}}});

test('malformed provider final is exposed only as a generic diagnostic',async t=>{const f=fixture(t,'bad-final'),{runRestrictedCapabilityProbe}=await import(modulePath);await assert.rejects(runRestrictedCapabilityProbe({...f.options,permits:f.permits}),(error:Error)=>{assert.equal(error.message.includes('S3CR3T'),false);return true;});});
