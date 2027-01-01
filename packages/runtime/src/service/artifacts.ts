import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, unlinkSync, writeSync, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_PREVIEW_BYTES, readFileContent } from "../file-content/content.js";

const PREVIEW_MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
};

type ActivityKind = "call" | "run";

function ownedByCurrentUser(stat: { uid: number }): boolean {
  return !process.getuid || stat.uid === process.getuid();
}

function relativeArtifactParts(relative: string): string[] {
  if (!relative || relative.includes("\\") || path.isAbsolute(relative) || relative.includes("\0")
    || relative.split("/").some(part => !part || part === "." || part === "..")) throw new Error("INVALID_ARTIFACT");
  return relative.split("/");
}

function activityArtifactPath(authority: string, kind: ActivityKind, id: string, relative: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(id)) throw new Error("INVALID_ARTIFACT");
  const parts = relativeArtifactParts(relative);
  const root = path.join(authority, `${kind}s`, id), file = path.join(root, ...parts);
  let current = authority;
  for (const part of path.relative(authority, file).split(path.sep)) {
    current = path.join(current, part); const stat = lstatSync(current);
    if (stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || !ownedByCurrentUser(stat)) throw new Error("INVALID_ARTIFACT");
  }
  if (realpathSync(file) !== file) throw new Error("INVALID_ARTIFACT");
  return file;
}

function openVerifiedArtifact(file: string, forbiddenModeBits: number) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & forbiddenModeBits) !== 0 || !ownedByCurrentUser(stat)) throw new Error("INVALID_ARTIFACT");
    return { fd, size: stat.size };
  } catch (error) { closeSync(fd); throw error; }
}

function openActivityArtifactFile(authority: string, kind: ActivityKind, id: string, relative: string) {
  return openVerifiedArtifact(activityArtifactPath(authority, kind, id, relative), 0o077);
}

function readBoundedBytes(fd: number, limit: number, size: number): { bytes: Buffer; length: number; truncated: boolean } {
  const expected = Math.min(Math.max(0, size), limit);
  const bytes = Buffer.alloc(expected + 1); let length = 0;
  while (length < bytes.length) { const count = readSync(fd, bytes, length, bytes.length - length, null); if (!count) break; length += count; }
  return { bytes, length, truncated: length > expected };
}

function previewMime(relative: string, bytes: Buffer): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const head = bytes.subarray(0, 12).toString("latin1");
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return "image/gif";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
  return PREVIEW_MIME[path.extname(relative).toLowerCase()] ?? "application/octet-stream";
}

function readTextFromFile(fd: number, size: number, options: { full?: boolean }) {
  const limit = options.full ? 32 * 1024 * 1024 : 256 * 1024;
  const { bytes, length, truncated } = readBoundedBytes(fd, limit, size);
  return { text: bytes.subarray(0, Math.min(length, limit)).toString("utf8"), truncated, size };
}

export function readActivityArtifact(authority: string, kind: ActivityKind, id: string, relative: string, options: { full?: boolean } = {}) {
  const { fd, size } = openActivityArtifactFile(authority, kind, id, relative);
  try { return readTextFromFile(fd, size, options); } finally { closeSync(fd); }
}

function privateDirectory(directory: string): boolean {
  try {
    const stat = lstatSync(directory);
    return stat.isDirectory() && (stat.mode & 0o077) === 0 && ownedByCurrentUser(stat);
  } catch { return false; }
}

let fallbackRevealRoot: string | undefined;

/** Shared tmp root is reused only when it is still a private directory; otherwise fall back to a unique 0700 root. */
function revealRoot(): string {
  const shared = path.join(os.tmpdir(), "agentmesh-attachment-reveal");
  if (!existsSync(shared)) {
    try { mkdirSync(shared, { mode: 0o700 }); } catch {}
  }
  if (privateDirectory(shared)) return shared;
  if (!fallbackRevealRoot || !privateDirectory(fallbackRevealRoot)) {
    fallbackRevealRoot = mkdtempSync(path.join(os.tmpdir(), "agentmesh-attachment-reveal-"));
  }
  return fallbackRevealRoot;
}

function ensureRevealDirectory(root: string, segments: string[]): string {
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat: Stats | undefined;
    try { stat = lstatSync(current); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!stat) {
      try { mkdirSync(current, { mode: 0o700 }); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      stat = lstatSync(current);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory() || !ownedByCurrentUser(stat)) throw new Error("INVALID_ARTIFACT");
    chmodSync(current, 0o700);
  }
  return current;
}

