import { createHash, randomUUID } from "node:crypto";
import { RoomContextEntrySchema, roomValidArtifactReview, type RoomSourceRef, type RoomState, type RoomUserCommand } from "@agentmesh/core";
import type { RoomActor } from "./service.js";
import type { RoomEmitter } from "./controls.js";
import { RoomCommandError } from "./tasks.js";

export function latestRoomContextEntries(state: RoomState): RoomState["contextEntries"] {
  const entries = new Map<string, RoomState["contextEntries"][number]>();
  for (const entry of state.contextEntries) if (!entries.has(entry.id) || entries.get(entry.id)!.revision < entry.revision) entries.set(entry.id, entry);
  return [...entries.values()];
}
export function roomSourceKey(ref: RoomSourceRef): string {
  switch (ref.kind) {
    case "context_entry": return `context:${ref.entryId}:${ref.versionId}`;
    case "material": return `material:${ref.materialId}:${ref.versionId}`;
    case "decision": return `decision:${ref.decisionId}`;
    case "message": return `message:${ref.messageId}`;
    case "artifact": return `artifact:${ref.artifactVersionId}`;
    case "trace": return `trace:${ref.traceId}`;
    case "self_reported": return `self_reported:${ref.reportedBy}`;
  }
}
function children(state: RoomState, ref: RoomSourceRef): RoomSourceRef[] {
  if (ref.kind === "artifact") { const version = state.artifactVersions.find(v => v.id === ref.artifactVersionId); return [...(version?.sourceRefs ?? []), ...(state.contextSnapshots.find(s => s.id === version?.contextSnapshotId)?.sourceRefs ?? [])]; }
  if (ref.kind === "context_entry") return state.contextEntries.find(e => e.id === ref.entryId && e.versionId === ref.versionId)?.sourceRefs ?? [];
  if (ref.kind === "decision") return state.recordedDecisions.find(d => d.id === ref.decisionId)?.sourceRefs ?? [];
  if (ref.kind === "message") {
    const message = state.messages.find(m => m.id === ref.messageId);
    return state.contextSnapshots.find(s => s.id === message?.contextSnapshotId)?.sourceRefs ?? [];
  }
  return [];
}
function latestMaterial(state: RoomState, request: RoomState["materialRequests"][number]) {
  return [...state.materialVersions].reverse().find(v => state.materialRequests.some(r => r.id === v.requestId && r.goalId === request.goalId && r.locator === request.locator && r.shareWithGoal === request.shareWithGoal && (r.shareWithGoal || (r.memberId === request.memberId && r.taskId === request.taskId)) && r.state === "completed" && r.resultVersionId === v.id));
}
/** Hash the current versions behind captured references, including known stale
 * support for an authoritative user constraint. Shared subgraphs are memoized. */
