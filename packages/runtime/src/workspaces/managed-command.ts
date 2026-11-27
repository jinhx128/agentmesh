import { installedNpmCli } from './npm-cli.js';
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ConversationPermissionMode } from '@agentmesh/core';
import { startInvocationProcess } from '../invocations/process.js';
import { assertDirectoryIdentity, readDirectoryIdentity, type DirectoryIdentity } from './identity.js';
import { fileDigest, WorkspaceFileService } from './files.js';

export type ManagedCommandInput = { root: string; rootIdentity?: DirectoryIdentity; mode: ConversationPermissionMode; command: string; args?: string[];
  protectedPaths: readonly string[]; cwdPath?: string; stdoutPath?: string; expectedHash?: string | null; stdinPath?: string; signal?: AbortSignal; timeoutMs?: number };
type ManagedCommandResult = {
  exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; cancelled: boolean;
  overflow: boolean; observerFailed: boolean; scope: 'workspace-copy'; published: string[]; publishedDirectories: string[];
  error?: string; failedPath?: string; sourcePaths: string[];
};
/** The dispatcher persists result before stopping for manual reconciliation. */
export class ManagedCommandOutcomeUnknown extends Error {
  constructor(readonly result: ManagedCommandResult) { super('COMMAND_PUBLISH_OUTCOME_UNKNOWN'); }
}
const MAX_FILE = 4 * 1024 * 1024, MAX_TOTAL = 128 * 1024 * 1024, MAX_ENTRIES = 16384;
const fail = (code: string): never => { throw Error(code); };
const isBelow = (root: string, target: string) => target === root || target.startsWith(root + path.sep);
const deniedPath = (err: unknown) => err instanceof Error && ['FILE_PATH_DENIED', 'FILE_AUTHORITY_OVERLAP'].includes(err.message);
type Snapshot = {
  files: Map<string, {hash: string; mode: number}>;
  directories: Set<string>;
  links: Map<string, string>;
};

/** Project processes see a disposable copy. Seatbelt has no link-count filter: granting
 * the original tree to arbitrary children would expose hard-linked private files. */
function stageTree(input: ManagedCommandInput, sourceRoot: string, dest: string, files: WorkspaceFileService): Snapshot {
  const baseline: Snapshot = {files: new Map(), directories: new Set(), links: new Map()};
  let total = 0, count = 0;
  const copy = (rel: string) => {
    for (const name of readdirSync(path.join(sourceRoot, rel))) {
      input.signal?.throwIfAborted();
      if (++count > MAX_ENTRIES) fail('COMMAND_SNAPSHOT_LIMIT');
      const child = path.join(rel, name), source = path.join(sourceRoot, child), target = path.join(dest, child);
      const st = lstatSync(source);
      try {
        const canonical = files.target('root', source);
        if (!isBelow(sourceRoot, canonical)) continue;
        if (st.isSymbolicLink()) {
          // Internal package bin links are relocated into the copy; never retain a host path.
          const link = path.relative(path.dirname(target), path.join(dest, path.relative(sourceRoot, canonical))) || '.';
          symlinkSync(link, target);
          baseline.links.set(child, link);
        } else if (st.isDirectory()) {
          if (canonical !== source) fail('COMMAND_SOURCE_CHANGED');
          mkdirSync(target, {mode: 0o700});
          baseline.directories.add(child);
          copy(child);
        } else if (st.isFile() && st.nlink === 1) {
          if (st.size > MAX_FILE || (total += st.size) > MAX_TOTAL) fail('COMMAND_SNAPSHOT_LIMIT');
          const {bytes, size} = files.read('root', source, MAX_FILE);
          if (size !== bytes.length) fail('COMMAND_SOURCE_CHANGED');
          writeFileSync(target, bytes, {mode: 0o600 | (st.mode & 0o111), flag:'wx'});
          baseline.files.set(child, { hash: fileDigest(bytes), mode: lstatSync(target).mode & 0o777 });
        }
      } catch (err) {
        if (!deniedPath(err) && !(st.isSymbolicLink() && (err as NodeJS.ErrnoException).code === 'ENOENT')) throw err;
      }
    }
  };
  copy('');
  return baseline;
}

