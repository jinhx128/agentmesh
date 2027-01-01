import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { createActivityJournal } from "@agentmesh/runtime/src/service/activity.js";
import { readActivityArtifact } from "@agentmesh/runtime/src/service/artifacts.js";
import { ConversationStorage } from "@agentmesh/runtime/src/conversations/storage.js";
import { isRecord } from "./http-utils.js";

const ACTIVE_RUN_STATUSES = new Set(["pending", "running", "awaiting_current"]);

/** Refuses agent deletion while a current runtime Run still assigns that agent. */
export async function runtimeActiveAgentDeletionRefusal(authorityRoot: string, agentId: string): Promise<string | undefined> {
  const root = existsSync(authorityRoot) ? realpathSync(authorityRoot) : path.resolve(authorityRoot);
  const journal = createActivityJournal(root);
  const store = new ConversationStorage({ root });
  for (const run of await journal.records("run")) {
    if (!ACTIVE_RUN_STATUSES.has(run.outcome?.status ?? "")) continue;
    try {
      const authority = await store.activityRoot(run.workspaceId);
      const status = JSON.parse(readActivityArtifact(authority, "run", run.id, "status.json").text) as unknown;
      if (summaryReferencesAgent(status, agentId)) {
        return `agent ${agentId} is assigned to active run ${run.id}; stop or finish that run before deleting the agent`;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function summaryReferencesAgent(summary: unknown, agentId: string): boolean {
  if (!isRecord(summary)) return false;
  const assignments = summary.stage_assignments;
  if (isRecord(assignments)) {
    for (const value of Object.values(assignments)) {
      if (Array.isArray(value) && value.includes(agentId)) return true;
    }
  }
  return false;
}
