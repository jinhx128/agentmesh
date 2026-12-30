import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentMeshHome } from "../home.js";
import { z } from "zod";
import { processOwnerIsLive } from "../fs/transactions.js";
import { invocationProcessGroupGone } from "./process.js";

const Owner = z.object({ pid: z.number().int().positive(), host: z.string().min(1), start: z.string().nullable() });
const Resource = z.object({ path: z.string().min(1), dev: z.number().int(), ino: z.number().int() });
const Permit = z.object({ schemaVersion: z.literal(1), id: z.uuid(), owner: Owner,
  resources: z.array(Resource).min(1).max(32), phase: z.enum(["reserved", "starting", "running", "releasing"]), process: Owner.nullable(),
  mode: z.enum(["read", "write"]).optional() });
const Server = z.object({ version: z.literal(1), id: z.uuid(), workspace: z.string().min(1), owner: Owner });
export interface LegacyWriterOptions { workspace: string; permitDirectory?: string; roomServerDirectory?: string }
export interface LegacyWriterBlocker { source: "permit" | "server" | "supervisor"; state: "active" | "unknown"; reason: string }
const MAX_RECORD = 64 * 1024, MAX_ENTRIES = 1024;
function missing(error: unknown) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
function within(a: string, b: string) { const relative = path.relative(a, b); return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)); }
function checkDirectory(directory: string, privateMode: boolean): void {
  const root = path.parse(directory).root; let current = root;
  for (const part of directory.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part); const st = lstatSync(current);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("Unsafe legacy metadata directory.");
  }
  const st = lstatSync(directory);
  if (privateMode && ((st.mode & 0o077) !== 0 || process.getuid && st.uid !== process.getuid())) throw new Error("Unsafe legacy metadata permissions.");
}
function readMetadata(file: string): unknown {
  checkDirectory(path.dirname(file), true);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_RECORD || (stat.mode & 0o077) !== 0 || process.getuid && stat.uid !== process.getuid()) throw new Error("Unsafe legacy metadata file.");
    const buffer = Buffer.alloc(MAX_RECORD + 1); let offset = 0;
    while (offset < buffer.length) { const count = readSync(fd, buffer, offset, buffer.length - offset, null); if (!count) break; offset += count; }
    if (offset > MAX_RECORD) throw new Error("Legacy metadata too large.");
    return JSON.parse(buffer.toString("utf8", 0, offset));
  } finally { closeSync(fd); }
}
function processState(owner: z.infer<typeof Owner>): "dead" | "active" | "unknown" {
  if (owner.host !== os.hostname() || owner.start === null) return "unknown";
  try { return processOwnerIsLive(owner) ? "active" : "dead"; } catch { return "unknown"; }
}
/** Strictly metadata-only. Never creates directories, deletes claims or opens room history. */
export async function inspectLegacyWriters(options: LegacyWriterOptions): Promise<{ blockers: LegacyWriterBlocker[] }> {
  const workspace = realpathSync(options.workspace), blockers: LegacyWriterBlocker[] = [];
  const home = agentMeshHome();
  const add = (source: LegacyWriterBlocker["source"], state: LegacyWriterBlocker["state"], reason: string) => blockers.push({ source, state, reason });
  const scan = (directory: string, source: LegacyWriterBlocker["source"], visit: (file: string) => void, privateMode = true) => {
    try {
      checkDirectory(directory, privateMode); const names = readdirSync(directory);
      if (names.length > MAX_ENTRIES) throw new Error("Legacy registry is too large.");
      for (const name of names) visit(path.join(directory, name));
    } catch (error) { if (!missing(error)) add(source, "unknown", "旧执行元数据无法安全读取，需要核对。"); }
  };
  scan(path.join(options.permitDirectory ?? path.join(home, ".local/share/agentmesh/invocation-permits"), "claims"), "permit", file => {
    if (!file.endsWith(".json")) return;
    try {
      const claim = Permit.parse(readMetadata(file));
      // A read-only claim is not an OS sandbox: it does not authorize writes,
      // but its provider could still write outside the flags. Fail closed and
      // treat active/unknown read claims like other unresolved executions.
      const isReadClaim = claim.mode === "read";
      const resources: string[] = [];
      let gone = false;
      for (const resource of claim.resources) {
        if (!path.isAbsolute(resource.path)) throw new Error("Invalid resource.");
        try {
          const resolved = realpathSync(resource.path), stat = lstatSync(resolved);
          if (resolved !== resource.path || !stat.isDirectory() || stat.dev !== resource.dev || stat.ino !== resource.ino) throw new Error("Resource identity changed.");
          resources.push(resolved);
        } catch (error) {
          // A path that no longer exists cannot conflict by itself; the owner state decides whether it is safe to drop.
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          gone = true;
        }
      }
      const owner = processState(claim.owner);
      // Leftover from a finished run whose scratch paths are gone: nothing to reconcile, and it must not block every workspace.
      if (gone && !resources.length && owner === "dead") return;
      if (gone) { add("permit", "unknown", "旧写许可的部分资源已不存在，无法确认它是否影响此工作空间。"); return; }
      if (!resources.some(resource => within(resource, workspace) || within(workspace, resource))) return;
      if (claim.phase === "reserved" && claim.process === null && owner === "dead") return;
      if (claim.process && claim.process.host === os.hostname() && process.platform !== "win32"
          && (owner === "dead" || claim.phase === "releasing") && invocationProcessGroupGone(claim.process.pid)) return;
      add("permit", claim.phase === "starting" || owner === "unknown" ? "unknown" : "active",
        isReadClaim
          ? "只读执行许可仍活动或结果未知；只读约束不是沙箱，不能确认该执行不会写入。"
          : "旧写许可仍活动或执行结果未知，不能启用同目录新写者。");
    } catch { add("permit", "unknown", "旧写许可格式、权限或目录身份无法验证。"); }
  });
  scan(options.roomServerDirectory ?? path.join(home, ".local/share/agentmesh/room-servers"), "server", file => {
    if (!file.endsWith(".json")) return;
    try {
      const server = Server.parse(readMetadata(file));
      const original = realpathSync(server.workspace);
      if (!within(original, workspace) && !within(workspace, original)) return;
      const state = processState(server.owner); if (state !== "dead") add("server", state, "旧Room服务仍持有此工作空间，请安全停止后再执行。");
    } catch { add("server", "unknown", "旧Room服务身份无法验证。"); }
  });
  scan(path.join(workspace, ".agentmesh/rooms"), "supervisor", directory => {
    try {
      checkDirectory(directory, true);
      const owner = Owner.parse(readMetadata(path.join(directory, "supervisor/OWNER.json")));
      const state = processState(owner); if (state !== "dead") add("supervisor", state, "旧Room调度所有者仍活动或身份未知。");
    } catch (error) { if (!missing(error)) add("supervisor", "unknown", "旧Room调度所有者无法安全验证。"); }
  });
  return { blockers };
}
export async function assertNoLegacyWriters(options: LegacyWriterOptions): Promise<void> {
  if ((await inspectLegacyWriters(options)).blockers.length) throw new Error("Legacy writers conflict: reconcile old owner/permit evidence before execution.");
}
