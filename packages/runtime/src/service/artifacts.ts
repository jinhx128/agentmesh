import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";

const PREVIEW_MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
};

function openActivityArtifactFile(authority: string, kind: "call" | "run", id: string, relative: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(id) || !relative || relative.includes("\\")
    || relative.split("/").some(part => !part || part === "." || part === "..") || path.isAbsolute(relative) || relative.includes("\0")) throw new Error("INVALID_ARTIFACT");
  const root = path.join(authority, `${kind}s`, id), file = path.join(root, relative);
  let current = authority;
  for (const part of path.relative(authority, file).split(path.sep)) {
    current = path.join(current, part); const stat = lstatSync(current);
    if (stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || process.getuid && stat.uid !== process.getuid()) throw new Error("INVALID_ARTIFACT");
  }
  if (realpathSync(file) !== file) throw new Error("INVALID_ARTIFACT");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd); if (!stat.isFile()) throw new Error("INVALID_ARTIFACT");
    return { fd, size: stat.size };
  } catch (error) { closeSync(fd); throw error; }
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

export function readActivityArtifact(authority: string, kind: "call" | "run", id: string, relative: string, options: { full?: boolean } = {}) {
  const { fd, size } = openActivityArtifactFile(authority, kind, id, relative);
  try {
    const limit = options.full ? 32 * 1024 * 1024 : 256 * 1024;
    const { bytes, length, truncated } = readBoundedBytes(fd, limit, size);
    return { text: bytes.subarray(0, Math.min(length, limit)).toString("utf8"), truncated, size };
  } finally { closeSync(fd); }
}

/** Binary attachment previews (call attachments) as base64 so the Studio can show images inline. */
export function readActivityArtifactBase64(authority: string, kind: "call" | "run", id: string, relative: string, options: { limit?: number } = {}) {
  const { fd, size } = openActivityArtifactFile(authority, kind, id, relative);
  try {
    const limit = options.limit ?? 16 * 1024 * 1024;
    const { bytes, length, truncated } = readBoundedBytes(fd, limit, size);
    const data = bytes.subarray(0, Math.min(length, limit));
    return {
      data: data.toString("base64"),
      truncated,
      size,
      mimeType: previewMime(relative, data),
    };
  } finally { closeSync(fd); }
}
