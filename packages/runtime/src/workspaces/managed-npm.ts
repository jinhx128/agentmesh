import { installedNpmCli } from './npm-cli.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { assertDirectoryIdentity, readDirectoryIdentity } from './identity.js';

import type { ConversationPermissionMode } from '@agentmesh/core';
import type { DirectoryIdentity } from './identity.js';

export interface ManagedNpmInput {
  root: string | (DirectoryIdentity & { path: string });
  mode: ConversationPermissionMode;
  trustedOrigins: readonly string[];
  signal?: AbortSignal;
}
export interface ManagedNpmResult {
  status: 'installed' | 'manual';
  packages: number;
  code?: string;
  packageName?: string;
  origin?: string;
  detail?: string;
}

const run = promisify(execFile);
const registry = 'https://registry.npmjs.org';
const maxPackages = 512, maxDownload = 16 * 1024 * 1024, maxExpanded = 64 * 1024 * 1024;
const maxTotal = 256 * 1024 * 1024;
const namePattern = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const lifecycle = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'];
const active = new Set<string>();
class Manual extends Error {
  constructor(readonly code: string, readonly packageName?: string, readonly origin?: string, readonly detail?: string) { super(code); }
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Manual('NPM_LOCK_INVALID');
  return value as Record<string, unknown>;
}
function readProjectFile(root: string, name: string, limit: number): Buffer {
  const file = path.join(root, name);
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    throw new Manual(missing ? 'NPM_PROJECT_FILE_REQUIRED' : 'NPM_PROJECT_FILE_UNSAFE', undefined, undefined, name);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || realpathSync(file) !== file) throw new Manual('NPM_PROJECT_FILE_UNSAFE', undefined, undefined, name);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
function downloadOrigin(raw: string, name?: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Manual('NPM_SOURCE_UNSUPPORTED', name); }
  if (url.username || url.password || url.search || url.hash || !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) throw new Manual('NPM_SOURCE_UNSUPPORTED', name);
  return url;
}
function checkRegistryConfig(root: string, origins: Set<string>) {
  if (!lstatSync(path.join(root, '.npmrc'), { throwIfNoEntry: false })) return;
  for (const line of readProjectFile(root, '.npmrc', 32768).toString('utf8').split(/\r?\n/)) {
    const entry = line.trim(); if (!entry || /^[;#]/.test(entry)) continue;
    const match = /^(?:@[a-z0-9._-]+:)?registry\s*=\s*(\S+)$/i.exec(entry);
    if (!match) throw new Manual('NPM_PROJECT_CONFIG_MANUAL', undefined, undefined, '.npmrc');
    const url = downloadOrigin(match[1]);
    if (!origins.has(url.origin)) throw new Manual('NPM_ORIGIN_APPROVAL_REQUIRED', undefined, url.origin);
  }
}
function dependencyMap(value: unknown, name: string) {
  const result: Record<string, string> = Object.create(null);
  for (const [key, spec] of Object.entries(value === undefined ? {} : object(value))) {
    if (!namePattern.test(key) || typeof spec !== 'string' || spec.length > 128 || !/^[\dA-Za-z.*+~^<>=|\s-]+$/.test(spec)) throw new Manual('NPM_DEPENDENCY_SPEC_MANUAL', key, undefined, name);
    result[key] = spec;
  }
  return result;
}
function manifestFields(manifest: Record<string, unknown>, name: string) {
  const result: Record<string, unknown> = {};
  for (const key of ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies']) if (manifest[key]) result[key] = dependencyMap(manifest[key], name);
  return result;
}
function scriptName(manifest: Record<string, unknown>, root = false): string | undefined {
  const scripts = object(manifest.scripts ?? {});
  return (root ? lifecycle : lifecycle.slice(0, 3)).find(key => typeof scripts[key] === 'string' && scripts[key]);
}
function validateTar(bytes: Buffer, name: string, version: string) {
  let archive: Buffer;
  try { archive = gunzipSync(bytes, { maxOutputLength: maxExpanded }); } catch { throw new Manual('NPM_ARCHIVE_LIMIT_OR_FORMAT', name); }
  let manifest: Record<string, unknown> | undefined, binding = false, count = 0, end = false;
  const paths = new Set<string>();
  const text = (field: Buffer) => field.toString('utf8').split('\0', 1)[0];
  for (let at = 0; at + 512 <= archive.length;) {
    const h = archive.subarray(at, at + 512); at += 512;
    if (h.every(byte => byte === 0)) { end = archive.subarray(at).every(byte => byte === 0); break; }
    const prefix = text(h.subarray(345, 500)), file = (prefix ? prefix + '/' : '') + text(h.subarray(0, 100));
    const rawSize = text(h.subarray(124, 136)).trim(), size = parseInt(rawSize, 8), type = h[156];
    const normalized = file.replace(/\/$/, '').normalize('NFC').toLowerCase(), parts = normalized.split('/');
    const checksum = h.reduce((n, byte, i) => n + (i >= 148 && i < 156 ? 32 : byte), 0);
    if (++count > 12000 || ![0, 48, 53].includes(type) || type === 53 && size !== 0 || !/^[0-7]+$/.test(rawSize) || at + size > archive.length || checksum !== parseInt(text(h.subarray(148, 156)).trim(), 8)
      || parts[0] !== 'package' || parts.some(p => !p || ['.', '..', '.git', 'node_modules'].includes(p)) || /[\\\u0000-\u001f\u007f\ufffd]/.test(file) || paths.has(normalized)) throw new Manual('NPM_ARCHIVE_ENTRY_UNSUPPORTED', name);
    paths.add(normalized);
    if (file === 'package/package.json' && type !== 53) {
      if (size > 512 * 1024) throw new Manual('NPM_ARCHIVE_LIMIT_OR_FORMAT', name);
      manifest = object(JSON.parse(archive.subarray(at, at + size).toString('utf8')));
    }
    if (normalized === 'package/binding.gyp') binding = true;
    at += Math.ceil(size / 512) * 512;
  }
  if (!end || !manifest || manifest.name !== name || manifest.version !== version) throw new Manual('NPM_ARCHIVE_IDENTITY_MISMATCH', name);
  const bin: Record<string, string> = Object.create(null);
  if (manifest.bin) {
    const entries = typeof manifest.bin === 'string' ? { [name.split('/').at(-1)!]: manifest.bin } : object(manifest.bin);
    for (const [key, value] of Object.entries(entries)) {
      if (!/^[a-zA-Z0-9][\w.-]*$/.test(key) || typeof value !== 'string') throw new Manual('NPM_BIN_PATH_UNSAFE', name);
      const target = value.replace(/^\.\//, '');
      if (!target || target.split('/').some(p => !p || p === '.' || p === '..') || target.includes('\\') || !paths.has('package/' + target.normalize('NFC').toLowerCase())) throw new Manual('NPM_BIN_PATH_UNSAFE', name);
      bin[key] = target;
    }
  }
  return { size: archive.length, script: scriptName(manifest) ?? (binding ? 'node-gyp rebuild' : undefined), bin };
}
async function download(raw: string, origins: Set<string>, name: string, version: string, signal: AbortSignal) {
  let url = downloadOrigin(raw, name);
  const filename = `${name.split('/').at(-1)}-${version}.tgz`;
  const expected = `/${name}/-/${filename}`;
  for (let hop = 0; hop <= 4; hop++) {
    if (!origins.has(url.origin)) throw new Manual('NPM_ORIGIN_APPROVAL_REQUIRED', name, url.origin);
    if (!(hop ? url.pathname.endsWith('/' + filename) : url.pathname.endsWith(expected)) || /%|\\/.test(url.pathname)) throw new Manual('NPM_TARBALL_URL_UNSUPPORTED', name, url.origin);
    // A fresh direct connection deliberately carries no ambient proxy, cookies or credentials.
    const transport = url.protocol === 'https:' ? https : http;
    try {
      const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
        transport.get(url, { agent: false, signal, headers: { accept: 'application/octet-stream', 'accept-encoding': 'identity' } }, resolve).once('error', reject);
      });
      try {
        if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
          if (!response.headers.location) break;
          url = downloadOrigin(new URL(response.headers.location, url).href, name);
          continue;
        }
        if (response.statusCode !== 200 || Number(response.headers['content-length']) > maxDownload || (response.headers['content-encoding'] ?? 'identity') !== 'identity') {
          throw new Manual('NPM_DOWNLOAD_FAILED', name, url.origin, 'HTTP ' + response.statusCode);
        }
        const chunks: Buffer[] = []; let length = 0;
        for await (const chunk of response) {
          length += chunk.length;
          if (length > maxDownload) throw new Manual('NPM_DOWNLOAD_LIMIT', name);
          chunks.push(chunk);
        }
        return Buffer.concat(chunks, length);
      } finally { response.destroy(); }
    } catch (error) {
      if (error instanceof Manual || signal.aborted) throw error;
      throw new Manual('NPM_DOWNLOAD_FAILED', name, url.origin, (error as NodeJS.ErrnoException).code);
    }
  }
  throw new Manual('NPM_REDIRECT_LIMIT', name, url.origin);
}

// npm sees a synthetic project, verified local tarballs and an empty cache. It never sees the
// workspace, developer credentials or repository npm configuration. No network or child exec grant.
async function offlineCi(stage: string, signal: AbortSignal) {
  const node = realpathSync(process.execPath);
  const cli = installedNpmCli(node);
  if (!cli || process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec')) throw new Manual('NPM_OFFLINE_SANDBOX_UNAVAILABLE');
  const npm = realpathSync(cli), npmRoot = path.dirname(path.dirname(npm));
  const quote = (p: string) => JSON.stringify(p);
  const profile = `(version 1)(deny default)(import "dyld-support.sb")
(allow sysctl-read file-read-metadata)
(allow process-exec (literal ${quote(node)}))
(allow file-read* file-map-executable (literal ${quote(node)}) (subpath ${quote(npmRoot)}) (subpath "/usr/lib") (subpath "/System/Library") (regex #"^/(opt/homebrew|usr/local)/(Cellar|opt)/[^/]+/([^/]+/)?lib/.*[.]dylib$"))
(allow file-read* (subpath "/private/var/db/timezone") (literal "/dev/random") (literal "/dev/urandom"))
(allow file-read* file-write* (subpath ${quote(stage)}))
(allow file-read* file-write-data (literal "/dev/null"))`;
  const env = { PATH: '/usr/bin:/bin', HOME: stage, TMPDIR: stage, LANG: 'C', OPENSSL_CONF: '/dev/null', npm_config_userconfig: '/dev/null', npm_config_globalconfig: path.join(stage, 'global.npmrc'), npm_config_cache: path.join(stage, 'cache') };
  try { await run('/usr/bin/sandbox-exec', ['-p', profile, node, npm, 'ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--update-notifier=false'], { cwd: path.join(stage, 'project'), env, signal, timeout: 60000, maxBuffer: 65536 }); }
  catch (error) { throw new Manual('NPM_OFFLINE_INSTALL_FAILED', undefined, undefined, /\bcode ([A-Z_0-9]+)\b/.exec(String((error as { stderr?: string }).stderr))?.[1]); }
}

// Relative syscalls are anchored by the child's cwd even if the selected pathname is swapped.
// Never recursively traverse an existing dependency tree in the workspace. Move it aside first.
const publishScript = `const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const [root,dev,ino,stage,packageHash,lockHash]=process.argv.slice(1), hash=x=>crypto.createHash('sha256').update(x).digest('hex');
const fail=code=>{throw Error(code)}, st=fs.statSync('.');
if(st.dev!==Number(dev)||st.ino!==Number(ino)||fs.realpathSync('.')!==root)fail('NPM_ROOT_CHANGED');
const lock='.agentmesh-install.lock', fd=fs.openSync(lock,'wx',0o600);
let inspected=0;
function checkTree(dir) {
  const handle=fs.opendirSync(dir);
  try {
    for(let child=handle.readSync();child;child=handle.readSync()) {
      if(++inspected>200000)fail('NPM_EXISTING_TREE_LIMIT');
      const file=path.join(dir,child.name),stat=fs.lstatSync(file);
      if(stat.dev!==st.dev)fail('NPM_MODULES_PATH_UNSAFE');
      if(stat.isDirectory())checkTree(file);
    }
  }finally{handle.closeSync();}
}
try {
  for(const [name,wanted] of [['package.json',packageHash],['package-lock.json',lockHash]]){
    const f=fs.openSync(name,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try {const st=fs.fstatSync(f);if(!st.isFile()||st.nlink!==1||st.size>4*1024*1024||hash(fs.readFileSync(f))!==wanted)fail('NPM_INPUT_CHANGED');}finally{fs.closeSync(f);}
  }
  const current=fs.lstatSync('node_modules',{throwIfNoEntry:false}),old=path.join(stage,'previous');
  if(current&&!current.isDirectory())fail('NPM_MODULES_PATH_UNSAFE');
  if(current)checkTree('node_modules');
  fs.writeFileSync(path.join(stage,'publishing'),'1',{flag:'wx'});
  if(current)fs.renameSync('node_modules',old);
  try{fs.renameSync(path.join(stage,'project','node_modules'),'node_modules');}
  catch(e){if(current)fs.renameSync(old,'node_modules');throw e;}
  fs.writeFileSync(path.join(stage,'published'),'1',{flag:'wx'});
}finally{fs.closeSync(fd);fs.unlinkSync(lock);}`;

export async function installWorkspaceDependencies(input: ManagedNpmInput): Promise<ManagedNpmResult> {
  let packages = 0, stage: string | undefined, activeRoot: string | undefined, member: string | undefined;
  const signal = AbortSignal.any([AbortSignal.timeout(120000), ...(input.signal ? [input.signal] : [])]);
  try {
    if (!['workspace-write', 'full-access'].includes(input.mode)) throw new Manual('NPM_WRITE_PERMISSION_REQUIRED');
    const root = typeof input.root === 'string' ? input.root : input.root.path;
    const identity = typeof input.root === 'string' ? readDirectoryIdentity(root) : assertDirectoryIdentity(root, input.root);
    if (active.has(root)) throw new Manual('NPM_INSTALL_BUSY');
    active.add(root); activeRoot = root;
    const origins = new Set([registry, ...input.trustedOrigins.map(origin => {
      const url = downloadOrigin(origin); if (url.origin !== origin) throw new Manual('NPM_ORIGIN_INVALID'); return url.origin;
    })]);
    checkRegistryConfig(root, origins);
    if (lstatSync(path.join(root, 'npm-shrinkwrap.json'), { throwIfNoEntry: false })) throw new Manual('NPM_SHRINKWRAP_MANUAL');
    if (lstatSync(path.join(root, 'node_modules'), { throwIfNoEntry: false })?.isSymbolicLink()) throw new Manual('NPM_MODULES_PATH_UNSAFE');
    const packageBytes = readProjectFile(root, 'package.json', 512 * 1024), lockBytes = readProjectFile(root, 'package-lock.json', 4 * 1024 * 1024);
    const manifest = object(JSON.parse(packageBytes.toString('utf8'))), lock = object(JSON.parse(lockBytes.toString('utf8')));
    if (manifest.workspaces || manifest.overrides || lock.lockfileVersion !== 3) throw new Manual('NPM_LOCK_FORMAT_MANUAL');
    const entries = Object.entries(object(lock.packages));
    if (entries.length > maxPackages + 1 || !entries.some(([key]) => key === '')) throw new Manual('NPM_LOCK_LIMIT_OR_FORMAT');
    const fields = manifestFields(manifest, 'project');
    const lockedRoot = manifestFields(object(object(lock.packages)['']), 'project');
    if (!isDeepStrictEqual(fields, lockedRoot)) throw new Manual('NPM_LOCK_MANIFEST_MISMATCH');
    const plan = entries.filter(([key]) => key).map(([key, value]) => {
      const chain = key.replace(/^node_modules\//, '').split('/node_modules/'), name = chain.at(-1)!;
      const entry = object(value), { version, integrity, resolved } = entry;
      if (key !== 'node_modules/' + chain.join('/node_modules/') || chain.some(n => !namePattern.test(n)) || entry.link || entry.inBundle || entry.name && entry.name !== name || typeof resolved !== 'string' || typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)
        || typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/.test(version)) throw new Manual('NPM_PACKAGE_LOCK_MANUAL', name);
      const url = downloadOrigin(resolved, name); if (!origins.has(url.origin)) throw new Manual('NPM_ORIGIN_APPROVAL_REQUIRED', name, url.origin);
      return { key, name, version, integrity, resolved, entry };
    });
    if (process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec')) throw new Manual('NPM_OFFLINE_SANDBOX_UNAVAILABLE');
    stage = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'agentmesh-install-')));
    const project = path.join(stage, 'project'); mkdirSync(project);
    const synthetic = { name: 'agentmesh-managed-install', version: '1.0.0', private: true, ...fields };
    const records: Record<string, unknown> = { '': synthetic };
    let expanded = 0, compressed = 0, pendingScript = scriptName(manifest, true) ?? (lstatSync(path.join(root, 'binding.gyp'), { throwIfNoEntry: false }) ? 'node-gyp rebuild' : undefined), pendingPackage = 'project';
    for (const p of plan) {
      member = p.name; signal.throwIfAborted();
      const bytes = await download(p.resolved, origins, p.name, p.version, signal);
      compressed += bytes.length;
      if (compressed > maxTotal) throw new Manual('NPM_INSTALL_LIMIT', member);
      if ('sha512-' + createHash('sha512').update(bytes).digest('base64') !== p.integrity) throw new Manual('NPM_INTEGRITY_MISMATCH', member);
      const archive = validateTar(bytes, p.name, p.version); expanded += archive.size;
      if (expanded > maxTotal) throw new Manual('NPM_INSTALL_LIMIT', member);
      const tarball = path.join(stage, `archive-${packages++}.tgz`); writeFileSync(tarball, bytes, { flag: 'wx', mode: 0o600 });
      const entry = { ...manifestFields(p.entry, p.name), version: p.version, integrity: p.integrity, resolved: 'file:' + tarball, bin: archive.bin };
      for (const key of ['optional', 'dev', 'devOptional', 'peer', 'cpu', 'os', 'libc', 'peerDependenciesMeta']) if (p.entry[key] !== undefined) Object.assign(entry, { [key]: p.entry[key] });
      records[p.key] = entry;
      if (!pendingScript && archive.script) { pendingScript = archive.script; pendingPackage = p.name; }
    }
    member = undefined;
    writeFileSync(path.join(project, 'package.json'), JSON.stringify(synthetic));
    writeFileSync(path.join(project, 'package-lock.json'), JSON.stringify({ name: synthetic.name, version: synthetic.version, lockfileVersion: 3, requires: true, packages: records }));
    await offlineCi(stage, signal);
    mkdirSync(path.join(project, 'node_modules'), { recursive: true });
    rmSync(path.join(project, 'node_modules', '.package-lock.json'), { force: true });
    signal.throwIfAborted(); assertDirectoryIdentity(root, identity);
    const hash = (v: Buffer) => createHash('sha256').update(v).digest('hex');
    try { await run(process.execPath, ['-e', publishScript, root, String(identity.dev), String(identity.ino), stage, hash(packageBytes), hash(lockBytes)], { cwd: root, env: {}, maxBuffer: 32768 }); }
    catch (error) {
      if (existsSync(path.join(stage, 'previous')) || existsSync(path.join(stage, 'publishing')) && !(error as { stderr?: string }).stderr) throw new Manual('NPM_PUBLISH_OUTCOME_UNKNOWN');
      const detail = String((error as { stderr?: string }).stderr);
      const code = /Error: (NPM_[A-Z_]+)/.exec(detail)?.[1] ?? (detail.includes('EXDEV:') ? 'NPM_DIFFERENT_VOLUME_MANUAL' : 'NPM_PUBLISH_FAILED');
      throw new Manual(code);
    }
    return pendingScript ? { status: 'manual', code: 'NPM_LIFECYCLE_MANUAL', packages, packageName: pendingPackage, detail: pendingScript } : { status: 'installed', packages };
  } catch (error) {
    const failure = error instanceof Manual && error.code === 'NPM_PUBLISH_OUTCOME_UNKNOWN' ? error : signal.aborted ? new Manual('NPM_INSTALL_INTERRUPTED', member) : error instanceof Manual ? error : new Manual('NPM_INSTALL_FAILED', member, undefined, (error as NodeJS.ErrnoException)?.code);
    return { status: 'manual', packages, code: failure.code, ...(failure.packageName && { packageName: failure.packageName }), ...(failure.origin && { origin: failure.origin }), ...(failure.detail && { detail: failure.detail }) };
  } finally {
    if (activeRoot) active.delete(activeRoot);
    if (stage && (!existsSync(path.join(stage, 'previous')) || existsSync(path.join(stage, 'published')))) {
      rmSync(stage, { recursive: true, force: true });
    }
  }
}
