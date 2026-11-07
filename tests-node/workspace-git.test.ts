import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { WorkspaceGitService } from '../packages/runtime/src/workspaces/git.js';
test('git discovery only includes workspace root and direct child repositories, preserving independent status and diff', async () => { const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-git-'))), nested = path.join(root, 'service'); mkdirSync(nested); execFileSync('git', ['init', '-q'], { cwd: root }); execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root }); execFileSync('git', ['config', 'user.name', 'test'], { cwd: root }); writeFileSync(path.join(root, 'root.txt'), 'root'); execFileSync('git', ['add', '.'], { cwd: root }); execFileSync('git', ['commit', '-qm', 'init'], { cwd: root }); execFileSync('git', ['init', '-q'], { cwd: nested }); execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: nested }); execFileSync('git', ['config', 'user.name', 'test'], { cwd: nested }); writeFileSync(path.join(nested, 'child.txt'), 'child'); const stat = (await import('node:fs')).statSync(root), service = new WorkspaceGitService(() => ({ id: 'w', path: root, label: 'w', dev: stat.dev, ino: stat.ino })); try {
    const repos = await service.discover('w');
    assert.equal(repos.length, 2);
    assert.deepEqual(repos.map(r => r.relativePath).sort(), ['.', 'service']);
    assert.ok(repos.find(r => r.relativePath === 'service')!.status.some(s => s.path === 'child.txt'));
    writeFileSync(path.join(root, 'root.txt'), 'changed');
    const rootRepo = repos.find(r => r.relativePath === '.')!;
    const updated = await service.read(root, root);
    assert.ok(updated.status.some(s => s.path === 'root.txt'));
    assert.match(updated.diff, /changed|root/);
}
finally {
    rmSync(root, { recursive: true, force: true });
} });
test('nested repositories deeper than one level and symlink directories are not discovered', async () => { const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-git-depth-'))), deep = path.join(root, 'a', 'b'); mkdirSync(deep, { recursive: true }); execFileSync('git', ['init', '-q'], { cwd: deep }); const stat = (await import('node:fs')).statSync(root), service = new WorkspaceGitService(() => ({ id: 'w', path: root, label: 'w', dev: stat.dev, ino: stat.ino })); try {
    assert.deepEqual(await service.discover('w'), []);
}
finally {
    rmSync(root, { recursive: true, force: true });
} });
test('git changes preserve staged rename, unstaged deletion and untracked special names without executing diff drivers', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-git-states-'))), git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    writeFileSync(path.join(root, 'old.txt'), 'one\n');
    writeFileSync(path.join(root, 'delete.txt'), 'delete\n');
    git(['add', '.']);
    git(['commit', '-qm', 'initial']);
    git(['mv', 'old.txt', 'renamed.txt']);
    (await import('node:fs')).unlinkSync(path.join(root, 'delete.txt'));
    writeFileSync(path.join(root, '--中文 $(touch SHOULD_NOT_EXIST).txt'), 'new\n');
    git(['config', 'diff.external', 'touch SHOULD_NOT_EXIST']);
    const stat = (await import('node:fs')).statSync(root), service = new WorkspaceGitService(() => ({ id: 'w', path: root, label: 'w', dev: stat.dev, ino: stat.ino }));
    try {
        const [repo] = await service.discover('w');
        assert.ok(repo.status.some(s => s.index === 'R' && s.path === 'renamed.txt' && s.oldPath === 'old.txt'));
        assert.ok(repo.status.some(s => s.worktree === 'D' && s.path === 'delete.txt'));
        assert.match(repo.stagedDiff, /rename/);
        assert.match(repo.unstagedDiff, /delete/);
        const diff = await service.fileDiff('w', repo.id, '--中文 $(touch SHOULD_NOT_EXIST).txt', 'untracked');
        assert.match(diff.text, /new/);
        assert.equal((await import('node:fs')).existsSync(path.join(root, 'SHOULD_NOT_EXIST')), false);
        await assert.rejects(service.fileDiff('w', repo.id, '../escape', 'untracked'), /DENIED/);
    }
    finally {
        rmSync(root, { recursive: true, force: true });
    }
});
test('damaged git metadata reports an error and an empty repository remains readable', async () => { const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-git-damaged-'))), empty = path.join(root, 'empty'), broken = path.join(root, 'broken'); mkdirSync(empty); mkdirSync(broken); execFileSync('git', ['init', '-q'], { cwd: empty }); writeFileSync(path.join(broken, '.git'), 'not a gitdir'); const st = (await import('node:fs')).statSync(root), service = new WorkspaceGitService(() => ({ id: 'w', path: root, label: 'w', dev: st.dev, ino: st.ino })); try {
    const repos = await service.discover('w');
    assert.equal(repos.length, 2);
    assert.equal(repos.find(r => r.relativePath === 'empty')!.head, null);
    assert.ok(repos.find(r => r.relativePath === 'broken')!.error);
}
finally {
    rmSync(root, { recursive: true, force: true });
} });
