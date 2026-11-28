import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { boundedProviderLaunch } from '../packages/runtime/src/conversations/native-boundary.js';
import { runManagedCommand, type ManagedCommandInput } from '../packages/runtime/src/workspaces/managed-command.js';

const darwin = {skip: process.platform !== 'darwin'};
function fixture(t: {after: (callback: () => void) => void}) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(),'am-command-test-')));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const [root,b,authority,state] = ['a','b','authority','state'].map(n=>path.join(dir,n));
  for (const p of [root,b,authority,state]) mkdirSync(p,{mode:0o700});
  return {root,b,authority,state};
}

test('the provider and its children see their own native state, never a sibling history or user workspace',darwin,t=>{
  const {root,b,authority,state}=fixture(t);
  writeFileSync(path.join(authority,'history'),'hidden');writeFileSync(path.join(root,'code'),'code');
  const go=(script:string,...args:string[])=>{
    const launch=boundedProviderLaunch({toolId:'claude-code-cli',contract:'claude-safe-mode-2.1.319-v1',command:'/bin/bash',
      args:['-c',script,'probe',...args],cwd:b,state,env:{},sourceEnv:{}});
    return spawnSync(launch.command,launch.args,{cwd:b,env:launch.env,encoding:'utf8'});
  };
  const write=go('printf %s saved > "$1"',path.join(state,'own'));assert.equal(write.status,0,write.stderr);
  for(const privateFile of [path.join(authority,'history'),path.join(root,'code')]) {
    assert.notEqual(go('/bin/bash -c \'read -r value < "$1"\' child "$1"',privateFile).status,0);
    assert.notEqual(go('/bin/bash -c \'printf bad > "$1"\' child "$1"',privateFile).status,0);
  }
  assert.equal(readFileSync(path.join(authority,'history'),'utf8'),'hidden');
  assert.equal(readFileSync(path.join(state,'own'),'utf8'),'saved');
  assert.throws(()=>boundedProviderLaunch({toolId:'codex-cli',contract:'unverified',command:'/bin/sh',args:[],cwd:b,state,env:{}}),/UNAVAILABLE/);
});

test('same command reads project B through managed input and writes A or B according to the frozen mode',darwin,async t=>{
  const {root,b,authority}=fixture(t), original=path.join(b,'reference'); writeFileSync(original,'external reference\n');
  const common = {root,command:'/bin/cat',args:[],stdinPath:original,protectedPaths:[authority]};
  for (const mode of ['read-only','workspace-write','full-access'] as const) {
    const read=await runManagedCommand({...common,mode}); assert.equal(read.stdout,'external reference\n');
    for (const [dir,allowed] of [[root,mode!=='read-only'],[b,mode==='full-access']] as const) {
      const stdoutPath=path.join(dir,mode+'-out'); const action=runManagedCommand({...common,mode,stdoutPath});
      if(!allowed) {await assert.rejects(action,/SCOPE_DENIED/);assert.equal(existsSync(stdoutPath),false);}
      else { const result=await action;assert.equal(result.exitCode,0,result.stderr);assert.equal(readFileSync(stdoutPath,'utf8'),read.stdout); }
    }
  }
});

test('command children cannot read aliases or secrets, inherit credentials, use sockets or mutate a real external file',darwin,async t=>{
  const {root,b,authority}=fixture(t), privateFile=path.join(authority,'history'), external=path.join(b,'target');
  writeFileSync(privateFile,'other member');writeFileSync(external,'external');linkSync(privateFile,path.join(root,'alias'));symlinkSync(external,path.join(root,'linked'));
  const script = `const fs=require('fs'), net=require('net');if(process.env.AGENTMESH_TEST_SECRET) process.exit(10);
    for(const p of process.argv.slice(1)) {try{fs.readFileSync(p);process.exit(11)}catch{}}
    require('child_process').execFileSync('/bin/sh',['-c','! (echo bad > "$1")','child',process.argv.at(-1)],{stdio:'ignore'});
    const socket=net.connect(1,'127.0.0.1');socket.on('error',e=>{if(e.code!=='EPERM'&&e.code!=='EACCES')process.exit(12)});`;
  const probe:ManagedCommandInput={root,mode:'full-access',command:'node',args:['-e',script,'alias','linked',privateFile,external],protectedPaths:[authority]};
  const before=process.env.AGENTMESH_TEST_SECRET; process.env.AGENTMESH_TEST_SECRET='test-only';
  try {const result=await runManagedCommand(probe); assert.equal(result.exitCode,0,result.stderr);}
  finally {if(before===undefined) delete process.env.AGENTMESH_TEST_SECRET; else process.env.AGENTMESH_TEST_SECRET=before;}
  assert.equal(readFileSync(external,'utf8'),'external'); assert.equal(readFileSync(privateFile,'utf8'),'other member');
});

