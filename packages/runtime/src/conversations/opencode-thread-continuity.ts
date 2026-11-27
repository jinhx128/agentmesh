import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { startInvocationProcess } from "../invocations/process.js";
import { MemberSessionBindingError } from "../rooms/member-session.js";
import { publishRoomFile, readRoomFile, replaceRoomFile, writeRoomFile } from "../rooms/transactions.js";
import { boundedProviderLaunch } from "./native-boundary.js";
import { openCode2IsolatedEnvironment } from "./opencode2.js";

export interface OpenCodeContinuityInput {
  command: string; cwd: string; sessionId: string; state: string;
  sourceEnv: NodeJS.ProcessEnv; boundedEnv: Record<string, string>; signal?: AbortSignal;
  /** False once this bound member has already run in the private store. */
  allowImport: boolean;
}
const mismatch = () => new MemberSessionBindingError("NATIVE_BINDING_IDENTITY_CHANGED", "OpenCode 原会话、目录或历史与成员绑定不符");
const unavailable = () => new MemberSessionBindingError("NATIVE_RESUME_CHECK_UNAVAILABLE", "暂时无法核实 OpenCode 原会话的完整历史");
const contract = "opencode-instructions-2.2.6-v1";
const limit = 32 * 1024 * 1024;
const sessionID = /^ses_[A-Za-z0-9]{1,128}$/;
const messageID = /^msg_[A-Za-z0-9]+$/;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

type Row = Record<string, SQLOutputValue>;
interface Export { info: { id: string; projectID: string; location: { directory: string }; time: { created: number } }; messages: Array<{ id: string; type: string; text?: string; files?: unknown[]; content?: Array<{ type: string; text?: string }> }>; [key: string]: unknown }
function parseExport(text: string, input: OpenCodeContinuityInput): Export {
  const value = JSON.parse(text) as Export;
  const messages = value.messages;
  if (value.info?.id !== input.sessionId || value.info.location?.directory !== input.cwd || !value.info.projectID || !Number.isSafeInteger(value.info.time?.created)
    || !Array.isArray(messages) || messages.some(m => !m || !messageID.test(m.id)) || new Set(messages.map(m => m.id)).size !== messages.length
    || !messages.some(m => m.type === "user" && (m.text?.trim() || m.files?.length))
    || !messages.some(m => m.type === "assistant" && m.content?.some(part => part.type === "text" && part.text?.trim()))) throw mismatch();
  return value;
}
function dbFile(state: string) { return path.join(state, "home", ".local/share/opencode/opencode.db"); }
function checkDb(file: string) {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const name = file + suffix, stat = lstatSync(name, { throwIfNoEntry: false });
    if (!stat && suffix) continue;
    if (!stat) throw unavailable();
    if (realpathSync(name) !== name || !stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.mode & 0o022) throw mismatch();
  }
}
async function native(input: OpenCodeContinuityInput, state: string, args: string[], missingAllowed = false) {
  // Only native metadata commands run here. Give these private servers no user settings or credentials.
  const launch = boundedProviderLaunch({ toolId: "opencode-cli", contract, command: input.command, args, cwd: input.cwd, state,
    env: { PATH: "/usr/bin:/bin", ...openCode2IsolatedEnvironment }, sourceEnv: { OPENCODE_CONFIG: path.join(state, ".unused-config") } });
  const result = await startInvocationProcess({ ...launch, cwd: input.cwd, timeoutMs: 15000, maxOutputBytes: limit, signal: input.signal }).result;
  if (!result.processGroupGone || !result.closeConfirmed || result.observerFailed || result.overflow || result.timedOut || result.cancelled || !result.spawned) throw unavailable();
  if (result.exitCode === 0) return result.stdout;
  if (missingAllowed && result.exitCode === 1 && result.stderr.trim() === "HTTP 404 Not Found") {
    const error = JSON.parse(result.stdout);
    if (error._tag === "SessionNotFoundError" && error.sessionID === input.sessionId) return null;
  }
  throw unavailable();
}
async function initialized(input: OpenCodeContinuityInput, state: string) {
  const result = await native(input, state, ["api", "--standalone", "GET", `/api/session/${input.sessionId}`], true);
  if (result === null) return false;
  const data = JSON.parse(result).data;
  if (data?.id !== input.sessionId || data.location?.directory !== input.cwd) throw mismatch();
  return true;
}
// These projections correspond to the supported OpenCode 2.2.6 schema.
const fields = {
  project: "id,worktree,vcs,name,icon_url,icon_url_override,icon_color,time_created,time_updated,time_initialized,time_active,time_archived,sandboxes,commands",
  session_v2: "id,project_id,workspace_id,parent_id,fork_session_id,fork_boundary,slug,directory,path,title,version,share_url,summary_additions,summary_deletions,summary_files,summary_diffs,metadata,cost,tokens_input,tokens_output,tokens_reasoning,tokens_cache_read,tokens_cache_write,revert,permission,agent,model,time_created,time_updated,time_busy,time_idle,time_viewed,idle_outcome,time_compacting,time_archived,time_suspended,resume_attempts",
  session_message: "id,session_id,type,seq,time_created,time_updated,data",
  session_part: "message_id,session_id,ordinal,type,call_id,time_created,time_updated,data",
  blob: "hash,mime,bytes,width,height,data,time_created", blob_ref: "session_id,message_id,hash,seq",
};
function copyRows(target: DatabaseSync, table: keyof typeof fields, rows: Iterable<Row>) {
  const columns = fields[table].split(",");
  const insert = target.prepare(`INSERT INTO ${table} (${fields[table]}) VALUES (${columns.map(() => "?").join(",")})`);
  for (const row of rows) insert.run(...columns.map(k => row[k]));
}
/** Stage only the bound session. Native export chmods the database on startup. */
function stageSession(source: DatabaseSync, target: DatabaseSync, input: OpenCodeContinuityInput) {
  const id = input.sessionId;
  const session = source.prepare(`SELECT ${fields.session_v2} FROM session_v2 WHERE id = ?`).get(id);
  if (!session) throw unavailable();
  if (session.directory !== input.cwd || session.permission || session.revert || session.parent_id || session.fork_session_id || session.workspace_id || session.time_compacting || session.time_suspended
    || !session.time_idle || Number(session.time_idle) < Number(session.time_busy) || source.prepare("SELECT 1 FROM session_inbox WHERE session_id = ? LIMIT 1").get(id)) throw mismatch();
  const project = source.prepare(`SELECT ${fields.project} FROM project WHERE id = ?`).get(session.project_id);
  if (!project) throw mismatch();
  const size = source.prepare(`SELECT (SELECT coalesce(sum(length(data)),0) FROM session_message WHERE session_id=?)
    + (SELECT coalesce(sum(length(data)),0) FROM session_part WHERE session_id=?)
    + (SELECT coalesce(sum(bytes),0) FROM blob WHERE hash IN (SELECT hash FROM blob_ref WHERE session_id=?)) AS n`).get(id,id,id);
  if (!size || Number(size.n) > limit) throw unavailable();
  target.prepare("DELETE FROM project_directory WHERE project_id = ?").run(project.id);
  target.prepare("DELETE FROM project WHERE id = ?").run(project.id);
  copyRows(target, "project", [project]); copyRows(target, "session_v2", [session]);
  const messages = source.prepare(`SELECT ${fields.session_message} FROM session_message WHERE session_id = ? ORDER BY seq`).all(id);
  if (!messages.length) throw unavailable();
  copyRows(target, "session_message", messages);
  copyRows(target, "session_part", source.prepare(`SELECT ${fields.session_part} FROM session_part WHERE session_id = ? ORDER BY message_id,ordinal`).iterate(id));
  copyRows(target, "blob", source.prepare(`SELECT ${fields.blob} FROM blob WHERE hash IN (SELECT hash FROM blob_ref WHERE session_id = ?)`).iterate(id));
  copyRows(target, "blob_ref", source.prepare(`SELECT ${fields.blob_ref} FROM blob_ref WHERE session_id = ?`).iterate(id));
  return messages.map(m => m.id);
}

