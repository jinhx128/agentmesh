import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, readdirSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { ConversationStorage } from "../conversations/storage.js";
import { readStorageFile, replaceStorageFile, storageDirectory, withStorageTransaction, writeStorageFile } from "../fs/transactions.js";
import { readActivityArtifact } from "./artifacts.js";
import type { RuntimeCliWorkerCommand, RuntimeCliWorkerResult } from "./types.js";

export interface ActivityRequest {
  command: RuntimeCliWorkerCommand; args: string[]; cwd: string; configPath?: string;
  requestId: string; conversationId?: string; workItemId?: string;
}
export interface ActivityRecord {
  id: string; kind: "call" | "run"; workspaceId: string; conversationId: string | null;
  workItemId: string | null; status: "completed" | "cancelled" | "unknown" | "running" | "not_spawned";
  artifactRef: string; result?: RuntimeCliWorkerResult;
  /** Display title as written to call.json / status.json; derived when records are read. */
  title?: string;
  /** Start time for list grouping; the journal keeps no clock, so it is derived when records are read. */
  createdAt?: string;
  /** Outcome from the artifact, independent of the worker journal status and exit code. */
  outcome?: { status?: string; exitCode?: number | null };
  /** Workspace name and path so clients show the real workspace instead of an opaque id. */
  workspaceLabel?: string;
  workspacePath?: string;
}
interface Journal {
  schemaVersion: 1; requestId: string; digest: string; record: ActivityRecord | null;
  state: "prepared" | "completed" | "not_spawned"; result?: RuntimeCliWorkerResult; attempts?: number;
  /** Tombstone written before destructive removal so a crash can resume deletion. */
  removed?: true;
}
export class ActivityError extends Error { constructor(readonly code: string) { super(code); } }
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** Subprocesses may create run artifacts with the umbrella 022 mode; authority files must remain private. */
export function secureActivityTree(root: string): void {
  const stat = lstatSync(root);
  if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new ActivityError("UNSAFE_ACTIVITY_ARTIFACT");
  if (stat.isDirectory()) {
    chmodSync(root, 0o700);
    for (const name of readdirSync(root)) secureActivityTree(path.join(root, name));
  } else chmodSync(root, 0o600);
}
async function write(root: string, file: string, journal: Journal) {
  await withStorageTransaction(path.dirname(root), () => {
    const temporary = `${file}.${randomUUID()}.tmp`;
    writeStorageFile(temporary, JSON.stringify(journal)); replaceStorageFile(temporary, file);
  });
}
function read(file: string): Journal {
  const bytes = readStorageFile(file); if (bytes.length > 2 * 1024 * 1024) throw new ActivityError("INVALID_REQUEST_JOURNAL");
  const journal = JSON.parse(bytes.toString("utf8")) as Journal;
  if (journal.schemaVersion !== 1 || !["prepared", "completed", "not_spawned"].includes(journal.state) || typeof journal.digest !== "string") throw new ActivityError("INVALID_REQUEST_JOURNAL");
  return journal;
}
export function createActivityJournal(root: string) {
  const store = new ConversationStorage({ root });
  const inFlight = new Map<string, { digest: string; result: Promise<RuntimeCliWorkerResult> }>();
  const liveJournals = new Set<string>();
  // Journal files may be reached through different path spellings; the basename is stable.
  const liveNames = new Set<string>();
  const journalLocks = new Map<string, Promise<unknown>>();
  type CachedJournal = {
    journalStat: string;
    journal: Journal | null;
    fallbackCreatedAt: string;
    artifactStat: string;
    metadata: Pick<ActivityRecord, "createdAt" | "title" | "outcome">;
  };
  const journalCache = new Map<string, CachedJournal>();
  const fileStatSignature = (stat: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
    `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  const artifactStatSignature = (authority: string, kind: "call" | "run", id: string): string => {
    const file = path.join(authority, `${kind}s`, id, kind === "call" ? "call.json" : "status.json");
    try { return fileStatSignature(lstatSync(file, { bigint: true })); } catch { return ""; }
  };
  const readSnapshot = async (): Promise<ActivityRecord[]> => {
    await store.initialize();
    const records: ActivityRecord[] = [];
    const seen = new Set<string>();
    for (const workspace of store.listClientWorkspaces()) {
      const authority = path.join(root, "activity", workspace.id);
      const directory = path.join(authority, "requests");
      if (!existsSync(directory)) continue;
      for (const name of readdirSync(directory)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const file = path.join(directory, name);
        let stat;
        try { stat = lstatSync(file, { bigint: true }); } catch { continue; }
        const journalStat = fileStatSignature(stat);
        let cached = journalCache.get(file);
        if (!cached || cached.journalStat !== journalStat) {
          let journal: Journal | null = null;
          try { journal = read(file); } catch { journal = null; }
          cached = {
            journalStat, journal,
            fallbackCreatedAt: new Date(Number(stat.mtimeMs)).toISOString(),
            artifactStat: "", metadata: {},
          };
          journalCache.set(file, cached);
        }
        seen.add(file);
        const journal = cached.journal;
        if (!journal || journal.removed) continue;
        const record = journal.record;
        if (!record || typeof record.id !== "string") continue;
        if (record.kind === "call" || record.kind === "run") {
          // The artifact is updated independently of the request journal (for example a
          // Run's status.json after the creation worker exits), so refresh its metadata when it changes.
          const artifactStat = artifactStatSignature(authority, record.kind, record.id);
          if (cached.artifactStat !== artifactStat) {
            cached.metadata = recordMetadata(authority, record.kind, record.id);
            cached.artifactStat = artifactStat;
          }
        }
        const status = journal.state === "not_spawned" ? "not_spawned"
          : journal.result?.status ?? (journal.state === "prepared" ? liveNames.has(name) ? "running" : "unknown" : "completed");
        records.push({
          ...record, workspaceLabel: workspace.label, workspacePath: workspace.path,
          title: displayTitle(record.title) ?? cached.metadata.title,
          createdAt: record.createdAt ?? cached.metadata.createdAt ?? cached.fallbackCreatedAt,
          outcome: cached.metadata.outcome, status, ...(journal.result ? { result: journal.result } : {}),
        });
      }
    }
    for (const file of journalCache.keys()) {
      if (!seen.has(file)) journalCache.delete(file);
    }
    return records;
  };
  const withJournalLock = <T>(file: string, task: () => Promise<T>): Promise<T> => {
    const previous = journalLocks.get(file) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    journalLocks.set(file, next);
    void next.finally(() => { if (journalLocks.get(file) === next) journalLocks.delete(file); }).catch(() => {});
    return next;
  };
  return {
    async records(kind: "call" | "run", workspaceId?: string, recordId?: string): Promise<ActivityRecord[]> {
      const entries = await readSnapshot();
      return entries
        .filter(record => record.kind === kind && (!workspaceId || record.workspaceId === workspaceId) && (!recordId || record.id === recordId))
        .map(record => ({ ...record }));
    },
    async remove(kind: "call" | "run", workspaceId: string, recordId: string): Promise<ActivityRecord> {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(recordId)) throw new ActivityError("INVALID_ACTIVITY_ID");
      await store.initialize();
      if (!store.listClientWorkspaces().some(workspace => workspace.id === workspaceId)) throw new ActivityError("ACTIVITY_NOT_FOUND");
      const authority = path.join(root, "activity", workspaceId), directory = path.join(authority, "requests");
      if (!existsSync(directory)) throw new ActivityError("ACTIVITY_NOT_FOUND");
      for (const name of readdirSync(directory)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const file = path.join(directory, name);
        let journal: Journal;
        try { journal = read(file); } catch { continue; }
        const record = journal.record;
        if (!record || record.kind !== kind || record.id !== recordId) continue;
        // A live process still owns this record; removing it would drop its evidence.
        if (liveNames.has(name)) throw new ActivityError("ACTIVITY_RUNNING");
        await withJournalLock(file, async () => {
          if (!existsSync(file)) throw new ActivityError("ACTIVITY_NOT_FOUND");
          const latest = read(file);
          const latestRecord = latest.record;
          if (!latestRecord || latestRecord.kind !== kind || latestRecord.id !== recordId) throw new ActivityError("ACTIVITY_NOT_FOUND");
          if (liveNames.has(name)) throw new ActivityError("ACTIVITY_RUNNING");
          if (!latest.removed) {
            await write(root, file, {
              schemaVersion: 1, requestId: latest.requestId, digest: latest.digest, record: latestRecord,
              state: "completed", attempts: latest.attempts, removed: true,
            });
          }
          removeRecordDirectory(authority, kind, recordId);
          await store.unlinkActivity(kind, recordId);
          unlinkSync(file);
        });
        return record;
      }
      throw new ActivityError("ACTIVITY_NOT_FOUND");
    },
    execute(request: ActivityRequest, dispatch: (request: ActivityRequest, authority: string, recordId?: string) => Promise<RuntimeCliWorkerResult>): Promise<RuntimeCliWorkerResult> {
      const identity = hash({ command: request.command, args: request.args, cwd: request.cwd, configPath: request.configPath,
        conversationId: request.conversationId, workItemId: request.workItemId });
      const key = hash([request.cwd, request.requestId]);
      const pending = inFlight.get(key);
      if (pending) return pending.digest === identity ? pending.result : Promise.reject(new ActivityError("REQUEST_ID_CONFLICT"));
      const result = (async () => {
        const workspace = await store.openWorkspace(request.cwd);
        if (request.conversationId && !store.list().some(c => c.workspaceId === workspace.id && c.id === request.conversationId && c.state !== "deleted")) throw new ActivityError("CONVERSATION_NOT_FOUND");
        // Work items are created by P4. An arbitrary caller supplied ID never grants linkage.
        if (request.workItemId) throw new ActivityError("WORK_ITEM_NOT_FOUND");
        const authority = await store.activityRoot(workspace.id), directory = storageDirectory(authority, ["requests"], true);
        const file = path.join(directory, `${hash(request.requestId)}.json`);
        const kind = request.command === "call" ? "call"
          : request.command === "run.create" ? "run" : undefined;
        const runIndex = request.args.indexOf("--run-id");
        if (kind === "run" && runIndex >= 0 && (!request.args[runIndex + 1] || request.args[runIndex + 1].startsWith("--"))) throw new ActivityError("INVALID_ACTIVITY_ID");
        const recordId = kind ? kind === "run" && runIndex >= 0 ? request.args[runIndex + 1] : `${kind}-${key.slice(0, 40)}` : undefined;
        if (recordId && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(recordId)) throw new ActivityError("INVALID_ACTIVITY_ID");
        const fileName = path.basename(file);
        const prepared = await withJournalLock(file, async (): Promise<
          | { early: RuntimeCliWorkerResult }
          | { record: ActivityRecord | null; journal: Journal }
        > => {
          let attempts = 0;
          if (existsSync(file)) {
            const prior = read(file);
            if (prior.removed) {
              // The earlier record was deleted; a fresh execution may reuse the request id.
            } else {
              if (prior.digest !== identity) throw new ActivityError("REQUEST_ID_CONFLICT");
              if (prior.state === "completed" && prior.result) return { early: prior.result };
              if (prior.state !== "not_spawned") throw new ActivityError("UNKNOWN_OUTCOME: reconcile the original attempt before requesting a new execution");
              attempts = prior.attempts ?? 1;
            }
          }
          if (kind && recordId && existsSync(path.join(authority, `${kind}s`, recordId))) throw new ActivityError("ACTIVITY_ALREADY_EXISTS");
          const record: ActivityRecord | null = kind && recordId ? { id: recordId, kind, workspaceId: workspace.id,
            conversationId: request.conversationId ?? null, workItemId: request.workItemId ?? null, status: "running", artifactRef: `agentmesh-artifact:${workspace.id}/${kind}s/${recordId}` } : null;
          const journal: Journal = { schemaVersion: 1, requestId: request.requestId, digest: identity, record, state: "prepared", attempts: attempts + 1 };
          // A durable prepared record precedes spawn. If its outcome is lost, fail closed.
          await write(root, file, journal);
          if (record) await store.linkActivity({ kind: record.kind, id: record.id, workspaceId: workspace.id,
            conversationId: record.conversationId, workItemId: record.workItemId });
          liveJournals.add(file);
          liveNames.add(fileName);
          return { record, journal };
        });
        if ("early" in prepared) return prepared.early;
        const { record, journal } = prepared;
        const dispatchRequest = kind === "run" && runIndex < 0 ? { ...request, args: [...request.args, "--run-id", recordId!] } : request;
        let output: RuntimeCliWorkerResult;
        try {
          try { output = await dispatch(dispatchRequest, authority, kind === "call" ? recordId : undefined); }
          catch (error) {
            if (error instanceof ActivityError && error.code === "NOT_SPAWNED") {
              await withJournalLock(file, () => write(root, file, { ...journal, state: "not_spawned" }));
            }
            throw error;
          }
          // Expose controlled references, never an instruction to read authority paths.
          const ref = `agentmesh-artifact:${workspace.id}`, relative = path.relative(request.cwd, authority);
          const publicResult = { ...output, stdout: output.stdout.replaceAll(authority, ref).replaceAll(relative, ref), stderr: output.stderr.replaceAll(authority, ref).replaceAll(relative, ref) };
          if (record && output.status === "completed" && output.exitCode !== 0
            && !existsSync(path.join(authority, `${kind}s`, record.id, kind === "call" ? "call.json" : "status.json"))) {
            await withJournalLock(file, async () => {
              // Cleanup is best-effort; a leftover directory must not turn a recorded result into a retry loop.
              try { removeRecordDirectory(authority, record.kind, record.id); } catch { /* best effort */ }
              try { await store.unlinkActivity(record.kind, record.id); } catch { /* best effort */ }
              await write(root, file, { ...journal, record: null, state: "completed", result: publicResult });
            });
            return publicResult;
          }
          await withJournalLock(file, () => write(root, file, { ...journal, state: "completed", result: publicResult }));
          return publicResult;
        } finally {
          liveJournals.delete(file); liveNames.delete(fileName);
          if (record) {
            const target = path.join(authority, `${record.kind}s`, record.id);
            if (existsSync(target)) secureActivityTree(target);
          }
        }
      })();
      inFlight.set(key, { digest: identity, result });
      void result.finally(() => inFlight.delete(key)).catch(() => {});
      return result;
    },
  };
}

/** Only a non-blank string is a title; anything else falls back to the caller's default. */
function displayTitle(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Read the display metadata and outcome together. Fall back to the journal file time when needed. */
function recordMetadata(authority: string, kind: "call" | "run", id: string): Pick<ActivityRecord, "createdAt" | "title" | "outcome"> {
  let createdAt: string | undefined, title: string | undefined;
  let outcome: ActivityRecord["outcome"];
  try {
    const value = JSON.parse(readActivityArtifact(authority, kind, id, kind === "call" ? "call.json" : "status.json").text) as Record<string, unknown>;
    for (const key of ["created_at", "createdAt", "started_at", "startedAt"]) {
      const stamp = value[key];
      if (typeof stamp === "string" && !Number.isNaN(Date.parse(stamp))) { createdAt = stamp; break; }
    }
    title = displayTitle(value.title);
    const rawStatus = kind === "call" ? value.status : value.run_status;
    const status = typeof rawStatus === "string" && rawStatus.trim() ? rawStatus : undefined;
    const exitCode = kind === "call" && (value.exit_code === null || typeof value.exit_code === "number" && Number.isInteger(value.exit_code)) ? value.exit_code : undefined;
    if (status !== undefined || exitCode !== undefined) outcome = { status, exitCode };
  } catch { /* artifacts missing, unreadable or malformed */ }
  return { createdAt, title, outcome };
}

/** Removes only the record's own artifact directory, never a path reached through a symlink. */
function removeRecordDirectory(authority: string, kind: "call" | "run", id: string): void {
  const target = path.join(authority, `${kind}s`, id);
  if (!existsSync(target)) return;
  if (lstatSync(target).isSymbolicLink()) throw new ActivityError("UNSAFE_ACTIVITY_PATH");
  const actualRoot = realpathSync(authority), actual = realpathSync(target), stat = lstatSync(actual);
  const relative = path.relative(actualRoot, actual);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || !stat.isDirectory() || stat.isSymbolicLink()) {
    throw new ActivityError("UNSAFE_ACTIVITY_PATH");
  }
  rmSync(actual, { recursive: true, force: false });
}
