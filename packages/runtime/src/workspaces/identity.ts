import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';

export type DirectoryIdentity = { dev: number; ino: number; volumeId?: string; birthtimeMs?: number };
const startupData = "/System/Volumes/Data";
let startupVolume: { dev: number; id: string } | undefined;

function volumeId(directory: string, dev: number): string | undefined {
  if (process.platform !== 'darwin') return;
  // Only the startup data volume lives for the whole process. Removable mounts can recycle st_dev.
  const onStartupVolume = lstatSync(startupData, { throwIfNoEntry: false })?.dev === dev;
  if (onStartupVolume && startupVolume?.dev === dev) return startupVolume.id;
  // st_dev is a mount identifier on macOS, not a persistent volume identity.
  // Resolve a device without a shell; diskutil only accepts a device or mount root.
  const df = spawnSync('/bin/df', ['-P', directory], { encoding: 'utf8', timeout: 1000, maxBuffer: 65536 });
  if (df.status !== 0) return;
  const device = df.stdout.trim().split('\n')[1]?.trim().split(/\s+/)[0];
  if (!device || !/^\/dev\/disk[0-9]+s[0-9]+(?:s[0-9]+)?$/.test(device)) return;
  const info = spawnSync('/usr/sbin/diskutil', ['info', '-plist', device], { encoding: 'utf8', timeout: 2000, maxBuffer: 65536 });
  if (info.status !== 0) return;
  const id = /<key>VolumeUUID<\/key>\s*<string>([0-9a-f-]{36})<\/string>/i.exec(info.stdout)?.[1].toUpperCase();
  if (id && onStartupVolume) startupVolume = { dev, id };
  return id;
}

export function readDirectoryIdentity(directory: string): DirectoryIdentity {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(directory) !== directory) throw Error('WORKSPACE_IDENTITY_CHANGED');
  const id = volumeId(directory, stat.dev), after = lstatSync(directory);
  if (after.dev !== stat.dev || after.ino !== stat.ino || after.birthtimeMs !== stat.birthtimeMs || realpathSync(directory) !== directory) throw Error('WORKSPACE_IDENTITY_CHANGED');
  return { dev: stat.dev, ino: stat.ino, ...(id && stat.birthtimeMs > 0 ? { volumeId: id, birthtimeMs: stat.birthtimeMs } : {}) };
}

export function sameDirectoryIdentity(expected: DirectoryIdentity, actual: DirectoryIdentity): boolean {
  if (expected.ino !== actual.ino || expected.birthtimeMs !== undefined && expected.birthtimeMs !== actual.birthtimeMs) return false;
  if (expected.volumeId !== undefined && expected.volumeId !== actual.volumeId) return false;
  return expected.dev === actual.dev || !!expected.volumeId && expected.volumeId === actual.volumeId && expected.birthtimeMs !== undefined;
}

// Applicable only to previously recorded directories on the explicitly reconfirmed volume.
export function matchesConfirmedLegacy(expected: DirectoryIdentity, actual: DirectoryIdentity, workspace: { confirmedLegacyDev?: number; volumeId?: string }): boolean {
  return expected.volumeId === undefined && expected.birthtimeMs === undefined && expected.dev === workspace.confirmedLegacyDev
    && expected.ino === actual.ino && !!actual.volumeId && actual.volumeId === workspace.volumeId && actual.birthtimeMs !== undefined;
}

export function assertDirectoryIdentity(directory: string, expected: DirectoryIdentity, code = 'WORKSPACE_IDENTITY_CHANGED'): DirectoryIdentity {
  const actual = readDirectoryIdentity(directory);
  if (!sameDirectoryIdentity(expected, actual)) throw Error(code);
  return actual;
}