function changedFiles(input: ManagedCommandInput, dest: string, baseline: Snapshot) {
  const updates = new Map<string, Buffer>(), seen = new Set<string>();
  const directories = new Set<string>(), links = new Set<string>();
  let count = 0, total = 0;
  const collect = (relative: string) => {
    for (const name of readdirSync(path.join(dest, relative))) {
      input.signal?.throwIfAborted();
      if (++count > MAX_ENTRIES) fail('COMMAND_SNAPSHOT_LIMIT');
      const rel = path.join(relative, name), file = path.join(dest, rel), st = lstatSync(file);
      if (st.isSymbolicLink()) {
        if (baseline.links.get(rel) !== readlinkSync(file)) fail('COMMAND_OUTPUT_UNSUPPORTED');
        links.add(rel);
        continue;
      }
      if (st.isDirectory()) {
        if (baseline.files.has(rel) || (st.mode & 0o700) !== 0o700) fail('COMMAND_OUTPUT_UNSUPPORTED');
        directories.add(rel);
        collect(rel);
        continue;
      }
      const original = baseline.files.get(rel);
      if (original ? (st.mode & 0o777) !== original.mode : (st.mode & 0o111) !== 0) fail('COMMAND_OUTPUT_UNSUPPORTED');
      if (!st.isFile() || st.nlink !== 1 || st.size > MAX_FILE || (total += st.size) > MAX_TOTAL) fail('COMMAND_OUTPUT_UNSUPPORTED');
      const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      let bytes: Buffer;
      try {
        const before = fstatSync(fd);
        if (before.ino !== st.ino || before.size !== st.size || before.nlink !== 1) fail('COMMAND_OUTPUT_CHANGED');
        bytes = readFileSync(fd);
        if (bytes.length !== before.size || fstatSync(fd).ctimeMs !== before.ctimeMs) fail('COMMAND_OUTPUT_CHANGED');
      } finally { closeSync(fd); }
      seen.add(rel);
      const hash = fileDigest(bytes);
      if (original?.hash !== hash) updates.set(rel, bytes);
    }
  };
  collect('');
  if ([...baseline.links.keys()].some(rel => !links.has(rel)) || [...baseline.directories].some(rel => !directories.has(rel))) fail('COMMAND_OUTPUT_UNSUPPORTED');
  const parents = new Set<string>();
  for (const rel of updates.keys()) {
    for (let dir = path.dirname(rel); dir !== '.'; dir = path.dirname(dir)) parents.add(dir);
  }
  if ([...directories].some(dir => !baseline.directories.has(dir) && !parents.has(dir))) fail('COMMAND_OUTPUT_UNSUPPORTED');
  const deletes = [...baseline.files.keys()].filter(rel => !seen.has(rel));
  if (updates.size + deletes.length > 512) fail('COMMAND_OUTPUT_LIMIT');
  return { updates, deletes };
}

