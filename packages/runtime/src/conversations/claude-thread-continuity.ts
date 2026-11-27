import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemberSessionBindingError } from "../rooms/member-session.js";
import { publishRoomFile, roomDirectory } from "../rooms/transactions.js";

const mismatch = () => new MemberSessionBindingError("NATIVE_BINDING_IDENTITY_CHANGED", "Claude 原会话记录与绑定的成员目录或会话 ID 不匹配");
const unavailable = () => new MemberSessionBindingError("NATIVE_RESUME_CHECK_UNAVAILABLE", "暂时无法读取 Claude 原会话记录");
const maxTranscriptBytes = 32n * 1024n * 1024n;
const sessionUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// Claude Code 2.1.319 uses the original cwd for the hash when the escaped name exceeds 200 characters.
function projectKey(cwd: string): string {
  const key = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (key.length <= 200) return key;
  let hash = 0;
  for (let i = 0; i < cwd.length; i++) hash = (31 * hash + cwd.charCodeAt(i)) | 0;
  return `${key.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

function sameSnapshot(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeNs === b.ctimeNs;
}

function readTranscript(file: string, cwd: string, sessionId: string): Buffer | undefined {
  const entry = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile() || realpathSync(file) !== file || entry.nlink !== 1n || entry.uid !== BigInt(process.getuid!()) || (entry.mode & 0o022n)) throw mismatch();
  if (entry.size > maxTranscriptBytes) throw unavailable();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameSnapshot(entry, fstatSync(fd, { bigint: true }))) throw mismatch();
    // Read a fixed snapshot. An append or replacement during verification cannot silently truncate history.
    const bytes = Buffer.allocUnsafe(Number(entry.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw mismatch();
      offset += count;
    }
    let start = 0, hasConversation = false;
    while (start < bytes.length) {
      const end = bytes.indexOf(10, start);
      if (end < 0 || end === start) throw mismatch();
      const row = JSON.parse(bytes.toString("utf8", start, end));
      if (!row || row.sessionId !== sessionId || (row.cwd !== undefined && row.cwd !== cwd) || row.isSidechain === true) throw mismatch();
      if (row.type === "user" || row.type === "assistant") {
        if (row.cwd !== cwd || !sessionUuid.test(row.uuid) || row.message?.role !== row.type) throw mismatch();
        hasConversation = true;
      }
      start = end + 1;
    }
    if (!hasConversation || !sameSnapshot(entry, lstatSync(file, { bigint: true }))) throw mismatch();
    return bytes;
  } catch (error) {
    if (error instanceof SyntaxError) throw mismatch();
    throw error;
  } finally { closeSync(fd); }
}

/** Called for an existing, claimed member binding before launching bounded Claude. Only its
 * canonical project and explicit native ID are eligible. Never copy memory, indexes, or other sessions. */
export function attachOriginalClaudeSession(state: string, sourceEnv: NodeJS.ProcessEnv, cwd: string, sessionId: string): void {
  try {
    if (!sessionUuid.test(sessionId) || realpathSync(cwd) !== cwd || realpathSync(state) !== state) throw mismatch();
    const stateStat = lstatSync(state);
    if (!stateStat.isDirectory() || stateStat.uid !== process.getuid?.() || stateStat.mode & 0o077) throw mismatch();
    const sourceHome = path.resolve(cwd, sourceEnv.CLAUDE_CONFIG_DIR || path.join(sourceEnv.HOME || os.homedir(), ".claude"));
    const project = projectKey(cwd), name = `${sessionId}.jsonl`;
    const source = path.join(sourceHome, "projects", project, name);
    const directory = roomDirectory(state, ["claude", "projects", project], true);
    const destination = path.join(directory, name);
    const existing = readTranscript(destination, cwd, sessionId);
    const original = source === destination ? existing : readTranscript(source, cwd, sessionId);
    if (existing) {
      if (original && !existing.subarray(0, original.length).equals(original)) throw mismatch();
      return;
    }
    if (!original) throw unavailable();
    // Publish atomically without sharing a writable inode with the ordinary provider home.
    if (!publishRoomFile(destination, original)) {
      const winner = readTranscript(destination, cwd, sessionId);
      if (!winner?.subarray(0, original.length).equals(original)) throw mismatch();
    }
  } catch (error) {
    if (error instanceof MemberSessionBindingError) throw error;
    throw unavailable();
  }
}