export function roomSourceVersionFingerprint(state: RoomState, ref: RoomSourceRef, memo = new Map<string, string>(), visiting = new Set<string>()): string {
  const key = roomSourceKey(ref), cached = memo.get(key);
  if (cached) return cached;
  if (visiting.has(key)) return "cycle";
  let current: unknown = null;
  if (ref.kind === "context_entry") { const latest = latestRoomContextEntries(state).find(e => e.id === ref.entryId); current = latest ? [latest.versionId, latest.state] : null; }
  else if (ref.kind === "material") { const request = state.materialRequests.find(r => r.id === ref.materialId); current = request ? [request.state, request.resultVersionId, latestMaterial(state, request)?.id] : null; }
  else if (ref.kind === "decision") current = state.recordedDecisions.filter(d => d.id === ref.decisionId || d.supersedes === ref.decisionId).map(d => d.id);
  else if (ref.kind === "message") current = state.messages.some(m => m.id === ref.messageId);
  else if (ref.kind === "artifact") { const version = state.artifactVersions.find(v => v.id === ref.artifactVersionId); current = version ? [version.id, version.contentHash] : null; }
  const fingerprint = createHash("sha256").update(JSON.stringify([ref, current, children(state, ref).map(r => roomSourceVersionFingerprint(state, r, memo, new Set(visiting).add(key)))])).digest("hex");
  memo.set(key, fingerprint); return fingerprint;
}
export function roomSnapshotSourcesChanged(state: RoomState, snapshot: RoomState["contextSnapshots"][number], memo = new Map<string, string>()): boolean {
  const baselines = new Map(snapshot.sourceFingerprints.map(s => [s.key, s.fingerprint]));
  return snapshot.sourceRefs.some(ref => baselines.has(roomSourceKey(ref)) ? baselines.get(roomSourceKey(ref)) !== roomSourceVersionFingerprint(state, ref, memo) : roomSourceIsStale(state, ref));
}
/** Version drift is independent from whether the source's claims are true. */
export function roomSourceIsStale(state: RoomState, ref: RoomSourceRef, visiting = new Set<string>(), memo = new Map<string, boolean>()): boolean {
  const key = roomSourceKey(ref);
  if (memo.has(key)) return memo.get(key)!;
  if (visiting.has(key)) return true;
  const next = new Set(visiting).add(key);
  if (ref.kind === "context_entry") {
    const latest = latestRoomContextEntries(state).find(e => e.id === ref.entryId);
    if (!latest || latest.versionId !== ref.versionId || latest.state !== "accepted") return true;
  } else if (ref.kind === "material") {
    const request = state.materialRequests.find(r => r.id === ref.materialId);
    if (!request || request.state !== "completed" || request.resultVersionId !== ref.versionId) return true;
    // An explicit refresh creates another request but keeps the exact source identity.
    const latest = latestMaterial(state, request);
    if (latest && latest.id !== ref.versionId) return true;
  } else if (ref.kind === "decision") {
    if (!state.recordedDecisions.some(d => d.id === ref.decisionId) || state.recordedDecisions.some(d => d.supersedes === ref.decisionId)) return true;
  } else if (ref.kind === "message") {
    const message = state.messages.find(m => m.id === ref.messageId);
    if (!message) return true;
    const snapshot = state.contextSnapshots.find(s => s.id === message.contextSnapshotId);
    if (snapshot?.sourceFingerprints.length) { const stale = roomSnapshotSourcesChanged(state, snapshot); memo.set(key, stale); return stale; }
  } else if (ref.kind === "artifact") {
    const version = state.artifactVersions.find(v => v.id === ref.artifactVersionId);
    if (!version || version.stale) return true;
    const snapshot = state.contextSnapshots.find(s => s.id === version.contextSnapshotId);
    const stale = !!(snapshot && roomSnapshotSourcesChanged(state, snapshot)) || version.sourceRefs.some(child => roomSourceIsStale(state, child, next, memo));
    memo.set(key, stale); return stale;
  }
  const stale = children(state, ref).some(child => roomSourceIsStale(state, child, next, memo));
  memo.set(key, stale); return stale;
}
export function roomSourcesComplete(state: RoomState, refs: RoomSourceRef[], visiting = new Set<string>(), memo = new Map<string, boolean>()): boolean {
  return refs.every(ref => {
    if (ref.kind === "self_reported" || ref.kind === "trace") return false;
    const key = roomSourceKey(ref);
    if (memo.has(key)) return memo.get(key)!;
    if (visiting.has(key)) return false;
    const complete = roomSourcesComplete(state, children(state, ref), new Set(visiting).add(key), memo);
    memo.set(key, complete); return complete;
  });
}
export function roomAcceptanceEvidenceIsStale(state: RoomState, ref: NonNullable<RoomState["tasks"][number]["acceptance"]>["evidence"][number]): boolean {
  if (ref.kind === "artifact") return state.artifactVersions.find(v => v.id === ref.id)?.stale ?? true;
  if (ref.kind === "message") return roomSourceIsStale(state, { kind: "message", messageId: ref.id });
  if (state.recordedDecisions.some(d => d.id === ref.id)) return roomSourceIsStale(state, { kind: "decision", decisionId: ref.id });
  return !state.decisions.some(d => d.id === ref.id && d.state === "resolved");
}
/** Capture accepted dependency provenance, never the upstream private bodies.
 * A resolved DecisionRequest is immutable user input, not a recorded decision. */
