import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Durable storage primitives shared by conversations, invocations, workspaces and the
 * service: atomic publish, validated paths, process-owned locks. Moved here from
 * rooms/ because the room domain is only one caller. */

export function storageDirectory(base: string, parts: string[], create = false): string {
  let current = base;
  for (const part of parts) {
    if (!/^[a-zA-Z0-9_.:-]+$/.test(part) || part === "." || part === "..") throw new Error("invalid storage path");
    current = path.join(current, part);
    if (create) {
      try { mkdirSync(current, { mode: 0o700 }); syncStorageDirectory(path.dirname(current)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("storage directory must not be a symlink");
  }
  return current;
}
export function syncStorageDirectory(directory: string, flush: (fd: number) => void = fsyncSync): boolean {
  let fd: number | undefined;
  try { fd = openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW); flush(fd); return true; }
  catch (error) {
    // Some local filesystems do not implement directory fsync. File contents
    // remain synced; callers that require power-loss durability must reject false.
    if (["EINVAL", "ENOTSUP", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}
export function readStorageFile(file: string): Buffer {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("storage requires a regular file");
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
export function writeStorageFile(file: string, content: string | Buffer, onCreated?: () => void): void {
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { onCreated?.(); writeFileSync(fd, content); fsyncSync(fd); }
  finally { closeSync(fd); }
}
/** Publish a complete file without replacing an existing immutable object. */
export function publishStorageFile(file: string, content: string | Buffer, onPublished?: () => void): boolean {
  const temporary = path.join(path.dirname(file), `.write-${randomUUID()}`);
  let ownsTemporary = false;
  try {
    writeStorageFile(temporary, content, () => { ownsTemporary = true; });
    try { linkSync(temporary, file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
    // Ownership starts at link(), even if the following fsync/cleanup fails.
    onPublished?.();
    syncStorageDirectory(path.dirname(file));
    return true;
  } finally { if (ownsTemporary) unlinkSync(temporary); }
}
export function replaceStorageFile(temporary: string, target: string): void {
  if (existsSync(target) && !lstatSync(target).isFile()) throw new Error("storage pointer must be a regular file");
  renameSync(temporary, target);
  syncStorageDirectory(path.dirname(target));
}

interface Owner { pid: number; host: string; start: string | null }
export function processOwner(pid = process.pid): Owner { return { pid, host: os.hostname(), start: processStart(pid, 1000) }; }
export function processOwnerIsLive(owner: Owner): boolean { return liveOwner(owner, 1000); }
interface Claim extends Owner { token: string; ticket?: number }
function processStart(pid: number, remainingMs: number): string | null {
  if (remainingMs <= 0) return null;
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const ticks = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return ticks && /^\d+$/.test(ticks) ? `${boot}:${ticks}` : null;
    }
    if (process.platform === "darwin") {
      return execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: Math.max(1, Math.min(1000, Math.floor(remainingMs))), stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).trim() || null;
    }
  } catch { /* Unknown owner identity is never grounds for stealing a lock. */ }
  return null;
}
function liveOwner(owner: Owner, remainingMs: number): boolean {
  if (owner.host !== os.hostname()) throw new Error("storage locks support one local host only");
  try { process.kill(owner.pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; return true; }
  const actual = owner.start === null ? null : processStart(owner.pid, remainingMs);
  return actual === null || owner.start === null || actual === owner.start;
}

/** Local filesystem bakery lock. Only our own immutable claims are removed.
 * No timeout or heartbeat can evict a live writer. The operation is synchronous;
 * the timeout only bounds acquisition. Supervisor leases use a separate scope.
 */
export async function withStorageTransaction<T>(directory: string, operation: () => T, timeoutMs = 5000): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error("invalid lock timeout");
  const deadline = performance.now() + timeoutMs;
  const checkDeadline = () => { if (performance.now() >= deadline) throw new Error("storage busy: acquisition deadline exceeded"); };
  const locks = storageDirectory(directory, ["locks"], true);
  const identity = lstatSync(locks);
  const assertIdentity = () => {
    const actual = lstatSync(locks);
    if (!actual.isDirectory() || actual.dev !== identity.dev || actual.ino !== identity.ino) throw new Error("lock directory changed");
  };
  checkDeadline();
  const owner: Claim = { pid: process.pid, host: os.hostname(), start: processStart(process.pid, deadline - performance.now()), token: randomUUID() };
  const choosing = path.join(locks, `${owner.token}.choosing`), candidate = path.join(locks, `${owner.token}.candidate`);
  let ownsChoosing = false, ownsCandidate = false;
  const scan = (suffix: "choosing" | "candidate"): Claim[] => {
    checkDeadline();
    assertIdentity();
    const claims: Claim[] = [];
    for (const name of readdirSync(locks).filter((name) => name.endsWith(`.${suffix}`))) {
      checkDeadline();
      let claim: Claim;
      try { claim = JSON.parse(readStorageFile(path.join(locks, name)).toString("utf8")); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      if (!claim || !Number.isSafeInteger(claim.pid) || claim.pid <= 0 || typeof claim.host !== "string"
        || !(claim.start === null || typeof claim.start === "string") || !/^[a-f0-9-]{36}$/.test(claim.token)
        || name !== `${claim.token}.${suffix}` || (suffix === "candidate" && (!Number.isSafeInteger(claim.ticket) || claim.ticket! < 1))) throw new Error("invalid owner claim");
      if (claim.token !== owner.token && liveOwner(claim, deadline - performance.now())) claims.push(claim);
    }
    assertIdentity();
    return claims;
  };
  try {
    checkDeadline();
    assertIdentity();
    publishStorageFile(choosing, JSON.stringify(owner), () => { ownsChoosing = true; });
    if (!ownsChoosing) throw new Error("owner token collision");
    const maximum = scan("candidate").reduce((max, claim) => Math.max(max, claim.ticket!), 0);
    if (maximum >= Number.MAX_SAFE_INTEGER) throw new Error("owner ticket exhausted");
    owner.ticket = maximum + 1;
    assertIdentity();
    publishStorageFile(candidate, JSON.stringify(owner), () => { ownsCandidate = true; });
    if (!ownsCandidate) throw new Error("owner token collision");
    unlinkSync(choosing); ownsChoosing = false;
    while (true) {
      // Two fresh directory scans in this order are essential: candidate is
      // published before choosing disappears, so its handover cannot be missed.
      const choosingClaims = scan("choosing");
      const candidates = scan("candidate");
      checkDeadline();
      if (!choosingClaims.length && !candidates.some((claim) => claim.ticket! < owner.ticket! || (claim.ticket === owner.ticket && claim.token < owner.token))) break;
      await delay(Math.min(10, Math.max(1, deadline - performance.now())));
    }
    assertIdentity();
    checkDeadline();
    const result = operation();
    if (result && typeof (result as { then?: unknown }).then === "function") throw new Error("storage transaction must be synchronous");
    assertIdentity();
    return result;
  } finally {
    // Never unlink in a replacement directory, and never remove another token.
    assertIdentity();
    if (ownsChoosing) unlinkSync(choosing);
    if (ownsCandidate) unlinkSync(candidate);
  }
}