interface Marker { origin: string; messages: number; history: string }
/** A busy shared database can change during import. Only this session's rows are evidence. */
function sessionFingerprint(db: DatabaseSync, id: string) {
  const hash = createHash("sha256");
  const selections = [
    `SELECT ${fields.session_v2} FROM session_v2 WHERE id = ?`,
    `SELECT ${fields.session_message} FROM session_message WHERE session_id = ? ORDER BY seq`,
    `SELECT ${fields.session_part} FROM session_part WHERE session_id = ? ORDER BY message_id,ordinal`,
    `SELECT ${fields.blob_ref} FROM blob_ref WHERE session_id = ? ORDER BY message_id,hash`,
    "SELECT hash,mime,bytes,data FROM blob WHERE hash IN (SELECT hash FROM blob_ref WHERE session_id = ?) ORDER BY hash",
    "SELECT id FROM session_inbox WHERE session_id = ? ORDER BY id",
  ];
  for (const query of selections) {
    hash.update(query);
    for (const row of db.prepare(query).iterate(id)) {
      for (const value of Object.values(row)) {
        hash.update(value instanceof Uint8Array ? createHash("sha256").update(value).digest("hex") : JSON.stringify(value));
        hash.update("\n");
      }
    }
  }
  return hash.digest("hex");
}

function verifiedMarker(marker: string): Marker | undefined {
  const tracked = lstatSync(marker, { throwIfNoEntry: false });
  if (!tracked) return undefined;
  if (realpathSync(marker) !== marker || !tracked.isFile() || tracked.nlink !== 1 || tracked.uid !== process.getuid?.() || tracked.mode & 0o077 || tracked.size > 1024) throw mismatch();
  const value: Marker = JSON.parse(readRoomFile(marker).toString());
  if (!value || !/^[a-f0-9]{64}$/.test(value.origin) || !Number.isSafeInteger(value.messages) || value.messages < 1 || !/^[a-f0-9]{64}$/.test(value.history)) throw mismatch();
  return value;
}
function remember(marker: string, previous: Marker | undefined, origin: string, target: Export) {
  if (previous && (previous.origin !== origin || target.messages.length < previous.messages || digest(JSON.stringify(target.messages.slice(0, previous.messages))) !== previous.history)) throw mismatch();
  if (previous?.messages === target.messages.length) return;
  const value = JSON.stringify({ origin, messages: target.messages.length, history: digest(JSON.stringify(target.messages)) });
  if (!previous) { if (!publishRoomFile(marker, value)) throw mismatch(); return; }
  const tmp = marker + "." + randomUUID();
  try { writeRoomFile(tmp, value); replaceRoomFile(tmp, marker); } finally { rmSync(tmp, { force: true }); }
}