export function roomDependencySources(state: RoomState, task: RoomState["tasks"][number]): RoomSourceRef[] {
  const sources: RoomSourceRef[] = [];
  for (const id of task.dependsOn) {
    const dependency = state.tasks.find(t => t.id === id)!;
    if (dependency.waiver) continue;
    const evidence = dependency.acceptance?.evidence ?? [];
    if (dependency.stale || evidence.some(ref => roomAcceptanceEvidenceIsStale(state, ref))) throw new RoomCommandError("依赖任务的验收依据已变更，请重新复核或明确豁免", dependency.id, dependency.revision);
    for (const ref of evidence) {
      if (ref.kind === "message") sources.push({ kind: "message", messageId: ref.id });
      else if (ref.kind === "decision" && state.recordedDecisions.some(d => d.id === ref.id)) sources.push({ kind: "decision", decisionId: ref.id });
      else if (ref.kind === "artifact") {
        const version = state.artifactVersions.find(v => v.id === ref.id)!;
        sources.push({ kind: "artifact", artifactVersionId: version.id }, ...version.sourceRefs, ...(state.contextSnapshots.find(s => s.id === version.contextSnapshotId)?.sourceRefs ?? []));
        const review = dependency.reviewerId ? roomValidArtifactReview(state, version.id) : null;
        if (review) sources.push(...review.sourceRefs, ...(state.contextSnapshots.find(s => s.id === review.contextSnapshotId)?.sourceRefs ?? []));
      }
    }
  }
  return [...new Map(sources.map(ref => [roomSourceKey(ref), ref])).values()];
}
/** Pure reverse lookup over captured references. Never reopens historical work. */
export function refreshRoomSourceImpacts(state: RoomState): { taskIds: string[]; versionIds: string[]; entryIds: string[] } {
  const result = { taskIds: [] as string[], versionIds: [] as string[], entryIds: [] as string[] };
  for (const entry of latestRoomContextEntries(state)) {
    const stale = entry.sourceRefs.some(ref => roomSourceIsStale(state, ref));
    if (stale && !entry.stale) { entry.stale = true; result.entryIds.push(entry.id); }
  }
  const fingerprints = new Map<string, string>();
  const staleSnapshots = new Set(state.contextSnapshots.filter(s => roomSnapshotSourcesChanged(state, s, fingerprints)).map(s => s.id));
  for (const version of state.artifactVersions) {
    if (!version.stale && ((version.contextSnapshotId && staleSnapshots.has(version.contextSnapshotId)) || version.sourceRefs.some(ref => roomSourceIsStale(state, ref)))) {
      version.stale = true; result.versionIds.push(version.id);
    }
  }
  for (const review of state.reviews) {
    if (!review.stale && ((review.contextSnapshotId && staleSnapshots.has(review.contextSnapshotId)) || review.sourceRefs.some(ref => roomSourceIsStale(state, ref)) || state.artifactVersions.find(v => v.id === review.artifactVersionId)?.stale)) review.stale = true;
  }
  for (const task of state.tasks) {
    const latestSnapshot = [...state.contextSnapshots].reverse().find(s => s.taskId === task.id && state.turns.some(t => t.contextSnapshotId === s.id && t.purpose === "execute"));
    const latestVersions = new Map(state.artifactVersions.filter(v => v.taskId === task.id && !v.branch).map(v => [v.artifactId, v]));
    const stale = task.acceptance ? task.acceptance.evidence.some(ref => roomAcceptanceEvidenceIsStale(state, ref) || (ref.kind === "artifact" && task.reviewerId && roomValidArtifactReview(state, ref.id)?.verdict !== "pass"))
      : !!((latestSnapshot && staleSnapshots.has(latestSnapshot.id)) || [...latestVersions.values()].some(v => v.stale));
    if (task.stale !== stale) { task.stale = stale; task.revision++; result.taskIds.push(task.id); }
  }
  return result;
}

