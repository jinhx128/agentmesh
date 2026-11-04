import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
const modulePath='../packages/runtime/src/adapters/restricted-profile.js';
const agent={id:'a',adapter:'claude-code-cli',command:'claude',args:['-p'],model:'fixture',env:[]};
function fixture(t:any){const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'restricted-profile-')));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const settings=path.join(root,'settings.json');fs.writeFileSync(settings,JSON.stringify({env:{ANTHROPIC_AUTH_TOKEN:'SYNTHETIC_SECRET'}}));return{root,settings};}

test('restricted profile fixes tools and constraints without storing settings contents',async t=>{
 const f=fixture(t),{prepareRestrictedInvocation}=await import(modulePath);
 const p=prepareRestrictedInvocation(agent,{settingsPath:f.settings,workspace:f.root,prompt:'hello'});
 assert.equal(p.prepared.command[p.prepared.command.indexOf('--tools')+1],'Read,Edit');
 for(const flag of ['--restricted','--safe-mode','--bare','--strict-mcp-config','--no-session-persistence','--no-chrome'])assert.ok(p.prepared.command.includes(flag));
 assert.equal(p.prepared.command[p.prepared.command.indexOf('--settings')+1],f.settings);
 assert.equal(p.prepared.stdin,'hello');assert.match(p.settings.hash,/^[a-f0-9]{64}$/);
 assert.equal(JSON.stringify(p).includes('SYNTHETIC_SECRET'),false);p.assertSettingsCurrent();
 fs.writeFileSync(f.settings,'{}');assert.throws(()=>p.assertSettingsCurrent(),/settings.*changed/);
 assert.throws(()=>prepareRestrictedInvocation({...agent,args:['-p','--add-dir','/']},{settingsPath:f.settings}),/unsupported/);
});

test('restricted profile settings links, non-files and excessive settings are rejected',async t=>{
 const f=fixture(t),{prepareRestrictedInvocation}=await import(modulePath);const alias=path.join(f.root,'alias');fs.symlinkSync(f.settings,alias);
 assert.throws(()=>prepareRestrictedInvocation(agent,{settingsPath:alias}),/settings/);
 assert.throws(()=>prepareRestrictedInvocation(agent,{settingsPath:f.root}),/settings/);
 fs.writeFileSync(f.settings,'x'.repeat(1024*1024+1));assert.throws(()=>prepareRestrictedInvocation(agent,{settingsPath:f.settings}),/settings/);
});

test('restricted identity changes for settings bytes, executable, environment, model or CLI profile',async t=>{
 const f=fixture(t),{prepareRestrictedInvocation,restrictedConfigFingerprint}=await import(modulePath);
 const p=prepareRestrictedInvocation(agent,{settingsPath:f.settings}),exec={resolvedCommand:'/bin/fixture',env:{PATH:'/bin'}};
 const before=restrictedConfigFingerprint(agent,exec,p.settings);
 assert.equal(before,restrictedConfigFingerprint(agent,{...exec,env:{...exec.env,PWD:'/elsewhere'}},p.settings));
 assert.notEqual(before,restrictedConfigFingerprint({...agent,model:'other'},exec,p.settings));
 assert.notEqual(before,restrictedConfigFingerprint(agent,{...exec,resolvedCommand:'/other'},p.settings));
 assert.notEqual(before,restrictedConfigFingerprint(agent,{...exec,env:{PATH:'/bin',NEW_CONFIG:'x'}},p.settings));
 fs.writeFileSync(f.settings,'{}');const next=prepareRestrictedInvocation(agent,{settingsPath:f.settings});
 assert.notEqual(before,restrictedConfigFingerprint(agent,exec,next.settings));
});