/** Call after acquiring the durable member claim, before delivering any prompt. */
export async function ensureOpenCodeThreadContinuity(input: OpenCodeContinuityInput): Promise<void> {
  let scratch: string | undefined, transfer: string | undefined, source: DatabaseSync | undefined;
  try {
    const { state, cwd, sessionId } = input;
    if (!sessionID.test(sessionId) || realpathSync(cwd) !== cwd || realpathSync(state) !== state) throw mismatch();
    const st = lstatSync(state);
    if (!st.isDirectory() || st.uid !== process.getuid?.() || st.mode & 0o077) throw mismatch();
    if ([input.sourceEnv, input.boundedEnv].some(env => env.OPENCODE_DB || env.OPENCODE_TEST_HOME || env.OPENCODE_DISABLE_CHANNEL_DB)) throw unavailable();
    const original = path.join(input.sourceEnv.XDG_DATA_HOME || path.join(input.sourceEnv.HOME || os.homedir(), ".local/share"), "opencode/opencode.db");
    if (original === dbFile(state)) throw mismatch();
    checkDb(original);
    if (lstatSync(dbFile(state), { throwIfNoEntry: false })) checkDb(dbFile(state));
    const { DatabaseSync } = await import("node:sqlite");
    const originalIdentity = lstatSync(original);
    source = new DatabaseSync(original, { readOnly: true });
    source.exec("PRAGMA busy_timeout = 3000");
    const version = () => source!.prepare("PRAGMA data_version").get()?.data_version;
    let initial = version();
    const targetExists = await initialized(input, state);
    const marker = `${state}.opencode-origin.json`;
    const tracked = verifiedMarker(marker);
    if (!targetExists && (tracked || !input.allowImport)) throw unavailable();
    scratch = mkdtempSync(path.join(path.dirname(state), ".opencode-export-"));
    if (await initialized(input, scratch)) throw mismatch();
    const staged = new DatabaseSync(dbFile(scratch));
    let ids: SQLOutputValue[], observed: string;
    try {
      // The standalone CLI can still be finishing its WAL checkpoint. Take the
      // scratch write lock before reading its schema to avoid SQLITE_BUSY_SNAPSHOT.
      staged.exec("PRAGMA busy_timeout = 3000; BEGIN IMMEDIATE"); source.exec("BEGIN");
      ids = stageSession(source, staged, input);
      observed = sessionFingerprint(source, sessionId);
      staged.exec("COMMIT"); source.exec("COMMIT");
    } finally { staged.close(); }
    const assertCurrent = () => {
      const now = lstatSync(original);
      if (now.dev !== originalIdentity.dev || now.ino !== originalIdentity.ino) throw mismatch();
      const latest = version();
      if (initial === latest) return;
      source!.exec("BEGIN");
      try { if (sessionFingerprint(source!, sessionId) !== observed) throw mismatch(); }
      finally { source!.exec("ROLLBACK"); }
      initial = latest;
    };
    const exportArgs = ["session", "export", "--standalone", sessionId];
    const bytes = await native(input, scratch, exportArgs);
    if (!bytes) throw unavailable();
    const origin = parseExport(bytes, input);
    if (!isDeepStrictEqual(ids, origin.messages.map(m => m.id))) throw mismatch();
    assertCurrent();
    const identity = digest(JSON.stringify([sessionId, cwd, origin.info.projectID, origin.info.time.created, origin.messages]));
    if (tracked && tracked.origin !== identity) throw mismatch();
    if (!targetExists) {
      transfer = path.join(state, `.import-${randomUUID()}.json`);
      writeRoomFile(transfer, bytes);
      const result = await native(input, state, ["session", "import", "--standalone", "--directory", cwd, transfer]);
      if (result?.trim() !== `Imported session: ${sessionId}`) throw mismatch();
    }
    const imported = parseExport((await native(input, state, exportArgs))!, input);
    if (imported.info.projectID !== origin.info.projectID || imported.info.time.created !== origin.info.time.created
      || !isDeepStrictEqual(origin.messages, imported.messages.slice(0, ids.length)) || (!tracked && imported.messages.length !== ids.length)) throw mismatch();
    assertCurrent();
    for (const k of Object.keys(origin)) if (k !== "messages" && k !== "info" && !isDeepStrictEqual(origin[k], imported[k])) throw mismatch();
    remember(marker, tracked, identity, imported);
  } catch (error) {
    if (error instanceof MemberSessionBindingError) throw error;
    throw unavailable();
  } finally {
    source?.close();
    if (transfer) rmSync(transfer, { force: true });
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}