export function assertRoomCapturedSources(state: RoomState, snapshotId: string, refs: RoomSourceRef[], actorId: string): void {
  const captured = new Set<string>();
  const snapshot = state.contextSnapshots.find(s => s.id === snapshotId);
  for (const ref of snapshot?.sourceRefs ?? []) {
    if (!snapshot!.inputRefs.some(block => block.ref === roomSourceKey(ref))) continue;
    captured.add(roomSourceKey(ref));
    // A shared material wrapper renders that exact blob. Artifact/message
    // provenance only records upstream dependencies, never access to their bodies.
    if (ref.kind === "context_entry") {
      const entry = state.contextEntries.find(e => e.id === ref.entryId && e.versionId === ref.versionId);
      const material = state.materialVersions.find(v => v.id === entry?.materialVersionId);
      if (material) captured.add(roomSourceKey({ kind: "material", materialId: material.requestId, versionId: material.id, contentHash: material.contentHash }));
    }
  }
  if (refs.some(ref => ref.kind === "self_reported" ? ref.reportedBy !== actorId : !captured.has(roomSourceKey(ref)))) throw new RoomCommandError("来源未包含在本回合冻结输入中；未读取来源只能明确自报");
}

export function applyRoomContextCommand(state: RoomState, command: RoomUserCommand, actor: RoomActor, goalId: string | null, emit: RoomEmitter): string {
  const authorId = actor.kind === "user" ? "user" : actor.memberId;
  if (command.type === "context.add" || command.type === "context.propose") {
    if (command.type === "context.add" && actor.kind !== "user") throw new RoomCommandError("共享资料和硬约束仅用户添加");
    if (command.type === "context.propose" && !goalId) throw new RoomCommandError("成员提议需要明确目标");
    const entry = RoomContextEntrySchema.parse({ id: randomUUID(), versionId: randomUUID(), revision: 0, goalId, taskId: "taskId" in command ? command.taskId ?? null : null,
      kind: command.kind, body: command.body, sourceRefs: command.sourceRefs, conflictsWith: command.conflictsWith ?? [], state: command.type === "context.add" ? "accepted" : "proposed", verification: "unverified", hardConstraint: command.type === "context.add" && command.hardConstraint, authorId, supersedes: null });
    state.contextEntries.push(entry); refreshRoomSourceImpacts(state); emit("context.changed", entry.versionId, command.type === "context.add" ? "用户资料已添加" : "成员提出上下文条目", goalId); return entry.versionId;
  }
  if (!("entryId" in command)) throw new RoomCommandError("未知上下文操作");
  if (actor.kind !== "user") throw new RoomCommandError("采纳、修订和保留群知识仅用户可操作");
  const old = latestRoomContextEntries(state).find(e => e.id === command.entryId);
  if (!old || old.goalId !== goalId) throw new RoomCommandError("上下文不存在或目标不匹配");
  if (old.revision !== command.expectedRevision) throw new RoomCommandError("上下文版本已变化", old.id, old.revision, "rejected", "stale_revision");
  if (command.type === "context.promote") {
    if (old.goalId === null || old.state !== "accepted" || old.stale) throw new RoomCommandError("只可保留已采纳且依据未过期的目标资料");
    const entry = RoomContextEntrySchema.parse({ ...old, id: randomUUID(), versionId: randomUUID(), revision: 0, goalId: null, taskId: null, authorId: "user", supersedes: null,
      sourceRefs: [{ kind: "context_entry", entryId: old.id, versionId: old.versionId }] });
    state.contextEntries.push(entry); emit("context.changed", entry.versionId, "用户明确保留到群知识", null); return entry.versionId;
  }
  if (!["context.accept", "context.reject", "context.remove", "context.revise"].includes(command.type)) throw new RoomCommandError("未知上下文操作");
  if (["context.accept", "context.reject"].includes(command.type) && old.state !== "proposed") throw new RoomCommandError("只能处理待采纳的提议");
  if (command.type === "context.revise" && old.state !== "accepted") throw new RoomCommandError("只能修订已采纳条目");
  const entry = RoomContextEntrySchema.parse({ ...old, versionId: randomUUID(), revision: old.revision + 1, supersedes: old.versionId,
    state: command.type === "context.reject" ? "rejected" : command.type === "context.remove" ? "removed" : "accepted",
    ...(command.type === "context.revise" ? { body: command.body, materialVersionId: null, sourceRefs: command.sourceRefs, conflictsWith: command.conflictsWith ?? old.conflictsWith, verification: "unverified", stale: false } : {}) });
  old.state = "superseded";
  state.contextEntries.push(entry); refreshRoomSourceImpacts(state);
  emit("context.changed", entry.versionId, "上下文已追加新版本，历史引用保留", goalId); return entry.versionId;
}
