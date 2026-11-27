import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, realpathSync, readFileSync, symlinkSync, writeFileSync, rmSync, linkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceFileService } from '../packages/runtime/src/workspaces/files.js';
import { readDirectoryIdentity } from '../packages/runtime/src/workspaces/identity.js';

test('all modes read project B, only full can write B; symlinks, hard links and private history do not widen access', t => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-permission-files-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const [a,b,state] = ['project-a','project-b','authority'].map(dir => path.join(base,dir));
  for (const dir of [a,b,state]) mkdirSync(dir);
  const external = path.join(b,'notes.txt'), secret = path.join(state,'messages.json');
  writeFileSync(external,'notes'); writeFileSync(secret,'private'); symlinkSync(external,path.join(a,'reference')); symlinkSync(state,path.join(a,'history')); linkSync(secret,path.join(b,'ordinary.txt'));
  const workspace = { id: 'a', path: a, label: 'a', ...readDirectoryIdentity(a) };
  for (const mode of ['read-only','workspace-write','full-access'] as const) {
    const files = new WorkspaceFileService(() => workspace, [state], mode);
    assert.equal(files.read('a',external).bytes.toString(),'notes'); assert.equal(files.read('a','reference').bytes.toString(),'notes');
    for (const target of [secret,'history/messages.json', path.join(b,'ordinary.txt')]) assert.throws(() => files.read('a',target));
    assert.throws(() => files.write('a','history/new.json','x',null));
    if (mode === 'read-only') assert.throws(() => files.write('a','local','x',null), /DENIED/);
    else files.write('a','local-'+mode,'x',null);
    const out = path.join(b, 'result');
    if (mode !== 'full-access') { assert.throws(() => files.write('a',out,'x',null), /DENIED/); assert.throws(() => files.delete('a','reference','hash'), /DENIED/); }
    else { const w = files.write('a',out,'x',null); assert.equal(readFileSync(out,'utf8'),'x'); files.delete('a',out,w.hash); }
  }
});

test('choosing a directory inside a provider store never makes its contents ordinary', t => {
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-private-root-')));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, '.claude', 'projects', 'private');
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, 'session.json'), 'private');
  const workspace = { id: 'w', label: 'w', path: root, ...readDirectoryIdentity(root) };
  for (const mode of ['read-only', 'workspace-write', 'full-access'] as const) {
    const files = new WorkspaceFileService(() => workspace, [], mode);
    assert.throws(() => files.read('w', 'session.json'), /FILE_PATH_DENIED/);
    assert.throws(() => files.list('w'), /FILE_PATH_DENIED/);
  }
});
