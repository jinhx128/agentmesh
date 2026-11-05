import type { RoomState } from "@agentmesh/core";
import { validTeamMention, type TeamMention } from "./team-mentions.js";
import type { RoomCommandInput, RoomHistoryPage, RoomOverviewPayload } from "../../api/rooms.js";

export const roomStatusLabels: Record<string, string> = {
  idle: "空闲", active: "进行中", open: "开放", queued: "已排队", starting: "正在启动", running: "调用中", stopping: "等待停止确认",
  waiting_reply: "等待成员回复", waiting_dependency: "等待前置任务", waiting_user: "等待你处理", waiting_grant: "等待授权", waiting_resource: "等待资料",
  interrupted: "中断待核对", failed: "失败待处理", paused: "已暂停", disabled: "已停用", archived: "已归档", ready_for_user: "待你采纳",
  todo: "待分派", ready: "待执行", in_review: "待复核", needs_revision: "需修改", done: "已完成", completed: "已完成", cancelled: "已取消", succeeded: "回合完成", accepted: "已采纳", draft: "待交付",
  waiting_stop: "等待退出确认", waiting_reconcile: "等待结果核对", waiting_assignment: "等待任务安置", applied: "已生效", online: "运行服务在线", external_owner: "另一 Studio 正在调度", offline: "运行服务离线", error: "运行服务异常",
};
export const roomStatusLabel = (status: string) => roomStatusLabels[status] ?? status;
export function roomMemberRows(data: Pick<RoomOverviewPayload, "overview" | "tasks" | "members" | "turns" | "activity">) {
  const name = (id: string) => data.overview.members.find(m => m.id === id)?.name ?? id;
  return data.overview.members.map(member => {
    const activity = member.activeTurnId ? data.activity?.find(a => a.turnId === member.activeTurnId) : data.activity?.slice().reverse().find(a => a.memberId === member.id);
    return { ...member, work: data.tasks.filter(t => member.taskIds.includes(t.id)).map(t => t.title).join("、") || "暂无任务",
      waiting: member.waitingOn.map(w => w.kind === "member" ? `等待 ${name(w.id)}` : w.kind === "decision" ? "等待用户决策" : w.kind === "task" ? `等待 ${data.tasks.find(t => t.id === w.id)?.title ?? "前置任务"}` : ["material", "resource"].includes(w.kind) ? "等待资料" : "等待授权").join("；"),
      role: data.members.find(m => m.id === member.id)?.role ?? "specialist", startedAt: activity?.startedAt ?? null, actualModel: activity?.actualModel ?? null, configuredModel: activity?.configuredModel ?? null,
    };
  });
}
export function mergeRoomHistory(current: RoomHistoryPage | null, page: RoomHistoryPage): RoomHistoryPage {
  if (current && current.roomId !== page.roomId) throw new Error("不能混合不同团队的历史");
  const merge = <T extends { id: string; sequence: number }>(a: T[], b: T[]) => [...new Map([...a, ...b].map(item => [item.id, item])).values()].sort((x, y) => x.sequence - y.sequence);
  return { ...page, revision: Math.max(current?.revision ?? 0, page.revision), cursor: Math.max(current?.cursor ?? 0, page.cursor), events: merge(current?.events ?? [], page.events), messages: page.revision >= (current?.revision ?? 0) ? merge(current?.messages ?? [], page.messages) : merge(page.messages, current?.messages ?? []) };
}
export type RoomStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type RoomFilterScope = { workspaceId: string; roomId: string; goalId: string | null; view: "conversation" | "timeline" };
export type RoomFilters = Record<string, string | null>;
const filterKey = (scope: RoomFilterScope) => `agentmesh:room:filters:${JSON.stringify([scope.workspaceId, scope.roomId, scope.goalId, scope.view])}`;
export function readRoomFilters(storage: Pick<RoomStorage, "getItem">, scope: RoomFilterScope): RoomFilters {
  try {
    const value: unknown = JSON.parse(storage.getItem(filterKey(scope)) ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([key, value]) => ["member", "task", "category", "actor"].includes(key) && (value === null || typeof value === "string")));
  } catch { return {}; }
}
export function saveRoomFilters(storage: Pick<RoomStorage, "setItem">, scope: RoomFilterScope, filters: RoomFilters): void {
  try { storage.setItem(filterKey(scope), JSON.stringify(filters)); } catch { /* Optional view preference; sending remains independent. */ }
}
const submissionKey = (room: string) => `agentmesh:room:${room}:pending`;
const draftKey = (room: string) => `agentmesh:room:${room}:draft`;
export function readRoomDraft(storage: RoomStorage, room: string): { id: string; body: string; mention?: TeamMention } {
  const value = storage.getItem(draftKey(room));
  if (!value) return { id: "", body: "" };
  try { const draft = JSON.parse(value); if (typeof draft.id === "string" && typeof draft.body === "string") return { id: draft.id, body: draft.body, ...(validTeamMention(draft.body, draft.mention) ? { mention: draft.mention } : {}) }; } catch { /* Upgrade the early plain-text draft without losing it. */ }
  return { id: "legacy", body: value };
}
export function saveRoomDraft(storage: RoomStorage, room: string, body: string, mention?: TeamMention | null) {
  const draft = { id: crypto.randomUUID(), body, ...(validTeamMention(body, mention) ? { mention } : {}) }; storage.setItem(draftKey(room), JSON.stringify(draft)); return draft;
}
export type RoomSubmission = RoomCommandInput & { idempotencyKey: string; draftId?: string };
export function prepareRoomSubmission(storage: RoomStorage, room: string, request: RoomCommandInput) {
  const saved = storage.getItem(submissionKey(room));
  if (saved) {
    const prior = JSON.parse(saved) as RoomSubmission;
    const { idempotencyKey, draftId, ...body } = prior;
    if (JSON.stringify(body) !== JSON.stringify(request)) throw new Error("上次提交结果未确认，请先重试确认原操作");
    return prior;
  }
  const draft = readRoomDraft(storage, room), command = request.command;
  const input: RoomSubmission = { ...request, idempotencyKey: crypto.randomUUID(), ...(["message.send", "turn.interrupt"].includes(command.type) && "body" in command && command.body === draft.body ? { draftId: draft.id } : {}) };
  storage.setItem(submissionKey(room), JSON.stringify(input)); return input;
}
export function readRoomSubmission(storage: RoomStorage, room: string): RoomSubmission | null {
  const saved = storage.getItem(submissionKey(room)); return saved ? JSON.parse(saved) : null;
}
export function acknowledgeRoomSubmission(storage: RoomStorage, room: string, input: RoomSubmission): void {
  // This also runs for a replayed acknowledgement while the composer is absent.
  if (input.draftId && readRoomDraft(storage, room).id === input.draftId) storage.removeItem(draftKey(room));
  clearRoomSubmission(storage, room, input.idempotencyKey);
}
export function clearRoomSubmission(storage: RoomStorage, room: string, id: string): void {
  if (readRoomSubmission(storage, room)?.idempotencyKey === id) storage.removeItem(submissionKey(room));
}
export function roomGoalScope(goal: RoomState["goals"][number] | null | undefined) {
  return { goalId: goal?.id ?? null, goalGeneration: goal?.generation ?? null };
}

