import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { ConversationStorage } from "../conversations/storage.js";
import { readRoomFile, replaceRoomFile, roomDirectory, withRoomTransaction, writeRoomFile } from "../rooms/transactions.js";
import type { RuntimeCliWorkerCommand, RuntimeCliWorkerResult } from "./types.js";

export interface ActivityRequest {
  command: RuntimeCliWorkerCommand; args: string[]; cwd: string; configPath?: string;
  requestId: string; conversationId?: string; workItemId?: string;
}
export interface ActivityRecord {
  id: string; kind: "call" | "run"; workspaceId: string; conversationId: string | null;
  workItemId: string | null; status: "completed" | "cancelled" | "unknown" | "running" | "not_spawned";
  artifactRef: string; result?: RuntimeCliWorkerResult;
}
interface Journal {
  schemaVersion: 1; requestId: string; digest: string; record: ActivityRecord | null;
  state: "prepared" | "completed" | "not_spawned"; result?: RuntimeCliWorkerResult; attempts?: number;
}
export class ActivityError extends Error { constructor(readonly code: string) { super(code); } }
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
async function write(root: string, file: string, journal: Journal) {
  await withRoomTransaction(path.dirname(root), () => {
    const temporary = `${file}.${randomUUID()}.tmp`;
    writeRoomFile(temporary, JSON.stringify(journal)); replaceRoomFile(temporary, file);
  });
}
function read(file: string): Journal {
  const bytes = readRoomFile(file); if (bytes.length > 2 * 1024 * 1024) throw new ActivityError("INVALID_REQUEST_JOURNAL");
  const journal = JSON.parse(bytes.toString("utf8")) as Journal;
  if (journal.schemaVersion !== 1 || !["prepared", "completed", "not_spawned"].includes(journal.state) || typeof journal.digest !== "string") throw new ActivityError("INVALID_REQUEST_JOURNAL");
  return journal;
}
export function createActivityJournal(root: string) {
  const store = new ConversationStorage({ root });
  const inFlight = new Map<string, { digest: string; result: Promise<RuntimeCliWorkerResult> }>();
  const liveJournals = new Set<string>();
  return {
    async records(kind: "call" | "run", workspaceId?: string, recordId?: string): Promise<ActivityRecord[]> {
      await store.initialize(); const records: ActivityRecord[] = [];
      for (const workspace of store.listClientWorkspaces()) {
        if (workspaceId && workspaceId !== workspace.id) continue;
        const directory = path.join(root, "activity", workspace.id, "requests");
        if (!existsSync(directory)) continue;
        for (const name of readdirSync(directory)) {
          if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
          const journal = read(path.join(directory, name)), record = journal.record;
          if (record?.kind !== kind || recordId && record.id !== recordId) continue;
          records.push({ ...record, status: journal.state === "not_spawned" ? "not_spawned" : journal.result?.status ?? (journal.state === "prepared" ? liveJournals.has(path.join(directory, name)) ? "running" : "unknown" : "completed"), ...(journal.result ? { result: journal.result } : {}) });
        }
      }
      return records;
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
        const authority = await store.activityRoot(workspace.id), directory = roomDirectory(authority, ["requests"], true);
        const file = path.join(directory, `${hash(request.requestId)}.json`);
        let attempts = 0;
        if (existsSync(file)) {
          const prior = read(file);
          if (prior.digest !== identity) throw new ActivityError("REQUEST_ID_CONFLICT");
          if (prior.state === "completed" && prior.result) return prior.result;
          if (prior.state !== "not_spawned") throw new ActivityError("UNKNOWN_OUTCOME: reconcile the original attempt before requesting a new execution");
          attempts = prior.attempts ?? 1;
        }
        const kind = request.command === "call" && !request.args.includes("--no-record") ? "call"
          : request.command === "run" || request.command === "flow.run" ? "run" : undefined;
        const runIndex = request.args.indexOf("--run-id");
        if (kind === "run" && runIndex >= 0 && (!request.args[runIndex + 1] || request.args[runIndex + 1].startsWith("--"))) throw new ActivityError("INVALID_ACTIVITY_ID");
        const recordId = kind ? kind === "run" && runIndex >= 0 ? request.args[runIndex + 1] : `${kind}-${key.slice(0, 40)}` : undefined;
        if (recordId && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(recordId)) throw new ActivityError("INVALID_ACTIVITY_ID");
        if (kind && recordId && existsSync(path.join(authority, `${kind}s`, recordId))) throw new ActivityError("ACTIVITY_ALREADY_EXISTS");
        const record: ActivityRecord | null = kind && recordId ? { id: recordId, kind, workspaceId: workspace.id,
          conversationId: request.conversationId ?? null, workItemId: request.workItemId ?? null, status: "running", artifactRef: `agentmesh-artifact:${workspace.id}/${kind}s/${recordId}` } : null;
        const journal: Journal = { schemaVersion: 1, requestId: request.requestId, digest: identity, record, state: "prepared", attempts: attempts + 1 };
        // A durable prepared record precedes spawn. If its outcome is lost, fail closed.
        await write(root, file, journal);
        if (record) await store.linkActivity({ kind: record.kind, id: record.id, workspaceId: workspace.id,
          conversationId: record.conversationId, workItemId: record.workItemId });
        const dispatchRequest = kind === "run" && runIndex < 0 ? { ...request, args: [...request.args, "--run-id", recordId!] } : request;
        liveJournals.add(file);
        let output: RuntimeCliWorkerResult;
        try { output = await dispatch(dispatchRequest, authority, kind === "call" ? recordId : undefined); }
        catch (error) {
          if (error instanceof ActivityError && error.code === "NOT_SPAWNED") await write(root, file, { ...journal, state: "not_spawned" });
          throw error;
        }
        finally { liveJournals.delete(file); }
        // Expose controlled references, never an instruction to read authority paths.
        const ref = `agentmesh-artifact:${workspace.id}`, relative = path.relative(request.cwd, authority);
        const publicResult = { ...output, stdout: output.stdout.replaceAll(authority, ref).replaceAll(relative, ref), stderr: output.stderr.replaceAll(authority, ref).replaceAll(relative, ref) };
        await write(root, file, { ...journal, state: "completed", result: publicResult }); return publicResult;
      })();
      inFlight.set(key, { digest: identity, result });
      void result.finally(() => inFlight.delete(key)).catch(() => {});
      return result;
    },
  };
}
