import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import type { RoomState } from "@agentmesh/core";
import { RoomCommandError } from "./tasks.js";

// Runtime-generated filename, anchored directory, exclusive creation. A failed
// transaction may leave an unreferenced copy; the committed blob is authoritative.
const WRITE_CHILD = String.raw`
const fs = require('node:fs');
try {
  const anchor = fs.fstatSync(3), cwd = fs.statSync('.');
  if (!anchor.isDirectory() || anchor.dev !== cwd.dev || anchor.ino !== cwd.ino) process.exit(41);
  const name = process.argv[1];
  if (!/^[a-f0-9-]{36}\.(md|txt|json)$/.test(name)) process.exit(41);
  const body = fs.readFileSync(0);
  const fd = fs.openSync(name, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try { fs.writeFileSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.fsyncSync(3);
} catch { process.exit(42); }
`;

export function writeRoomArtifactOutput(room: RoomState["room"], versionId: string, format: "md" | "txt" | "json", body: string): void {
  if (!room.outputAnchor || !["darwin", "linux"].includes(process.platform)) throw new RoomCommandError("输出目录尚未验证，请配置受控输出目录");
  let fd: number | undefined;
  try {
    fd = openSync(room.outputPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isDirectory() || stat.dev !== room.outputAnchor.dev || stat.ino !== room.outputAnchor.ino) throw new Error("directory changed");
    const result = spawnSync(process.execPath, ["-e", WRITE_CHILD, `${versionId}.${format}`], { cwd: room.outputPath, env: {}, stdio: ["pipe", "ignore", "ignore", fd], input: body, timeout: 15_000, killSignal: "SIGKILL", windowsHide: true });
    if (result.error || result.status !== 0) throw new Error("exclusive write failed");
  } catch { throw new RoomCommandError("成果输出目录已变化或无法安全写入，未提交版本"); }
  finally { if (fd !== undefined) closeSync(fd); }
}
