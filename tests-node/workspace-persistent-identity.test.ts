import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConversationStorage } from '../packages/runtime/src/conversations/storage.js';
import { WorkspaceFileService } from '../packages/runtime/src/workspaces/files.js';
import { WorkspaceGitService } from '../packages/runtime/src/workspaces/git.js';
import { RoomMemberSessionStore } from '../packages/runtime/src/member-sessions/member-session.js';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-persistent-identity-'))), workspace = path.join(root, 'project');
  mkdirSync(workspace); writeFileSync(path.join(workspace, 'hello.txt'), 'hello');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, workspace };
}
function volumeId(directory: string) {
  const device = execFileSync('/bin/df', ['-P', directory], { encoding: 'utf8' }).trim().split('\n')[1].trim().split(/\s+/)[0];
  const xml = execFileSync('/usr/sbin/diskutil', ['info', '-plist', device], { encoding: 'utf8' });
  const id = /<key>VolumeUUID<\/key>\s*<string>([^<]+)<\/string>/.exec(xml)?.[1];
  assert.ok(id, 'fixture needs a persistent volume UUID'); return id;
}
const darwin = { skip: process.platform !== 'darwin' };

test('same volume and directory remain usable when the mount device number changes', darwin, async t => {
  const { root, workspace } = fixture(t), stat = lstatSync(workspace);
  const entry: any = { id: 'w', path: workspace, label: 'project', dev: stat.dev + 2, ino: stat.ino, volumeId: volumeId(workspace), birthtimeMs: stat.birthtimeMs };
  assert.deepEqual(new WorkspaceFileService(() => entry).list('w').map(e => e.name), ['hello.txt']);
  assert.equal(new WorkspaceGitService(() => entry).workspace('w').path, workspace);
  const store = new ConversationStorage({ root: path.join(root, 'client') });
  await store.initialize();
  writeFileSync(path.join(root, 'client', 'call-run-index.json'), JSON.stringify({ schemaVersion: 1, entries: [], workspaces: [entry] }), { mode: 0o600 });
  assert.equal((await store.openWorkspace(workspace)).id, 'w', 'reopening preserves workspace identity');
});

test('a different volume is rejected even when its device number and inode happen to match', darwin, t => {
  const { workspace } = fixture(t), stat = lstatSync(workspace);
  const entry: any = { id: 'w', path: workspace, label: 'project', dev: stat.dev, ino: stat.ino, volumeId: '00000000-0000-0000-0000-000000000000', birthtimeMs: stat.birthtimeMs };
  assert.throws(() => new WorkspaceFileService(() => entry).list('w'), /WORKSPACE_IDENTITY_CHANGED/);
  assert.throws(() => new WorkspaceGitService(() => entry).workspace('w'), /WORKSPACE_IDENTITY_CHANGED/);
});

test('legacy identities still require exact device and inode matches', t => {
  const { workspace } = fixture(t), stat = lstatSync(workspace);
  const entry = { id: 'w', path: workspace, label: 'project', dev: stat.dev + 2, ino: stat.ino };
  assert.throws(() => new WorkspaceFileService(() => entry).list('w'), /WORKSPACE_IDENTITY_CHANGED/);
});

test('replacement directories, changed birth times and symlinks cannot reuse a workspace', darwin, t => {
  const { workspace } = fixture(t), stat = lstatSync(workspace);
  const entry: any = { id: 'w', path: workspace, label: 'project', dev: stat.dev, ino: stat.ino, volumeId: volumeId(workspace), birthtimeMs: stat.birthtimeMs + 1 };
  assert.throws(() => new WorkspaceFileService(() => entry).list('w'), /WORKSPACE_IDENTITY_CHANGED/);
  entry.birthtimeMs = stat.birthtimeMs;
  renameSync(workspace, workspace + '-old'); mkdirSync(workspace);
  assert.throws(() => new WorkspaceFileService(() => entry).list('w'), /WORKSPACE_IDENTITY_CHANGED/);
  rmSync(workspace, { recursive: true }); symlinkSync(workspace + '-old', workspace);
  assert.throws(() => new WorkspaceFileService(() => entry).list('w'), /WORKSPACE_IDENTITY_CHANGED/);
});

test('native member sessions resume the same identity after device renumbering and retain pending fences', darwin, async t => {
  const { root, workspace } = fixture(t), directory = path.join(root, 'sessions'); mkdirSync(directory, { mode: 0o700 });
  const store = new RoomMemberSessionStore(workspace, { directory }), binding = await store.open('room', 'member', 'agent', false);
  await store.settle(await store.claim(binding, 'first', 'profile'), 'ready');
  const file = path.join(binding.directory, 'binding.json'), record = JSON.parse(readFileSync(file, 'utf8')), stat = lstatSync(binding.cwd);
  record.cwdIdentity = { dev: stat.dev + 2, ino: stat.ino, volumeId: volumeId(binding.cwd), birthtimeMs: stat.birthtimeMs };
  writeFileSync(file, JSON.stringify(record));
  const reopened = await store.open('room', 'member', 'agent', true);
  assert.equal(reopened.sessionId, binding.sessionId); assert.equal(reopened.epoch, binding.epoch);
  const claim = await store.claim(reopened, 'second', 'profile'); assert.equal(claim.mode, 'resume');
  await assert.rejects(store.open('room', 'member', 'agent', true), /未确认|阻塞/);
  await store.settle(claim, 'ready');
});

test('only explicit confirmation of the registered legacy directory restores its files and identity', darwin, async t => {
  const { root, workspace } = fixture(t), clientRoot = path.join(root, 'client'), store = new ConversationStorage({ root: clientRoot });
  const original = await store.openWorkspace(workspace), indexPath = path.join(clientRoot, 'call-run-index.json');
  const index = JSON.parse(readFileSync(indexPath, 'utf8')), legacy = index.workspaces[0];
  delete legacy.volumeId; delete legacy.birthtimeMs; legacy.dev += 2;
  const persist = () => writeFileSync(indexPath, JSON.stringify(index)); persist();
  const other = path.join(root, 'other'); mkdirSync(other);
  await assert.rejects(store.openWorkspace(workspace), /WORKSPACE_IDENTITY_CHANGED/);
  await assert.rejects(store.openWorkspace(other, original.id), /WORKSPACE_RECONFIRM_MISMATCH/);
  await assert.rejects(store.openWorkspace(workspace, 'wrong'), /WORKSPACE_RECONFIRM_MISMATCH/);
  legacy.ino++; persist(); await assert.rejects(store.openWorkspace(workspace, original.id), /WORKSPACE_RECONFIRM_MISMATCH/);
  legacy.ino--; legacy.volumeId = '00000000-0000-0000-0000-000000000000'; legacy.birthtimeMs = original.birthtimeMs; persist();
  await assert.rejects(store.openWorkspace(workspace, original.id), /WORKSPACE_RECONFIRM_MISMATCH/);
  delete legacy.volumeId; delete legacy.birthtimeMs; persist();
  const repaired = await store.openWorkspace(workspace, original.id);
  assert.equal(repaired.id, original.id); assert.equal(repaired.volumeId, original.volumeId);
  assert.deepEqual(new WorkspaceFileService(() => repaired).list(original.id).map(f => f.name), ['hello.txt']);
  assert.deepEqual(await store.openWorkspace(workspace, original.id), repaired);
  assert.equal(store.listClientWorkspaces().length, 1);
});
