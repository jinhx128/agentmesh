import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, unlinkSync, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentMeshDataPath } from "../home.js";
import { currentRuntimeVersion } from "../packet/compatibility.js";
import { replaceStorageFile, processOwner, processOwnerIsLive, syncStorageDirectory, withStorageTransaction, writeStorageFile } from "../fs/transactions.js";
import { RUNTIME_DATA_VERSION, RUNTIME_PROTOCOL_VERSION, type RuntimeOwnerRecord, type RuntimeServiceEndpoint, type RuntimeServiceScope } from "./types.js";

const MAX_RECORD_BYTES = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const token = () => randomBytes(32).toString("hex");
export function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
export function sameFile(a: Stats, b: Stats): boolean { return a.dev === b.dev && a.ino === b.ino; }
function privatePermissions(stat: Stats, mode: number): void {
  if ((stat.mode & 0o7777) !== mode || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error("Runtime service discovery requires private owner-only permissions.");
  }
}
export function runtimeDirectory(selected?: string, create = false): string {
  const absolute = path.resolve(selected ?? agentMeshDataPath("runtime-v1"));
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (create) {
      try { mkdirSync(current, { mode: 0o700 }); syncStorageDirectory(path.dirname(current)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Runtime service directory must not be a symlink.");
  }
  privatePermissions(lstatSync(absolute), 0o700);
  return absolute;
}
function readPrivateFile(file: string): string | null {
  let before: Stats;
  try { before = lstatSync(file); }
  catch (error) { if (missing(error)) return null; throw error; }
  if (!before.isFile() || before.isSymbolicLink()) throw new Error("Runtime discovery requires a regular file, never a symlink.");
  privatePermissions(before, 0o600);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(fd);
    if (!actual.isFile() || !sameFile(before, actual)) throw new Error("Runtime discovery changed while reading.");
    privatePermissions(actual, 0o600);
    if (actual.size > MAX_RECORD_BYTES) throw new Error("Runtime discovery exceeds the size limit.");
    const buffer = Buffer.alloc(MAX_RECORD_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > MAX_RECORD_BYTES) throw new Error("Runtime discovery exceeds the size limit.");
    return buffer.toString("utf8", 0, length);
  } finally { closeSync(fd); }
}
export function readOwner(directory: string): RuntimeOwnerRecord | null {
  runtimeDirectory(directory);
  const content = readPrivateFile(path.join(directory, "OWNER.json"));
  if (content === null) return null;
  let value: RuntimeOwnerRecord;
  try { value = JSON.parse(content); }
  catch { throw new Error("Invalid runtime owner metadata; ownership cannot be safely determined."); }
  if (!value || !UUID.test(value.instanceId) || !Number.isSafeInteger(value.epoch) || value.epoch < 1
      || !Number.isSafeInteger(value.protocolVersion) || value.protocolVersion < 1
      || !Number.isSafeInteger(value.dataVersion) || value.dataVersion < 1
      || !value.owner || !Number.isSafeInteger(value.owner.pid) || value.owner.pid < 1
      || typeof value.owner.host !== "string" || !value.owner.host
      || !(value.owner.start === null || typeof value.owner.start === "string" && value.owner.start.length > 0)
      || !(value.url === null || typeof value.url === "string" && /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value.url) && new URL(value.url).origin === value.url)
      || !value.tokens || !["service", "control", "read"].every(scope => typeof value.tokens[scope as RuntimeServiceScope] === "string" && /^[a-f0-9]{64}$/.test(value.tokens[scope as RuntimeServiceScope]))
      || new Set(Object.values(value.tokens)).size !== 3
      || !(value.build === undefined || (value.build && typeof value.build === "object"
        && typeof value.build.version === "string" && value.build.version.length > 0 && value.build.version.length <= 64
        && typeof value.build.entrypoint === "string" && value.build.entrypoint.length <= 4096
        && Object.keys(value.build).length === 2 && Object.keys(value.build).every(key => key === "version" || key === "entrypoint")))) throw new Error("Invalid runtime owner metadata; ownership cannot be safely determined.");
  return value;
}
/** The writer fence is authoritative; OWNER.json is replaceable discovery.
 * It is never reclaimed by age or by deleting the discovery record. */
