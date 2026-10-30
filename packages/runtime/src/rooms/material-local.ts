import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RoomCommandError } from "./tasks.js";

// Node does not expose openat. As in fs/anchored-directory.ts, a child validates
// an inherited directory descriptor against its cwd. Every descent repeats the
// descriptor/cwd comparison before resolving the next single path component.
// The parent process never changes cwd, and no content is emitted until the
// bounded read and file-stability checks have both succeeded.
const LOCAL_READ_CHILD = String.raw`
const fs = require("node:fs");
const parts = JSON.parse(process.argv[1]);
const maxBytes = Number(process.argv[2]);
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
try {
  const root = fs.fstatSync(3);
  if (!root.isDirectory() || !same(root, fs.statSync("."))) process.exit(41);
  fs.closeSync(3);
  if (!Array.isArray(parts) || !parts.length || parts.some(p => !p || p === "." || p === ".." || p.includes("/"))) process.exit(41);
  for (const part of parts.slice(0, -1)) {
    const fd = fs.openSync(part, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const anchor = fs.fstatSync(fd);
      process.chdir(part);
      if (!anchor.isDirectory() || !same(anchor, fs.statSync("."))) process.exit(41);
    } finally { fs.closeSync(fd); }
  }
  const fd = fs.openSync(parts.at(-1), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  const chunks = []; let bytes = 0;
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile()) process.exit(41);
    if (before.size > maxBytes) process.exit(42);
    while (true) {
      const chunk = Buffer.alloc(Math.min(65536, maxBytes + 1 - bytes));
      const count = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (!count) break;
      bytes += count;
      if (bytes > maxBytes) process.exit(42);
      chunks.push(chunk.subarray(0, count));
    }
    const after = fs.fstatSync(fd);
    if (after.size !== bytes || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) process.exit(43);
  } finally { fs.closeSync(fd); }
  process.stdout.write(Buffer.concat(chunks));
} catch { process.exit(41); }
`;

export async function readLocalRoomMaterial(workspace: string, locator: string, signal: AbortSignal, maxBytes: number): Promise<Buffer> {
  if (!["darwin", "linux"].includes(process.platform)) throw new RoomCommandError("当前平台尚未验证本地资料安全读取，请上传文本内容");
  const relative = path.relative(workspace, fileURLToPath(locator));
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new RoomCommandError("资料路径超出 workspace 范围");
  signal.throwIfAborted();
  const expected = await lstat(workspace);
  const root = await open(workspace, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const anchor = await root.stat();
    if (!anchor.isDirectory() || expected.isSymbolicLink() || anchor.dev !== expected.dev || anchor.ino !== expected.ino) throw new RoomCommandError("资料根目录已变化");
    signal.throwIfAborted();
    return await new Promise<Buffer>((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", LOCAL_READ_CHILD, JSON.stringify(relative.split(path.sep)), String(maxBytes)], {
        cwd: workspace, env: {}, stdio: ["ignore", "pipe", "ignore", root.fd], signal, windowsHide: true,
      });
      const chunks: Buffer[] = []; let bytes = 0;
      child.stdout!.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBytes) { child.kill("SIGKILL"); reject(new RoomCommandError("资料超过大小上限")); }
        else chunks.push(chunk);
      });
      child.on("error", () => reject(new RoomCommandError(signal.aborted ? "资料读取超时" : "本地资料读取进程无法启动")));
      child.on("close", (code) => {
        if (code === 0 && !signal.aborted && bytes <= maxBytes) resolve(Buffer.concat(chunks));
        else reject(new RoomCommandError(code === 42 ? "资料超过大小上限" : code === 43 ? "资料在读取期间已变化" : "资料路径包含符号链接、已变化或不是普通文件"));
      });
    });
  } finally { await root.close(); }
}