function commandLaunch(input: ManagedCommandInput, copyRoot: string, cwd: string, temp: string, bin: string) {
  const node = realpathSync(process.execPath);
  symlinkSync(node, path.join(bin, 'node'));
  const npmScript = installedNpmCli(node);
  const npmRoot = npmScript && path.dirname(path.dirname(npmScript));
  if (npmScript) symlinkSync(npmScript, path.join(bin, 'npm'));
  const system = ['/bin','/usr/bin','/usr/lib','/usr/libexec','/usr/share','/System/Library'];
  const sb = (s: string) => { if (!path.isAbsolute(s) || /[\x00-\x1f\x7f]/.test(s)) fail('COMMAND_INVALID'); return JSON.stringify(s); };
  // Grant the exact libraries backing this Node executable, including versioned
  // Homebrew dylibs. Never expose the wider package-manager installation.
  const report = process.report.getReport() as {sharedObjects?: string[]};
  const libs = (report.sharedObjects ?? []).filter(p => /^\/(?:opt\/homebrew|usr\/local)\/Cellar\/[^/]+\/[^/]+\/lib\/[^/]+\.dylib$/.test(p));
  const profile = `(version 1)\n(deny default)\n(import "dyld-support.sb")\n(allow sysctl-read process-exec process-fork)\n(allow file-read-metadata)\n(allow file-read* file-map-executable ${[...system,...libs,bin,copyRoot,...(npmRoot?[npmRoot]:[])].map(p=>`(subpath ${sb(p)})`).join(' ')} (literal ${sb(node)}) (literal "/dev/random") (literal "/dev/urandom"))\n(allow file-read* file-write* (subpath ${sb(temp)}))\n(allow file-read* file-write-data (literal "/dev/null"))\n${input.mode==='read-only'?'':`(allow file-write* (subpath ${sb(copyRoot)}))`}\n(deny file-link)\n(deny syscall-unix (syscall-number SYS_setsid SYS_setpgid))`;
  const search = [bin,'/usr/bin','/bin',path.join(cwd,'node_modules/.bin')];
  const candidate = input.command.includes('/') ? path.resolve(cwd,input.command) : search.map(dir=>path.join(dir,input.command)).find(file=>lstatSync(file,{throwIfNoEntry:false}));
  if (!candidate) throw Error('COMMAND_NOT_FOUND');
  return {command:'/usr/bin/sandbox-exec', args:['-p',profile,candidate,...input.args??[]], cwd,
    env:{PATH:search.join(':'), HOME:temp, TMPDIR:temp, TMP:temp, TEMP:temp, LANG:'C', CI:'1', NO_COLOR:'1', npm_config_cache:path.join(temp,'npm-cache'),npm_config_offline:'true', OPENSSL_CONF:'/dev/null'} };
}

