import type { RoomState } from "@agentmesh/core";
import type { RoomCommandInput, RoomHistoryPage, RoomOverviewPayload } from "../../api/rooms.js";

export const roomStatusLabels: Record<string, string> = {
  idle: "空闲", active: "进行中", open: "开放", queued: "已排队", starting: "正在启动", running: "调用中", stopping: "等待停止确认",
  waiting_reply: "等待成员回复", waiting_dependency: "等待前置任务", waiting_user: "等待你处理", waiting_grant: "等待授权", waiting_resource: "等待资料",
  interrupted: "中断待核对", failed: "失败待处理", paused: "已暂停", disabled: "已停用", archived: "已归档", ready_for_user: "待你采纳",
  todo: "待分派", ready: "待执行", in_review: "待复核", needs_revision: "需修改", done: "已完成", completed: "已完成", cancelled: "已取消", succeeded: "回合完成",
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
  if (current && current.roomId !== page.roomId) throw new Error("不能混合不同协作群的历史");
  const merge = <T extends { id: string; sequence: number }>(a: T[], b: T[]) => [...new Map([...a, ...b].map(item => [item.id, item])).values()].sort((x, y) => x.sequence - y.sequence);
  return { ...page, revision: Math.max(current?.revision ?? 0, page.revision), cursor: Math.max(current?.cursor ?? 0, page.cursor), events: merge(current?.events ?? [], page.events), messages: page.revision >= (current?.revision ?? 0) ? merge(current?.messages ?? [], page.messages) : merge(page.messages, current?.messages ?? []) };
}
export type RoomStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const submissionKey = (room: string) => `agentmesh:room:${room}:pending`;
const draftKey = (room: string) => `agentmesh:room:${room}:draft`;
export function readRoomDraft(storage: RoomStorage, room: string): { id: string; body: string } {
  const value = storage.getItem(draftKey(room));
  if (!value) return { id: "", body: "" };
  try { const draft = JSON.parse(value); if (typeof draft.id === "string" && typeof draft.body === "string") return draft; } catch { /* Upgrade the early plain-text draft without losing it. */ }
  return { id: "legacy", body: value };
}
export function saveRoomDraft(storage: RoomStorage, room: string, body: string) {
  const draft = { id: crypto.randomUUID(), body }; storage.setItem(draftKey(room), JSON.stringify(draft)); return draft;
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
