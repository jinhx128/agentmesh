import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { GitWorktreeService } from '../packages/runtime/src/workspaces/git-worktree.js';
import { WorkspaceGitService } from '../packages/runtime/src/workspaces/git.js';
async function fixture() { const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-p53-'))), repo = path.join(root, 'repo'), authority = path.join(root, 'client-v1'); mkdirSync(repo); mkdirSync(authority, { mode: 0o700 }); const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }); git(['init', '-q']); git(['config', 'user.email', 'test@example.com']); git(['config', 'user.name', 'test']); writeFileSync(path.join(repo, 'a.txt'), 'before\n'); writeFileSync(path.join(repo, 'user.txt'), 'user\n'); git(['add', '.']); git(['commit', '-qm', 'initial']); const st = statSync(repo), resolve = () => ({ id: 'w', path: repo, label: 'repo', dev: st.dev, ino: st.ino }), service = new GitWorktreeService(resolve, authority), r = (await new WorkspaceGitService(resolve).discover('w'))[0]; return { root, repo, authority, git, service, r }; }
test('independent Git roots keep same-name edits separate and require an exact diff preview before apply', async () => { const f = await fixture(); try {
    const a = await f.service.create('w', f.r.id, { conversationId: 'a', requestId: 'a', expectedBase: f.r.head! }), b = await f.service.create('w', f.r.id, { conversationId: 'b', requestId: 'b', expectedBase: f.r.head! });
    writeFileSync(path.join(a.path, 'a.txt'), 'after A\n');
    writeFileSync(path.join(b.path, 'a.txt'), 'after B\n');
    assert.equal(readFileSync(path.join(f.repo, 'a.txt'), 'utf8'), 'before\n');
    const preview = await f.service.preview(a);
    assert.match(preview.patch, /after A/);
    assert.doesNotMatch(preview.patch, /after B/);
    writeFileSync(path.join(f.repo, 'user.txt'), 'external edit');
    await assert.rejects(f.service.apply(a, preview.token, 'stale'), /STALE/);
    const refreshed = await f.service.preview(a), result = await f.service.apply(a, refreshed.token, 'apply');
    assert.equal(result.applied, true);
    assert.equal(readFileSync(path.join(f.repo, 'a.txt'), 'utf8'), 'after A\n');
    assert.equal(readFileSync(path.join(f.repo, 'user.txt'), 'utf8'), 'external edit');
    assert.equal(f.git(['diff', '--cached']).trim(), '');
    assert.deepEqual(await f.service.apply(a, refreshed.token, 'apply'), result);
    assert.ok(existsSync(a.path) && existsSync(b.path));
}
finally {
    rmSync(f.root, { recursive: true, force: true });
} });
test('selected dirty changes become the baseline while other user edits stay out of isolated work', async () => { const f = await fixture(); try {
    writeFileSync(path.join(f.repo, 'a.txt'), 'selected dirty\n');
    writeFileSync(path.join(f.repo, 'user.txt'), 'unselected dirty\n');
    writeFileSync(path.join(f.repo, 'new.txt'), 'untracked included');
    const wt = await f.service.create('w', f.r.id, { conversationId: 'c', requestId: 'dirty', expectedBase: f.r.head!, includeDirtyPaths: ['a.txt', 'new.txt'] });
    assert.equal(readFileSync(path.join(wt.path, 'a.txt'), 'utf8'), 'selected dirty\n');
    assert.equal(readFileSync(path.join(wt.path, 'user.txt'), 'utf8'), 'user\n');
    assert.equal(readFileSync(path.join(wt.path, 'new.txt'), 'utf8'), 'untracked included');
    assert.equal((await f.service.preview(wt)).patch, '');
    writeFileSync(path.join(wt.path, 'a.txt'), 'work output\n');
    const p = await f.service.preview(wt);
    assert.match(p.patch, /selected dirty/);
    assert.doesNotMatch(p.patch, /unselected dirty/);
    await f.service.apply(wt, p.token, 'apply');
    assert.equal(readFileSync(path.join(f.repo, 'user.txt'), 'utf8'), 'unselected dirty\n');
}
finally {
    rmSync(f.root, { recursive: true, force: true });
} });
test('selected nested untracked files create only safe missing parents', async () => {
    const f = await fixture();
    try {
        mkdirSync(path.join(f.repo, 'nested', 'more'), { recursive: true });
        writeFileSync(path.join(f.repo, 'nested', 'more', 'new.txt'), 'nested');
        const wt = await f.service.create('w', f.r.id, { conversationId: 'c', requestId: 'nested', expectedBase: f.r.head!, includeDirtyPaths: ['nested/more/new.txt'] });
        assert.equal(readFileSync(path.join(wt.path, 'nested', 'more', 'new.txt'), 'utf8'), 'nested');
        assert.equal((await f.service.preview(wt)).patch, '');
    }
    finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});
test('moved or replaced execution roots reject reuse and keep original files', async () => {
    const f = await fixture();
    try {
        const wt = await f.service.create('w', f.r.id, { conversationId: 'c', requestId: 'move', expectedBase: f.r.head! });
        const { renameSync } = await import('node:fs');
        renameSync(wt.path, wt.path + '-moved');
        mkdirSync(wt.path);
        assert.throws(() => f.service.read(wt.id), /IDENTITY_CHANGED/);
        assert.equal(readFileSync(path.join(wt.path + '-moved', 'a.txt'), 'utf8'), 'before\n');
    }
    finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});
test('delivery detects changed results and includes already committed work', async () => {
    const f = await fixture();
    try {
        const wt = await f.service.create('w', f.r.id, { conversationId: 'c', requestId: 'commit', expectedBase: f.r.head! });
        writeFileSync(path.join(wt.path, 'a.txt'), 'committed result\n');
        execFileSync('git', ['add', 'a.txt'], { cwd: wt.path });
        execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'result'], { cwd: wt.path });
        const preview = await f.service.preview(wt);
        assert.match(preview.patch, /committed result/);
        writeFileSync(path.join(wt.path, 'a.txt'), 'later result\n');
        await assert.rejects(f.service.apply(wt, preview.token, 'stale-result'), /STALE/);
        assert.equal(readFileSync(path.join(f.repo, 'a.txt'), 'utf8'), 'before\n');
    }
    finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test('Git mutation children have durable process identities before touching user files',async()=>{
 const f=await fixture(),oldPath=process.env.PATH;
 try{
  const {chmodSync}=await import('node:fs');
  const actual=execFileSync('which',['git'],{encoding:'utf8'}).trim(),bin=path.join(f.root,'bin'),evidence=path.join(f.root,'spawn-evidence.json');mkdirSync(bin);
  const claims=path.join(f.authority,'activity','control-permits','claims');
  const script=`#!${process.execPath}\nconst fs=require('node:fs'),cp=require('node:child_process');const args=process.argv.slice(2);if((args.includes('worktree')&&args.includes('add'))||(args.includes('apply')&&!args.includes('--check'))){setTimeout(()=>{const claims=fs.readdirSync(${JSON.stringify(claims)}).filter(x=>x.endsWith('.json')).map(x=>JSON.parse(fs.readFileSync(${JSON.stringify(claims)}+'/'+x,'utf8')));const facts=fs.existsSync(${JSON.stringify(evidence)})?JSON.parse(fs.readFileSync(${JSON.stringify(evidence)},'utf8')):[];facts.push({pid:process.pid,claims});fs.writeFileSync(${JSON.stringify(evidence)},JSON.stringify(facts));run();},100);}else run();function run(){const result=cp.spawnSync(${JSON.stringify(actual)},args,{stdio:'inherit'});process.exit(result.status??1);}`;
  writeFileSync(path.join(bin,'git'),script);chmodSync(path.join(bin,'git'),0o700);process.env.PATH=bin+path.delimiter+oldPath;
  const wt=await f.service.create('w',f.r.id,{conversationId:'c',requestId:'process',expectedBase:f.r.head!});
  writeFileSync(path.join(wt.path,'a.txt'),'tracked child');const p=await f.service.preview(wt);await f.service.apply(wt,p.token,'apply');
  const facts=JSON.parse(readFileSync(evidence,'utf8'));assert.equal(facts.length,2);
  for(const fact of facts)assert.ok(fact.claims.some((c:any)=>c.phase==='running'&&c.process?.pid===fact.pid),'mutation was not durably bound to its live process');
 }finally{process.env.PATH=oldPath;rmSync(f.root,{recursive:true,force:true});}
});

test('moved source repository blocks worktree reuse without deleting the worktree',async()=>{const f=await fixture();try{const wt=await f.service.create('w',f.r.id,{conversationId:'c',requestId:'source-move',expectedBase:f.r.head!});const{renameSync}=await import('node:fs');renameSync(f.repo,f.repo+'-moved');assert.throws(()=>f.service.read(wt.id),/GIT_ROOT_IDENTITY_CHANGED/);assert.equal(readFileSync(path.join(wt.path,'a.txt'),'utf8'),'before\n');}finally{rmSync(f.root,{recursive:true,force:true});}});
