import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";

export function readActivityArtifact(authority: string, kind: "call" | "run", id: string, relative: string, options: { full?: boolean } = {}) {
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
    const limit = options.full ? 32 * 1024 * 1024 : 256 * 1024;
    const bytes = Buffer.alloc(limit + 1); let length = 0;
    while (length < bytes.length) { const count = readSync(fd, bytes, length, bytes.length - length, null); if (!count) break; length += count; }
    return { text: bytes.subarray(0, Math.min(length, limit)).toString("utf8"), truncated: length > limit, size: stat.size };
  } finally { closeSync(fd); }
}
