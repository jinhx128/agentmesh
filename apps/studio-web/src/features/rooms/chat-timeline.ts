import type { RoomHistoryPage } from "../../api/rooms.js";

export type ChatFilters = { goal: string; member: string | null; task: string | null };
export const allChatMessages: ChatFilters = { goal: "all", member: null, task: null };
export function chatTimelineMessages(history: RoomHistoryPage | null, filters: ChatFilters = allChatMessages) {
  return [...(history?.messages ?? [])].filter(message => (filters.goal === "all" || (filters.goal === "idle" ? message.goalId === null : message.goalId === filters.goal.slice(5)))
    && (!filters.member || message.authorId === filters.member || message.to === filters.member) && (!filters.task || message.taskId === filters.task))
    .sort((a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id));
}
export function chatMessageTimes(history: RoomHistoryPage | null): Map<string, string> {
  const events = new Map(history?.events.map(event => [`${event.entityId}:${event.sequence}`, event]) ?? []);
  return new Map((history?.messages ?? []).flatMap(message => {
    const event = events.get(`${message.id}:${message.sequence}`);
    return event && ["message.sent", "message.received"].includes(event.type) && Number.isFinite(Date.parse(event.at)) ? [[message.id, event.at]] : [];
  }));
}
export function chatIsNearBottom(view: { scrollHeight: number; scrollTop: number; clientHeight: number }): boolean {
  return view.scrollHeight - view.scrollTop - view.clientHeight <= 48;
}