test('successful npm test publishes ordinary source changes and build artifacts; read-only and unsuccessful commands publish nothing',darwin,async t=>{
  const {root}=fixture(t);
  writeFileSync(path.join(root,'package.json'),JSON.stringify({scripts:{test:'node build.cjs'}}));
  writeFileSync(path.join(root,'build.cjs'),`const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/result','built')`);
  const base={root,command:'npm',args:['test'],protectedPaths:[]};
  const read=await runManagedCommand({...base,mode:'read-only'});assert.notEqual(read.exitCode,0);assert.equal(existsSync(path.join(root,'dist')),false);
  const build=await runManagedCommand({...base,mode:'workspace-write'});assert.equal(build.exitCode,0,build.stderr);assert.deepEqual(build.published,['dist/result']);
  assert.equal(readFileSync(path.join(root,'dist/result'),'utf8'),'built');
  const timed=await runManagedCommand({...base,mode:'full-access',command:'/bin/sh',args:['-c','echo no > partial; sleep 5'],timeoutMs:200});
  assert.equal(timed.timedOut,true);assert.equal(existsSync(path.join(root,'partial')),false);
});

test('terminal cwd selects B or a subdirectory while the real permission root remains A', darwin, async t => {
  const {root, b, authority} = fixture(t);
  const sub = path.join(root, 'sub');
  mkdirSync(sub);
  writeFileSync(path.join(sub, 'source'), 'nested');
  writeFileSync(path.join(b, 'source'), 'external');
  for (const cwdPath of ['sub', b]) {
    const destination = path.resolve(root, cwdPath);
    for (const mode of ['read-only', 'workspace-write', 'full-access'] as const) {
      const base = {root, mode, cwdPath, protectedPaths: [authority], command: '/bin/sh'};
      const read = await runManagedCommand({...base, args: ['-c', 'cat source']});
      assert.equal(read.exitCode, 0, read.stderr);
      assert.equal(read.stdout, cwdPath === b ? 'external' : 'nested');
      const write = await runManagedCommand({...base, args: ['-c', 'cat source > result']});
      const allowed = mode === 'full-access' || mode === 'workspace-write' && cwdPath !== b;
      const resultPath = path.join(destination, 'result');
      assert.equal(existsSync(resultPath), allowed);
      if (allowed) {
        assert.equal(readFileSync(resultPath, 'utf8'), read.stdout);
        assert.deepEqual(write.published, [cwdPath === b ? resultPath : 'sub/result']);
        rmSync(resultPath);
      } else assert.ok(write.exitCode !== 0 || 'error' in write);
    }
  }
  assert.equal(existsSync(path.join(root, 'result')), false);
});

test('a regular file replaced by a link stays intact and the unsupported change is reported', darwin, async t => {
  const {root} = fixture(t);
  writeFileSync(path.join(root, 'original'), 'keep');
  writeFileSync(path.join(root, 'other'), 'other');
  const result = await runManagedCommand({root, mode: 'workspace-write', protectedPaths: [], command: '/bin/sh', args: ['-c', 'rm original && ln -s other original']});
  assert.equal(readFileSync(path.join(root, 'original'), 'utf8'), 'keep');
  assert.ok(result.exitCode !== 0 || 'error' in result);
  assert.deepEqual(result.published, []);
});

test('partial publication carries confirmed paths for reconciliation after a later conflict', darwin, async t => {
  const {root} = fixture(t);
  writeFileSync(path.join(root, 'report'), 'original');
  const run = runManagedCommand({root, mode: 'workspace-write', command: '/bin/sh', args: ['-c', 'mkdir build && echo updated > build/output'], protectedPaths: [], stdoutPath: 'report', expectedHash: null});
  await assert.rejects(run, (error: Error & {result?: {published: string[]; publishedDirectories: string[]; failedPath?: string}}) => {
    assert.match(error.message, /OUTCOME_UNKNOWN$/);
    assert.deepEqual(error.result?.published, ['build/output']);
    assert.deepEqual(error.result?.publishedDirectories, ['build']);
    assert.equal(error.result?.failedPath, 'report');
    return true;
  });
  assert.equal(readFileSync(path.join(root, 'report'), 'utf8'), 'original');
  assert.equal(readFileSync(path.join(root, 'build/output'), 'utf8'), 'updated\n');
});

test('only a live provider can connect to the macOS DNS resolver socket', darwin, t => {
  const { b, state } = fixture(t);
  const probe = (metadataOnly: boolean) => {
    const launch = boundedProviderLaunch({ toolId: 'opencode-cli', contract: 'opencode-instructions-2.2.6-v1',
      command: '/usr/bin/nc', args: ['-U', '-w', '1', '/private/var/run/mDNSResponder'], cwd: b, state, env: {}, metadataOnly });
    return spawnSync(launch.command, launch.args, {cwd:b, env:launch.env, input:'', encoding:'utf8', timeout:3000});
  };
  const live = probe(false);
  assert.equal(live.status, 0, live.stderr);
  assert.notEqual(probe(true).status, 0);
});
