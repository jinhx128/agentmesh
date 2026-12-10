import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, unlinkSync, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { storageDirectory, processOwner, processOwnerIsLive, syncStorageDirectory, writeStorageFile } from "../fs/transactions.js";

export interface RoomServerLocation { workspace: string; directory?: string }
export interface RoomServerEndpoint { id: string; url: string; token: string }
export interface PublishedRoomServer { id: string; close(): void }
interface ServerRecord extends RoomServerEndpoint {
  version: 1;
  workspace: string;
  owner: ReturnType<typeof processOwner>;
}
const MAX_RECORD_BYTES = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const noServer = () => new Error("No running Room server found for this workspace. Start Studio or provide an explicit server URL and token.");
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
function sameFile(left: Stats, right: Stats): boolean { return left.dev === right.dev && left.ino === right.ino; }
function privatePermissions(stat: Stats, mode: number): void {
  if ((stat.mode & 0o7777) !== mode || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error("Room server discovery requires private owner-only permissions.");
  }
}
function workspacePath(workspace: string): string {
  try {
    const resolved = realpathSync(workspace);
    if (!lstatSync(resolved).isDirectory()) throw new Error();
    return resolved;
  } catch { throw new Error("Room server discovery requires an existing workspace directory."); }
}
function registryDirectory(directory: string | undefined, create: boolean): string {
  const absolute = path.resolve(directory ?? path.join(os.homedir(), ".local", "share", "agentmesh", "room-servers"));
  const root = path.parse(absolute).root;
  let current = root;
  // Check every ancestor without realpath: resolving first would hide symlinks.
  for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    if (/^[a-zA-Z0-9_.:-]+$/.test(part)) current = storageDirectory(current, [part], create);
    else {
      // storageDirectory's internal storage names are intentionally narrower than
      // user-selected paths, which may contain spaces or non-ASCII characters.
      current = path.join(current, part);
      if (create) {
        try { mkdirSync(current, { mode: 0o700 }); syncStorageDirectory(path.dirname(current)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Room server discovery directory must not be a symlink.");
    }
  }
  privatePermissions(lstatSync(absolute), 0o700);
  return absolute;
}
function loopbackOrigin(url: string): string {
  try {
    // Check the literal input before URL canonicalization accepts abbreviated,
    // integer, octal or other alternate spellings of loopback addresses.
    if (!/^http:\/\/(127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?\/?$/.test(url)) throw new Error();
    return new URL(url).origin;
  } catch { throw new Error("Room server URL must be a literal HTTP loopback origin (127.0.0.1 or [::1])."); }
}
function validToken(token: unknown): token is string { return typeof token === "string" && token.trim().length > 0 && token.length <= 4096; }

function readRecord(file: string): { content: string; stat: Stats } | null {
  const before = lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink()) throw new Error("Room server discovery requires a regular file, never a symlink.");
  privatePermissions(before, 0o600);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !sameFile(before, stat)) throw new Error("Room server discovery record changed during reading.");
    privatePermissions(stat, 0o600);
    if (stat.size > MAX_RECORD_BYTES) return null;
    // A bounded read remains bounded even if a writer grows the open file.
    const buffer = Buffer.alloc(MAX_RECORD_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > MAX_RECORD_BYTES) return null;
    return { content: buffer.toString("utf8", 0, length), stat };
  } finally { closeSync(fd); }
}
function parseRecord(content: string, name: string, workspace: string): ServerRecord | null {
  try {
    const value = JSON.parse(content) as Partial<ServerRecord> | null;
    if (!value || value.version !== 1 || value.workspace !== workspace || typeof value.id !== "string"
      || !UUID.test(value.id) || name !== `${value.id}.json` || typeof value.url !== "string" || !validToken(value.token)
      || !value.owner || !Number.isSafeInteger(value.owner.pid) || value.owner.pid <= 0
      || value.owner.host !== os.hostname() || typeof value.owner.start !== "string" || !value.owner.start) return null;
    if (loopbackOrigin(value.url) !== value.url || !processOwnerIsLive(value.owner)) return null;
    // Lock recovery conservatively treats unavailable process identity as live.
    // Credential discovery instead fails closed when identity cannot be proven.
    if (processOwner(value.owner.pid).start !== value.owner.start) return null;
    return value as ServerRecord;
  } catch { return null; }
}

/** Publish credentials only in the private local registry; never in workspace config. */
export function publishRoomServer(options: RoomServerLocation & { url: string; token: string }): PublishedRoomServer {
  const workspace = workspacePath(options.workspace), url = loopbackOrigin(options.url);
  if (!validToken(options.token)) throw new Error("Room server token must be nonempty and at most 4096 characters.");
  const owner = processOwner();
  if (!owner.start) throw new Error("Cannot publish Room server without a verified local process identity.");
  const directory = registryDirectory(options.directory, true), directoryIdentity = lstatSync(directory);
  const id = randomUUID(), file = path.join(directory, `${id}.json`);
  const value: ServerRecord = { version: 1, id, workspace, url, token: options.token, owner };
  const content = JSON.stringify(value);
  if (Buffer.byteLength(content) > MAX_RECORD_BYTES) throw new Error("Room server discovery record exceeds the size limit.");
  writeStorageFile(file, content);
  const identity = lstatSync(file);
  syncStorageDirectory(directory);
  let closed = false;
  return {
    id,
    close() {
      if (closed) return;
      closed = true;
      try {
        registryDirectory(directory, false);
        if (!sameFile(lstatSync(directory), directoryIdentity)) return;
        const actual = readRecord(file);
        // Inode and exact bytes also protect against replacements that copy the
        // same UUID/owner or edits to credentials in an existing inode.
        if (!actual || !sameFile(actual.stat, identity) || actual.content !== content) return;
        if (!sameFile(lstatSync(file), identity)) return;
        unlinkSync(file); syncStorageDirectory(directory);
      } catch { /* Missing, replaced or unsafe records are never removed. */ }
    },
  };
}

/** Returns a candidate; callers must authenticate and verify its id with server-info. */
export function discoverRoomServer(options: RoomServerLocation): RoomServerEndpoint {
  const workspace = workspacePath(options.workspace);
  let directory: string;
  try { directory = registryDirectory(options.directory, false); }
  catch (error) { if (missing(error)) throw noServer(); throw error; }
  const identity = lstatSync(directory), matches: RoomServerEndpoint[] = [];
  for (const name of readdirSync(directory)) {
    if (!name.endsWith(".json")) continue;
    let read: ReturnType<typeof readRecord>;
    try { read = readRecord(path.join(directory, name)); }
    catch (error) { if (missing(error)) continue; throw error; }
    if (!read) continue;
    const record = parseRecord(read.content, name, workspace);
    if (record) matches.push({ id: record.id, url: record.url, token: record.token });
  }
  registryDirectory(directory, false);
  if (!sameFile(lstatSync(directory), identity)) throw new Error("Room server discovery directory changed during reading.");
  if (matches.length > 1) throw new Error("Ambiguous Room server discovery: multiple running servers match this workspace. Provide an explicit server URL and token.");
  if (matches.length === 0) throw noServer();
  return matches[0];
}