export type RuntimeWriterRecord = Pick<RuntimeOwnerRecord, "instanceId" | "epoch" | "owner" | "protocolVersion" | "dataVersion">;
function writerFor(record: RuntimeOwnerRecord): RuntimeWriterRecord {
  return { instanceId: record.instanceId, epoch: record.epoch, owner: record.owner,
    protocolVersion: record.protocolVersion, dataVersion: record.dataVersion };
}
export function readWriter(directory: string): RuntimeWriterRecord | null {
  runtimeDirectory(directory);
  const content = readPrivateFile(path.join(directory, "WRITER.json"));
  if (content === null) return null;
  let value: RuntimeWriterRecord;
  try { value = JSON.parse(content); } catch { throw new Error("Invalid runtime writer owner metadata."); }
  if (!value || !UUID.test(value.instanceId) || !Number.isSafeInteger(value.epoch) || value.epoch < 1
      || !Number.isSafeInteger(value.protocolVersion) || value.protocolVersion < 1
      || !Number.isSafeInteger(value.dataVersion) || value.dataVersion < 1
      || !value.owner || !Number.isSafeInteger(value.owner.pid) || value.owner.pid < 1
      || typeof value.owner.host !== "string" || !value.owner.host
      || !(value.owner.start === null || typeof value.owner.start === "string" && value.owner.start.length > 0)) {
    throw new Error("Invalid runtime writer owner metadata.");
  }
  return value;
}
export function writerMatches(writer: RuntimeWriterRecord | null, record: RuntimeOwnerRecord): boolean {
  return writer !== null && JSON.stringify(writer) === JSON.stringify(writerFor(record));
}
export function ownerState(record: Pick<RuntimeOwnerRecord, "owner">): "live" | "dead" | "unknown" {
  if (record.owner.host !== os.hostname()) return "unknown";
  try {
    if (!processOwnerIsLive(record.owner)) return "dead";
    if (record.owner.start === null) return "unknown";
    const actual = processOwner(record.owner.pid).start;
    return actual === null ? "unknown" : actual === record.owner.start ? "live" : "dead";
  } catch { return "unknown"; }
}
export function compatible(record: Pick<RuntimeOwnerRecord, "protocolVersion" | "dataVersion">): void {
  if (record.protocolVersion !== RUNTIME_PROTOCOL_VERSION || record.dataVersion !== RUNTIME_DATA_VERSION) {
    throw new Error("Runtime service version mismatch; stop the existing owner with its matching client before upgrading.");
  }
}
export function endpointFor(record: RuntimeOwnerRecord, scope: RuntimeServiceScope): RuntimeServiceEndpoint {
  if (!record.url) throw new Error("Runtime owner is starting or unavailable.");
  return { instanceId: record.instanceId, epoch: record.epoch, protocolVersion: record.protocolVersion, dataVersion: record.dataVersion, url: record.url, token: record.tokens[scope], scope };
}
function replacePrivate(directory: string, name: string, value: unknown): void {
  const temporary = path.join(directory, `.write-${randomUUID()}`);
  let created = false;
  try {
    writeStorageFile(temporary, JSON.stringify(value), () => { created = true; });
    replaceStorageFile(temporary, path.join(directory, name)); created = false;
  } finally { if (created) unlinkSync(temporary); }
}
function buildVersion(): string {
  try { return currentRuntimeVersion(); } catch { return "unknown"; }
}
export async function claimOwner(directory: string): Promise<RuntimeOwnerRecord> {
  return withStorageTransaction(directory, () => {
    const writer = readWriter(directory);
    if (writer && ownerState(writer) !== "dead") throw new Error("Runtime service already has a live or unknown writer owner.");
    const previous = readOwner(directory);
    if (previous && ownerState(previous) !== "dead") throw new Error("Runtime service already has a live or unknown owner.");
    const owner = processOwner();
    if (!owner.start) throw new Error("Cannot start runtime service without verified process identity.");
    const content = readPrivateFile(path.join(directory, "EPOCH.json"));
    let epoch = 0;
    if (content !== null) {
      try { epoch = JSON.parse(content).epoch; } catch { throw new Error("Invalid runtime epoch metadata."); }
      if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error("Invalid runtime epoch metadata.");
    }
    epoch = Math.max(epoch, previous?.epoch ?? 0, writer?.epoch ?? 0) + 1;
    if (!Number.isSafeInteger(epoch)) throw new Error("Runtime owner epoch exhausted.");
    const record: RuntimeOwnerRecord = {
      protocolVersion: RUNTIME_PROTOCOL_VERSION, dataVersion: RUNTIME_DATA_VERSION,
      instanceId: randomUUID(), epoch, owner, url: null,
      tokens: { service: token(), control: token(), read: token() },
      build: { version: buildVersion(), entrypoint: process.argv[1] ?? "" },
    };
    replacePrivate(directory, "EPOCH.json", { epoch });
    replacePrivate(directory, "WRITER.json", writerFor(record));
    try { replacePrivate(directory, "OWNER.json", record); }
    catch (error) {
      if (writerMatches(readWriter(directory), record)) {
        unlinkSync(path.join(directory, "WRITER.json")); syncStorageDirectory(directory);
      }
      throw error;
    }
    return record;
  });
}
function owns(actual: RuntimeOwnerRecord | null, expected: RuntimeOwnerRecord): boolean {
  return actual !== null && JSON.stringify(actual) === JSON.stringify(expected);
}
export async function publishOwner(directory: string, record: RuntimeOwnerRecord, url: string): Promise<void> {
  await withStorageTransaction(directory, () => {
    if (!writerMatches(readWriter(directory), record) || !owns(readOwner(directory), record)) throw new Error("Runtime owner changed during startup.");
    const ready = { ...record, url };
    replacePrivate(directory, "OWNER.json", ready);
    record.url = url;
  });
}
export async function releaseOwner(directory: string, record: RuntimeOwnerRecord, identity: Stats): Promise<void> {
  // A changed directory, token or process identity is never ours to release.
  if (!sameFile(lstatSync(runtimeDirectory(directory)), identity)) return;
  await withStorageTransaction(directory, () => {
    if (!sameFile(lstatSync(directory), identity)) return;
    if (writerMatches(readWriter(directory), record)) unlinkSync(path.join(directory, "WRITER.json"));
    if (owns(readOwner(directory), record)) unlinkSync(path.join(directory, "OWNER.json"));
    syncStorageDirectory(directory);
  });
}
