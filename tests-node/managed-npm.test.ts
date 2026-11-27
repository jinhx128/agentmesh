import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { installWorkspaceDependencies } from '../packages/runtime/src/workspaces/managed-npm.js';

function tar(files: Record<string, string>) {
  const chunks: Buffer[] = [];
  for (const [file, string] of Object.entries(files)) {
    const content = Buffer.from(string), header = Buffer.alloc(512);
    header.write(file); header.write('0000644\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116);
    header.write(content.length.toString(8).padStart(11, '0') + '\0', 124); header.write('00000000000\0', 136);
    header.fill(32, 148, 156); header.write('0', 156); header.write('ustar\0', 257); header.write('00', 263);
    header.write(header.reduce((total, n) => total + n, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    chunks.push(header, content, Buffer.alloc((512 - content.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]));
}
async function fixture(t: TestContext, scripts?: Record<string, string>) {
  const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-managed-npm-'))), root = path.join(tmp, 'project'); mkdirSync(root);
  const archive = tar({ 'package/package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', scripts }), 'package/index.js': 'module.exports = 42;\n' });
  const requests: string[] = [];
  let redirect: string | undefined;
  const server = createServer((req, res) => { requests.push(req.url!); if (redirect) { res.writeHead(302, { location: redirect }); res.end(); } else { res.end(archive); } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); rmSync(tmp, { force: true, recursive: true }); });
  const origin = `http://127.0.0.1:${(server.address() as {port: number}).port}`, resolved = origin + '/fixture/-/fixture-1.0.0.tgz';
  const deps = { fixture: '1.0.0' }; const manifest = { name: 'app', version: '1.0.0', dependencies: deps };
  const lock = { lockfileVersion: 3, packages: { '': manifest, 'node_modules/fixture': { version: '1.0.0', resolved, integrity: 'sha512-' + createHash('sha512').update(archive).digest('base64') } } };
  const save = () => { writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest)); writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify(lock)); }; save();
  const run = (mode: 'workspace-write' | 'full-access' | 'read-only' = 'workspace-write', trustedOrigins: string[] = [origin]) => installWorkspaceDependencies({ root, mode, trustedOrigins });
  return { tmp, root, origin, lock, save, run, requests, redirect: (url: string) => { redirect = url; } };
}

test('authenticated sources, read-only and existing symlinks are checked before the first download', async t => {
  const f = await fixture(t);
  assert.equal((await f.run('read-only')).code, 'NPM_WRITE_PERMISSION_REQUIRED');
  for (const mode of ['workspace-write', 'full-access'] as const) { const denied = await f.run(mode, []); assert.equal(denied.code, 'NPM_ORIGIN_APPROVAL_REQUIRED'); assert.equal(denied.origin, f.origin); }
  symlinkSync(f.tmp, path.join(f.root, 'node_modules'));
  assert.equal((await f.run()).code, 'NPM_MODULES_PATH_UNSAFE'); assert.equal(f.requests.length, 0);
});

test('real npm installs a verified archive from a trusted HTTP registry offline and the isolated project passes its test', { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t); writeFileSync(path.join(f.root, 'case.test.cjs'), "require('node:assert/strict').equal(require('fixture'), 42);");
  for (const mode of ['workspace-write', 'full-access'] as const) {
    assert.deepEqual(await f.run(mode), { status: 'installed', packages: 1 });
    assert.match(execFileSync(process.execPath, ['--test', 'case.test.cjs'], { cwd: f.root, encoding: 'utf8', env: {} }), /pass 1/);
  }
  assert.deepEqual(f.requests, ['/fixture/-/fixture-1.0.0.tgz', '/fixture/-/fixture-1.0.0.tgz']);
});

test('untrusted redirects and integrity failures retain existing dependencies', { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t); const modules = path.join(f.root, 'node_modules'); mkdirSync(modules); writeFileSync(path.join(modules, 'previous'), 'preserved');
  f.lock.packages['node_modules/fixture'].integrity = 'sha512-' + Buffer.alloc(64).toString('base64'); f.save();
  assert.equal((await f.run()).code, 'NPM_INTEGRITY_MISMATCH');
  f.redirect('https://unapproved.example.invalid/fixture-1.0.0.tgz');
  const blocked = await f.run(); assert.equal(blocked.code, 'NPM_ORIGIN_APPROVAL_REQUIRED'); assert.equal(blocked.origin, 'https://unapproved.example.invalid');
  assert.equal(readFileSync(path.join(modules, 'previous'), 'utf8'), 'preserved');
});

test('lifecycle is reported for the exact package without executing it or discarding installed files', { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t, { postinstall: 'node -e "require(\'node:fs\').writeFileSync(\'ran\',\'true\')"' });
  const result = await f.run(); assert.deepEqual(result, { status: 'manual', code: 'NPM_LIFECYCLE_MANUAL', packages: 1, packageName: 'fixture', detail: 'postinstall' });
  assert.ok(existsSync(path.join(f.root, 'node_modules', 'fixture', 'index.js'))); assert.ok(!existsSync(path.join(f.root, 'node_modules', 'fixture', 'ran')));
});

test('repository configuration cannot approve a new source or inject npm options', async t => {
  const f = await fixture(t); const config = path.join(f.root, '.npmrc');
  writeFileSync(config, 'registry=https://new.example.invalid\n');
  const prompted = await f.run(); assert.equal(prompted.code, 'NPM_ORIGIN_APPROVAL_REQUIRED'); assert.equal(prompted.origin, 'https://new.example.invalid');
  writeFileSync(config, 'script-shell=unexpected\n');
  assert.equal((await f.run()).code, 'NPM_PROJECT_CONFIG_MANUAL'); assert.deepEqual(f.requests, []);
});