function linkIfAbsent(source: string, target: string): boolean {
  try { linkSync(source, target); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

function fileMatches(target: string, size: number, digest: string): boolean {
  let targetFd: number;
  try { targetFd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return false; }
  try {
    const stat = fstatSync(targetFd);
    if (!stat.isFile() || stat.size !== size) return false;
    const hash = createHash("sha256"), buffer = Buffer.alloc(64 * 1024);
    let total = 0;
    while (total <= size) {
      const count = readSync(targetFd, buffer, 0, Math.min(buffer.length, size - total + 1), null);
      if (!count) break;
      total += count;
      if (total > size) return false;
      hash.update(buffer.subarray(0, count));
    }
    return total === size && hash.digest("hex") === digest;
  } catch { return false; } finally { closeSync(targetFd); }
}

function safeRevealFileName(relative: string): string {
  const cleaned = path.basename(relative).replace(/[\u0000-\u001f\u007f]/g, "_");
  return !cleaned || cleaned === "." || cleaned === ".." ? "attachment" : cleaned;
}

/**
 * Copies an opened artifact into a sibling temp file, then publishes it by hard link so an
 * existing reveal copy is never truncated or overwritten. Edited copies stay untouched and a
 * content-addressed sibling name is used instead; partial copies are removed on failure.
 */
export function publishRevealCopy(fd: number, size: number, directory: string, fileName: string): string {
  const tempPath = path.join(directory, `.copy-${randomBytes(8).toString("hex")}`);
  const tempFd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const hash = createHash("sha256");
    try {
      const buffer = Buffer.alloc(64 * 1024);
      let offset = 0;
      while (offset < size) {
        const count = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (!count) break;
        hash.update(buffer.subarray(0, count));
        let written = 0;
        while (written < count) written += writeSync(tempFd, buffer, written, count - written);
        offset += count;
      }
      if (offset !== size) throw new Error("INVALID_ARTIFACT");
      fchmodSync(tempFd, 0o600);
    } finally { closeSync(tempFd); }
    const digest = hash.digest("hex");
    const primary = path.join(directory, fileName);
    if (linkIfAbsent(tempPath, primary)) return primary;
    if (fileMatches(primary, size, digest)) return primary;
    const ext = path.extname(fileName), stem = fileName.slice(0, fileName.length - ext.length) || "attachment";
    const short = digest.slice(0, 8);
    for (let attempt = 0; attempt < 100; attempt++) {
      const candidate = path.join(directory, attempt === 0 ? `${stem}-${short}${ext}` : `${stem}-${short}-${attempt}${ext}`);
      if (linkIfAbsent(tempPath, candidate)) return candidate;
      if (fileMatches(candidate, size, digest)) return candidate;
    }
    throw new Error("INVALID_ARTIFACT");
  } finally {
    try { unlinkSync(tempPath); } catch {}
  }
}

/**
 * Copies a verified artifact to a safe reveal directory outside the private authority tree.
 * Finder writes .DS_Store next to revealed files, which must never land inside validated storage.
 */
export function prepareActivityArtifactRevealPath(authority: string, kind: ActivityKind, id: string, relative: string) {
  const { fd, size } = openActivityArtifactFile(authority, kind, id, relative);
  try {
    const authorityKey = createHash("sha256").update(path.resolve(authority)).digest("hex").slice(0, 16);
    const directory = ensureRevealDirectory(revealRoot(), [authorityKey, `${kind}s`, id]);
    return publishRevealCopy(fd, size, directory, safeRevealFileName(relative));
  } finally { closeSync(fd); }
}

async function readAttachmentPreviewFromFile(fd: number, size: number, relative: string, options: { name?: string; mimeType?: string; limit?: number }) {
  const buffer = Buffer.alloc(Math.min(size, MAX_PREVIEW_BYTES));
  let length = 0;
  while (length < buffer.length) { const count = readSync(fd, buffer, length, buffer.length - length, null); if (!count) break; length += count; }
  const bytes = buffer.subarray(0, length);
  const name = options.name?.trim() || path.basename(relative);
  const mimeType = options.mimeType?.trim() || previewMime(relative, bytes.subarray(0, 64));
  const content = await readFileContent(name, mimeType, bytes, size, options.limit ?? 256 * 1024);
  return {
    path: name,
    size,
    mimeType: content.mimeType,
    text: content.text,
    truncated: content.truncated,
    binary: content.binary,
    ...(content.reason ? { reason: content.reason } : {}),
  };
}

/** Extracts a record attachment the same way conversation files are previewed (text, PDF, DOCX, XLSX). */
export async function readActivityAttachmentPreview(
  authority: string, kind: ActivityKind, id: string, relative: string,
  options: { name?: string; mimeType?: string; limit?: number } = {},
) {
  const { fd, size } = openActivityArtifactFile(authority, kind, id, relative);
  try { return await readAttachmentPreviewFromFile(fd, size, relative, options); } finally { closeSync(fd); }
}

function readAttachmentBase64FromFile(fd: number, size: number, relative: string, options: { limit?: number }) {
  const limit = options.limit ?? 16 * 1024 * 1024;
  const { bytes, length, truncated } = readBoundedBytes(fd, limit, size);
  const data = bytes.subarray(0, Math.min(length, limit));
  return {
    data: data.toString("base64"),
    truncated,
    size,
    mimeType: previewMime(relative, data),
  };
}

/** Binary attachment previews (call attachments) as base64 so the Studio can show images inline. */
export function readActivityArtifactBase64(authority: string, kind: ActivityKind, id: string, relative: string, options: { limit?: number } = {}) {
  const { fd, size } = openActivityArtifactFile(authority, kind, id, relative);
  try { return readAttachmentBase64FromFile(fd, size, relative, options); } finally { closeSync(fd); }
}