export function roomContextHeads(entries: RoomState["contextEntries"], goalId: string | null) {
  const heads = new Map<string, RoomState["contextEntries"][number]>();
  for (const entry of entries) if (!heads.has(entry.id) || heads.get(entry.id)!.revision < entry.revision) heads.set(entry.id, entry);
  return [...heads.values()].filter(entry => entry.goalId === null || entry.goalId === goalId);
}
export function roomGrantForRequest(request: RoomState["actionRequests"][number], maxUses: number): Extract<import("../../api/rooms.js").RoomStudioCommand, { type: "grant.approve" }> {
  if (request.state !== "pending") throw new Error("授权请求已经变化");
  if (!["task.manage", "decision.adopt"].includes(request.capability)) throw new Error("此执行能力尚未开放");
  return { type: "grant.approve", requestId: request.id, maxUses };
}
export function roomSnapshotFacts(snapshot: Pick<RoomState["contextSnapshots"][number], "inputBytes" | "tokenUsage" | "provenanceComplete" | "hostContext">) {
  return { bytes: `${snapshot.inputBytes} bytes`, tokens: snapshot.tokenUsage.kind === "unknown" ? "Token 用量未知" : `${snapshot.tokenUsage.kind === "estimated" ? "估计" : "实际"} Token ${snapshot.tokenUsage.value}`, sources: snapshot.provenanceComplete ? "来源引用完整" : "来源引用不完整", host: snapshot.hostContext === "unknown" ? "宿主附加上下文未知" : snapshot.hostContext === "none" ? "未附加宿主上下文" : "已记录宿主附加上下文" };
}
export function roomTextDifference(before: string, after: string) {
  const left = before.split("\n"), right = after.split("\n"); let start = 0, end = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start++;
  while (end < left.length - start && end < right.length - start && left[left.length - end - 1] === right[right.length - end - 1]) end++;
  return [...left.slice(0, start).map(text => ({ kind: "same", text })), ...left.slice(start, left.length - end).map(text => ({ kind: "removed", text })), ...right.slice(start, right.length - end).map(text => ({ kind: "added", text })), ...left.slice(left.length - end).map(text => ({ kind: "same", text }))];
}
export function roomArtifactReadiness(version: RoomState["artifactVersions"][number], versions: RoomState["artifactVersions"], reviews: RoomState["reviews"], goal: Pick<RoomState["goals"][number], "id" | "criteriaVersion">, task: Pick<RoomState["tasks"][number], "id" | "reviewerId" | "reviewBaselineRevision"> | undefined) {
  const review = task && [...reviews].reverse().find(r => r.artifactVersionId === version.id && r.taskId === task.id && r.goalId === goal.id && r.reviewerId === task.reviewerId && r.reviewerId !== version.authorId && r.criteriaVersion === goal.criteriaVersion && r.assignmentRevision >= task.reviewBaselineRevision);
  return { current: !version.branch && !version.stale && versions.filter(v => v.artifactId === version.artifactId && !v.branch).at(-1)?.id === version.id,
    reviewed: !version.stale && !!review && !review.stale && review.verdict === "pass" };
}
/** Group repeated workspace failures; diagnostics must not overwhelm the room. */
export function roomDiscoveryDiagnostics(diagnostics: Array<{ error: string }>) {
  const counts = new Map<string, number>();
  for (const item of diagnostics) {
    const message = item.error.replace(/^Error:\s*/, "").trim() || "目录读取失败";
    counts.set(message, (counts.get(message) ?? 0) + 1);
  }
  const entries = [...counts];
  return {
    total: diagnostics.length,
    items: entries.slice(0, 3).map(([message, count]) => ({ message: message.length > 180 ? message.slice(0, 180) + "…" : message, count })),
    remaining: entries.slice(3).reduce((sum, [, count]) => sum + count, 0),
  };
}