export async function runManagedCommand(input: ManagedCommandInput) {
  if (process.platform !== 'darwin' || !['workspace-write','full-access','read-only'].includes(input.mode)) fail('COMMAND_SANDBOX_UNAVAILABLE');
  if (!input.command || input.command.length>4096 || (input.args?.length??0)>128 || [input.command,...input.args??[]].some(part=>part.includes('\0')||part.length>32768)) fail('COMMAND_INVALID');
  input.signal?.throwIfAborted();
  const workspace = {id:'root',label:'root',path:input.root,...(input.rootIdentity ?? readDirectoryIdentity(input.root))};
  const files = new WorkspaceFileService(()=>workspace,[...input.protectedPaths],input.mode);
  const cwd = files.target('root', input.cwdPath === '.' ? '' : input.cwdPath ?? '');
  if (!lstatSync(cwd).isDirectory()) fail('COMMAND_CWD_NOT_DIRECTORY');
  const sourceRoot = isBelow(input.root, cwd) ? input.root : cwd;
  const sourceIdentity = sourceRoot === input.root ? workspace : readDirectoryIdentity(sourceRoot);
  const sourcePaths = [sourceRoot];
  const stdinPath = input.stdinPath && files.target('root', input.stdinPath);
  if (stdinPath) sourcePaths.push(stdinPath);
  const stdin = stdinPath ? files.read('root', stdinPath, MAX_FILE) : undefined;
  if (path.basename(input.command) === 'git' && input.args?.[0] === 'commit') {
    throw Error('GIT_COMMIT_MANUAL: 请在原工作树中手动提交，受管终端不写入 Git 元数据。');
  }
  if (stdin && (stdin.bytes.length!==stdin.size || !Buffer.from(stdin.bytes.toString('utf8')).equals(stdin.bytes))) fail('COMMAND_INPUT_UNSUPPORTED');
  if (input.stdoutPath!==undefined) files.target('root',input.stdoutPath,true,true);
  const stage = realpathSync(mkdtempSync(path.join(os.tmpdir(),'agentmesh-command-')));
  const dest=path.join(stage,'workspace'), tmp=path.join(stage,'tmp'), bin=path.join(stage,'bin');
  let safeToRemove=true;
  try {
    for (const dir of [dest,tmp,bin]) mkdirSync(dir,{mode:0o700});
    const baseline = stageTree(input, sourceRoot, dest, files);
    const launch = commandLaunch(input, dest, path.join(dest, path.relative(sourceRoot, cwd)), tmp, bin);
    input.signal?.throwIfAborted();
    const output=await startInvocationProcess({...launch, ...(stdin && {stdin:stdin.bytes.toString('utf8')}),timeoutMs:Math.min(120_000,Math.max(1,input.timeoutMs??30_000)),maxOutputBytes:64*1024,signal:input.signal}).result;
    safeToRemove=!output.spawned || (output.closeConfirmed && output.processGroupGone);
    if (!safeToRemove) fail('COMMAND_RESULT_UNKNOWN');
    const published: string[] = [], publishedDirectories: string[] = [];
    const result: ManagedCommandResult = { exitCode: output.exitCode, stdout: output.stdout, stderr: output.stderr,
      timedOut: output.timedOut, cancelled: output.cancelled, overflow: output.overflow, observerFailed: output.observerFailed,
      published, publishedDirectories, sourcePaths, scope: 'workspace-copy' };
    if (output.observerFailed) return {...result, error: 'COMMAND_OBSERVER_FAILED'};
    if (output.exitCode!==0 || output.timedOut || output.cancelled || output.overflow || input.mode==='read-only') return result;
    // All targets go through the original A workspace service, even when a copy of B was selected.
    const displayPath = (target: string) => isBelow(input.root, target) ? path.relative(input.root, target) : target;
    const checkTarget = (relative: string) => {
      input.signal?.throwIfAborted();
      assertDirectoryIdentity(sourceRoot, sourceIdentity);
      const target = path.join(sourceRoot, relative);
      if (files.target('root', target, true, true) !== target) fail('COMMAND_OUTPUT_DENIED');
      return target;
    };
    let failedPath: string | undefined;
    let applying = false;
    try {
      const {updates, deletes} = changedFiles(input, dest, baseline);
      for (const [relative, bytes] of updates) {
        failedPath = displayPath(path.join(sourceRoot, relative));
        const text = bytes.toString('utf8');
        if (!Buffer.from(text).equals(bytes)) fail('COMMAND_BINARY_OUTPUT_MANUAL');
        let parent = '';
        for (const part of relative.split(path.sep).slice(0, -1)) {
          parent = path.join(parent, part);
          const directory = checkTarget(parent);
          if (!lstatSync(directory, {throwIfNoEntry: false})) {
            failedPath = displayPath(directory);
            mkdirSync(directory, {mode: 0o700});
            publishedDirectories.push(displayPath(directory));
          }
        }
        failedPath = displayPath(path.join(sourceRoot, relative));
        const target = checkTarget(relative);
        applying = true;
        files.write('root', target, text, baseline.files.get(relative)?.hash ?? null);
        published.push(displayPath(target));
        applying = false;
      }
      for (const relative of deletes) {
        failedPath = displayPath(path.join(sourceRoot, relative));
        const target = checkTarget(relative);
        applying = true;
        files.delete('root', target, baseline.files.get(relative)!.hash);
        published.push(displayPath(target));
        applying = false;
      }
      if (input.stdoutPath !== undefined) {
        failedPath = input.stdoutPath;
        input.signal?.throwIfAborted();
        applying = true;
        files.write('root', input.stdoutPath, output.stdout, input.expectedHash ?? null);
        published.push(input.stdoutPath);
      }
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : 'COMMAND_PUBLISH_FAILED';
      const failure = {...result, error, failedPath};
      // A filesystem error can follow rename or unlink. Explicit scope/hash failures
      // are known to precede those operations. Never replay a partially published command.
      if (published.length || publishedDirectories.length || error.endsWith('_OUTCOME_UNKNOWN') || applying && !/^(?:FILE_|WORKSPACE_)/.test(error)) {
        throw new ManagedCommandOutcomeUnknown(failure);
      }
      return failure;
    }
    return result;
  } finally { if (safeToRemove) rmSync(stage,{recursive:true,force:true}); }
}
